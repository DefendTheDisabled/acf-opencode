import { readFile, rm } from "node:fs/promises"
import type { DiscoverOptions, Endpoint, Info, EnsureOptions, StopOptions } from "../service.js"
import { contenderPool, spawnServiceContender } from "../service-contender.js"
import { defaultEnsureTiming, ensureTiming, type EnsureTiming } from "../service-timing.js"
import { matchesVersion } from "../service-version.js"
import { PtyHandoff } from "../pty-handoff.js"
import { listeners, running } from "../service-owner.js"
import {
  busyError,
  decide,
  fallback,
  foreignPortError,
  headers,
  isUninterruptibleDiskSleep,
  lingering,
  probeResult,
  same,
  serviceAddress,
  unconfirmed,
  unreadableError,
  unresponsiveOwner,
  unverifiedError,
  type LocalService,
} from "../service-probe.js"

export * from "../service.js"
export { fallback, headers }

// Find, start, and stop the local opencode background service.
//
// The registration file is the complete discovery contract. This module is
// intentionally implemented with Node APIs so Promise clients do not need
// Effect or @effect/platform-node at runtime.

/** Discover a healthy, compatible local service without starting one. */
export async function discover(options: DiscoverOptions = {}) {
  const found = (await registered(options.file)).service
  if (found?.state !== "ready") return undefined
  if (!found.compatible) return undefined
  if (!matchesVersion(found.version, options)) return undefined
  return found.endpoint
}

/** Ensure a healthy, compatible local service is running. */
export async function ensure(options: EnsureOptions = {}): Promise<Endpoint> {
  const timing = ensureTiming(options)
  const deadline = Date.now() + timing.promiseTimeout
  const pool = contenderPool(timing)
  const unresponsive = unresponsiveOwner(timing.unresponsiveTimeout)
  let announced = false

  const announce = (reason: "missing" | "version-mismatch", previousVersion?: string) => {
    if (announced) return
    announced = true
    options.onStart?.(reason, previousVersion)
  }
  const spawnContender = async () => {
    const [command, ...args] = options.command ?? ["opencode", "serve", "--service"]
    if (command === undefined) throw new Error("Missing service command")
    try {
      return spawnServiceContender(
        command,
        args,
        await PtyHandoff.environment(options.file ?? fallback(), options.env),
        options.output,
      )
    } catch (cause) {
      throw new Error("Failed to start server", { cause })
    }
  }

  try {
    let unanswered = false
    // ACF: a confirmed service answered 503, which it does both while it starts and while it stops.
    let unready = false
    let unreadable = false
    let busy: Info | undefined
    let unverified: { readonly info: Info; readonly detail: string } | undefined
    while (true) {
      // An owner still within its unresponsive budget holds the deadline open, so a long budget is not cut short.
      // ACF: an owner that holds the address explains the wait better than a competitor that could not bind it.
      if (Date.now() >= deadline && !unresponsive.waiting())
        throw busy !== undefined
          ? busyError(busy, timing)
          : unverified !== undefined
            ? unverifiedError(unverified.info, unverified.detail)
            : unreadable
              ? unreadableError(options.file ?? fallback())
              : (pool.failure() ??
                new Error(
                  unanswered
                    ? "Timed out waiting for the background service to respond"
                    : unready
                      ? "Timed out waiting for the background service to become ready"
                      : "Timed out waiting for the background service to start",
                ))
      const probedAt = Date.now()
      const registration = await registered(options.file, timing.requestTimeout)
      const info = registration.info
      unreadable = registration.unreadable
      unready = registration.service?.state === "waiting"
      // A server this call started can block its event loop while it boots, opening a large database on a slow disk.
      // The startup deadline bounds it rather than the unresponsive budget, so that boot is never killed and repeated.
      const owner = registration.timedOut && info !== undefined && !pool.spawned(info.pid) ? info : undefined
      unanswered = owner !== undefined
      const diskSleep = owner !== undefined && (await isUninterruptibleDiskSleep(owner.pid))
      const expired = unresponsive.observe(owner, probedAt, Date.now(), diskSleep)
      // ACF: silence does not identify a hung service. A timed-out probe can be a long synchronous step, a slow boot or
      // a cold disk, and every window and agent shares the service, so a client that only noticed the silence never
      // signals it, clears its terminal handoff or starts a competitor. Once the budget passes this call reports the
      // service busy and names the deliberate, identity-checked restart instead.
      if (expired !== undefined && busy === undefined)
        console.warn(`Background service (PID ${expired.pid}) is not answering; leaving it running`)
      busy = expired

      if (registration.service !== undefined) {
        unverified = undefined
        pool.serviceAnswered()
        const service = registration.service
        const decision = decide(service, options)
        if (decision._tag === "fail") throw decision.error
        if (decision._tag === "reuse") {
          await PtyHandoff.complete(options.file ?? fallback(), service.info)
          return service.endpoint
        }
        if (decision._tag === "replace") {
          announce("version-mismatch", service.version)
          if (service.state !== "ready")
            console.warn("Background service is not ready; replacement cannot preserve persistent terminals")
          // ACF: the generation that was probed is the one replaced, and only while it still warrants replacement; if
          // the registration or its answer changed meanwhile, look again.
          const still = (next: LocalService) => {
            const again = decide(next, options)
            return again._tag === "replace" && again.pty === decision.pty
          }
          if (await terminate(service.info, options, timing, { pty: decision.pty, automatic: true, still }))
            pool.evict(service.info.pid)
        }
      } else if (registration.unreadable) {
        // ACF: a registration that exists but cannot be read is not absence; wait for it to become readable.
        unverified = undefined
        pool.reap()
      } else if (info === undefined || registration.refused) {
        // Nothing is registered, or nothing listens at the registered address: the address is free for a new service.
        unverified = undefined
        const failed = pool.reap()
        if (failed !== undefined) throw failed
        if (pool.shouldRecruit(info !== undefined)) {
          announce("missing")
          pool.add(await spawnContender())
        }
      } else {
        // ACF: a process holds the registered address. It timed out, or it answered without confirming it is the
        // registered service. Neither frees the address, so a contender could not bind it and would only add load; and
        // an attempt that already failed to bind does not describe this owner. Wait instead.
        pool.reap()
        unverified = registration.detail === undefined ? undefined : { info, detail: registration.detail }
      }
      await delay(timing.pollInterval)
    }
  } finally {
    pool.releaseAll()
  }
}

/** Stop the registered local service. */
export async function stop(options: StopOptions = {}) {
  const info = await record(options.file)
  if (info === "unreadable") throw unreadableError(options.file ?? fallback())
  if (info === undefined)
    return PtyHandoff.clear(options.file ?? fallback()).catch((cause: unknown) =>
      console.warn("Failed to prepare persistent terminals for replacement", cause),
    )
  await terminate(info, options, ensureTiming(options), { pty: options.pty ?? "clear", automatic: false })
}

// ACF: only a missing file is absence. A file that exists but cannot be read, or is not a registration, is
// "unreadable": its owner may still run, so callers that would start or stop a service do neither (the owner's own
// check shuts it down if its registration stays unreadable; the file stays for the operator). Lookups that only
// compare a registration use `read`.
async function record(file?: string): Promise<Info | "unreadable" | undefined> {
  const text = await readFile(file ?? fallback(), "utf8").catch((error: unknown) =>
    error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")
      ? undefined
      : null,
  )
  if (text === undefined) return undefined
  if (text === null) return "unreadable"
  return registration(text) ?? "unreadable"
}

async function read(file?: string) {
  const found = await record(file)
  return found === "unreadable" ? undefined : found
}

// The same shape the Effect client's schema accepts.
function registration(text: string) {
  const value: unknown = (() => {
    try {
      return JSON.parse(text)
    } catch {
      return undefined
    }
  })()
  if (typeof value !== "object" || value === null) return undefined
  const fields = value as Record<string, unknown>
  if (typeof fields.url !== "string" || !Number.isInteger(fields.pid) || (fields.pid as number) <= 0) return undefined
  // ACF: a registration whose address is not a service address (http: or https:) is not a registration either;
  // probing it would throw.
  if (!serviceAddress(fields.url)) return undefined
  if ([fields.id, fields.version, fields.password].some((field) => field !== undefined && typeof field !== "string"))
    return undefined
  return value as Info
}

async function registered(file?: string, timeout?: number) {
  const found = await record(file)
  if (found === undefined || found === "unreadable")
    return {
      info: undefined,
      service: undefined,
      timedOut: false,
      refused: false,
      detail: undefined,
      unreadable: found === "unreadable",
    }
  return { info: found, unreadable: false, ...(await probeResult(found, timeout)) }
}

function signal(pid: number, name: NodeJS.Signals) {
  try {
    process.kill(pid, name)
  } catch {}
}

async function waitUntilStopped(pid: number, timing: EnsureTiming) {
  for (let attempt = 0; attempt <= timing.stopPollAttempts; attempt++) {
    if (!running(pid)) return true
    if (attempt < timing.stopPollAttempts) await delay(timing.stopPollInterval)
  }
  return false
}

/**
 * Stop the service `info` names, if the registration still names it. Returns whether it was stopped.
 *
 * ACF: nothing is changed, terminals included, until the operating system shows the registered PID listening on the
 * registered address. Nothing listening means the registration is stale: it stays for the next service to replace,
 * since deleting a registration a new service has just written would make that service shut down. A port owned
 * only by other PIDs, or an owner the lookup cannot confirm, is refused, naming what to do. An automatic replacement
 * must still be warranted by the owner's answer after the terminal step (`still`), and after that last wait the
 * registration must still be the one checked; otherwise nothing is signalled. A process that outlives SIGTERM is force-stopped only
 * while it still listens there.
 */
async function terminate(
  info: Info,
  options: { readonly file?: string },
  timing: EnsureTiming,
  how: {
    readonly pty: "handoff" | "clear"
    readonly automatic: boolean
    readonly still?: (service: LocalService) => boolean
  },
) {
  const file = options.file ?? fallback()
  const current = await read(options.file)
  if (current === undefined || !same(current, info)) return false
  const owners = await listeners(info.url)
  if (owners !== null && owners.length === 0) return false
  if (owners !== null && !owners.includes(info.pid)) throw foreignPortError(info, owners)
  if (owners === null) throw unconfirmed(info, how.automatic)
  // Terminal handoff is best-effort; it must never keep the old service running.
  await (
    how.pty === "handoff" ? PtyHandoff.prepare(file, info, defaultEnsureTiming.requestTimeout) : PtyHandoff.clear(file)
  ).catch((cause: unknown) => console.warn("Failed to prepare persistent terminals for replacement", cause))
  if (how.still !== undefined) {
    const answer = (await probeResult(info, timing.requestTimeout)).service
    if (answer === undefined || !how.still(answer)) return false
  }
  // After every wait above, as near the signal as this can be, the registration must still be the one checked.
  const latest = await read(options.file)
  if (latest === undefined || !same(latest, info)) return false
  signal(info.pid, "SIGTERM")
  // The registration can disappear or change hands before this process exits. Only the PID we
  // signalled can tell us whether it has stopped, so escalate based on that process.
  if (!(await waitUntilStopped(info.pid, timing))) {
    const holders = await listeners(info.url)
    if (holders === null || !holders.includes(info.pid)) throw lingering(info)
    signal(info.pid, "SIGKILL")
    if (!(await waitUntilStopped(info.pid, timing))) throw new Error(`Server process ${info.pid} is still running`)
  }
  // On Windows a signal ends the process without letting it remove its own registration.
  await forget(info, options)
  return true
}

/** Remove the registration, unless another service has registered since. */
async function forget(info: Info, options: { readonly file?: string }) {
  const latest = await read(options.file)
  if (latest === undefined || !same(latest, info)) return
  await rm(options.file ?? fallback(), { force: true })
}

function delay(milliseconds: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, milliseconds))
}

/** Promise-based local service lifecycle operations. */
export const Service = { discover, ensure, stop, headers }
