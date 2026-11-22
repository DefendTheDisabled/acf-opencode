// ACF: CP-ocp-114. Only this stopped-home entry imports the issuer's dependency graph.
import { enroll, inspect, renew, repair, retire, safeFailure } from "@opencode/core/acf/interlink/network/local"
import { InterlinkNetworkStore as Store } from "@opencode/core/acf/interlink/network/store"
import { lstat, open, realpath } from "node:fs/promises"
import path from "node:path"
import { InterlinkPeerStartup as startup } from "./interlink-peer-startup"

export type Action = "enroll" | "retire" | "renew" | "inspect" | "repair-permissions"
export type Target = startup.RecoveryTarget & {
  data: string
  config: string
  database: string
  configFiles: readonly [string, ...string[]]
}

export async function run(action: Action, target: Target, originalGrant?: string) {
  const paths = { home: target.home, data: target.data, state: target.state }
  const registerCheck = () => startup.requireNoRegistration(target.state, target.registrations)
  const checkExistingVault = (prior: Awaited<ReturnType<typeof startup.helperReference>>) => {
    if (
      prior &&
      startup.samePath(target.home, prior.reference.homeRoot) &&
      !startup.samePath(target.vault, prior.reference.vault)
    )
      throw new startup.OperatorError(
        "The exact home's existing reference names a different vault; no alternate lease or identity was accepted",
      )
  }
  const prepare = async (create: boolean) => {
    // A new vault's empty lock namespace must exist before we can acquire its first lease. No registry or key IO here.
    const canonicalVault = path.join(await realpath(path.dirname(target.vault)), path.basename(target.vault))
    if (
      startup.samePath(canonicalVault, target.home) ||
      startup.beneath(target.home, canonicalVault) ||
      startup.beneath(canonicalVault, target.home)
    )
      throw new startup.OperatorError("The vault must be outside the commissioned home and its copy roots")
    return Store.open(canonicalVault, {
      create,
      leaseOnly: action === "enroll",
      repair: action === "repair-permissions",
      // New or extended authority needs a vault no other account can rename or replace; retirement is never blocked.
      ancestors: action === "enroll" || action === "renew",
    })
  }

  if (action !== "inspect") await registerCheck()
  let store: Store.Vault | undefined
  try {
    if (action === "inspect") {
      await requireDatabase(target)
      const prior = await startup.helperReference(target)
      if (!prior) return { type: "inspected", reference: "absent", lookup: path.join(target.state, startup.lookupName) }
      requireLocator(target, prior.reference)
      store = await prepare(false)
      return {
        ...inspect(store, paths, prior.reference),
        reference: prior.disabled ? "disabled-startup" : "present",
        lookup: path.join(target.state, startup.lookupName),
      }
    }
    checkExistingVault(await startup.helperReference(target))
    store = await prepare(action === "enroll")
    const lease = store.lease(
      target.home,
      {
        kind: "helper",
        pid: process.pid,
        executable: process.execPath,
        birth: new Date(Date.now() - process.uptime() * 1000).toISOString(),
      },
      action === "repair-permissions",
    )
    if ("type" in lease) throw new startup.OperatorError("The exact home lease is busy; no mutation was attempted")
    await registerCheck()
    await requireDatabase(target)
    const prior = await startup.helperReference(target)
    checkExistingVault(prior)
    if (action === "enroll") {
      if (prior?.disabled)
        throw new startup.OperatorError("Enable the preserved startup reference before enrolling this home")
      store.prepareKeys(lease, true)
      const result = await enroll(store, lease, paths, { homeRoot: target.home, vault: await realpath(target.vault) })
      if (!prior || JSON.stringify(prior.reference) !== JSON.stringify(result.reference)) {
        await registerCheck()
        await startup.publishReference(target.state, result.reference, prior?.bytes)
      }
      return { type: "enrolled" as const, ...result }
    }
    if (!prior) throw new startup.OperatorError("The exact home has no verifiable enrollment reference")
    const ref = prior.reference
    requireLocator(target, ref)
    if (action === "retire") {
      if (originalGrant === undefined) throw new startup.OperatorError("Retirement requires the original home-grant ID")
      return retire(store, lease, paths, ref, originalGrant)
    }
    if (action === "repair-permissions") return repair(store, lease, paths, ref)
    return await renew(store, lease, paths, ref)
  } catch (error) {
    if (error instanceof startup.OperatorError) throw error
    // Errors in the maintained crypto/validation stack can quote hostile or secret input. Neither is a receipt.
    throw new startup.OperatorError(safeFailure(error))
  } finally {
    store?.close()
  }
}

function requireLocator(target: Target, ref: Store.Reference) {
  if (!startup.samePath(target.home, ref.homeRoot) || !startup.samePath(target.vault, ref.vault))
    throw new startup.OperatorError("The reference does not name this commissioned home and vault")
}

async function requireDatabase(target: Target) {
  // Only the target channel's saved environment can contradict the declared DB path. Never apply it to this process,
  // emit config contents, read a DB, or use the helper's OPENCODE_DB or XDG roots.
  for (const name of target.configFiles) {
    if (!/^service(?:-[A-Za-z0-9._-]+)?\.json$/.test(name)) throw new Error("Invalid target config filename")
    const file = path.join(target.config, name)
    try {
      const named = await lstat(file)
      if (!named.isFile() || named.size > 256 * 1024) throw new Error("Invalid target config")
      const fd = await open(file, "r")
      let value: { env?: { OPENCODE_DB?: unknown } }
      try {
        const bytes = Buffer.alloc(256 * 1024 + 1)
        const read = await fd.read(bytes)
        if (read.bytesRead !== named.size) throw new Error("Target config changed or exceeded its bound")
        value = JSON.parse(bytes.subarray(0, read.bytesRead).toString("utf8"))
      } finally {
        await fd.close()
      }
      if (
        typeof value !== "object" ||
        value === null ||
        Array.isArray(value) ||
        (value.env !== undefined && (typeof value.env !== "object" || value.env === null || Array.isArray(value.env)))
      )
        throw new Error("Invalid target config")
      if (value.env?.OPENCODE_DB !== undefined) {
        if (typeof value.env.OPENCODE_DB !== "string" || value.env.OPENCODE_DB === ":memory:")
          throw new Error("Invalid target DB")
        const declared = path.resolve(target.data, value.env.OPENCODE_DB)
        const canonical = path.join(await realpath(path.dirname(declared)), path.basename(declared))
        if (!startup.samePath(target.database, canonical)) throw new Error("Target DB mismatch")
      }
      return
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code === "ENOENT" &&
        !(await lstat(file).then(
          () => true,
          (cause: NodeJS.ErrnoException) => cause.code !== "ENOENT",
        ))
      )
        continue
      throw new startup.OperatorError("The target's saved configuration does not establish the declared database path")
    }
  }
}
