// CP-ocp-115 §9.1: CP-ocp-114's N rows on real homes. Every child is owned through `Homes`; every scored value is an
// exact observation (exit code and stderr/stdout, stored files, cut streams, native status), compared with the
// product's own text. Pure operands and expected texts are in `n-operands.ts`.
import { lstat, readdir, readFile, realpath, unlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { registrationLiveness } from "../../../../../client/src/service-liveness"
import type { NSuite } from "../../../../../cli/script/interlink-homes-suites"
import type { CutEvent } from "../../../../../cli/script/interlink-homes-controls"
import { InterlinkNetworkText } from "../../../../src/acf/interlink/network/text"
import { links } from "../peer/h/verdicts"
import { requireFact, session, tool } from "./assert"
import type { Attempt, Pass } from "./cases"
import { controlled, enrolledReference, escapeHelper, helperLaunch, liveIncarnation, peerHelper } from "./control"
import { crashStash, type FixtureEntry, type Home, type Homes, type Owned, until } from "./home"
import { canonical, entry, hashFile, object, writeNew } from "./manifest"
import type { scriptedModel, Side } from "./model"
import {
  accountIdentityProblem, alreadyPrivate, foreignState, freshGrants, hardLinkProblem, holderMismatches, leaseBusy, markerProblems, matchedObservation,
  nativeFolderRefusal, noMatch, nRows, receiptProblems,
  outsideRoot, parseBusy, raceOutcome, readDisabled, refusedWith, registrationRefusal, renamedCause, repairRefused, restored,
  retiredObservation, shapeRefusal, unverifiedMetadata, wrongDisabled,
} from "./n-operands"
import { digest } from "./report"
import { vaultVolume } from "./volume"

type Model = ReturnType<typeof scriptedModel>
const windows = process.platform === "win32"
const rows = nRows(windows)

/** What the CP-ocp-115 controller lends an N suite: its homes, model, case recorder and existing fixture steps. */
export type NKit = {
  readonly homes: Homes
  readonly model: Model
  readonly attempt: Attempt
  /** The shared plain provision of A and B (and Windows' scratch-chain refusal), both left stopped and unenrolled. */
  readonly provision: () => Promise<{ readonly a: Home; readonly b: Home }>
  readonly plan: {
    /** An enrolled start: Windows on the fixture-ancestry child (its lease and registry cuts observed), Linux ordinary. */
    readonly boot: (home: Home) => Promise<Owned>
    readonly enroll: (home: Home) => Promise<{ readonly result: unknown }>
  }
  /** Wait for the running home's own links line to read on, through a real native session_status turn. */
  readonly linked: (home: Home, side: "a" | "b", prefix: string) => Promise<void>
}

const proved = <A>(value: A, observation: string, control: string, facts?: Pass["facts"]) =>
  ({ value, proof: { observation, control, ...(facts ? { facts } : {}) } })

const alive = (child: Owned) => child.process.exitCode === null && child.process.signalCode === null

/**
 * Run `body`, then `cleanup` whatever it needed. When `body` failed, its own error stands and a cleanup that cannot run
 * yet (a child still alive, say) is left to `Homes.close`, which stops the children first and then retries or holds it.
 */
export async function thenCleanup<A>(cleanup: () => Promise<unknown>, body: () => Promise<A>) {
  let failed = false
  try {
    return await body()
  } catch (error) {
    failed = true
    throw error
  } finally {
    await cleanup().catch((error: unknown) => {
      if (!failed) throw error
    })
  }
}

/** Run `body` while a started child lives, then stop it through `Homes`. */
const whileRunning = <A>(homes: Homes, child: Owned, body: () => Promise<A>) => thenCleanup(() => homes.stop(child), body)

/** The private evidence record of one row, beside the run's other private diagnostics. */
const record = (homes: Homes, name: string, value: unknown) => writeNew(path.join(homes.run.privateDir, `${name}.json`), value)

/**
 * The native-folder row's fixture layout inside B, in creation order: another folder in each base, a link to one of
 * them (made just before it), a non-default layout, a link to B's state and an `opencode` link to B's data.
 */
export function nativeRootEntries(b: Home): FixtureEntry[] {
  const at = (...parts: string[]) => path.join(b.roots.home, ...parts)
  return [
    { path: at("data", "elsewhere") },
    { path: at("state", "elsewhere") },
    { path: at("alias-elsewhere"), link: at("state", "elsewhere") },
    { path: at("xdg-data") }, { path: at("xdg-data", "opencode") },
    { path: at("xdg-state") }, { path: at("xdg-state", "opencode") },
    { path: at("state-alias"), link: b.roots.state },
    { path: at("linked-data") }, { path: at("linked-data", "opencode"), link: b.roots.data },
  ]
}

/**
 * N's own claim in an enroll receipt (b4deb4ca31): the folders its grant binds are `home`'s own data and state folders
 * and the lookup it placed is the very file the harness reads, all as resolved. The shared `enrolledReference` (K's
 * plans read it too) stays tolerant of these fields; N's rows check them here.
 */
async function boundReceipt(home: Home, result: unknown) {
  const expected = {
    dataRoot: await realpath(home.roots.data), stateRoot: await realpath(home.roots.state), lookup: await realpath(home.reference),
  }
  const problems = receiptProblems(result, expected)
  requireFact(problems.length === 0, `The enroll receipt does not name ${home.name}'s own bound folders and lookup: ${problems.join(", ")}`)
}

/** The stopped helper enrols one fresh fixture home; Windows through the existing fixture-ancestry child. */
function enrollRow(kit: NKit, home: Home) {
  return kit.attempt(rows.enrolledA, async () => {
    const { result } = await kit.plan.enroll(home)
    const value = await enrolledReference(kit.homes, home, result)
    await boundReceipt(home, result)
    return proved(value, "The stopped helper enrolled the exact fresh fixture home",
      "Its answer matched the stored reference and named the home's own bound data and state folders and that lookup " +
        "file; no enrolled start had run", { service: digest(value.service) })
  })
}

/**
 * The vault's lease diagnostics (`<lease>.json` beside each lease lock, `network/store.ts` `writeDiagnostic`): what the
 * last holder of each home lease recorded. Diagnostic only; never ownership (`store.ts:921-923`).
 */
export async function leaseRecords(homes: Homes) {
  const leases = await canonical(path.join(homes.run.vault, "leases"), "folder")
  const names = (await readdir(leases)).filter((name) => name.endsWith(".json")).sort()
  return Promise.all(names.map(async (name) =>
    ({ name, record: object(JSON.parse(await readFile(await canonical(path.join(leases, name), "file"), "utf8"))) })))
}

async function digestOf(file: string) {
  return (await entry(file)) ? digest(await readFile(await canonical(file, "file"))) : null
}

/**
 * One folder's files, raw: each name with its size and the SHA-256 of its bytes, and on Linux its permission bits. What
 * could not be read is `{ unread: <code> }` (a lease lock a live holder has open exclusively on Windows,
 * `store.win32.ts:455-480`): that is no reading, and `unchanged` never counts two of them as equal bytes. A folder is
 * listed by name only. Windows ACLs are not read here.
 */
export async function vaultFiles(folder: string) {
  if (!(await entry(folder))) return null
  const unread = (error: NodeJS.ErrnoException) => ({ unread: String(error.code) })
  const listed: Record<string, unknown> = {}
  for (const name of (await readdir(await canonical(folder, "folder"))).sort()) {
    const file = path.join(folder, name)
    const stat = await lstat(file).catch(unread)
    if ("unread" in stat) {
      listed[name] = stat
      continue
    }
    if (stat.isDirectory()) {
      listed[name] = "folder"
      continue
    }
    if (!stat.isFile()) throw new Error(`${file} is neither a file nor a folder`)
    const bytes = await readFile(file).then((data) => digest(data), unread)
    listed[name] = { size: stat.size, bytes, ...(windows ? {} : { mode: stat.mode & 0o777 }) }
  }
  return listed
}

/** Where in a snapshot a reading failed (`{ unread }`), as `/`-joined keys. */
export function unreadIn(value: unknown, at = ""): string[] {
  if (typeof value !== "object" || value === null) return []
  const keys = Object.keys(value)
  if (keys.length === 1 && keys[0] === "unread") return [at]
  return keys.flatMap((key) => unreadIn((value as Record<string, unknown>)[key], `${at}/${key}`))
}

/**
 * Two snapshots compared for a refusal or read-only claim: equal, with every reading present on both sides. A failed
 * reading is never equal bytes. A lock's bytes may be unread while a live holder has it open exclusively (Windows,
 * `store.win32.ts:455-480`): only its bytes, so its name and size were read and are compared, and those bytes are
 * returned as `unproved`, never credited as equal. A lock whose entry itself is unread is not exempt. With `held` (the
 * exact readings, `/leases/<name>.lock/bytes`, of locks a known live owned holder has open), only those are exempt.
 * Any other unread reading leaves the claim unproved.
 */
export function unchanged(before: unknown, after: unknown, held?: readonly string[]) {
  const unread = [...new Set([...unreadIn(before), ...unreadIn(after)])].sort()
  const lock = (at: string) => (held ? held.includes(at) : /\.lock\/bytes$/.test(at))
  return { equal: same(before, after), unproved: unread.filter(lock), unread: unread.filter((at) => !lock(at)) }
}

/**
 * The exact reading of the lease lock the lease diagnostic names as held by the owned child `pid`: what `unchanged`
 * may exempt for that holder. Refuses when not exactly one diagnostic names it.
 */
export async function heldLockReading(homes: Homes, pid: number) {
  const named = (await leaseRecords(homes)).filter((item) => item.record.pid === pid)
  requireFact(named.length === 1, `${named.length} lease diagnostics name the holder ${pid}; expected exactly one`)
  return `/leases/${named[0]!.name.replace(/\.json$/, ".lock")}/bytes`
}

/** Require `unchanged`'s claim; returns the lease-lock bytes left unproved, as a fact ("none" when all were read). */
export function requireUnchanged(before: unknown, after: unknown, message: string, held?: readonly string[]) {
  const compared = unchanged(before, after, held)
  requireFact(compared.unread.length === 0, `Not proved unchanged: these could not be read: ${compared.unread.join(", ")}`)
  requireFact(compared.equal, message)
  return compared.unproved.length ? compared.unproved.join(", ") : "none"
}

/**
 * Everything a stopped-home helper or the startup escape could mutate, raw: the vault's own files (registry, its lock),
 * its `keys` and its `leases` (locks and diagnostics alike), and each named home's startup files (the reference and
 * any `interlink-peer.*` capture beside it). A refusal before mutation leaves every name and byte as it was. Final
 * equality is not proof that no write was attempted and restored.
 */
async function authority(homes: Homes, named: readonly Home[]) {
  const vault = homes.run.vault
  return {
    registry: (await entry(vault)) ? await digestOf(path.join(vault, "registry.json")) : null,
    vault: await vaultFiles(vault),
    keys: await vaultFiles(path.join(vault, "keys")),
    leases: await vaultFiles(path.join(vault, "leases")),
    references: Object.fromEntries(await Promise.all(named.map(async (home) => [home.name, await digestOf(home.reference)] as const))),
    startup: Object.fromEntries(await Promise.all(named.map(async (home) => {
      const names = (await readdir(await canonical(home.roots.state, "folder"))).filter((name) => name.startsWith("interlink-peer."))
      return [home.name, Object.fromEntries(await Promise.all(names.sort().map(async (name) =>
        [name, await digestOf(path.join(home.roots.state, name))] as const)))] as const
    }))),
  }
}
const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y)

/** A channel's registration file name, as the CLI and N derive it (`cli/src/services/service-config.ts:41-44`). */
async function registrationName(channel: string) {
  const { ServiceConfig } = await import("../../../../../cli/src/services/service-config")
  return ServiceConfig.filename(channel)
}

/**
 * A real start whose N half may stop before the lease: Windows on the fixture-ancestry child, its whole cut stream kept
 * (no lease cut is awaited), Linux ordinary. The caller reads the outcome from native status.
 */
async function observedStart(homes: Homes, home: Home) {
  if (!windows) return { child: await homes.start(home), events: undefined }
  const carrier = controlled(homes, { type: "boot", fixtureAncestry: true })
  const child = await homes.start(home, carrier)
  requireFact(carrier.events.some((event) => event.type === "fixture-ancestry"),
    "The Windows start did not acknowledge the fixture-ancestry wrapper")
  return { child, events: carrier.events }
}
const leased = (events: readonly Record<string, unknown>[] | undefined) =>
  events?.some((event) => event.type === "cut" && event.name === "n.lease.acquired")

/**
 * A real native session_status turn on the running home, repeated until its own links line has left `starting`. The
 * `peers` mode exists only on a home whose enrolment fact is present (`core/plugin.ts:58-87,1176-1185`); a home whose
 * fact is absent (a disable marker, or never enrolled) is read through `ownView`.
 */
export async function ownLinks(home: Home, side: Side, model: Model, prefix: string) {
  const caller = await session(home, `${prefix} Fixture`)
  let call = 0
  return until(async () => {
    const status = await tool(home, side, caller, model, `${prefix}-${++call}`, "session_status", { mode: "peers" })
    const read = links(status.output)
    return read && read.type !== "starting" ? { links: read, output: status.output } : undefined
  }, 30_000, `${side}'s own links line`)
}

/**
 * The native own view (`session_status {}`, valid with or without the enrolment fact): its links part is K's
 * `remoteOwn` (`core/src/acf/interlink/status.ts:138-157`), which below `stored` is the links line alone, the
 * disable marker's diagnostic in its place, and no line at all for a never-enrolled home (`peer/status.ts:51-69,97-100`).
 * `remoteField` is the exact schema observation: the remote `service` field exists only with the fact present
 * (`core/src/acf/interlink/service.ts:365`). Repeated until `settled` accepts the reading (`null`: no links line).
 */
export async function ownView(home: Home, side: "a" | "b", model: Model, prefix: string, remoteField: boolean,
    settled: (read: NonNullable<ReturnType<typeof links>> | null) => boolean) {
  const caller = await session(home, `${prefix} Fixture`)
  let call = 0
  return until(async () => {
    const status = await tool(home, side, caller, model, `${prefix}-${++call}`, "session_status", {}, remoteField)
    const read = links(status.output) ?? null
    return settled(read) ? { links: read, output: status.output, calls: call } : undefined
  }, 30_000, `${side}'s own view`)
}

/**
 * H-LEASE-HANG / H-LEASE-CHAIN: an owned enrolled start of A holds A's home lease at `n.lease.acquired`, before any
 * registration; a second, real enrolled start of A contends. The contender's one 15 s lease window
 * (`cli/src/server-process.ts:90-92`, `server/src/interlink-peer.ts:56-105`) ends in exit 75 and the tagged busy line
 * naming the holder the lease last recorded (`network/text.ts` `busy`). Then the holder exits (its own planned kill at
 * that cut) and a retry starts and links, although the diagnostic still names the dead holder: the lock, not the record,
 * is the authority.
 */
async function leaseHang(kit: NKit) {
  const { homes, attempt } = kit
  const { a } = await kit.provision()
  await enrollRow(kit, a)
  const holderCarrier = controlled(homes, {
    type: "boot",
    fixtureAncestry: windows,
    cuts: [{ name: "n.lease.acquired", action: "kill", repeat: "once" }],
  })
  let held: { readonly child: Owned; readonly cut: CutEvent } | undefined
  try {
    await attempt(rows.hang, async () => {
      const child = await homes.launch(a, holderCarrier)
      const cut = await holderCarrier.cut("n.lease.acquired", 0, "kill")
      held = { child, cut }
      requireFact(!windows || holderCarrier.events.some((event) => event.type === "fixture-ancestry"),
        "The Windows holder did not acknowledge the fixture-ancestry wrapper")
      const holder = await liveIncarnation(homes, child)
      requireFact(!(await entry(a.registration)), "The holder registered before its lease cut")
      const leases = path.join(homes.run.vault, "leases")
      const before = await leaseRecords(homes)
      const rawBefore = await vaultFiles(leases)
      requireFact(before.length === 1 && before[0]!.record.kind === "service" && before[0]!.record.pid === holder.pid,
        "A's one lease diagnostic does not name the held start")
      const contender = windows ? controlled(homes, { type: "boot", fixtureAncestry: true }) : undefined
      const result = await homes.contend(child, contender, 90_000)
      const busy = parseBusy(result.stderr)
      const still = await liveIncarnation(homes, child)
      const after = await leaseRecords(homes)
      const rawAfter = await vaultFiles(leases)
      const mismatched = holderMismatches(busy.holder, before[0]!.record)
      // Windows: the contender's carrier took its plan (so its cut stream is live) and shows no lease cut. Linux's
      // ordinary start has no cut stream: that it took no lease is source-backed, since a leased start returns before
      // any Busy and only Busy exits 75 (`server/src/interlink-peer.ts:72,87-89`; `cli/src/server-process.ts:121-124`).
      const acknowledged = contender?.events.some((event) => event.type === "fixture-ancestry")
      const leaseCut = !contender
        ? "no cut stream (ordinary Linux start); no lease taken is source-backed ordering, not a recorded negative"
        : contender.events.some((event) => event.type === "cut" && event.name === "n.lease.acquired")
          ? "observed"
          : acknowledged
            ? "absent on the acknowledged carrier stream"
            : "not inferable: the Windows carrier never acknowledged its plan, so its stream proves nothing"
      await record(homes, "n-h-lease-hang", {
        holder: { ...holder, cut: cut.sequence }, contender: { pid: result.child.process.pid, birth: result.child.birth,
          witness: result.witness, code: result.code, stdout: result.stdout, stderr: result.stderr, events: contender?.events },
        endToEnd: { ms: result.endToEndMs, label: "controller monotonic span, spawn request to observed exit; includes " +
          "process start, preparation, IPC and observation latency; no timing credit" },
        busy, sidecar: before[0]!.record, mismatched, leaseCut, leaseRecords: { before, after }, raw: { before: rawBefore, after: rawAfter },
      })
      requireFact(result.code === 75, `The contender exited ${result.code}, not the enrolled start's lease-deadline 75`)
      // Consistency only: the product's one window (`cli/src/server-process.ts:90-92`) lies inside this span.
      requireFact(result.endToEndMs >= 15_000, "The contender's whole span was shorter than the product's one 15 s window")
      requireFact(busy.home === a.roots.home, "The busy line names another home")
      requireFact(mismatched.length === 0,
        `The busy line's holder is not the lease record read just before: ${mismatched.join(", ")}`)
      requireFact(busy.holder !== "unreadable" && busy.holder.kind === "start" && busy.holder.pid === holder.pid,
        "The busy line does not name the owned holder start's witnessed PID")
      requireFact(!contender || acknowledged, "The Windows contender's carrier did not take its plan, so no cut can be inferred")
      requireFact(leaseCut !== "observed", "The contender's own cut stream shows a lease it should not have taken")
      requireFact(still.pid === holder.pid && still.born === holder.born && !(await entry(a.registration)),
        "The holder did not stay the one unregistered live start through the contention")
      requireFact(same(after, before), "The refused contender changed the lease diagnostic")
      const unprovedLockBytes = requireUnchanged(rawBefore, rawAfter, "The refused contender changed a lease name, size or byte")
      return proved(undefined,
        "A real enrolled start met A's lease held by an owned start at its lease cut and exited 75 with the tagged line",
        "The line repeats the lease record read just before (kind, PID, birth, executable) and names A and the witnessed " +
          `holder PID; the holder stayed live and unregistered; lease cut: ${leaseCut}. The end-to-end span is a ` +
          "consistency check, not timing credit. An ordinary unverified failure (CP-ocp-114 row 141) is N's unit lane",
        { exit: result.code, endToEndMs: Math.round(result.endToEndMs), holderKind: busy.holder.kind, unprovedLockBytes })
    })
    await attempt(rows.hangRetry, async () => {
      requireFact(held, "No held start to release")
      const { child, cut } = held
      held = undefined
      const killed = await holderCarrier.crash(cut)
      const stale = await leaseRecords(homes)
      requireFact(stale.length === 1 && stale[0]!.record.pid === killed.child.process.pid,
        "After the holder exited the lease diagnostic should still name it")
      const retried = await kit.plan.boot(a)
      await kit.linked(a, "a", "FixtureLeaseRetry")
      const now = await leaseRecords(homes)
      await record(homes, "n-h-lease-hang-retry", {
        killed: { pid: child.process.pid, exit: killed.exit, signal: killed.signal }, stale, now,
        retried: { pid: retried.process.pid, birth: retried.birth },
      })
      requireFact(now.length === 1 && now[0]!.record.pid === retried.process.pid && now[0]!.record.kind === "service",
        "The retry's lease diagnostic does not name the retried start")
      await homes.stop(retried)
      return proved(undefined,
        "After the owned holder exited at its lease cut, a retry of A took the lease, registered and reported links on",
        "The diagnostic still named the dead holder before the retry: the lock, not that record, decides",
        { killedExit: killed.exit })
    })
  } finally {
    if (held && alive(held.child)) await holderCarrier.crash(held.cut).catch(() => undefined)
  }
}

/**
 * H-HELPER-TARGET / N-T-HELPER: a caller running in A's environment names B's explicit resolved roots, saved database and
 * channel (`cli/script/interlink-peer.ts:120-152`; nothing from the helper's own environment). B gets the grant and A is
 * untouched. Refusals before any mutation: a root outside B, a data or state root that is not native's `opencode`
 * folder (`:136-147`), a running B or an unjudgeable registration file (`{}`: no URL or PID) under another channel's
 * name in B's state folder (`interlink-peer-startup.ts:205-238`: only a registration Core's reader judges `dead` passes),
 * and B's database with a second name, which a real start then reports as links
 * off for the same reason (`network/store.ts:849-872`, `network/bootstrap.ts:101-102`). No wrong-channel row: a stopped home
 * started under another channel has no named failure (it runs with links off for its true reason).
 */
async function helperTarget(kit: NKit) {
  const { homes, attempt, model } = kit
  const { a, b } = await kit.provision()
  const installed = await attempt(rows.target, async () => {
    const aState = (await readdir(a.roots.state)).sort()
    const aDatabase = await hashFile(await homes.offlineDatabase(a))
    const before = await authority(homes, [a, b])
    requireFact(before.registry === null && before.references[a.name] === null && before.references[b.name] === null,
      "Expected a fresh vault and two unenrolled homes")
    const enrolled = await peerHelper(homes, a, "enroll", { fixtureAncestry: windows, target: b })
    requireFact(enrolled.code === 0, "The A-environment enrollment of B did not succeed")
    const value = await enrolledReference(homes, b, enrolled.result)
    // From A's environment the grant binds B's folders, never A's.
    await boundReceipt(b, enrolled.result)
    const inspected = await peerHelper(homes, a, "inspect", { target: b })
    const seen = inspected.result && object(inspected.result)
    const target = seen && object(seen.target)
    const aAfter = { state: (await readdir(a.roots.state)).sort(), database: await hashFile(await homes.offlineDatabase(a)) }
    await record(homes, "n-h-helper-target", { enrolled: enrolled.result, inspected: inspected.result, aState, aAfter })
    requireFact(seen && target && seen.type === "inspected" && target.homeRoot === b.roots.home &&
        target.dataRoot === b.roots.data && target.stateRoot === b.roots.state && target.configRoot === b.roots.config &&
        target.database === b.roots.database && target.vault === homes.run.vault && target.channel === homes.run.channel &&
        seen.reference === "present" && seen.serviceID === value.service && seen.homeGrantID === value.grant &&
        seen.observation === "The reference matches its verified home grant." && object(seen.savedDatabase).type === "consistent",
      "The A-environment inspect did not read B's exact target, saved database and reference")
    requireFact(!(await entry(a.reference)) && same(aState, aAfter.state) && aDatabase === aAfter.database,
      "The A-environment helper changed A's state folder or database")
    return proved(value, "A helper in A's environment enrolled and then inspected B through B's explicit operands",
      "B's stored reference and inspect name B's roots, saved database and grant; A's state folder, database and missing " +
        "reference are unchanged; the fresh vault's first enrolment created the account's identity",
      { service: digest(value.service), accountIdentity: String(object(enrolled.result).accountIdentity) })
  })
  await attempt(rows.outside, async () => {
    const before = await authority(homes, [a, b])
    const refused = await peerHelper(homes, a, "renew", { target: b, foreign: { flag: "--data-root", from: a } })
    const after = await authority(homes, [a, b])
    await record(homes, "n-h-helper-target-outside", { refused, before, after })
    requireFact(refusedWith(refused, outsideRoot), "A data root outside B was not refused with N's containment text")
    requireUnchanged(before, after, "The refused helper changed the vault or a reference")
    return proved(undefined, "B named with A's data root was refused before any vault or lease was opened",
      "The same caller with B's own resolved roots enrolled B (H-HELPER-TARGET)")
  })
  await attempt(rows.otherChannel, async () => {
    const plantedName = await registrationName("FixtureOther")
    requireFact(plantedName !== (await registrationName(homes.run.channel)), "The confusable channel must differ")
    const planted = path.join(b.roots.state, plantedName)
    const confusable = path.join(b.roots.state, "services.json")
    const before = await authority(homes, [a, b])
    await writeFile(planted, "{}", { flag: "wx", mode: 0o600 })
    const refused = await peerHelper(homes, a, "renew", { target: b }).finally(() => unlink(planted))
    const after = await authority(homes, [a, b])
    await writeFile(confusable, "{}", { flag: "wx", mode: 0o600 })
    const renewed = await peerHelper(homes, a, "renew", { fixtureAncestry: windows, target: b }).finally(() => unlink(confusable))
    const control = await authority(homes, [a, b])
    const out = renewed.result && object(renewed.result)
    await record(homes, "n-h-helper-target-other-channel", { planted, refused, renewed: renewed.result, before, after, control })
    requireFact(refusedWith(refused, registrationRefusal(planted)),
      "Another channel's unjudgeable registration file in B's state folder was not refused by name")
    requireUnchanged(before, after, "The refused helper changed the vault or a reference")
    requireFact(renewed.code === 0 && out?.type === "renewed" && out.homeGrantID === installed.grant &&
        out.serviceID === installed.service && control.registry !== before.registry &&
        control.references[b.name] === before.references[b.name],
      "With a confusable non-registration file instead, the same renew did not proceed")
    return proved(undefined, "A stopped B with another channel's unjudgeable registration file (`{}`) in its state folder refused renewal",
      "The same renew beside a confusable services.json renewed B's exact grant; its reference stayed unchanged",
      { channel: plantedName })
  })
  await attempt(rows.nativeRoots, async () => {
    // Folders and links inside stopped, enrolled B, journaled before they exist; removed after the row, else by `close`.
    const at = (...parts: string[]) => path.join(b.roots.home, ...parts)
    const made = await homes.fixtureEntries(b, nativeRootEntries(b))
    return thenCleanup(() => homes.removeFixtureEntries(made), async () => {
      type Variant = Partial<Record<"--data-root" | "--state-root" | "--config-root", string>>
      // Every data or state folder other than B's own that a helper below addresses (directly or through a link): its
      // names and bytes, beside `authority`'s vault and both homes' own startup files.
      const addressedFolders = [at("data"), at("data", "elsewhere"), at("xdg-data", "opencode"), at("state"),
        at("state", "elsewhere"), at("xdg-state", "opencode")]
      const addressed = async () =>
        Object.fromEntries(await Promise.all(addressedFolders.map(async (folder) => [folder, await vaultFiles(folder)] as const)))
      const addressedBefore = await addressed()
      const before = await authority(homes, [a, b])
      // The named failure's shapes (`cli/script/interlink-peer.ts:136-147`): a raw base folder, another folder in the
      // base, and a link to another folder. Each refuses before the helper loads, whatever the action.
      const refusals: [string, "enroll" | "inspect" | "renew" | "repair-permissions", "--data-root" | "--state-root", string][] = [
        ["enroll, raw data base", "enroll", "--data-root", at("data")],
        ["inspect, raw state base", "inspect", "--state-root", at("state")],
        ["renew, raw state base", "renew", "--state-root", at("state")],
        ["repair-permissions, another data folder", "repair-permissions", "--data-root", at("data", "elsewhere")],
        ["enroll, a link to another state folder", "enroll", "--state-root", at("alias-elsewhere")],
      ]
      const refused = []
      for (const [label, action, flag, value] of refusals)
        refused.push({ label, flag, value,
          result: await peerHelper(homes, a, action, { target: b, variant: { [flag]: value } as Variant }) })
      // Valid but different, read-only: each layout native could resolve passes the rule and reaches the folders named.
      // It does not prove the operand is B's configured root (decision A), so the non-default layout reads no reference.
      const valid: [string, Variant, "present" | "absent"][] = [
        ["non-default layout", { "--data-root": at("xdg-data", "opencode"), "--state-root": at("xdg-state", "opencode") }, "absent"],
        ["state through a link to it", { "--state-root": at("state-alias") }, "present"],
        ...(windows ? [["state in another case", { "--state-root": path.join(at("state"), "OPENCODE") }, "present"] as
          [string, Variant, "present"]] : []),
        ["an opencode link to the data folder", { "--data-root": at("linked-data", "opencode") }, "present"],
        ["raw config base (not subject to the rule)", { "--config-root": at("config") }, "present"],
      ]
      const passed = []
      for (const [label, variant, reference] of valid)
        passed.push({ label, variant, reference, result: await peerHelper(homes, a, "inspect", { target: b, variant }) })
      // The startup escape is not subject to the rule: a raw state base passes the CLI and reaches the escape's own
      // lookup read, which finds no verifiable metadata there; the base it addressed is unchanged.
      const escape = await escapeHelper(homes, a, b, "disable-startup", { stateVariant: at("state") })
      const addressedAfter = await addressed()
      const after = await authority(homes, [a, b])
      await record(homes, "n-h-helper-target-native-roots", { refused, passed, escape, addressedBefore, addressedAfter, before, after })
      for (const { label, flag, value, result } of refused)
        requireFact(refusedWith(result, nativeFolderRefusal(flag, value)), `The helper did not refuse ${label} with N's text`)
      for (const { label, variant, reference, result } of passed) {
        const out = result.result && object(result.result)
        const target = out && object(out.target)
        const resolvedOf = async (flag: keyof Variant, own: string) => realpath(variant[flag] ?? own)
        requireFact(result.code === 0 && out?.type === "inspected" && target?.homeRoot === b.roots.home &&
            target.dataRoot === (await resolvedOf("--data-root", b.roots.data)) &&
            target.stateRoot === (await resolvedOf("--state-root", b.roots.state)) &&
            target.configRoot === (await resolvedOf("--config-root", b.roots.config)) && out.reference === reference &&
            (reference === "absent" || (out.homeGrantID === installed.grant && out.observation === matchedObservation)),
          `Inspect with ${label} did not pass the rule and read the folders it named`)
      }
      requireFact(refusedWith(escape, unverifiedMetadata),
        "The escape with a raw state base did not reach its own refusal of the missing lookup there")
      requireUnchanged(addressedBefore, addressedAfter, "A helper or the escape changed a data or state folder it addressed")
      requireUnchanged(before, after, "A refused or read-only helper changed a vault, key or lease file, or a startup file")
      return proved(undefined,
        "From A's environment, enroll, inspect, renew and repair-permissions naming a raw base folder, another folder or a " +
          "link to another folder as B's data or state root each refused with N's native-folder text",
        "Read-only inspect with a non-default layout, a link to B's state, " + (windows ? "another case of opencode, " : "") +
          "an opencode link to B's data and a raw config base passed and read the folders named; the escape with a raw " +
          "state base passed the CLI and refused the unverifiable lookup there; no name or byte changed in any data or " +
          "state folder they addressed, the vault or either home's startup files",
        { refusals: refused.length, valid: passed.length })
    })
  })
  await attempt(rows.live, async () => {
    const child = await kit.plan.boot(b)
    await kit.linked(b, "b", "FixtureTargetLinked")
    const live = path.join(b.roots.state, await registrationName(homes.run.channel))
    const before = await authority(homes, [a, b])
    const refused = await peerHelper(homes, a, "renew", { target: b, live: true })
    const anyChannel = await peerHelper(homes, a, "renew", { target: b, channel: "FixtureOther", live: true })
    const after = await authority(homes, [a, b])
    await liveIncarnation(homes, child)
    await record(homes, "n-h-helper-target-live", { live, refused, anyChannel, before, after })
    await homes.stop(child)
    requireFact(refusedWith(refused, registrationRefusal(live)), "A running B was not refused by its registration")
    requireFact(refusedWith(anyChannel, registrationRefusal(live)),
      "Naming another channel hid the running B's actual registration")
    const unprovedLockBytes = requireUnchanged(before, after, "A refused helper changed the vault or a reference")
    return proved(undefined, "While B ran linked, renew naming B's channel or another channel refused, naming B's registration",
      "The same B, stopped, renewed in the other-channel row; the live service kept running", { anyChannel: true, unprovedLockBytes })
  })
  await attempt(rows.database, async () => {
    const second = await homes.nameDatabase(b)
    // The one link goes again after the row, once no child can still be using the database (else `close` does it).
    return thenCleanup(() => homes.unnameDatabase(b), async () => {
      const before = await authority(homes, [a, b])
      const refused = await peerHelper(homes, a, "renew", { target: b })
      const after = await authority(homes, [a, b])
      const started = await observedStart(homes, b)
      const own = await ownLinks(b, "b", model, "FixtureTargetDatabase")
      // Windows: `observedStart` required the carrier's acknowledgement, so its stream is live. Linux: no stream; the
      // database check precedes the binding check and the lease in source (`network/bootstrap.ts:96-106` before `:107-141`, `:148`).
      const leaseCut = started.events
        ? leased(started.events) ? "observed" : "absent on the acknowledged carrier stream"
        : "no cut stream (ordinary Linux start); no lease taken is source-backed ordering, not a recorded negative"
      await record(homes, "n-h-helper-target-database", { second, refused, before, after, own, leaseCut, events: started.events })
      requireFact(refusedWith(refused, shapeRefusal(hardLinkProblem, "renew")),
        "The helper did not refuse B's second-named database with the start's own reason")
      requireUnchanged(before, after, "The refused helper changed the vault or a reference")
      requireFact(own.links.type === "links-off" &&
          own.links.cause === InterlinkNetworkText.failure("home-mismatch", hardLinkProblem),
        "The real start with that database did not report links off for the same reason")
      requireFact(leaseCut !== "observed", "The start took the home lease although its database check failed first")
      await homes.stop(started.child)
      return proved(undefined,
        "Shape parity: B's database given a second name made renew refuse, and a real start run native with links off, " +
          "for the one database-shape reason",
        "The same B with one database name linked in the running-target row. The fixture environment and saved config " +
          `name the same database, so this is not a saved-env precedence test; lease cut: ${leaseCut}`,
        { shapeParity: true })
    })
  })
}

/**
 * H-ROOTS C-4: the helper records the enrolled home's real path, and a start compares its own real spelling with it
 * before any lease (`network/store.ts:984-997`). The same enrolled A links first; after a rename (Windows: by case only,
 * the same folder) a real start runs native with links off for `renamedCause`, before the lease, on every OS. Restored
 * to its name and started through a junction or directory symlink, every root reaches that real path, and it links.
 */
async function rootsCase(kit: NKit) {
  const { homes, attempt, model } = kit
  const { a } = await kit.provision()
  await enrollRow(kit, a)
  let home = a
  await attempt(rows.renamed, async () => {
    const control = await kit.plan.boot(home)
    await kit.linked(home, "a", "FixtureRootsControl")
    await homes.stop(control)
    const renamed = await homes.renameHome(home, "fixtureA")
    home = renamed
    const started = await observedStart(homes, renamed)
    const own = await ownLinks(renamed, "a", model, "FixtureRootsRenamed")
    await liveIncarnation(homes, started.child)
    // Windows: `observedStart` required the carrier's acknowledgement, so its stream is live. Linux: no stream; the
    // comparison precedes the binding check and the lease in source (`network/bootstrap.ts:96-106` before `:107-141`, `:148`).
    const leaseCut = started.events
      ? leased(started.events) ? "observed" : "absent on the acknowledged carrier stream"
      : "no cut stream (ordinary Linux start); before the lease is source-backed ordering, not a recorded negative"
    await record(homes, "n-h-roots-renamed", { from: a.roots.home, to: renamed.roots.home, own, leaseCut, events: started.events })
    await homes.stop(started.child)
    home = await homes.renameHome(renamed, a.name)
    requireFact(own.links.type === "links-off" && own.links.cause === renamedCause,
      "The renamed home's start did not report links off with N's home-mismatch detail and remedy")
    requireFact(leaseCut !== "observed", "The renamed home's start took the home lease before its folders were compared")
    return proved(undefined,
      "After a rename of the enrolled folder a real start ran native with links off: home-mismatch, \"The enrollment " +
        "reference does not name these folders and this vault\", under the copied/moved/renamed remedy",
      `The same enrolled home linked under its own name just before; lease cut: ${leaseCut}`,
      { cause: own.links.cause })
  })
  await attempt(rows.aliased, async () => {
    const alias = await homes.aliasHome(home, "FixtureAlias")
    // The alias link goes again after the row (never its target); if the row fails with a child alive, `close` does it.
    return thenCleanup(() => homes.unaliasHome(alias), async () => {
      const child = await kit.plan.boot(alias)
      // The status turn uses the real home's project and database: the service is the one started through the alias.
      await kit.linked(home, "a", "FixtureRootsAlias")
      const incarnation = await liveIncarnation(homes, child)
      await record(homes, "n-h-roots-alias", { alias: alias.roots.home, target: home.roots.home, incarnation })
      await homes.stop(child)
      return proved(undefined, "Restored to its name and started with every root through an alias, the enrolled home linked",
        "The renamed start above was links off: the alias resolves to the recorded real path, a rename does not")
    })
  })
}

/** The vault's private-key file names (never contents): one more per fresh grant, one for the first enrolment's signer. */
async function keyNames(homes: Homes) {
  const keys = path.join(homes.run.vault, "keys")
  return (await entry(keys)) ? (await readdir(await canonical(keys, "folder"))).filter((name) => name.endsWith(".pk8")).sort() : []
}

/**
 * H-OFFLINE-ACTS: each private act holds A's actual home lease (`interlink-peer-helper.ts:121-139`). Two first
 * enrolments of A race for it; while A runs every private act refuses on its live registration, under any channel name
 * (since CP-ocp-114 §14.22 a registration whose recorded process is gone passes instead: H-CRASH-RECOVERY's
 * present-but-dead row is that valid-but-different case); a
 * start held at its lease cut makes a helper refuse before any write, and once it has released, the same retirement
 * succeeds. A replay of that exact retirement after a fresh grant G2 returns the original end and changes nothing
 * (`network/local.ts:294`); inspect writes nothing; repair-permissions is the Windows scratch chain's refusal or, on
 * Linux, an owner-private vault's no-op.
 */
async function offlineActs(kit: NKit) {
  const { homes, attempt } = kit
  const { a, b } = await kit.provision()
  const first = await attempt(rows.race, async () => {
    // B enrols first, so the vault and registry exist and A's two enrolments meet only A's own lease.
    const peer = await enrolledReference(homes, b, (await kit.plan.enroll(b)).result)
    const keysBefore = await keyNames(homes)
    const registry = path.join(homes.run.vault, "registry.json")
    const registryBefore = await readFile(await canonical(registry, "file"), "utf8")
    const sides = [helperLaunch(homes, a, "enroll", { fixtureAncestry: windows }),
      helperLaunch(homes, a, "enroll", { fixtureAncestry: windows })] as const
    const exits = await homes.helpers(a, sides.map((side) => side.launch))
    const results = await Promise.all(exits.map(async (exit, index) =>
      ({ ...exit, result: await sides[index]!.answer(exit), refusal: sides[index]!.refusal(exit) })))
    const keysAfter = await keyNames(homes)
    // Both helpers have exited: the registry is read stopped.
    const fresh = freshGrants(registryBefore, await readFile(await canonical(registry, "file"), "utf8"))
    await record(homes, "n-h-offline-acts-race", { peer: digest(peer.service), results, keysBefore, keysAfter, fresh })
    const outcome = raceOutcome([results[0]!, results[1]!], windows)
    const value = await enrolledReference(homes, a, results[outcome.winner]!.result)
    await boundReceipt(a, results[outcome.winner]!.result)
    requireFact(keysAfter.length === keysBefore.length + 1 && keysBefore.every((name) => keysAfter.includes(name)),
      "The race did not add exactly one home key")
    requireFact(fresh.length === 1 && fresh[0]!.grantID === value.grant && fresh[0]!.serviceID === value.service,
      "The stopped registry does not hold exactly one new home grant, the winner's")
    // B's enrolment made the registry (read above), so every receipt of A's, the winner's and a reusing loser's, reuses
    // the account's identity (N5).
    for (const side of results)
      if (side.result !== undefined) {
        const problem = accountIdentityProblem(side.result, "present")
        requireFact(!problem, `A race side's receipt: ${problem}`)
      }
    return proved(value, "Two first enrolments of A over its one lease left exactly one fresh grant and reference",
      (outcome.loser === "busy" ? "The other refused at the held lease before any write" :
        "The other ran after it and reused that same grant: no contention was observed this run") +
        "; the stopped registry gained exactly that one home grant and the vault one key",
      { contended: outcome.loser === "busy", keysAdded: keysAfter.length - keysBefore.length, grantsAdded: fresh.length })
  })
  await attempt(rows.liveActs, async () => {
    const child = await kit.plan.boot(a)
    // READY precedes N's address publication, which may still rewrite the registry (`network/transport.ts:794-831`):
    // the snapshot waits for A's links line, after which this fixture has no other registry writer.
    await kit.linked(a, "a", "FixtureActsLinked")
    const live = path.join(a.roots.state, await registrationName(homes.run.channel))
    const before = await authority(homes, [a, b])
    // B, stopped, is the caller: the harness runs no helper in the environment of a running home.
    const acts = {
      enroll: await peerHelper(homes, b, "enroll", { target: a, live: true }),
      renew: await peerHelper(homes, b, "renew", { target: a, live: true }),
      "repair-permissions": await peerHelper(homes, b, "repair-permissions", { target: a, live: true }),
      retire: await peerHelper(homes, b, "retire", { target: a, grant: first.grant, live: true }),
      "renew, another channel": await peerHelper(homes, b, "renew", { target: a, channel: "FixtureOther", live: true }),
    }
    const after = await authority(homes, [a, b])
    await liveIncarnation(homes, child)
    await record(homes, "n-h-offline-acts-live", { live, acts, before, after })
    await homes.stop(child)
    for (const [name, act] of Object.entries(acts))
      requireFact(refusedWith(act, registrationRefusal(live)), `The ${name} act was not refused on A's registration`)
    const unprovedLockBytes = requireUnchanged(before, after, "A refused act changed a vault, key or lease file, or a home's startup file")
    return proved(undefined, "While A ran linked, enroll, renew, repair-permissions and retire each refused on A's live registration",
      "Naming another channel still found A's actual live registration (every channel's registration counts); every vault, key and lease name and " +
        "size, every byte but a held lock's (listed as unproved), and both homes' startup files were unchanged",
      { unprovedLockBytes })
  })
  const retired = await attempt(rows.held, async () => {
    const carrier = controlled(homes, {
      type: "boot", fixtureAncestry: windows, cuts: [{ name: "n.lease.acquired", action: "hold", repeat: "once" }],
    })
    const holder = await homes.launch(a, carrier)
    const cut = await carrier.cut("n.lease.acquired", 0, "hold")
    let released = false
    try {
      requireFact(!(await entry(a.registration)), "The held start registered before its lease cut")
      const before = await authority(homes, [a, b])
      const busy = await homes.contend(holder, helperLaunch(homes, a, "retire", { grant: first.grant, live: true }).launch, 60_000)
      const after = await authority(homes, [a, b])
      carrier.resume(cut)
      released = true
      await homes.ready(a, holder)
      await homes.stop(holder)
      const ended = await peerHelper(homes, a, "retire", { grant: first.grant })
      const out = ended.result && object(ended.result)
      const final = await authority(homes, [a, b])
      await record(homes, "n-h-offline-acts-held", { busy, before, after, ended: ended.result, final })
      requireFact(refusedWith(busy, leaseBusy), "The helper did not refuse on the start's held lease")
      const unprovedLockBytes = requireUnchanged(before, after,
        "The refused helper changed a vault, key or lease file, or a home's startup file")
      requireFact(ended.code === 0 && out?.type === "retired" && out.homeGrantID === first.grant &&
          out.serviceID === first.service && out.observation === retiredObservation && final.registry !== after.registry,
        "After the held start released, the same retirement did not end the exact grant")
      return proved(out, "A start held at its lease cut made a retirement refuse before any write; after it released, " +
          "the same retirement ended the exact grant", "Every vault, key and lease name and size, every byte but a held " +
          "lock's (listed as unproved), and both homes' startup files were unchanged across the refusal", { unprovedLockBytes })
    } finally {
      if (!released && alive(holder)) {
        carrier.resume(cut)
        await homes.ready(a, holder).then(() => homes.stop(holder)).catch(() => undefined)
      }
    }
  })
  const second = await attempt(rows.replay, async () => {
    const again = (await kit.plan.enroll(a)).result
    const g2 = await enrolledReference(homes, a, again)
    await boundReceipt(a, again)
    requireFact(g2.grant !== first.grant && g2.service !== first.service, "The fresh enrolment reused the retired identity")
    const before = await authority(homes, [a, b])
    const replay = await peerHelper(homes, a, "retire", { grant: first.grant })
    const after = await authority(homes, [a, b])
    await record(homes, "n-h-offline-acts-replay", { g2: { service: digest(g2.service) }, replay: replay.result, before, after })
    const { generation: _old, ...original } = retired
    const { generation: _now, ...repeated } = replay.result ?? {}
    requireFact(replay.code === 0 && same(original, repeated), "The replay did not return the original end of G")
    requireFact(after.registry === before.registry && same(after.references, before.references),
      "The replay of G's retirement changed the registry or G2's reference")
    return proved(g2, "Replaying the exact retirement of G after a fresh grant G2 returned G's original end",
      "The registry and A's reference to G2 were byte-identical across the replay")
  })
  await attempt(rows.inspect, async () => {
    const snapshot = async () => ({ ...(await authority(homes, [a, b])), state: (await readdir(a.roots.state)).sort() })
    const before = await snapshot()
    const inspected = await peerHelper(homes, a, "inspect")
    const after = await snapshot()
    const out = inspected.result && object(inspected.result)
    await record(homes, "n-h-offline-acts-inspect", { inspected: inspected.result, before, after })
    requireFact(out?.type === "inspected" && out.reference === "present" && out.serviceID === second.service &&
        out.homeGrantID === second.grant && out.observation === matchedObservation, "Inspect did not name G2 as A's current grant")
    requireUnchanged(before, after, "Inspect changed a vault, key or lease file, a startup file or A's state folder names")
    return proved(undefined, "Inspect read A's reference and current grant G2",
      "Every vault, key and lease name, size and byte, both homes' startup files and A's state folder names were unchanged")
  })
  await attempt(rows.repair, async () => {
    const before = await authority(homes, [a, b])
    const repaired = await peerHelper(homes, a, "repair-permissions")
    const after = await authority(homes, [a, b])
    const out = repaired.result && object(repaired.result)
    await record(homes, "n-h-offline-acts-repair", { repaired, before, after })
    requireUnchanged(before, after, "repair-permissions changed a vault, key or lease file, or a home's startup file")
    if (windows) {
      const volume = vaultVolume(homes.run.vault)
      const ancestor = repairRefused(repaired, homes.run.vault, volume)
      await record(homes, "n-h-offline-acts-repair-volume", { volume, ancestor: ancestor ?? null })
      requireFact(ancestor, "Windows repair-permissions did not refuse an unsafe ancestor of the vault on its own volume")
      return proved(undefined, "Windows repair-permissions refused the scratch vault's ancestor chain for the vault owner",
        "The refused ancestor is a proper ancestor of the vault on the volume the controller read for its drive; every " +
          "vault, key and lease name, size and byte was unchanged (ACLs are not compared); a repair on a safe chain is N's " +
          "unit lane", { ancestor: digest(ancestor) })
    }
    requireFact(repaired.code === 0 && out?.type === "permissions-checked" && out.registryTightened === false &&
      out.keyTightened === false && out.observation === alreadyPrivate, "Linux repair-permissions did not report the owner-private vault unchanged")
    return proved(undefined, "repair-permissions under A's lease found the registry and A's key already private",
      "Every vault, key and lease name, size, byte and permission mode was unchanged; it claims nothing about past secrecy")
  })
}

/** A's startup lookup bytes and the quarantine names beside it: what the FFI-free escape reads and writes. */
async function startupFiles(home: Home) {
  const names = (await readdir(home.roots.state)).filter((name) => name.startsWith("interlink-peer.")).sort()
  const bytes = async (name: string) => readFile(await canonical(path.join(home.roots.state, name), "file"))
  return { lookup: (await entry(home.reference)) ? await bytes(path.basename(home.reference)) : undefined, names, bytes }
}

/** An owned start of A armed to be killed at N's lease cut: the labelled abrupt-fault surrogate on N's startup path. */
const faulted = (homes: Homes) =>
  controlled(homes, { type: "boot", fixtureAncestry: windows, cuts: [{ name: "n.lease.acquired", action: "kill", repeat: "once" }] })

/**
 * H-CRASH-RECOVERY / N-T-STARTUP-RECOVERY. The commissioned escape refusals first, each set its own row: with A stopped,
 * another home's state folder, another vault and enable without a marker; with A running, its own or another channel's
 * name. Then the labelled SURROGATE positive: a start killed at N's lease cut (before any registration; no ABI fault,
 * parked work or sibling observation) is disabled through the FFI-free escape, and with that fault still armed the next
 * start runs native, reaches no N cut and its native own view shows the marker's diagnostic, where never-enrolled B's
 * shows no marker line. Enable restores the exact original bytes; the same own view then reads links on. Last, the
 * present-but-dead registration (CP-ocp-114 §14.22): a real crash after registration (`deadRegistration`).
 */
async function crashRecovery(kit: NKit) {
  const { homes, attempt, model } = kit
  const { a, b } = await kit.provision()
  const enrolled = await enrollRow(kit, a)
  const run = homes.run
  const original = await startupFiles(a)
  requireFact(original.lookup && original.names.length === 1, "Expected A's one enrollment reference")
  type Refusals = Record<string, { readonly result: Awaited<ReturnType<typeof escapeHelper>>; readonly expected: string }>
  // What an escape addressed could touch: both homes' startup files and the vault (`authority`), and the absent sibling
  // vault the other-vault refusal names, which must stay absent.
  const otherVault = `${run.vault}Other`
  const touched = async () => ({ ...(await authority(homes, [a, b])), otherVault: Boolean(await entry(otherVault)) })
  const refusalRow = async (name: string, refusals: Refusals, before: Awaited<ReturnType<typeof touched>>,
      after: Awaited<ReturnType<typeof touched>>) => {
    const current = await startupFiles(a)
    await record(homes, name, { refusals, before, after, original: original.names, names: current.names })
    for (const [label, { result, expected }] of Object.entries(refusals))
      requireFact(refusedWith(result, expected), `The escape did not refuse ${label} with N's text`)
    requireFact(!before.otherVault, "The other vault existed before the refusals")
    const unproved = requireUnchanged(before, after,
      "A refused escape changed a startup file of A or B, a vault, key or lease file, or created the other vault")
    requireFact(current.lookup?.equals(original.lookup!) && same(current.names, original.names),
      "A's reference is not the original one enrolment reference")
    return unproved
  }
  await attempt(rows.escapeStopped, async () => {
    const refusals: Refusals = {}
    const before = await touched()
    // B, stopped, is the caller; A is the target, with each refusal's one departure named as its allowance.
    refusals["foreign state"] = { result: await escapeHelper(homes, b, a, "disable-startup", { foreignState: b }), expected: foreignState }
    refusals["other vault"] = { result: await escapeHelper(homes, b, a, "disable-startup", { absentVault: true }), expected: noMatch }
    refusals["enable without marker"] = { result: await escapeHelper(homes, b, a, "enable-startup"), expected: noMatch }
    await refusalRow("n-h-crash-recovery-refusals-stopped", refusals, before, await touched())
    return proved(undefined, "With A stopped, the startup escape refused another home's state, another vault and an enable " +
        "with no marker", "A's and B's startup files and every vault, key and lease name, size and byte were unchanged; " +
        "the other vault stayed absent")
  })
  await attempt(rows.escapeRunning, async () => {
    const refusals: Refusals = {}
    const child = await kit.plan.boot(a)
    const [before, after] = await whileRunning(homes, child, async () => {
      // The snapshot waits for A's links line: before it, N's address publication may still rewrite the registry.
      await kit.linked(a, "a", "FixtureEscapeLinked")
      const before = await touched()
      const live = path.join(a.roots.state, await registrationName(run.channel))
      // The deliberate false attestation on this controller's own running A, allowed for these two refusals only.
      for (const [name, channel] of [["running", undefined], ["running, another channel", "FixtureOther"]] as const)
        refusals[name] = { result: await escapeHelper(homes, b, a, "disable-startup", { channel, falseAttestation: true }),
          expected: registrationRefusal(live) }
      const after = await touched()
      await liveIncarnation(homes, child)
      return [before, after] as const
    })
    const unprovedLockBytes = await refusalRow("n-h-crash-recovery-refusals-running", refusals, before, after)
    return proved(undefined, "While A ran linked, the startup escape refused under A's own or another channel's name, " +
        "naming A's registration", "A's and B's startup files and every vault, key and lease name and size, and every " +
        "byte but a held lock's (listed as unproved), were unchanged", { unprovedLockBytes })
  })
  const marker = await attempt(rows.disabled, async () => {
    const crashes = []
    for (let count = 0; count < 2; count++) {
      const carrier = faulted(homes)
      await homes.launch(a, carrier)
      const killed = await carrier.crash(await carrier.cut("n.lease.acquired", 0, "kill"))
      requireFact(!(await entry(a.registration)), "The faulted start left a registration")
      crashes.push({ pid: killed.child.process.pid, exit: killed.exit, signal: killed.signal })
    }
    const from = Date.now()
    const disabled = await escapeHelper(homes, a, a, "disable-startup")
    const to = Date.now()
    const placed = await startupFiles(a)
    const value = disabled.result
    const basename = String(object(object(value ?? {}).reference ?? {}).basename)
    const captured = placed.names.includes(basename) ? await placed.bytes(basename) : undefined
    const again = await escapeHelper(homes, a, a, "disable-startup")
    const wrong = await escapeHelper(homes, a, a, "enable-startup", { channel: "FixtureOther" })
    const held = await startupFiles(a)
    // The marker and its placement are recorded and scored before any later, fallible boot or model turn.
    await record(homes, "n-h-crash-recovery-marker", {
      crashes, from, to, disabled: { code: disabled.code, stderr: disabled.stderr }, marker: value, again: again.result, wrong,
      placed: placed.names, held: held.names, captured: captured ? digest(captured) : null,
    })
    const problems = markerProblems(value, { home: a.roots.home, channel: run.channel, from, to, sha256: digest(original.lookup!) })
    requireFact(disabled.code === 0 && problems.length === 0, `The disable-startup marker is wrong: ${problems.join(", ")}`)
    requireFact(captured?.equals(original.lookup!) && placed.lookup?.equals(Buffer.from(`${JSON.stringify(value)}\n`)),
      "The original reference was not quarantined byte-for-byte under the marker")
    requireFact(again.code === 0 && same(again.result, value), "Disabling again did not return the same marker")
    requireFact(refusedWith(wrong, wrongDisabled), "Enable under another channel was not refused")
    requireFact(held.lookup?.equals(placed.lookup!) && same(held.names, placed.names), "A repeat or refused escape changed the files")
    // The control: never-enrolled B's own view, the same call on a home whose fact is also absent, shows no marker.
    const absent = await whileRunning(homes, await homes.start(b), () =>
      ownView(b, "b", model, "FixtureAbsentStatus", false, (read) => read === null || read.type !== "starting"))
    const carrier = faulted(homes)
    const own = await whileRunning(homes, await homes.start(a, carrier), () =>
      ownView(a, "a", model, "FixtureDisabledStatus", false, (read) => read !== null && read.type !== "starting"))
    const acknowledged = carrier.events.some((event) => event.type === "ready") &&
      (!windows || carrier.events.some((event) => event.type === "fixture-ancestry"))
    const reached = carrier.events.filter((event) => event.type === "cut" && String(event.name).startsWith("n."))
    await record(homes, "n-h-crash-recovery-disabled", { absent, own, acknowledged, reached })
    requireFact(absent.links?.type !== "disabled", "Never-enrolled B's own view showed a disable marker")
    requireFact(acknowledged, "The armed start's carrier did not acknowledge its plan, so no cut can be inferred")
    requireFact(reached.length === 0, "The disabled start reached an N startup cut")
    requireFact(own.links?.type === "disabled", "The disabled start's own view does not show the marker's diagnostic")
    const shown = readDisabled(own.links.diagnostic)
    const at = Number(object(value).disabledAt)
    requireFact(shown.target === a.roots.home && shown.minute === at - (at % 60_000),
      "The diagnostic does not give the marker's own target and time")
    return proved(object(value), "SURROGATE (kill at N's lease cut before registration): after the FFI-free disable, the " +
        "same armed start ran native and its own view gave the marker's own target and time",
      "It reached no N cut on its acknowledged carrier; never-enrolled B's same own view showed no marker. The original is " +
        "quarantined byte-for-byte, a repeat disable returns the same marker and an enable under another channel refuses",
      { crashes: crashes.length, surrogate: "abrupt kill at n.lease.acquired; no ABI fault, parked work or sibling observation" })
  })
  await attempt(rows.enabled, async () => {
    const before = await startupFiles(a)
    const enabled = await escapeHelper(homes, a, a, "enable-startup")
    const after = await startupFiles(a)
    const out = enabled.result && object(enabled.result)
    const markerName = String(object(marker.reference).basename)
    const capturedMarker = typeof out?.capturedMarker === "string" && after.names.includes(out.capturedMarker)
      ? await after.bytes(out.capturedMarker) : undefined
    await record(homes, "n-h-crash-recovery-enabled", { enabled: enabled.result, names: after.names })
    requireFact(enabled.code === 0 && out?.type === "enabled" && out.observation === restored, "Enable did not report the restore")
    requireFact(after.lookup?.equals(original.lookup!), "Enable did not restore the original reference bytes")
    requireFact(capturedMarker?.equals(before.lookup!) && after.names.includes(markerName) &&
        (await after.bytes(markerName)).equals(original.lookup!), "Enable lost the captured marker or the original's quarantine")
    const active = await whileRunning(homes, await kit.plan.boot(a), async () => {
      await kit.linked(a, "a", "FixtureEnabledLinked")
      // The active control of the disabled row: the same own view, now with the fact present, reads links on.
      return ownView(a, "a", model, "FixtureEnabledOwn", true, (read) => read !== null && read.type !== "starting")
    })
    await record(homes, "n-h-crash-recovery-enabled-own", { active })
    requireFact(active.links?.type === "on", "The enabled start's own view did not read links on")
    return proved(undefined, "Enable restored the exact original reference and the home linked again",
      "The captured marker and the earlier quarantine both remain; no identity was repaired or replaced. The own view " +
        "that showed the marker now reads links on")
  })
  await attempt(rows.deadRegistration, () => presentButDead(kit, a, b, enrolled))
}

/**
 * What a name holds, as evidence: absent; a file's size and SHA-256 only (a registration holds the service's password);
 * a folder; a link; or another kind of entry.
 */
async function entryState(at: string) {
  const found = await lstat(at).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  if (!found) return "absent" as const
  if (found.isSymbolicLink()) return { kind: "link" } as const
  if (found.isDirectory()) return { kind: "folder" } as const
  if (!found.isFile()) return { kind: "other" } as const
  const bytes = await readFile(at)
  return { kind: "file", size: bytes.length, sha256: digest(bytes) } as const
}
type EntryState = Awaited<ReturnType<typeof entryState>>
const fileSize = (state: EntryState) => (typeof state === "object" && state.kind === "file" ? state.size : undefined)

/** The vault's own files, keys and leases: what the startup escape never writes (it writes only A's startup files). */
const vaultPart = (snapshot: Awaited<ReturnType<typeof authority>>) =>
  ({ registry: snapshot.registry, vault: snapshot.vault, keys: snapshot.keys, leases: snapshot.leases })

/**
 * H-CRASH-RECOVERY's present-but-dead row (CP-ocp-114 §14.22, its CP-115 interface). A, enrolled, starts, registers and
 * links; while it runs, the escape refuses on that live registration. Then this controller kills it (`Homes.stop`
 * "crash": TerminateProcess on Windows, SIGKILL on Linux, its exit awaited so a Linux child is reaped) and witnesses the
 * registration it leaves. Core's own reader is asked at each arm as the fixture's calibration: `unknown` while A ran,
 * `dead` after. Each arm is checked as soon as it ran, from readings taken immediately before and after it:
 * - with the dead registration replaced by an unjudgeable variant (a BOM, padded past 64 KiB, a folder in its place) or
 *   another channel's live registration beside it, the escape refuses naming that file and changes nothing;
 * - with it dead, beside another channel's dead registration, disable-startup places the marker; alone, enable-startup
 *   restores the lookup; renew, enroll (a reuse), repair-permissions and retire proceed; it stays byte-unchanged.
 * Every change at those names is `Homes`' journaled registration fixture, made exclusively and undone by object
 * (`registration-fixture.ts`); the controller then retires its own crash's registration exactly as it found it.
 */
async function presentButDead(kit: NKit, a: Home, b: Home, enrolled: { readonly grant: string; readonly service: string }) {
  const { homes } = kit
  const run = homes.run
  const registration = a.registration
  requireFact(registration === path.join(a.roots.state, await registrationName(run.channel)),
    "A's registration path is not the one the CLI derives for the run's channel")
  const otherName = await registrationName("FixtureOther")
  const other = path.join(a.roots.state, otherName)
  requireFact(otherName !== path.basename(registration), "The confusable channel must differ")
  const lookup = await startupFiles(a)
  requireFact(lookup.lookup !== undefined, "A has no enrollment reference before the crash")
  const child = await kit.plan.boot(a)
  let crashed = false
  // A running A stops; after the crash, every open registration fixture is undone by object (a held one stays for
  // `close`, which reports it) and only then is the crash's own registration retired, while it matches its witness.
  const cleanup = async () => {
    if (!crashed) return homes.stop(child)
    await homes.restoreRegistrations(a)
    await record(homes, "n-h-crash-recovery-dead-retired", await homes.retireCrashRegistration(child))
  }
  return thenCleanup(cleanup, async () => {
    const stage = (name: string, value: unknown) => record(homes, `n-h-crash-recovery-dead-${name}`, value)
    const snap = async () => ({ authority: await authority(homes, [a, b]), registration: await entryState(registration),
      other: await entryState(other), stash: await entryState(crashStash(a)) })
    const escape = (action: "disable-startup" | "enable-startup", options: Parameters<typeof escapeHelper>[4]) =>
      escapeHelper(homes, b, a, action, options)
    const quiet = (snapshot: Awaited<ReturnType<typeof snap>>) => snapshot.stash === "absent"

    // Invalid, live: the registration while its process runs. Only the live holder's own lease lock may go unread.
    await kit.linked(a, "a", "FixtureDeadLinked")
    const original = await entryState(registration)
    requireFact(typeof original === "object" && original.kind === "file", "A's registration is not a plain file")
    const recorded = object(JSON.parse(await readFile(registration, "utf8"))).pid
    requireFact(recorded === child.process.pid, "A's registration does not record the started child's PID")
    const liveRead = await registrationLiveness(registration)
    const held = [await heldLockReading(homes, child.process.pid)]
    const liveBefore = await snap()
    const liveRefused = await escape("disable-startup", { falseAttestation: true })
    const liveAfter = await snap()
    await liveIncarnation(homes, child)
    await stage("live", { registration: original, pid: recorded, read: liveRead, refused: liveRefused, before: liveBefore, after: liveAfter })
    requireFact(liveRead === "unknown", `Core's reader judged A's live registration ${liveRead}, not unknown`)
    requireFact(refusedWith(liveRefused, registrationRefusal(registration)),
      "While A ran, the escape did not refuse on its live registration")
    const unprovedLockBytes = requireUnchanged(liveBefore.authority, liveAfter.authority,
      "The refused escape changed a startup, vault, key or lease file", held)
    requireFact(same(liveBefore.registration, original) && same(liveAfter.registration, original) &&
      liveBefore.other === "absent" && liveAfter.other === "absent" && quiet(liveBefore) && quiet(liveAfter),
      "The refused escape changed A's registration or the names beside it")

    // The crash. Its registration stays byte for byte, is witnessed against its live binding, and now reads dead.
    const stopped = await homes.stop(child, "crash")
    crashed = stopped === "crash"
    requireFact(crashed, `The owned kill did not end A's running start (${stopped})`)
    const crash = {
      pid: child.process.pid, exit: child.process.exitCode, signal: child.process.signalCode,
      witnessed: await homes.witnessCrashRegistration(child), registration: await entryState(registration),
      read: await registrationLiveness(registration),
    }
    await stage("crash", crash)
    requireFact(same(crash.registration, original), "The crash changed or removed A's registration")
    requireFact(crash.read === "dead",
      `Core's reader judged the killed start's registration ${crash.read}: the fixture is not calibrated (an unreaped child or a reused PID)`)

    // Invalid, unknown: each unjudgeable variant in place of the dead registration, then the original object back.
    const variants = [
      ["bom", "a byte-order mark", (made: EntryState) => fileSize(made) === original.size + 3],
      ["padded", "padded past 64 KiB (still valid JSON)", (made: EntryState) => fileSize(made) === original.size + 64 * 1024],
      ["folder", "a folder in its place", (made: EntryState) => typeof made === "object" && made.kind === "folder"],
    ] as const
    for (const [variant, label, shaped] of variants) {
      const handle = await homes.registrationVariant(child, variant)
      const made = await entryState(registration)
      const read = await registrationLiveness(registration)
      const before = await snap()
      const refused = await escape("disable-startup", { crashedTarget: true })
      const after = await snap()
      await homes.restoreRegistration(handle)
      const restored = { registration: await entryState(registration), stash: await entryState(crashStash(a)),
        read: await registrationLiveness(registration) }
      await stage(`unjudged-${variant}`, { label, made, read, refused, before, after, restored })
      requireFact(shaped(made), `The ${label} variant was not made as planned`)
      requireFact(read === "unknown", `Core's reader judged the registration with ${label} ${read}`)
      requireFact(refusedWith(refused, registrationRefusal(registration)), `With ${label}, the escape did not refuse naming A's registration`)
      requireUnchanged(before.authority, after.authority, `With ${label}, the refused escape changed a file`, [])
      requireFact(same(before.registration, made) && same(after.registration, made) && after.other === "absent" &&
        same(before.stash, after.stash), `With ${label}, the refused escape changed the registration or the names beside it`)
      requireFact(same(restored.registration, original) && restored.stash === "absent" && restored.read === "dead",
        `After ${label}, the original registration did not return exactly`)
    }

    // Invalid: another channel's live registration (this controller's own PID) beside the dead one.
    {
      const handle = await homes.plantRegistration(child, otherName, process.pid)
      const planted = await entryState(other)
      const read = await registrationLiveness(other)
      const before = await snap()
      const refused = await escape("disable-startup", { crashedTarget: true })
      const after = await snap()
      await homes.restoreRegistration(handle)
      const removed = await entryState(other)
      await stage("other-live", { path: other, planted, read, refused, before, after, removed })
      requireFact(read === "unknown", `Core's reader judged the other channel's live registration ${read}`)
      requireFact(refusedWith(refused, registrationRefusal(other)), "Another channel's live registration beside the dead one was not refused by name")
      requireUnchanged(before.authority, after.authority, "The refused escape changed a file", [])
      requireFact(same(before.registration, original) && same(after.registration, original) && same(before.other, planted) &&
        same(after.other, planted) && quiet(before) && quiet(after) && removed === "absent",
        "The refused escape changed a registration, or the planted one was not removed")
    }

    // Valid: disable with the dead registration beside another channel's dead one (the crashed PID).
    const deadHandle = await homes.plantRegistration(child, otherName, crash.pid)
    const deadPlanted = await entryState(other)
    const reads = { other: await registrationLiveness(other), own: await registrationLiveness(registration) }
    const from = Date.now()
    const disableBefore = await snap()
    const disabled = await escape("disable-startup", { crashedTarget: true })
    const to = Date.now()
    const disableAfter = await snap()
    const placed = await startupFiles(a)
    await homes.restoreRegistration(deadHandle)
    const deadRemoved = await entryState(other)
    await stage("disable", { reads, disabled, before: disableBefore, after: disableAfter, placed: placed.names, removed: deadRemoved })
    requireFact(reads.other === "dead" && reads.own === "dead",
      `Core's reader did not judge both dead registrations dead (other ${reads.other}, own ${reads.own})`)
    const value = disabled.result
    const problems = markerProblems(value, { home: a.roots.home, channel: run.channel, from, to, sha256: digest(lookup.lookup!) })
    requireFact(disabled.code === 0 && problems.length === 0,
      `With dead registrations, disable-startup did not place the marker: ${problems.join(", ") || `exit ${disabled.code}`}`)
    const basename = String(object(object(value).reference).basename)
    requireFact(placed.names.includes(basename) && (await placed.bytes(basename)).equals(lookup.lookup!) &&
        placed.lookup?.equals(Buffer.from(`${JSON.stringify(value)}\n`)),
      "The original reference was not quarantined byte-for-byte under the marker")
    requireUnchanged(vaultPart(disableBefore.authority), vaultPart(disableAfter.authority), "disable-startup changed a vault, key or lease file", [])
    requireFact(same(disableBefore.registration, original) && same(disableAfter.registration, original) &&
      same(disableBefore.other, deadPlanted) && same(disableAfter.other, deadPlanted) && quiet(disableBefore) &&
      quiet(disableAfter) && deadRemoved === "absent", "disable-startup changed a dead registration, or the planted one was not removed")

    // Valid: enable with the dead registration alone.
    const enableBefore = await snap()
    const enabled = await escape("enable-startup", { crashedTarget: true })
    const enableAfter = await snap()
    const reopened = await startupFiles(a)
    const out = enabled.result && object(enabled.result)
    const capturedMarker = typeof out?.capturedMarker === "string" && reopened.names.includes(out.capturedMarker)
      ? await reopened.bytes(out.capturedMarker) : undefined
    await stage("enable", { enabled: enabled.result, before: enableBefore, after: enableAfter, names: reopened.names })
    requireFact(enabled.code === 0 && out?.type === "enabled" && out.observation === restored &&
      reopened.lookup?.equals(lookup.lookup!), "With a dead registration, enable-startup did not restore the original lookup")
    requireFact(capturedMarker?.equals(placed.lookup!) === true, "Enable did not keep the marker it replaced")
    requireUnchanged(vaultPart(enableBefore.authority), vaultPart(enableAfter.authority), "enable-startup changed a vault, key or lease file", [])
    requireFact(same(enableBefore.registration, original) && same(enableAfter.registration, original) &&
      enableAfter.other === "absent" && quiet(enableAfter), "enable-startup changed A's dead registration")

    // Valid: the helper's private acts with the dead registration present, each read immediately around it; retire
    // last, as it ends the grant. B is the stopped caller; A is the target.
    const acts = [
      ["renew", () => peerHelper(homes, b, "renew", { target: a, fixtureAncestry: windows, crashedTarget: true })],
      ["enroll", () => peerHelper(homes, b, "enroll", { target: a, fixtureAncestry: windows, crashedTarget: true })],
      ["repair-permissions", () => peerHelper(homes, b, "repair-permissions", { target: a, crashedTarget: true })],
      ["retire", () => peerHelper(homes, b, "retire", { target: a, grant: enrolled.grant, crashedTarget: true })],
    ] as const
    for (const [name, act] of acts) {
      const before = await entryState(registration)
      const result = await act()
      const after = await entryState(registration)
      await stage(`helper-${name}`, { result, before, after })
      const value = result.result ? object(result.result) : undefined
      if (name === "renew")
        requireFact(result.code === 0 && value?.type === "renewed" && value.homeGrantID === enrolled.grant &&
          value.serviceID === enrolled.service, "With a dead registration, renew did not renew A's exact grant")
      else if (name === "enroll")
        requireFact(result.code === 0 && value?.type === "enrolled" && value.reused === true &&
          object(value.reference).homeGrantID === enrolled.grant, "With a dead registration, enroll did not reuse A's exact grant")
      else if (name === "repair-permissions") {
        // Windows' scratch chain refuses the repair at its ancestry, after the preflight registration check passed.
        if (windows) requireFact(repairRefused(result, run.vault, vaultVolume(run.vault)) !== undefined,
          "With a dead registration, Windows repair-permissions did not reach its scratch-chain custody refusal")
        else requireFact(result.code === 0 && value?.type === "permissions-checked",
          "With a dead registration, repair-permissions did not check the vault")
      } else requireFact(result.code === 0 && value?.type === "retired" && value.homeGrantID === enrolled.grant &&
          value.observation === retiredObservation, "With a dead registration, retire did not end A's exact grant")
      requireFact(same(before, original) && same(after, original), `${name} changed A's dead registration`)
    }
    return proved(undefined,
      "A real crash after registration (" + (windows ? "TerminateProcess" : "SIGKILL, reaped") + ") left A's registration; " +
        "Core's reader judged it dead, and disable-startup (beside another channel's dead registration), enable-startup, " +
        "renew, enroll (a reuse), repair-permissions and retire each proceeded with it present",
      "The same bytes while A ran, each unjudgeable variant (a BOM, padded past 64 KiB, a folder in their place) and " +
        "another channel's live registration beside them refused naming that file, with every startup, vault, key and " +
        "lease file and both names unchanged; each act left the registration byte-unchanged, read just before and after",
      { killed: windows ? "TerminateProcess" : "SIGKILL", unjudged: variants.length,
        repair: windows ? "scratch-chain custody refusal" : "checked", unprovedLockBytes })
  })
}

export async function nRun(suite: NSuite, kit: NKit) {
  switch (suite) {
    case "h-lease-hang":
      return leaseHang(kit)
    case "h-helper-target":
      return helperTarget(kit)
    case "h-roots-case":
      return rootsCase(kit)
    case "h-offline-acts":
      return offlineActs(kit)
    case "h-crash-recovery":
      return crashRecovery(kit)
  }
}
