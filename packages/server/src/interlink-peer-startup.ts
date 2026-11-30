// ACF: CP-ocp-114. Read or recover public startup metadata without loading the peer runtime.
export * as InterlinkPeerStartup from "./interlink-peer-startup"

import { registrationLiveness } from "@opencode/client/service-liveness"
import type { Reference } from "@opencode/core/acf/interlink/network/store"
import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { lstat, link, open, readdir, realpath, rename, unlink } from "node:fs/promises"
import path from "node:path"
import { setTimeout } from "node:timers/promises"

export const lookupName = "interlink-peer.json"
const maxBytes = 128 * 1024
const quarantineName = /^interlink-peer\.quarantine-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/
const utf8 = new TextDecoder("utf-8", { fatal: true })
export class OperatorError extends Error {}
/** The new reference was placed, but what the lookup names now was not verified. */
export class PlacementUnverified extends OperatorError {}

export type Marker = {
  readonly format: 1
  readonly kind: "disabled-startup"
  readonly homeRoot: string
  readonly channel: string
  readonly disabledAt: number
  readonly reference: { readonly basename: string; readonly sha256: string }
}

export type StartupTarget = { readonly home: string; readonly state: string; readonly channel: string }
export type RecoveryTarget = StartupTarget & {
  readonly vault: string
  readonly registrations: readonly [string, ...string[]]
}
export type Observation =
  | { readonly type: "absent" | "unavailable" }
  | { readonly type: "disabled"; readonly marker: Marker }
  | { readonly type: "reference"; readonly reference: Reference }

function code(error: unknown) {
  return (error as NodeJS.ErrnoException | null)?.code
}

// Resolved paths compare by exact whole components. `path.relative` ignores case on Windows, which would make case
// twins in a case-sensitive folder one place; the namespace itself decides, through realpath, which spellings agree.
// Only this platform's separator is stripped past the root: on Linux a trailing backslash is part of a name.
const exact = (value: string) => {
  const normal = path.normalize(value)
  const root = path.parse(normal).root.length
  let end = normal.length
  while (end > root && normal[end - 1] === path.sep) end--
  return normal.slice(0, end)
}

export function samePath(a: string, b: string) {
  return exact(a) === exact(b)
}

/**
 * A database path in its on-disk spelling, so two spellings the namespace treats as one file compare equal: the real
 * folder, and the real leaf when it exists and is not a link (a link is left as named for the start's own refusal).
 * Rejects when the folder cannot be resolved.
 */
export async function databasePath(file: string) {
  const leaf = path.join(await realpath(path.dirname(file)), path.basename(file))
  const named = await lstat(leaf).catch(() => undefined)
  return named && !named.isSymbolicLink() ? realpath(leaf) : leaf
}

export function beneath(root: string, selected: string) {
  const base = exact(root)
  const inner = exact(selected)
  return inner !== base && inner.startsWith(base.endsWith(path.sep) ? base : base + path.sep)
}

export function localPath(value: unknown): value is string {
  if (typeof value !== "string" || !value.isWellFormed() || value.includes("\0") || !path.isAbsolute(value))
    return false
  return process.platform !== "win32" || /^(?:[a-z]:[\\/]|\\\\\?\\(?:[a-z]:\\|Volume\{[a-f0-9-]+\}\\))/i.test(value)
}

export function validChannel(channel: unknown): channel is string {
  return typeof channel === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(channel)
}

async function exists(file: string) {
  try {
    await lstat(file)
    return true
  } catch (error) {
    if (code(error) === "ENOENT") return false
    throw error
  }
}

async function readBytes(file: string): Promise<Buffer | null> {
  // Do not follow a supplied symlink, open a special file, or read an unbounded public record.
  // Only the opened descriptor supplies bytes. A concurrent capture can leave ENOENT between lstat and open.
  try {
    const named = await lstat(file)
    if (!named.isFile() || named.size > maxBytes) throw new Error("Not a bounded public metadata file")
    const fd = await open(
      file,
      process.platform === "win32"
        ? constants.O_RDONLY
        : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    try {
      const opened = await fd.stat()
      if (!opened.isFile() || opened.size > maxBytes) throw new Error("Not a bounded public metadata file")
      const bytes = Buffer.alloc(opened.size + 1)
      let offset = 0
      while (offset < bytes.length) {
        const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset)
        if (bytesRead === 0) break
        offset += bytesRead
      }
      if (offset !== opened.size) throw new Error("Public metadata changed while being read")
      return bytes.subarray(0, offset)
    } finally {
      await fd.close()
    }
  } catch (error) {
    if (code(error) === "ENOENT") return null
    throw error
  }
}

function decode(bytes: Uint8Array): Reference | Marker {
  const data = JSON.parse(utf8.decode(bytes))
  if (data?.format === 1 && localPath(data.homeRoot)) {
    if (data.kind === "disabled-startup") {
      if (
        Object.keys(data).length === 6 &&
        validChannel(data.channel) &&
        Number.isSafeInteger(data.disabledAt) &&
        data.disabledAt >= 0 &&
        data.disabledAt <= 8.64e15 &&
        typeof data.reference?.basename === "string" &&
        quarantineName.test(data.reference.basename) &&
        typeof data.reference.sha256 === "string" &&
        /^[0-9a-f]{64}$/.test(data.reference.sha256) &&
        Object.keys(data.reference).length === 2
      )
        return data
    } else if (
      Object.keys(data).length === 7 &&
      localPath(data.vault) &&
      [data.bindingID, data.serviceID, data.homeGrantID, data.profileID].every(
        (id) => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id),
      )
    )
      return data
  }
  throw new Error("Invalid public startup metadata")
}

/**
 * The start's first look, through the actual state folder alone: its home is the record's own, never a launch variable
 * (N1). A marker is this home's when its channel matches and this state folder lies beneath its recorded home; a copy
 * nested inside its original therefore shows the original's marker, a named residual that changes no link state.
 */
export async function observe(
  target: Pick<StartupTarget, "state" | "channel">,
  signal?: AbortSignal,
): Promise<Observation> {
  for (let retry = 0; ; retry++) {
    try {
      signal?.throwIfAborted()
      const bytes = await readBytes(path.join(target.state, lookupName))
      if (bytes === null) return { type: "absent" }
      const data = decode(bytes)
      if (!("kind" in data)) return { type: "reference", reference: data }
      return data.channel === target.channel && beneath(await realpath(data.homeRoot), await realpath(target.state))
        ? { type: "disabled", marker: data }
        : { type: "unavailable" }
    } catch (error) {
      signal?.throwIfAborted()
      if (retry === 20 || (code(error) !== "EPERM" && code(error) !== "EBUSY")) return { type: "unavailable" }
      await setTimeout(10, undefined, { signal })
    }
  }
}

// A registration path's identity as lstat sees it, without opening it. A rename over it, which is how a service
// publishes its registration, always changes it. A same-size rewrite in place may not (on NTFS the times can stay the
// same); no service writes a registration that way.
async function observed(file: string) {
  try {
    const seen = await lstat(file, { bigint: true })
    const key = [seen.dev, seen.ino, seen.size, seen.mtimeNs, seen.ctimeNs, seen.birthtimeNs].join(":")
    return { type: "present", key } as const
  } catch (error) {
    if (code(error) === "ENOENT") return { type: "absent" } as const
    return { type: "unobserved", code: code(error) ?? "error" } as const
  }
}

// All names are direct children of the exact canonical state root. Every channel's registration found there counts,
// not only the named channel's, so a wrong channel operand cannot hide a live service of the home's actual channel.
// A present one passes only when Core's reader proves the process it records is gone, as a crashed service leaves it.
// This module never opens registration content; the reader does, and returns nothing from it but that answer. That
// answer is about the file the reader read, so the same file must still be at the path when it returns: a service
// that published its own registration there meanwhile may have displaced, and outlived, the one judged. "dead" says
// only that the recorded process is gone, not that no other service is running or starting: the escape's stopped-home
// attestation, and the helper's home lease and rechecks, cover that.
export async function requireNoRegistration(state: string, names: RecoveryTarget["registrations"]) {
  const registration = /^service(?:-[A-Za-z0-9._-]+)?\.json$/
  if (!names.length || names.some((name) => !registration.test(name)))
    throw new Error("Cannot establish the target channel's registration paths")
  const found = await readdir(state).catch(() => {
    throw new OperatorError(`The target state folder ${JSON.stringify(state)} could not be listed for registrations.`)
  })
  // Windows names resolve without regard to case, so `SERVICE-local.JSON` is the actual `service-local.json`.
  const listed = new RegExp(registration.source, process.platform === "win32" ? "i" : "")
  for (const name of new Set([...names, ...found.filter((entry) => listed.test(entry))])) {
    const file = path.join(state, name)
    const before = await observed(file)
    if (before.type === "absent") continue
    const unobserved = (observation: string, consequence: string) =>
      new OperatorError(
        `The target's service registration path ${JSON.stringify(file)} ${observation}, so ${consequence} and this home is not proved stopped. Check that path and its service by hand, then retry; this helper stops nothing and removes no registration.`,
      )
    if (before.type === "unobserved")
      throw unobserved(
        `could not be observed (${before.code})`,
        "neither its absence nor a gone process could be established",
      )
    // The reader never rejects: anything it cannot judge is "unknown", which refuses.
    const dead = (await registrationLiveness(file)) === "dead"
    const after = dead ? await observed(file) : undefined
    // Judged gone, then no longer there or no longer observable: the verdict cannot be matched to the file at the path.
    const unmatched = "the gone-process verdict cannot be matched to the file at that path"
    if (after?.type === "absent")
      throw unobserved("changed while it was judged: the registration judged was gone afterwards", unmatched)
    if (after?.type === "unobserved")
      throw unobserved(`could not be observed again after it was judged (${after.code})`, unmatched)
    if (!dead || after?.type !== "present" || after.key !== before.key)
      throw new OperatorError(
        `The target's service registration ${JSON.stringify(file)} is present, and the process it records is not proved gone, so this home is not proved stopped. If its service is running, stop it through its own lifecycle procedure, then retry; this helper stops nothing and removes no registration. A registration it cannot judge (not a regular file, unreadable, not in a registration's shape, naming a process this account may not query, or replaced while it was judged) refuses the same way: check that file and its service by hand.`,
      )
  }
}

function hash(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex")
}

async function referenceBytes(file: string) {
  try {
    const bytes = await readBytes(file)
    if (bytes) return { bytes, value: decode(bytes) }
  } catch {
    // Never echo a file's contents or a parser error containing them.
  }
  throw new OperatorError("The exact public startup metadata could not be verified")
}

export async function helperReference(target: StartupTarget) {
  const raw = await readBytes(path.join(target.state, lookupName))
  if (raw === null) return null
  const value = decode(raw)
  if (!("kind" in value)) return { reference: value, bytes: raw, disabled: false }
  if (!samePath(value.homeRoot, target.home) || value.channel !== target.channel)
    throw new Error("Wrong disabled target")
  const original = await referenceBytes(path.join(target.state, value.reference.basename))
  if ("kind" in original.value || hash(original.bytes) !== value.reference.sha256)
    throw new Error("The preserved public reference does not match the marker")
  return { reference: original.value, bytes: raw, disabled: true }
}

async function place(lookup: string, bytes: Buffer) {
  const stage = `${lookup}.stage-${randomUUID()}`
  const fd = await open(stage, "wx", 0o600)
  try {
    try {
      await fd.writeFile(bytes)
      await fd.sync()
    } finally {
      await fd.close()
    }
    // Publish the complete name, without replacing any concurrent reference.
    await link(stage, lookup).catch((error) => {
      if (code(error) === "EEXIST")
        throw new OperatorError("Another reference was placed concurrently; no new reference was placed.")
      // Any other failure of the placing call itself leaves what the lookup now names unproved.
      throw new PlacementUnverified("Placing the new reference failed without proof of its outcome. Inspect this home.")
    })
  } finally {
    await unlink(stage).catch(() => undefined)
  }
}

/** Called under the stopped helper's home lease, after complete registry publication. */
export async function publishReference(state: string, reference: Reference, expected: Buffer | undefined) {
  const lookup = path.join(state, lookupName)
  const before = await readBytes(lookup)
  if (expected === undefined ? before !== null : !before?.equals(expected))
    throw new OperatorError(
      "Startup metadata changed after the registry write; no new reference was placed. Inspect this home.",
    )
  const bytes = Buffer.from(JSON.stringify(reference) + "\n")
  if (expected === undefined) {
    await place(lookup, bytes)
  } else {
    const { quarantine, basename } = await capture(lookup, state)
    try {
      if (!(await readBytes(quarantine))?.equals(expected))
        throw new OperatorError("The old reference changed before capture")
      await place(lookup, bytes)
    } catch (error) {
      return refuseAfterCapture(error, lookup, quarantine, basename)
    }
  }
  const visible = await readBytes(lookup).catch(() => null)
  if (!visible?.equals(bytes))
    throw new PlacementUnverified("The new reference was placed but could not be verified. Inspect this home.")
}

async function capture(lookup: string, state: string) {
  const basename = `interlink-peer.quarantine-${randomUUID()}.json`
  const quarantine = path.join(state, basename)
  if (await exists(quarantine)) throw new OperatorError("The quarantine name is already in use")
  try {
    await rename(lookup, quarantine)
  } catch {
    throw new OperatorError("Could not capture the startup file; the helper did not place any new metadata")
  }
  return { quarantine, basename }
}

async function refuseAfterCapture(
  error: unknown,
  lookup: string,
  quarantine: string,
  basename: string,
): Promise<never> {
  const restoration = await link(quarantine, lookup).then(
    () => "The captured file was restored to the lookup path.",
    (failure) =>
      code(failure) === "EEXIST"
        ? "The lookup was filled concurrently and left unchanged."
        : "The lookup could not be restored; its current state is unknown.",
  )
  const reason =
    error instanceof OperatorError ? error.message.replace(/\.$/, "") : "Could not complete startup recovery"
  const Failure = error instanceof PlacementUnverified ? PlacementUnverified : OperatorError
  throw new Failure(`${reason}. ${restoration} The capture is retained as ${basename}.`)
}

type Enabled = { readonly type: "enabled"; readonly capturedMarker: string; readonly observation: string }

export function recover(action: "disable-startup", target: RecoveryTarget, attestedStopped: boolean): Promise<Marker>
export function recover(action: "enable-startup", target: RecoveryTarget, attestedStopped: boolean): Promise<Enabled>
export function recover(
  action: "disable-startup" | "enable-startup",
  target: RecoveryTarget,
  attestedStopped: boolean,
): Promise<Marker | Enabled>
export async function recover(
  action: "disable-startup" | "enable-startup",
  target: RecoveryTarget,
  attestedStopped: boolean,
) {
  if (!attestedStopped) throw new OperatorError("Confirm that the exact home is stopped and no restart is in progress")
  if (![target.home, target.state, target.vault].every(localPath) || !validChannel(target.channel))
    throw new OperatorError("Invalid explicit startup-recovery target")
  const home = await realpath(target.home)
  const state = await realpath(target.state)
  if (!beneath(home, state)) throw new OperatorError("The state folder does not belong to the commissioned home")
  await requireNoRegistration(state, target.registrations)

  const lookup = path.join(state, lookupName)
  // The recorded vault by its real path now, as the helper and the start compare it: a case-only rename of a parent
  // keeps the same folder; a folder moved away no longer resolves and is compared as recorded. Any other failure to
  // read that path proves nothing about which folder it names, so it refuses, naming it.
  const recorded = (vault: string) =>
    realpath(vault).catch((error) => {
      if (code(error) === "ENOENT") return vault
      throw new OperatorError(`The recorded vault ${JSON.stringify(vault)} could not be read to compare with --vault`)
    })
  const matches = async (ref: Reference) =>
    samePath(ref.homeRoot, home) && samePath(await recorded(ref.vault), target.vault)
  const before = await referenceBytes(lookup)
  let restore: Buffer | undefined
  if ("kind" in before.value) {
    const marker = before.value
    if (!samePath(marker.homeRoot, home) || marker.channel !== target.channel)
      throw new OperatorError("Wrong disabled target")
    const preserved = await referenceBytes(path.join(state, marker.reference.basename))
    if (
      "kind" in preserved.value ||
      !(await matches(preserved.value)) ||
      hash(preserved.bytes) !== marker.reference.sha256
    )
      throw new OperatorError("The preserved public reference does not match the marker and commissioned target")
    if (action === "disable-startup") return marker
    restore = preserved.bytes
  } else if (!(await matches(before.value)) || action !== "disable-startup") {
    throw new OperatorError("No matching disabled marker or enrollment reference for this action")
  }

  await requireNoRegistration(state, target.registrations)
  const { quarantine, basename } = await capture(lookup, state)

  let marker: Marker | undefined
  let next: Buffer
  try {
    const captured = await referenceBytes(quarantine)
    if (restore !== undefined) {
      if (!captured.bytes.equals(before.bytes)) throw new OperatorError("The disabled marker changed before capture")
      next = restore
    } else {
      if ("kind" in captured.value || !(await matches(captured.value)))
        throw new OperatorError("The captured reference has another target")
      marker = {
        format: 1,
        kind: "disabled-startup",
        homeRoot: home,
        channel: target.channel,
        disabledAt: Date.now(),
        reference: { basename, sha256: hash(captured.bytes) },
      }
      next = Buffer.from(JSON.stringify(marker) + "\n")
    }
    await place(lookup, next)
  } catch (error) {
    // Best-effort restore of the captured name only if still vacant. Never delete evidence or displace a winner.
    return refuseAfterCapture(error, lookup, quarantine, basename)
  }
  const visible = await readBytes(lookup).catch(() => null)
  if (!visible?.equals(next))
    throw new OperatorError(`The lookup changed or its result is unknown; capture retained as ${basename}`)
  return (
    marker ?? {
      type: "enabled",
      capturedMarker: basename,
      observation: "The original public bytes were restored; no startup fault or identity was repaired.",
    }
  )
}
