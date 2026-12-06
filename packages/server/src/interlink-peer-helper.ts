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
import { lstat, mkdir, open, realpath, stat } from "node:fs/promises"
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

const cleanupNote = "The private store did not close cleanly; its locks are released when this helper exits."

export async function run(action: Action, target: Target, originalGrant?: string) {
  const opened: { store?: Store.Vault } = {}
  let result: Awaited<ReturnType<typeof act>> | undefined
  let failure: startup.OperatorError | undefined
  try {
    result = await act(action, target, opened, originalGrant)
  } catch (error) {
    // Errors in the maintained crypto/validation stack can quote hostile or secret input. Neither is a receipt.
    failure = error instanceof startup.OperatorError ? error : new startup.OperatorError(safeFailure(error))
  }
  try {
    opened.store?.close()
  } catch {
    // The result or the error already states every persisted change; the cleanup fault is reported beside it.
    if (failure) throw new startup.OperatorError(`${failure.message} ${cleanupNote}`)
    return { ...result!, cleanup: cleanupNote }
  }
  if (failure) throw failure
  return result!
}

async function act(action: Action, target: Target, opened: { store?: Store.Vault }, originalGrant?: string) {
  const paths = { home: target.home, data: target.data, state: target.state }
  const registerCheck = () => startup.requireNoRegistration(target.state, target.registrations)
  if (action === "inspect")
    return await inspectTarget(
      target,
      paths,
      await commissionedVault(target).then(
        (located) => located.vault,
        (error) => {
          if (error instanceof startup.OperatorError) throw error
          return undefined // Unresolvable: reported beside the other observations.
        },
      ),
    )
  const commissioned = await commissionedVault(target, action === "repair-permissions", action === "enroll")
  const { existed, tail } = commissioned
  // A tail made below carries its folders' real spelling into the vault's locator.
  let vault = commissioned.vault
  const changed = "The vault folder changed after it was selected; no grant or lease was written"
  // The object approved now is the one the store must open: the vault itself, or the parent a new vault goes in. A
  // fresh account's conventional parents are made, and that parent approved, only after the read-only checks below.
  const approve = async () => {
    const approved = await Store.identify(vault, { repair: action === "repair-permissions" })
    if (approved.existed !== existed) throw new startup.OperatorError(changed)
    return approved
  }
  let approved = tail ? undefined : await approve()
  // Before the store opens, a locator is compared by real path; afterwards, with the store actually opened.
  let opening: Store.Vault | undefined
  const isThisVault = async (other: string) => (opening ? opening.locates(other) : await sameVault(vault, other))
  // A reference for this home that names another vault, or one not proved to be this one: here only inspect, and
  // retirement of the grant it leaves unreferenced, may act. Nothing may take an alternate lease to create or extend identity.
  const elsewhere = async (prior: Prior) =>
    prior !== null &&
    startup.samePath(target.home, prior.reference.homeRoot) &&
    (await isThisVault(prior.reference.vault)) !== true
  const checkExistingVault = async (prior: Prior) => {
    if (action !== "retire" && (await elsewhere(prior)))
      throw new startup.OperatorError(
        "The exact home's existing reference names a different vault, or one not proved to be this one; no alternate lease or identity was accepted",
      )
  }
  const requireLocator = async (ref: Store.Reference) => {
    if (!startup.samePath(target.home, ref.homeRoot) || (await isThisVault(ref.vault)) !== true)
      throw new startup.OperatorError("The reference does not name this commissioned home and vault")
  }
  // Retirement opens no database: a saved database setting that contradicts the declared path is reported beside its
  // result, never a precondition. Actions that create, extend or repair authority still refuse it.
  const databaseCheck = () => (action === "retire" ? Promise.resolve() : requireDatabase(target))
  // Read-only preflight: a live target or a contradicting saved database is refused before any vault or lease exists.
  await registerCheck()
  await databaseCheck()
  const known = await startup.helperReference(target)
  await checkExistingVault(known)
  // A disabled marker already seen refuses enrollment before anything is made; the check under the lease remains.
  if (action === "enroll" && known?.disabled) throw new startup.OperatorError(enableFirst)
  // A database path an enrolled start would not accept is refused before enrolling or renewing: the start's own check
  // on the declared path, which the saved setting was just proved to name exactly. The start stays the authority.
  const databaseShape = (problem: string | undefined) => {
    if (problem !== undefined)
      throw new startup.OperatorError(
        `${problem}. An enrolled start would turn this home's links off, so nothing was ${action === "enroll" ? "enrolled" : "renewed"}.`,
      )
  }
  const extending = action === "enroll" || action === "renew"
  if (extending) databaseShape(await Store.checkDatabase(target.home, target.database))
  // Linux: N makes its folders 0700 and its files 0600 and verifies them exactly. A creation mask that removes an owner
  // bit the creation path needs defeats that, so enrollment refuses it before making anything, rather than leave
  // unusable folders. Only a path that makes folders (a tail, a new vault, or its missing key or lease folder) needs
  // the owner's search bit as well.
  const mask = windows ? 0 : process.umask()
  if (action === "enroll" && mask !== 0) {
    const present = (folder: string) =>
      lstat(folder).then(
        () => true,
        () => false,
      )
    const makesFolders =
      tail !== undefined ||
      !existed ||
      !(await present(path.join(vault, "keys"))) ||
      !(await present(path.join(vault, "leases")))
    if ((mask & (makesFolders ? 0o700 : 0o600)) !== 0)
      throw new startup.OperatorError(
        `This process's file-creation mask (umask ${mask.toString(8).padStart(4, "0")}) removes owner access that the vault's owner-only ${makesFolders ? "folders and files" : "files"} need, so they cannot be made as they are verified. Run the helper with a mask that keeps the owner's bits, such as 0077, then retry.`,
      )
  }
  // A fresh account's conventional vault parents, only after every read-only refusal above. They stay held until the
  // vault inside them exists and is proved the one opened.
  const made = tail ? await createTail(tail) : undefined
  const store = await (async () => {
    try {
      if (made) {
        vault = path.join(made.folder, path.basename(vault))
        approved = await approve()
      }
      // A new vault's empty lock namespace must exist before we can acquire its first lease. No registry or key IO here.
      const store = (opened.store = await Store.open(vault, {
        create: action === "enroll",
        leaseOnly: action === "enroll",
        repair: action === "repair-permissions",
        // New or extended authority needs a vault no other account can rename or replace; retirement is never blocked.
        ancestors: action === "enroll" || action === "renew",
        // The store re-checks that same object and the location rule on its own resolution before any write, so the
        // published locator, the approved path, names the folder the store opened.
        approved,
        outside: [target.home, target.data, target.state],
      }))
      // The published locator must still be the opened vault's own real path to that very object, never a new alias.
      if (!startup.samePath(await realpath(vault).catch(() => ""), vault) || store.locates(vault) !== true)
        throw new startup.OperatorError(changed)
      return store
    } finally {
      made?.release()
    }
  })()
  opening = store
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
  // Held now: recheck the stopped state, saved intent and database shape before writing even the holder diagnostic.
  await registerCheck()
  await databaseCheck()
  if (extending) databaseShape(store.databaseProblem(target.home, target.database))
  const prior = await startup.helperReference(target)
  await checkExistingVault(prior)
  if (action !== "repair-permissions") store.describe(lease)
  if (action === "enroll") {
    if (prior?.disabled) throw new startup.OperatorError(enableFirst)
    store.prepareKeys(lease, true)
    const result = await enroll(store, lease, paths, { homeRoot: target.home, vault })
    if (!prior || JSON.stringify(prior.reference) !== JSON.stringify(result.reference)) {
      try {
        await registerCheck()
        await startup.publishReference(target.state, result.reference, prior?.bytes)
      } catch (error) {
        if (result.reused) throw error
        throw new startup.OperatorError(unplaced(error, result.reference))
      }
    }
    // A receipt claims only a locator that still reaches the vault holding the committed grant.
    if (store.locates(result.reference.vault) !== true)
      throw new startup.OperatorError(
        `The grant ${result.reference.homeGrantID} is committed in the vault this helper opened, and the startup reference names ${Store.display(result.reference.vault)}, but that path no longer leads to the same vault. Do not retry or retire; restore the vault to that path, then inspect.`,
      )
    // The folders the grant binds and the file the start reads, as resolved: an operator can see a wrong root at once.
    const bound = { dataRoot: target.data, stateRoot: target.state }
    return { type: "enrolled" as const, ...result, bound, lookup: path.join(target.state, startup.lookupName) }
  }
  if (action === "retire") {
    if (originalGrant === undefined) throw new startup.OperatorError("Retirement requires the original home-grant ID")
    // With no reference here, the grant is proved from this vault's own profile against the actual folders.
    const referenced = prior !== null && !(await elsewhere(prior)) ? prior.reference : undefined
    if (referenced) await requireLocator(referenced)
    const ended = await retire(store, lease, paths, referenced?.profileID, originalGrant)
    return { ...ended, savedDatabase: await savedDatabase(target) }
  }
  if (!prior) throw new startup.OperatorError("The exact home has no verifiable enrollment reference")
  await requireLocator(prior.reference)
  if (action === "repair-permissions") return repair(store, lease, paths, prior.reference)
  return await renew(store, lease, paths, prior.reference)
}

const enableFirst = "Enable the preserved startup reference before enrolling this home"

/**
 * A fresh grant whose reference was not published (concurrent first enrollments into different vaults, or a stop
 * after the registry write). Only a placement known not to have happened leaves it unreferenced and retirable.
 */
function unplaced(error: unknown, reference: Store.Reference) {
  const message = error instanceof startup.OperatorError ? error.message : safeFailure(error)
  const id = reference.homeGrantID
  const grant = `The fresh grant ${id} in vault ${Store.display(reference.vault)}`
  return error instanceof startup.PlacementUnverified
    ? `${message} ${grant} may be the one the lookup names; inspect this home and that vault before retiring anything.`
    : `${message} ${grant} was never referenced; retire it with retire --grant ${id} naming that vault.`
}

/** The same vault folder by real path: true or false, or undefined when that could not be proved. */
async function sameVault(a: string, b: string) {
  const [x, y] = await Promise.all(
    [a, b].map((vault) =>
      realpath(vault).catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? null : undefined)),
    ),
  )
  if (x === undefined || y === undefined) return undefined
  if (x === null || y === null) return x === y ? startup.samePath(a, b) || undefined : false
  return startup.samePath(x, y)
}

/** Resolved once, its final alias too, so the location checked, the store opened and the locator are one folder. */
async function commissionedVault(target: Target, repair = false, enrolling = false) {
  // An unresolvable path names its exact folder; repair keeps the manual-owner remedy.
  const refuse = (folder: string, problem: string) =>
    repair ? new Store.RepairRefused(folder, problem) : new Store.CustodyRefused(folder, problem)
  let existed = true
  let tail: Tail | undefined
  const vault = await realpath(target.vault).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw refuse(target.vault, "the vault path could not be resolved")
    existed = false
    const parent = path.dirname(target.vault)
    const real = await realpath(parent).catch(async (error: NodeJS.ErrnoException) => {
      if (!enrolling || error.code !== "ENOENT") throw refuse(parent, "the vault's parent folder could not be resolved")
      // Enrollment makes only a fresh account's conventional parents, later; anything else missing is said plainly.
      const planned = await conventionalTail(target.vault)
      if ("absent" in planned)
        throw new startup.OperatorError(
          `The folder ${Store.display(planned.absent)} does not exist.${planned.redirected ? ` ${Store.display(planned.redirected)} leads to another folder, so enrollment makes no folder through it.` : ""} Create the vault's parent folder, or name a vault whose parent exists; enrollment itself creates only the conventional ${windows ? "ACF\\interlink" : "acf/interlink"} folders above a vault${windows ? "" : ", and .local/share when they are missing directly in this account's home folder ($HOME)"}.`,
        )
      // A parent that appeared meanwhile is the ordinary case: nothing to make.
      if (planned.levels.length) tail = planned
      return path.join(planned.existing, ...planned.levels)
    })
    return path.join(real, path.basename(target.vault))
  })
  if (
    startup.samePath(vault, target.home) ||
    startup.beneath(target.home, vault) ||
    startup.beneath(vault, target.home)
  )
    throw new startup.OperatorError(
      "The vault must be outside the commissioned home and its copy roots. If this home contains the account's vault folder, as an account's profile folder does, networking in 1a needs an isolated home instead: the ACF launcher's home, or OpenCode's XDG config, data and state folders set inside one folder.",
    )
  return { vault, existed, tail }
}

type Tail = { existing: string; levels: string[] }
const windows = process.platform === "win32"

/**
 * A fresh account's missing conventional folders above its vault: `ACF\interlink` on Windows (any letter case, as the
 * file system ignores it) or `acf/interlink` on Linux, with the home folder's `.local/share` above them there
 * (`accountData`), and only those. Otherwise the nearest missing folder.
 */
async function conventionalTail(vault: string): Promise<Tail | { absent: string; redirected?: string }> {
  const parent = path.dirname(vault)
  const levels: string[] = []
  let existing = parent
  let seen: Awaited<ReturnType<typeof lstat>> | null
  while (
    (seen = await lstat(existing).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null
      throw new startup.OperatorError(
        `The folder ${Store.display(existing)} could not be read (${error.code ?? "error"})`,
      )
    })) === null
  ) {
    const up = path.dirname(existing)
    if (up === existing) return { absent: existing }
    levels.unshift(path.basename(existing))
    existing = up
  }
  // The nearest name that exists must lead to a folder. A link that leads nowhere, a file, and a folder that could not
  // be read are each said as such; a name seen as a link is said to be one only when it was.
  const unread = (error: NodeJS.ErrnoException) =>
    new startup.OperatorError(
      `The folder ${Store.display(existing)} could not be read (${error.code ?? "error"}), so no vault can be placed beneath it yet.`,
    )
  const link = seen.isSymbolicLink()
  const real = await realpath(existing).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT")
      throw new startup.OperatorError(
        link
          ? `${Store.display(existing)} is a link that leads nowhere, so no vault can be placed beneath it.`
          : `${Store.display(existing)} no longer resolves; it was moved or removed while this was checked. Check it, then retry.`,
      )
    throw unread(error)
  })
  const found = await stat(real).catch((error: NodeJS.ErrnoException) => {
    throw unread(error)
  })
  if (!found.isDirectory())
    throw new startup.OperatorError(`${Store.display(existing)} is not a folder, so no vault can be placed beneath it.`)
  if (!levels.length) return { existing: real, levels }
  // ASCII names only: a fold of another script must not pass for these two.
  const named = (actual: string, name: string) =>
    windows ? /^[A-Za-z]+$/.test(actual) && actual.toLowerCase() === name : actual === name
  if (!named(path.basename(path.dirname(parent)), "acf") || !named(path.basename(parent), "interlink"))
    return { absent: path.join(existing, levels[0]) }
  if (levels.length > 2) {
    const data = await accountData(existing, real, levels)
    if (data !== "account")
      return { absent: path.join(existing, levels[0]), ...(data === "redirected" ? { redirected: existing } : {}) }
  }
  return { existing: real, levels }
}

/**
 * Linux: a new account may not have its default data folder, `$HOME/.local/share`, which applications make when they
 * first need it (XDG Base Directory, 0700). Enrollment makes it too, but only when the missing levels above the
 * convention are exactly that folder's (`.local/share`, or `share` under an existing `.local`) and the folder the plan
 * makes them in, `real`, is this account's `$HOME`, or its `.local`, by real path: the very folder `createTail` uses.
 * A `.local` that leads elsewhere is `redirected`; any other missing folder, a typing slip included, is `other`.
 */
async function accountData(existing: string, real: string, levels: string[]) {
  const chain = [".local", "share", "acf", "interlink"]
  const home = process.env.HOME
  if (windows || !home || !path.isAbsolute(home) || levels.length > chain.length) return "other"
  if (levels.join("/") !== chain.slice(chain.length - levels.length).join("/")) return "other"
  const wanted = await realpath(home).catch(() => undefined)
  if (wanted === undefined) return "other"
  if (levels.length === chain.length) return real === wanted ? "account" : "other"
  // The nearest existing folder is the home's own `.local`, by name and by where it leads.
  if (path.basename(existing) !== chain[0]) return "other"
  if (real === path.join(wanted, chain[0])) return "account"
  const parent = await realpath(path.dirname(existing)).catch(() => undefined)
  return parent === wanted ? "redirected" : "other"
}

/**
 * Makes a planned conventional tail, after the read-only checks and before the store opens; returns its last folder's
 * real path and the release of its holds. Nothing is made in a folder before it is held and proved this account's own,
 * not a link, the child of the folder before it, with a chain passing the custody walk: the nearest existing one first,
 * then each level, whether made here or found made by another creator (`Store.holdTail`). On Windows the holds keep each
 * proved folder from becoming a junction or moving until the caller's vault exists. A level made here is 0700 on Linux
 * (the mask, checked above, keeps the owner's bits) and inherits on Windows; one that already existed is never changed.
 */
async function createTail(tail: Tail) {
  const made: string[] = []
  const hold = await Store.holdTail(tail.existing)
  try {
    const prove = (folder: string) => {
      try {
        hold.prove(folder)
      } catch (error) {
        if (!(error instanceof Store.CustodyRefused)) throw error
        const before = made.length ? ` Already made here: ${made.map(Store.display).join(", ")}; nothing else.` : ""
        throw new startup.OperatorError(`${error.message}${before}`)
      }
    }
    prove(tail.existing)
    let folder = tail.existing
    for (const level of tail.levels) {
      const next = path.join(folder, level)
      const created = await mkdir(next, { mode: 0o700 }).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "EEXIST") return false
          const before = made.length ? ` after creating ${made.map(Store.display).join(", ")}` : ""
          throw new startup.OperatorError(
            `The folder ${Store.display(next)} could not be created (${error.code ?? "error"})${before}`,
          )
        },
      )
      if (created) made.push(next)
      prove(next)
      // The real spelling on disk (another creator's case on Windows) is the one carried on.
      folder = await realpath(next)
    }
    return { folder, release: () => hold.release() }
  } catch (error) {
    hold.release()
    throw error
  }
}

const databaseObservation =
  "This database path is the one declared here; native startup may resolve another from its saved configuration or launch environment. The peer link does not bind the database."

/** Read-only: the reference, custody and the vault's evidence for these folders are separate observations. */
async function inspectTarget(
  target: Target,
  paths: { home: string; data: string; state: string },
  vault: string | undefined,
) {
  const unavailable = (error: unknown) => ({
    type: "unavailable" as const,
    observation: error instanceof startup.OperatorError ? error.message : safeFailure(error),
  })
  const unresolved = unavailable(new startup.OperatorError("The vault path could not be resolved."))
  // Each read below is reported on its own; a failed one withholds only what depends on it.
  const saved = await savedDatabase(target)
  const read = () => startup.helperReference(target).catch(() => "unverifiable" as const)
  const prior = await read()
  if (prior !== "unverifiable" && prior && !startup.samePath(target.home, prior.reference.homeRoot))
    throw new startup.OperatorError("The reference does not name this commissioned home and vault")
  const custody = vault === undefined ? unresolved : await Store.custody(vault).catch(unavailable)
  // `identity` says whether the reference names the vault inspected: the opened store itself when there is one.
  const result = (identity: boolean | undefined, rest: object) => ({
    type: "inspected" as const,
    target: {
      homeRoot: target.home,
      dataRoot: target.data,
      stateRoot: target.state,
      configRoot: target.config,
      database: target.database,
      vault: vault ?? target.vault,
      channel: target.channel,
    },
    databaseObservation,
    savedDatabase: saved,
    lookup: path.join(target.state, startup.lookupName),
    reference:
      prior === null
        ? "absent"
        : prior === "unverifiable"
          ? "unverifiable"
          : identity === true
            ? prior.disabled
              ? "disabled-startup"
              : "present"
            : identity === false
              ? "names-another-vault"
              : "vault-unproved",
    custody,
    ...rest,
  })
  const byPath = async () =>
    vault === undefined || prior === null || prior === "unverifiable"
      ? undefined
      : await sameVault(vault, prior.reference.vault)
  if (vault === undefined) return result(undefined, { authority: unresolved })
  const present = await lstat(vault).then(
    () => true,
    (error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? false : error),
  )
  if (present === false)
    return result(await byPath(), {
      authority: { type: "absent" as const, observation: "No private store exists at this vault path." },
    })
  if (present !== true) return result(await byPath(), { authority: unavailable(present) })
  let store: Store.Vault
  try {
    store = await Store.open(vault)
  } catch (error) {
    return result(await byPath(), { authority: unavailable(error) })
  }
  const identity = prior === null || prior === "unverifiable" ? undefined : store.locates(prior.reference.vault)
  let outcome: ReturnType<typeof result>
  try {
    outcome = await classify(store, identity)
  } catch (error) {
    outcome = result(identity, { authority: unavailable(error) })
  }
  try {
    store.close()
  } catch {
    return { ...outcome, cleanup: cleanupNote }
  }
  return outcome

  async function classify(store: Store.Vault, identity: boolean | undefined) {
    // An unverifiable reference, or one not proved to name or not name this vault, attributes no grant either way.
    if (prior === "unverifiable" || (prior !== null && identity === undefined))
      return result(identity, {
        authority: {
          type: "unavailable" as const,
          observation: "Which grant the reference names is unproved, so no grant here is classified.",
        },
      })
    if (prior !== null && identity === true) return result(identity, inspect(store, paths, prior.reference))
    const found = unreferenced(store, paths)
    if (found.type === "none") return result(identity, { unreferenced: found })
    // A reference naming this very grant through a locator that no longer leads here is not a lost enrollment.
    if (prior !== null && found.homeGrantID === prior.reference.homeGrantID)
      return result(identity, {
        authority: {
          type: "unavailable" as const,
          observation:
            "The reference names this vault's grant, but its vault locator does not lead to this vault. Do not retire the grant as unreferenced; restore the recorded vault path or inspect the vault it names.",
        },
      })
    // Retirement is advised only if the reference read before the vault is still the one there.
    const again = await read()
    const unchanged =
      again === null || again === "unverifiable" || prior === null ? again === prior : again.bytes.equals(prior.bytes)
    if (!unchanged)
      return result(identity, {
        authority: { type: "unavailable" as const, observation: "The reference changed during this inspection." },
      })
    const id = found.homeGrantID
    return result(identity, {
      unreferenced: {
        ...found,
        observation: prior
          ? `This vault holds a current grant for these exact folders that the home's reference, read before and after the vault, does not name. Nothing references it; retire it with retire --grant ${id} naming this vault.`
          : `A current grant for these exact folders has no reference (an uncertain or lost first enrollment). Enroll again naming this vault to reuse it, or retire it with retire --grant ${id} naming this vault.`,
      },
    })
  }
}

/** The saved database setting, as an observation: consistent with the declared path, or why that is unestablished. */
async function savedDatabase(target: Target) {
  // Retirement accepts a config folder that is not there; its setting is then unread, not consistent.
  if (!(await lstat(target.config).catch(() => undefined))?.isDirectory())
    return {
      type: "unavailable" as const,
      observation: "The target's config folder is not available, so its saved database setting was not read.",
    }
  return requireDatabase(target).then(
    () => ({ type: "consistent" as const }),
    (error: unknown) => ({
      type: "unavailable" as const,
      observation: error instanceof startup.OperatorError ? error.message : safeFailure(error),
    }),
  )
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
        // The start's own spelling rule first, on the path it will use: resolving could erase a trailing space the
        // database driver trims, which the start refuses.
        const effective = path.resolve(target.data, value.env.OPENCODE_DB)
        if (effective !== effective.trim())
          throw new startup.OperatorError(
            "The saved database setting begins or ends with spaces, which the database driver would trim to another name; an enrolled start would refuse it",
          )
        // Both spellings in on-disk form, compared exactly: a case alias of the declared file agrees; a case twin
        // in a case-sensitive folder is another file and does not.
        const saved = await startup.databasePath(effective)
        if (!startup.samePath(target.database, saved)) throw new Error("Target DB mismatch")
      }
      return
    } catch (error) {
      if (error instanceof startup.OperatorError) throw error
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
