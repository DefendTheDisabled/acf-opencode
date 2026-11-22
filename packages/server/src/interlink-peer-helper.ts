// ACF: CP-ocp-114. Only this stopped-home entry imports the issuer's dependency graph.
import {
  enroll,
  inspect,
  renew,
  repair,
  retire,
  safeFailure,
  unreferenced,
} from "@opencode/core/acf/interlink/network/local"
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

type Prior = Awaited<ReturnType<typeof startup.helperReference>>

export async function run(action: Action, target: Target, originalGrant?: string) {
  const paths = { home: target.home, data: target.data, state: target.state }
  const registerCheck = () => startup.requireNoRegistration(target.state, target.registrations)
  // A reference for this home that names another vault: here only inspect, and retirement of the grant it leaves
  // unreferenced, may act. Nothing may take an alternate lease to create or extend identity.
  const elsewhere = (prior: Prior) =>
    prior !== null &&
    startup.samePath(target.home, prior.reference.homeRoot) &&
    !startup.samePath(target.vault, prior.reference.vault)
  const checkExistingVault = (prior: Prior) => {
    if (action !== "retire" && elsewhere(prior))
      throw new startup.OperatorError(
        "The exact home's existing reference names a different vault; no alternate lease or identity was accepted",
      )
  }
  let store: Store.Vault | undefined
  try {
    const vault = await commissionedVault(target)
    if (action === "inspect") return await inspectTarget(target, paths, vault)
    // Read-only preflight: a live target or a contradicting saved database is refused before any vault or lease exists.
    await registerCheck()
    await requireDatabase(target)
    checkExistingVault(await startup.helperReference(target))
    // A new vault's empty lock namespace must exist before we can acquire its first lease. No registry or key IO here.
    store = await Store.open(vault, {
      create: action === "enroll",
      leaseOnly: action === "enroll",
      repair: action === "repair-permissions",
      // New or extended authority needs a vault no other account can rename or replace; retirement is never blocked.
      ancestors: action === "enroll" || action === "renew",
    })
    const lease = store.lease(
      target.home,
      {
        kind: "helper",
        pid: process.pid,
        executable: process.execPath,
        birth: new Date(Date.now() - process.uptime() * 1000).toISOString(),
      },
      action === "repair-permissions",
      false,
    )
    if ("type" in lease) throw new startup.OperatorError("The exact home lease is busy; no mutation was attempted")
    // Held now: recheck the stopped state and saved intent before writing even the holder diagnostic.
    await registerCheck()
    await requireDatabase(target)
    const prior = await startup.helperReference(target)
    checkExistingVault(prior)
    if (action !== "repair-permissions") store.describe(lease)
    if (action === "enroll") {
      if (prior?.disabled)
        throw new startup.OperatorError("Enable the preserved startup reference before enrolling this home")
      store.prepareKeys(lease, true)
      const result = await enroll(store, lease, paths, { homeRoot: target.home, vault: await realpath(target.vault) })
      if (!prior || JSON.stringify(prior.reference) !== JSON.stringify(result.reference)) {
        await registerCheck()
        try {
          await startup.publishReference(target.state, result.reference, prior?.bytes)
        } catch (error) {
          if (result.reused) throw error
          // Concurrent first enrollments into different vaults: the losing grant stays, unreferenced, for retirement.
          const id = result.reference.homeGrantID
          throw new startup.OperatorError(
            `${error instanceof startup.OperatorError ? error.message : safeFailure(error)} The fresh grant ${id} in vault ${JSON.stringify(result.reference.vault)} was never referenced; retire it with retire --grant ${id} naming that vault.`,
          )
        }
      }
      return { type: "enrolled" as const, ...result }
    }
    if (action === "retire") {
      if (originalGrant === undefined) throw new startup.OperatorError("Retirement requires the original home-grant ID")
      // With no reference here, the grant is proved from this vault's own profile against the actual folders.
      const referenced = prior !== null && !elsewhere(prior) ? prior.reference : undefined
      if (referenced) requireLocator(target, referenced)
      return retire(store, lease, paths, referenced?.profileID, originalGrant)
    }
    if (!prior) throw new startup.OperatorError("The exact home has no verifiable enrollment reference")
    requireLocator(target, prior.reference)
    if (action === "repair-permissions") return repair(store, lease, paths, prior.reference)
    return await renew(store, lease, paths, prior.reference)
  } catch (error) {
    if (error instanceof startup.OperatorError) throw error
    // Errors in the maintained crypto/validation stack can quote hostile or secret input. Neither is a receipt.
    throw new startup.OperatorError(safeFailure(error))
  } finally {
    try {
      store?.close()
    } catch {
      // The result, or the error already thrown, states every change; a release failure must not replace it.
    }
  }
}

async function commissionedVault(target: Target) {
  const vault = path.join(await realpath(path.dirname(target.vault)), path.basename(target.vault))
  if (
    startup.samePath(vault, target.home) ||
    startup.beneath(target.home, vault) ||
    startup.beneath(vault, target.home)
  )
    throw new startup.OperatorError("The vault must be outside the commissioned home and its copy roots")
  return vault
}

const databaseObservation =
  "This database path is the one declared here; native startup may resolve another from its saved configuration or launch environment. The peer link does not bind the database."

/** Read-only: the reference, custody and the vault's evidence for these folders are separate observations. */
async function inspectTarget(target: Target, paths: { home: string; data: string; state: string }, vault: string) {
  await requireDatabase(target)
  const prior = await startup.helperReference(target)
  if (prior && !startup.samePath(target.home, prior.reference.homeRoot))
    throw new startup.OperatorError("The reference does not name this commissioned home and vault")
  const named = prior !== null && startup.samePath(target.vault, prior.reference.vault) ? prior.reference : undefined
  const unavailable = (error: unknown) => ({ type: "unavailable" as const, observation: safeFailure(error) })
  const base = {
    type: "inspected" as const,
    target: {
      homeRoot: target.home,
      dataRoot: target.data,
      stateRoot: target.state,
      configRoot: target.config,
      database: target.database,
      vault,
      channel: target.channel,
    },
    databaseObservation,
    lookup: path.join(target.state, startup.lookupName),
    reference: !prior ? "absent" : !named ? "names-another-vault" : prior.disabled ? "disabled-startup" : "present",
    custody: await Store.custody(vault).catch(unavailable),
  }
  if (
    !(await lstat(vault).then(
      () => true,
      () => false,
    ))
  )
    return {
      ...base,
      authority: { type: "absent" as const, observation: "No private store exists at this vault path." },
    }
  let store: Store.Vault
  try {
    store = await Store.open(vault)
  } catch (error) {
    return { ...base, authority: unavailable(error) }
  }
  try {
    if (named) return { ...base, ...inspect(store, paths, named) }
    const found = unreferenced(store, paths)
    if (found.type === "none") return { ...base, unreferenced: found }
    const id = found.homeGrantID
    return {
      ...base,
      unreferenced: {
        ...found,
        observation: prior
          ? `This vault holds a current grant for these exact folders that the home's reference does not name. Nothing references it; retire it with retire --grant ${id} naming this vault.`
          : `A current grant for these exact folders has no reference (an uncertain or lost first enrollment). Enroll again naming this vault to reuse it, or retire it with retire --grant ${id} naming this vault.`,
      },
    }
  } catch (error) {
    return { ...base, authority: unavailable(error) }
  } finally {
    store.close()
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
        // The opened file must be the regular file inspected above, not a replacement or a link swapped in since.
        const opened = await fd.stat()
        if (!opened.isFile() || opened.ino !== named.ino || opened.dev !== named.dev || opened.size !== named.size)
          throw new Error("Target config changed")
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
