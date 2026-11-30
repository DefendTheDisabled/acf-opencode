// CP-ocp-115 §9.1: CP-ocp-114 §14.21's H-NO-TEST-HOME rows on real homes. Every enrolled start runs the real managed
// service in the ACF launcher's environment shape (no OPENCODE_TEST_HOME; the user profile a separate folder of the
// run), so N's peer home comes from the enrollment reference alone. Every child is owned through `Homes`; every scored
// value is an exact observation (cut streams fenced by a clock beacon, native status, lease probes by owned children,
// stored files, exit codes and stderr). Pure operands are in `nh-operands.ts`.
import { readFile, unlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { HEARTBEAT } from "../../../../../cli/script/interlink-homes-heartbeat"
import type { NthSuite } from "../../../../../cli/script/interlink-homes-suites"
import { requireFact } from "./assert"
import type { Attempt, Pass } from "./cases"
import { controlled, enrolledReference, holdLease, holdRegistryStopped, liveIncarnation, probeLease } from "./control"
import { type Home, type Homes, type Owned, until } from "./home"
import { canonical, entry, profileFolder, writeNew } from "./manifest"
import type { scriptedModel, Side } from "./model"
import { bindingCause, copyBesideCause } from "./n-operands"
import { heldLockReading, leaseRecords, ownLinks, requireUnchanged, thenCleanup, vaultFiles } from "./n-suites"
import {
  activeProblems, beforeBindingProblems, bindingRefusedProblems, bootTrace, busyFreeLockProblems, busyHeldProblems, busyWait, C20,
  C20_RECORD, c20Record, c20RecordProblems, controlCaught, type Cut, environmentProblems, fencedCuts, HEARTBEAT_ORDER, HEARTBEAT_RECORD,
  heartbeatReading, heartbeatRecord, heartbeatRecordProblems, type HeartbeatRole, type HeartbeatStart, type heartbeatVerdict,
  HELPER_KIND_HOLDER, helperExitProblems, LEASE_WINDOW_MS, leaseLockProblems, neverPresent, nthRows, PUBLICATION, REAL_HELPER_LANE,
  REGISTRATION_WATCH, storeBusyCause, TIMING_STARTS, type TimingSample, type TimingStart, timingSample,
} from "./nh-operands"
import { watchPresence } from "./presence"
import { CaseInconclusive, digest } from "./report"
import { unprovedBoot } from "./tranche-operands"

type Model = ReturnType<typeof scriptedModel>
const windows = process.platform === "win32"
const rows = nthRows(windows)

/** What the CP-ocp-115 controller lends an H-NO-TEST-HOME suite. */
export type NthKit = {
  readonly homes: Homes
  readonly model: Model
  readonly attempt: Attempt
  /** The stopped helper's enrolment, Windows through the fixture-ancestry child (N5's accountIdentity checked there). */
  readonly enroll: (home: Home) => Promise<{ readonly result: unknown }>
}

const proved = <A>(value: A, observation: string, control: string, facts?: Pass["facts"]) =>
  ({ value, proof: { observation, control, ...(facts ? { facts } : {}) } })
const record = (homes: Homes, name: string, value: unknown) => writeNew(path.join(homes.run.privateDir, `${name}.json`), value)
const problemsFact = (problems: readonly string[], what: string) => requireFact(!problems.length, `${what}: ${problems.join("; ")}`)

/**
 * One launcher-shaped start on the owned carrier: Windows with the fixture ancestry wrapper, Linux on the real ancestor
 * walk. Returns at authenticated ready with the controller's spawn-to-ready span and the child's whole cut stream up
 * to a clock beacon taken just after ready, so every cut it emitted by then is read; also the child's report of the
 * environment native sees.
 */
async function shapedStart(homes: Homes, home: Home) {
  const carrier = controlled(homes, { type: "boot", fixtureAncestry: windows }, { shape: "launcher" })
  const from = performance.now()
  const child = await homes.start(home, carrier)
  const readyMs = performance.now() - from
  requireFact(!windows || carrier.events.some((event) => event.type === "fixture-ancestry"),
    "The Windows start did not acknowledge the fixture-ancestry wrapper")
  const fence = await carrier.clockBeacon()
  const cuts = fencedCuts(carrier.events, fence)
  requireFact(cuts, "The start's cut stream before its fence is incomplete or out of order")
  problemsFact(environmentProblems(carrier.events, profileFolder(homes.run)), "The child did not see the launcher's environment")
  return { child, carrier, cuts, trace: bootTrace(cuts), readyMs: Math.round(readyMs), fence, startedAt: from }
}
type Started = Awaited<ReturnType<typeof shapedStart>>

/** The started child's cut stream as the carrier delivered it, for `unprovedBoot` and the records. */
const cutEvents = (cuts: readonly Cut[]) => cuts.map((cut) => ({ type: "cut", ...cut }))

/** The plain fixture provision: A (and B for the busy suite) created; A started and stopped unenrolled, writing its database. */
async function provision(kit: NthKit, withB: boolean) {
  const { homes, attempt, model } = kit
  return attempt(rows.provision, async () => {
    const a = await homes.create("FixtureA", homes.run.ports.a, model.config("a"))
    const b = withB ? await homes.create("FixtureB", homes.run.ports.b, model.config("b")) : undefined
    const first = await homes.start(a)
    await homes.stop(first)
    requireFact(!(await entry(a.reference)) && !(await entry(homes.run.vault)), "Plain provision must leave no enrollment")
    return proved({ a, b }, "A's native CLI booted unenrolled in the fixture shape and stopped",
      `No reference or vault before enrollment${withB ? "; B created only as the stopped anchor of the guard and lease holders" : ""}`)
  })
}

async function enrolled(kit: NthKit, a: Home) {
  return kit.attempt(rows.enrolled, async () => {
    const { result } = await kit.enroll(a)
    const value = await enrolledReference(kit.homes, a, result)
    return proved(value, "The stopped helper enrolled A into the fresh vault, creating the account's identity (N5)",
      "Its answer matched the stored reference; no enrolled start had run", { service: digest(value.service) })
  })
}

/** Everything of A's in the vault a start could touch: the registry's bytes and every lease file, raw. */
async function vaultState(homes: Homes) {
  return {
    registry: await vaultFiles(homes.run.vault),
    leases: await vaultFiles(path.join(homes.run.vault, "leases")),
    records: await leaseRecords(homes),
  }
}

/**
 * An active start of the enrolled home: its lease kept, the binding check's one window bound for C20, and its own
 * links line on. Returns the start, running.
 */
async function activeStart(kit: NthKit, home: Home, side: Side, prefix: string, samples: TimingSample[], links = true) {
  const started = await shapedStart(kit.homes, home)
  problemsFact(activeProblems(started.trace, process.platform), "The start was not an active, leased start")
  const sample = timingSample(started.cuts)
  samples.push(sample)
  const own = links ? await ownLinks(home, side, kit.model, prefix) : undefined
  requireFact(!own || own.links.type === "on", `The active start's links line read ${JSON.stringify(own?.links)}, not on`)
  return { ...started, sample, own }
}

/**
 * A launcher-shaped start that must come up natively with links off for `cause` well inside the lease window.
 * `startToLinksOffMs`: from the controller's one start timestamp (just before the start call) to the return of the
 * links read that observed links off, on the controller's monotonic clock; an upper bound on when links were off.
 */
async function offStart(kit: NthKit, home: Home, side: Side, prefix: string, cause: string) {
  const started = await shapedStart(kit.homes, home)
  const own = await ownLinks(home, side, kit.model, prefix)
  const startToLinksOffMs = Math.round(performance.now() - started.startedAt)
  requireFact(own.links.type === "links-off" && own.links.cause === cause,
    `The start's links line read ${JSON.stringify(own.links)}, not links off for ${JSON.stringify(cause)}`)
  requireFact(started.readyMs < LEASE_WINDOW_MS, `Ready after ${started.readyMs} ms: not at once, inside the ${LEASE_WINDOW_MS} ms lease window`)
  return { ...started, own, startToLinksOffMs }
}

/** Stop a start through `Homes`; a graceful stop is exit 0 (`Homes.stop` refuses any other). */
async function stopped(homes: Homes, child: Owned) {
  await homes.stop(child)
  return { exit: child.process.exitCode, signal: child.process.signalCode }
}

const runningRecord = (started: Started) => ({
  pid: started.child.process.pid, birth: started.child.birth, readyMs: started.readyMs, trace: started.trace,
  cuts: started.cuts, fence: started.fence,
})

async function noTestHome(kit: NthKit) {
  const { homes } = kit
  const { a } = await provision(kit, false)
  await enrolled(kit, a)
  const samples: TimingSample[] = []
  const timed: { readonly row: string; readonly sample: TimingSample }[] = []
  const sampled = (row: string, sample: TimingSample) => timed.push({ row, sample })
  // This suite runs under an ordinary load claim: its active starts' C20 windows are kept for information only, whatever
  // the rows' outcome; the verdict is `h-no-test-home-timing`'s alone.
  try {
    await functionalRows(kit, a, samples, sampled)
  } finally {
    // Observational numbers only: no summary or verdict over them is written here.
    await record(homes, "nth-samples", {
      informational: "no C20 verdict here: ordinary load claim, no timing credit (the verdict is h-no-test-home-timing's)",
      clock: "child monotonic, integer ms", starts: timed,
    }).catch(() => undefined)
  }
}

async function functionalRows(kit: NthKit, a: Home, samples: TimingSample[], sampled: (row: string, sample: TimingSample) => void) {
  const { homes, attempt, model } = kit
  await attempt(rows.active, async () => {
    const started = await activeStart(kit, a, "a", "FixtureNTHActive", samples)
    sampled(rows.active.id, started.sample)
    // A failure here leaves the start to `Homes.close`, which stops every child before anything else.
    const live = { probe: await probeLease(homes, started.child, a, windows), records: await leaseRecords(homes) }
    const exit = await stopped(homes, started.child)
    const after = await probeLease(homes, a, a, windows)
    await record(homes, "nth-active", { start: runningRecord(started), own: started.own, live, exit, after })
    // The instrument's positive control for the refusal rows' lock negatives: a lease taken on a free lease cuts a lock.
    problemsFact(leaseLockProblems(started.trace), "The active start's lease lock was not seen in its cut stream")
    requireFact(live.probe.result === "held", "A's lease was not held while the active start ran")
    requireFact(live.records.length === 1 && live.records[0]!.record.kind === "service" &&
        live.records[0]!.record.pid === started.child.process.pid,
      "A's lease diagnostic does not name the running start")
    requireFact(after.result === "free", "A's lease was not free after the stop")
    return proved(undefined,
      "With no OPENCODE_TEST_HOME and the profile a separate folder, enrolled A started, kept its lease and read links on",
      "An owned probe found the lease held while A ran (its diagnostic naming that start) and free after its graceful stop; " +
        "its cut stream showed the lease's lock taken after the binding check, before the kept lease (the lock instrument " +
        "the refusal rows rely on); the child itself reported the test home variable absent and its home folder the run's profile",
      { readyMs: started.readyMs, probeWhileRunning: live.probe.result, probeAfterStop: after.result, leaseLockSeen: started.trace.leaseLock })
  })

  if (!windows)
    await attempt(rows.activeOrdinary, async () => {
      const child = await homes.start(a, homes.launcherStart())
      const result = await thenCleanup(() => homes.stop(child), async () => {
        // The started process's own environment, as the kernel holds it, bound to the owned process: its witnessed birth
        // is the live one just before and just after the read, so the PID named no other process in between.
        await liveIncarnation(homes, child)
        const environ = (await readFile(`/proc/${child.process.pid}/environ`, "utf8")).split("\0")
        await liveIncarnation(homes, child)
        const value = (name: string) => environ.find((item) => item.startsWith(`${name}=`))?.slice(name.length + 1)
        const own = await ownLinks(a, "a", model, "FixtureNTHOrdinary")
        const probe = await probeLease(homes, child, a, windows)
        return { testHome: environ.some((item) => item.startsWith("OPENCODE_TEST_HOME=")), home: value("HOME"), own, probe }
      })
      await record(homes, "nth-active-ordinary", { pid: child.process.pid, birth: child.birth, ...result })
      requireFact(!result.testHome && result.home === profileFolder(homes.run), "The ordinary start's environment is not the launcher's shape")
      requireFact(result.own.links.type === "on", `The ordinary start's links line read ${JSON.stringify(result.own.links)}`)
      requireFact(result.probe.result === "held", "A's lease was not held while the ordinary start ran")
      return proved(undefined, "The plain managed CLI start of enrolled A, launcher-shaped, kept its lease and read links on",
        "Its own /proc environment, read between two checks that the owned process was the same live birth, had no " +
          "OPENCODE_TEST_HOME and HOME the run's profile; an owned probe found the lease held",
        { probeWhileRunning: result.probe.result })
    })

  await attempt(rows.copyBeside, async () => {
    const { home: copy } = await homes.copy(a, "FixtureBeside", (config) => model.copyConfig(config, "a"))
    // Linked first: after A's links line its address publication is done, so the registry has no other writer here.
    const original = await activeStart(kit, a, "a", "FixtureNTHBesideOriginal", samples)
    sampled(`${rows.copyBeside.id} (original)`, original.sample)
    const result = await thenCleanup(() => homes.stop(original.child), async () => {
      const held = [await heldLockReading(homes, original.child.process.pid)]
      const before = await vaultState(homes)
      const heldBefore = await probeLease(homes, original.child, a, windows)
      const off = await offStart(kit, copy, "copy", "FixtureNTHBeside", copyBesideCause)
      const exit = await stopped(homes, off.child)
      const after = await vaultState(homes)
      const heldAfter = await probeLease(homes, original.child, a, windows)
      const still = await liveIncarnation(homes, original.child)
      return { held, before, after, heldBefore, heldAfter, still, off, exit }
    })
    await record(homes, "nth-copy-beside", {
      original: runningRecord(original), copy: runningRecord(result.off), own: result.off.own,
      startToLinksOffMs: result.off.startToLinksOffMs, exit: result.exit, heldBefore: result.heldBefore, heldAfter: result.heldAfter,
      still: result.still, heldLock: result.held, before: result.before, after: result.after,
    })
    problemsFact(beforeBindingProblems(result.off.trace), "The beside copy was not refused before the binding check, taking no lock")
    requireFact(result.exit.exit === 0 && result.exit.signal === null, "The beside copy did not stop with exit 0")
    // `liveIncarnation` refuses unless the original is the same birth still running.
    requireFact(result.heldBefore.result === "held" && result.heldAfter.result === "held" &&
        result.still.pid === original.child.process.pid, "The original was not the one live holder of its lease throughout")
    const unproved = requireUnchanged(result.before, result.after, "The beside copy changed the vault's registry or a lease file", result.held)
    return proved(undefined,
      "A copy of A's folders beside it, on A's reference, started launcher-shaped while A ran: native on, links off at once " +
        "with N's database detail, exit 0",
      "Its cut stream shows no binding check, no lock taken and no kept lease. A held its lease throughout, so an attempt on " +
        "it would cut nothing: that the copy made none follows from the source order (its database check precedes the lease, " +
        "network/bootstrap.ts:96-106), and is consistent with what was observed: A the same live birth holding its lease " +
        "(owned probes before and after) and the registry and every lease file unchanged (bytes of A's own held lock unread, " +
        `so unproved: ${unproved})`,
      { readyMs: result.off.readyMs, startToLinksOffMs: result.off.startToLinksOffMs, exit: result.exit.exit ?? -1 })
  })

  await attempt(rows.copyNested, async () => {
    const { home: nested } = await homes.copy(a, "FixtureNested", (config) => model.copyConfig(config, "a", "b"), [],
      { within: a, port: "b" })
    // The stopped control: A stopped and its lease free (probed before and after), so a lease the copy took before or
    // after its binding check would show as a lock cut (the active row's lease lock is the instrument's positive).
    const freeBefore = await probeLease(homes, a, a, windows)
    const freeControl = await offStart(kit, nested, "b", "FixtureNTHNestedFree", bindingCause)
    const freeExit = await stopped(homes, freeControl.child)
    const freeAfter = await probeLease(homes, a, a, windows)
    const original = await activeStart(kit, a, "a", "FixtureNTHNestedOriginal", samples)
    sampled(`${rows.copyNested.id} (original)`, original.sample)
    const result = await thenCleanup(() => homes.stop(original.child), async () => {
      const held = [await heldLockReading(homes, original.child.process.pid)]
      const before = await vaultState(homes)
      const heldBefore = await probeLease(homes, original.child, a, windows)
      const off = await offStart(kit, nested, "b", "FixtureNTHNested", bindingCause)
      const exit = await stopped(homes, off.child)
      const after = await vaultState(homes)
      const heldAfter = await probeLease(homes, original.child, a, windows)
      const still = await liveIncarnation(homes, original.child)
      return { held, before, after, heldBefore, heldAfter, still, off, exit }
    })
    await record(homes, "nth-copy-nested", {
      freeControl: { ...runningRecord(freeControl), own: freeControl.own, startToLinksOffMs: freeControl.startToLinksOffMs,
        exit: freeExit, probeBefore: freeBefore, probeAfter: freeAfter },
      original: runningRecord(original), copy: runningRecord(result.off), own: result.off.own,
      startToLinksOffMs: result.off.startToLinksOffMs, exit: result.exit, heldBefore: result.heldBefore, heldAfter: result.heldAfter,
      still: result.still, heldLock: result.held, before: result.before, after: result.after,
      disabledResidual: "not set up: the original is not disabled",
    })
    requireFact(freeBefore.result === "free" && freeAfter.result === "free", "A's lease was not free around the stopped control")
    problemsFact(bindingRefusedProblems(freeControl.trace, process.platform),
      "With A's lease free, the nested copy was not refused at its binding check alone, taking no lease")
    problemsFact(bindingRefusedProblems(result.off.trace, process.platform), "While A ran, the nested copy was not refused at its binding check")
    requireFact(freeExit.exit === 0 && result.exit.exit === 0 && result.exit.signal === null, "The nested copy did not stop with exit 0")
    // `liveIncarnation` refuses unless the original is the same birth still running.
    requireFact(result.heldBefore.result === "held" && result.heldAfter.result === "held" &&
        result.still.pid === original.child.process.pid, "The original was not the one live holder of its lease throughout")
    const unproved = requireUnchanged(result.before, result.after, "The nested copy changed the vault's registry or a lease file", result.held)
    return proved(undefined,
      "A copy nested inside A's home folder, on A's reference, started launcher-shaped while A ran: native on, links off at " +
        "once at N1's binding check, exit 0",
      "Stopped control: with A's lease free (owned probes before and after), the copy's one binding check completed and it " +
        "took no lock before or after the check's window (only the guard's own lock inside it on Linux), so it took no lease. " +
        "While A ran: the same refusal and lock layout; A held its lease, so an attempt would cut nothing and none is claimed " +
        "observed; that the copy made none follows from the source order (the binding check precedes the lease) and the " +
        "control, and is consistent with what was observed: ready at once, not after a contention window, A the same live " +
        "birth holding its lease (owned probes before and after) and the registry and every lease file unchanged (bytes of " +
        `A's own held lock unread, so unproved: ${unproved}). The disabled-startup residual is not set up (A is not disabled)`,
      { readyMs: result.off.readyMs, startToLinksOffMs: result.off.startToLinksOffMs, freeControlReadyMs: freeControl.readyMs,
        freeControlStartToLinksOffMs: freeControl.startToLinksOffMs })
  })

  let home = a
  for (const [row, base] of [[rows.renamedData, "data"], [rows.renamedState, "state"]] as const) {
    await attempt(row, async () => {
      // A's lease probed free just before the rename and just after the restore, with no other owned child alive in
      // between but the start: free when it ran, so a lease it took around its check would show as a lock cut. (The
      // probe child runs in the fixture's own shape, which knows only A's first folder names: so not while renamed.)
      const freeBefore = await probeLease(homes, home, home, windows)
      const renamed = await homes.renameRoot(home, base)
      home = renamed
      // A failure leaves the start to `Homes.close`, which stops every child and then moves the folder back.
      const off = await offStart(kit, renamed, "a", `FixtureNTHRenamed${base}`, bindingCause)
      const offExit = await stopped(homes, off.child)
      home = await homes.restoreRoot(renamed)
      const freeAfter = await probeLease(homes, home, home, windows)
      const restored = await activeStart(kit, home, "a", `FixtureNTHRestored${base}`, samples)
      sampled(`${row.id} (restored)`, restored.sample)
      const restoredExit = await stopped(homes, restored.child)
      await record(homes, `nth-renamed-${base}`, {
        renamed: { folder: path.join(a.roots.home, `${base}-renamed`), ...runningRecord(off), own: off.own,
          startToLinksOffMs: off.startToLinksOffMs, exit: offExit, probeBefore: freeBefore, probeAfter: freeAfter },
        restored: { ...runningRecord(restored), own: restored.own, exit: restoredExit },
      })
      requireFact(freeBefore.result === "free" && freeAfter.result === "free", "A's lease was not free before the rename and after the restore")
      problemsFact(bindingRefusedProblems(off.trace, process.platform),
        `With its ${base} folder renamed, A was not refused at its binding check alone, taking no lease`)
      return proved(undefined,
        `A's ${base} folder renamed, the launcher pointed at the new name: native on, links off with N1's binding text, ` +
          "before any lease",
        "With A's lease free (owned probes just before the rename and just after the restore, no other owned child alive " +
          "between), its one binding check completed and it took no lock before or " +
          "after the check's window (only the guard's own lock inside it on Linux), so it took no lease; the text was " +
          `${JSON.stringify(off.own.links.type === "links-off" ? off.own.links.cause : "")}. Restored, A started active and linked`,
        { readyMs: off.readyMs, startToLinksOffMs: off.startToLinksOffMs })
    })
  }

}

/**
 * C20 alone, under an exclusive timing claim: enrolled A started launcher-shaped `TIMING_STARTS` times, each an active
 * start that keeps its lease and reads links on, stopped between; each start's one binding-check window is a sample.
 */
/**
 * One C20 start, recorded as it goes: attempted when pushed, its fenced stream and sample once started, completed only
 * once active, linked and gracefully stopped. A failure is kept on the entry and rethrown.
 */
/**
 * One start's cut stream read again once its links line reads on, for boot publication (reported only). `complete`
 * means the stream from sequence 1 to a second clock beacon is contiguous; a broken one is kept as not complete and
 * never changes C20's outcome.
 */
type Publication = {
  readonly start: number
  readonly pid?: number
  readonly birth: unknown
  readonly complete: boolean
  readonly fence: unknown
  readonly cuts: readonly Cut[] | null
}

async function timedStart(kit: NthKit, a: Home, starts: TimingStart[], publications: Publication[]) {
  const entry: TimingStart = { start: starts.length + 1, completed: false }
  starts.push(entry)
  try {
    const started = await shapedStart(kit.homes, a)
    Object.assign(entry, { pid: started.child.process.pid, birth: started.child.birth ?? null, readyMs: started.readyMs,
      cuts: started.cuts, sample: timingSample(started.cuts) })
    await thenCleanup(() => stopped(kit.homes, started.child), async () => {
      problemsFact(activeProblems(started.trace, process.platform), "The start was not an active, leased start")
      const own = await ownLinks(a, "a", kit.model, `FixtureNTHTiming${entry.start}`)
      requireFact(own.links.type === "on", `The active start's links line read ${JSON.stringify(own.links)}, not on`)
      // Publication follows ready on Linux, so the C20 fence can end before it: read the stream again now links are on.
      const linked = await started.carrier.clockBeacon().catch(() => undefined)
      const through = linked ? fencedCuts(started.carrier.events, linked) : undefined
      publications.push({ start: entry.start, pid: started.child.process.pid, birth: started.child.birth ?? null,
        complete: through !== undefined, fence: linked ?? null, cuts: through ?? null })
    })
    entry.completed = true
  } catch (error) {
    entry.failure = error instanceof Error ? error.message : String(error)
    throw error
  }
}

/**
 * C20 alone, under an exclusive timing claim: enrolled A started launcher-shaped `TIMING_STARTS` times, each an active
 * start that keeps its lease and reads links on, stopped between; each start's one binding-check window is a sample.
 * The private record `C20_RECORD` keeps every attempted start (its ordinal, completion, PID and birth witness, and its
 * raw fenced cuts: name, sequence, child-clock mono, action) and the verdict with the row-local `rowDisposition`; on a
 * pass its SHA-256 is the row's `recordSha256` fact. A record failing `c20RecordProblems` is not written under that name.
 */
async function noTestHomeTiming(kit: NthKit) {
  const { homes, attempt } = kit
  const { a } = await provision(kit, false)
  await enrolled(kit, a)
  const starts: TimingStart[] = []
  const publications: Publication[] = []
  const file = path.join(homes.run.privateDir, `${C20_RECORD}.json`)
  await attempt(rows.timing, async () => {
    let failure: string | undefined
    let judged: ReturnType<typeof c20Record> | undefined
    let malformed: string[] = []
    try {
      for (let index = 0; index < TIMING_STARTS; index++) await timedStart(kit, a, starts, publications)
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
      throw error
    } finally {
      judged = c20Record(starts, failure)
      const content = {
        suite: "h-no-test-home-timing", row: rows.timing.id, run: homes.run.id,
        bound: { spanMaxMs: C20.spanMaxMs, spanNoneMs: C20.spanNoneMs, minSamples: C20.minSamples, holdBounded: false },
        clock: "child monotonic, integer ms; span = binding-checked minus binding-check, hold = binding-checked minus guard-acquired",
        planned: TIMING_STARTS, ...judged, starts,
      }
      // A record that breaks its own validity is never written under the C20 name: it is kept beside it, refused.
      malformed = c20RecordProblems(content)
      const written = malformed.length
        ? record(homes, `${C20_RECORD}-refused`, { ...content, refused: malformed })
        : record(homes, C20_RECORD, content)
      // The record of a failed schedule, or a refused one, is best effort; the case's own failure is what stands.
      await (failure === undefined && !malformed.length ? written : written.catch(() => undefined))
      // Boot publication is reported, not scored here; its record never changes C20's outcome.
      await record(homes, "nth-c20-publication", {
        suite: "h-no-test-home-timing", run: homes.run.id,
        reportedOnly: "Boot publication per start: each completed start's cut stream read again once its links line read on",
        clock: "child monotonic, integer ms", starts: publications,
      }).catch(() => undefined)
    }
    if (malformed.length)
      throw new CaseInconclusive(`C20: the timing record is malformed and was not written as ${C20_RECORD}.json: ${malformed.join("; ")}`)
    const recordSha256 = digest(await readFile(file))
    const verdict = judged!.verdict
    if (verdict.result === "inconclusive") throw new CaseInconclusive(`C20: ${verdict.reason} (record ${C20_RECORD}.json sha256 ${recordSha256})`)
    requireFact(verdict.result === "passed", `C20: ${verdict.reason} (record ${C20_RECORD}.json sha256 ${recordSha256})`)
    return proved(undefined, `C20 on ${verdict.samples} active launcher-shaped starts: ${verdict.reason}`,
      "Each window is one binding check, its completion and the one guard cut between them, in the child's own clock; " +
        "the hold is reported, not bounded. The private record keeps every start's fenced cut stream and the same verdict",
      { samples: verdict.samples, spanMaxMs: verdict.spanMaxMs ?? -1, holdMaxMs: verdict.holdMaxMs ?? -1,
        attempted: judged!.attempted, completed: judged!.completed, record: `${C20_RECORD}.json`, recordSha256 })
  })
}

/** From owned launch to the heartbeat's report: normal setup to the lease, plus the heartbeat's own cap and a margin. */
const HEARTBEAT_REPORT_WAIT_MS = 45_000 + HEARTBEAT.capUs / 1000 + 15_000

/**
 * One heartbeat start, recorded as it goes: a launcher-shaped launch with the service-loop heartbeat (and, for the two
 * controls, the control's block awaited at the window's start). Nothing from the controller reaches the child until its
 * heartbeat has reported: no readiness request, clock beacon or status read can fall in the measured window. Only then
 * is the same exact child proved ready, its whole cut stream read to a fresh clock beacon (the launcher environment and
 * an active, leased start shown), its links line read on, and its report read against that stream. Completed only once
 * stopped gracefully.
 */
async function heartbeatStart(kit: NthKit, a: Home, starts: HeartbeatStart[], role: HeartbeatRole) {
  const { homes } = kit
  const entry: HeartbeatStart = { start: starts.length + 1, role, completed: false }
  starts.push(entry)
  try {
    const carrier = controlled(homes, { type: "boot", fixtureAncestry: windows, heartbeat: role === "measured" ? {} : { control: role } },
      { shape: "launcher" })
    const from = performance.now()
    const child = await homes.launch(a, carrier)
    Object.assign(entry, { pid: child.process.pid, birth: child.birth ?? null })
    await thenCleanup(() => stopped(homes, child), async () => {
      const report = await until(async () => {
        if (child.process.exitCode !== null || child.process.signalCode !== null) throw new Error("The heartbeat start exited before its report")
        return carrier.events.find((event) => event.type === "heartbeat")
      }, HEARTBEAT_REPORT_WAIT_MS, "the service heartbeat's report")
      entry.reportMs = Math.round(performance.now() - from)
      await homes.ready(a, child)
      entry.readyMs = Math.round(performance.now() - from)
      requireFact(!windows || carrier.events.some((event) => event.type === "fixture-ancestry"),
        "The Windows start did not acknowledge the fixture-ancestry wrapper")
      const fence = await carrier.clockBeacon()
      const cuts = fencedCuts(carrier.events, fence)
      requireFact(cuts, "The start's cut stream through its publication is incomplete or out of order")
      problemsFact(environmentProblems(carrier.events, profileFolder(homes.run)), "The child did not see the launcher's environment")
      const { problems, reading } = heartbeatReading(report, cuts!, role)
      Object.assign(entry, { cuts, fence: { cursor: fence.cursor, cutSequence: fence.cutSequence, at: fence.at, mono: fence.mono },
        heartbeat: report, ...(reading ? { reading } : {}), problems })
      problemsFact(activeProblems(bootTrace(cuts!), process.platform), "The start was not an active, leased start")
      const own = await ownLinks(a, "a", kit.model, `FixtureNTHBeat${entry.start}`)
      requireFact(own.links.type === "on", `The active start's links line read ${JSON.stringify(own.links)}, not on`)
    })
    entry.completed = true
  } catch (error) {
    entry.failure = error instanceof Error ? error.message : String(error)
    throw error
  }
}

/**
 * C20(c)'s boot publication alone, under an exclusive timing claim: enrolled A started launcher-shaped as the no-op
 * control, six measured starts and the known-delay control (`HEARTBEAT_ORDER`), each active, linked and stopped
 * between. The private record `HEARTBEAT_RECORD` keeps every attempted start's raw heartbeat report and fenced stream,
 * their reading and the verdict; a record failing `heartbeatRecordProblems` is kept beside it, refused. On a pass its
 * SHA-256 is the row's `recordSha256` fact.
 */
async function noTestHomeHeartbeat(kit: NthKit) {
  const { homes, attempt } = kit
  const { a } = await provision(kit, false)
  await enrolled(kit, a)
  const starts: HeartbeatStart[] = []
  const file = path.join(homes.run.privateDir, `${HEARTBEAT_RECORD}.json`)
  await attempt(rows.heartbeat, async () => {
    let failure: string | undefined
    let judged: ReturnType<typeof heartbeatRecord> | undefined
    let malformed: string[] = []
    try {
      for (const role of HEARTBEAT_ORDER) await heartbeatStart(kit, a, starts, role)
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
      throw error
    } finally {
      judged = heartbeatRecord(starts, failure)
      const content = {
        suite: "h-no-test-home-heartbeat", row: rows.heartbeat.id, run: homes.run.id,
        bound: PUBLICATION, instrument: HEARTBEAT, order: HEARTBEAT_ORDER,
        clock: "heartbeat: process.hrtime.bigint, integer microseconds after its origin; cuts: the same clock, integer milliseconds",
        planned: HEARTBEAT_ORDER.length, ...judged, starts,
      }
      malformed = heartbeatRecordProblems(content, failure)
      const written = malformed.length
        ? record(homes, `${HEARTBEAT_RECORD}-refused`, { ...content, refused: malformed })
        : record(homes, HEARTBEAT_RECORD, content)
      await (failure === undefined && !malformed.length ? written : written.catch(() => undefined))
    }
    if (malformed.length)
      throw new CaseInconclusive(`C20(c): the heartbeat record is malformed and was not written as ${HEARTBEAT_RECORD}.json: ${malformed.join("; ")}`)
    const recordSha256 = digest(await readFile(file))
    const verdict = judged!.verdict
    if (verdict.result === "inconclusive") throw new CaseInconclusive(`C20(c): ${verdict.reason} (record ${HEARTBEAT_RECORD}.json sha256 ${recordSha256})`)
    requireFact(verdict.result === "passed", `C20(c): ${verdict.reason} (record ${HEARTBEAT_RECORD}.json sha256 ${recordSha256})`)
    const passed = verdict as ReturnType<typeof heartbeatVerdict>
    return proved(undefined, `C20(c) boot publication on ${passed.samples} measured starts: ${passed.reason}${passed.note ? `; ${passed.note}` : ""}`,
      "Each start's heartbeat covers its publication window from before it opens to after it closes, and nothing from the " +
        "controller reached the child before its report; the no-op control's own turn is the baseline and the known delay " +
        "reads about its block. The private record keeps every raw report, fence and stream",
      { samples: passed.samples, gapMaxMs: passed.gapMaxMs ?? -1, wholeMaxUs: passed.wholeMaxUs ?? -1, insideMaxUs: passed.insideMaxUs ?? -1,
        noOpTurnUs: passed.controls.find((control) => control.role === "no-op")?.gapUs ?? -1,
        knownDelayTurnUs: passed.controls.find((control) => control.role === "known-delay")?.gapUs ?? -1,
        attempted: judged!.attempted, completed: judged!.completed, record: `${HEARTBEAT_RECORD}.json`, recordSha256 })
  })
}

async function noTestHomeBusy(kit: NthKit) {
  const { homes, attempt } = kit
  const { a, b } = await provision(kit, true)
  await enrolled(kit, a)
  const anchor = b!

  await attempt(rows.busyFree, async () => {
    const guard = await holdRegistryStopped(homes, anchor, windows, 60_000)
    const result = await thenCleanup(() => guard.release(), async () => {
      // `offStart` reads links off for store-busy, timed from one controller start timestamp.
      const started = await offStart(kit, a, "a", "FixtureNTHBusyFree", storeBusyCause)
      return thenCleanup(() => homes.stop(started.child), async () => {
        const probe = await probeLease(homes, started.child, a, windows)
        return { started, probe }
      })
    })
    const released = await guard.release()
    const { started, probe } = result
    const unproved = unprovedBoot(cutEvents(started.cuts))
    const locks = busyFreeLockProblems(started.cuts)
    const names = started.cuts.map((cut) => cut.name)
    const first = started.cuts.find((cut) => cut.name === "n.store.binding-check")
    const last = names.lastIndexOf("n.store.binding-check")
    const taken = started.cuts.slice(last + 1).find((cut) => cut.name === "n.store.lock-acquired")
    await record(homes, "nth-busy-free", {
      guard: released, start: runningRecord(started), own: started.own, startToLinksOffMs: started.startToLinksOffMs, probe, unproved,
      locks, childClock: { firstCheckMono: first?.mono ?? null, leaseTakenMono: taken?.mono ?? null },
    })
    problemsFact(unproved.problems, "The start under the held guard was not N1's unproved, lease-fenced start")
    problemsFact(locks, "The start did not take exactly the fenced free lease, after its busy setup attempts")
    requireFact(probe.result === "free", "A's lease was not free after the unproved start let it go")
    return proved(undefined,
      "With the vault's registry guard held past the 2 s setup wait and no lease holder, A started natively with links off, store-busy",
      `Its cut stream shows ${unproved.checks} busy binding checks, none completed, no lock during them, exactly one lock ` +
        "after the last (the free lease taken to fence) and no kept lease; an owned probe then found A's lease free while A ran. " +
        "startToLinksOffMs is the controller's start call to the links read that saw links off; checkToLeaseMs is informational, " +
        "in the child's clock",
      { readyMs: started.readyMs, startToLinksOffMs: started.startToLinksOffMs, checks: unproved.checks,
        checkToLeaseMs: first && taken ? taken.mono - first.mono : -1 })
  })

  await attempt(rows.busyHelper, async () => {
    const hold = await holdLease(homes, anchor, a, windows, true, 90_000)
    const control = path.join(homes.run.privateDir, "nth-registration-control.tmp")
    const exited = await thenCleanup(() => hold.release(), async () => {
      const records = await leaseRecords(homes)
      const diagnostic = records.find((item) => item.record.pid === hold.pid)?.record
      requireFact(records.length === 1 && diagnostic && diagnostic.kind === "helper",
        "A's one lease diagnostic does not name the owned helper-kind holder")
      // A's registration name watched from before the start is spawned (so before its plan is admitted) until after its
      // exit, its folder a plain one before and after (the watch's `lstat` follows no link at the name itself). Beside
      // it, the same watch on a control name the controller makes and removes once, about 200 ms, during the wait: the
      // watch must catch that, or its negative is not calibrated under this load.
      const folder = path.dirname(a.registration)
      requireFact((await canonical(folder, "folder")) === folder, "A's state folder is not its plain fixture folder")
      const watched = watchPresence(a.registration, REGISTRATION_WATCH.intervalMs)
      const controlWatch = watchPresence(control, REGISTRATION_WATCH.intervalMs)
      // The control's interval in the control watch's frame: from before its create began to after its removal ended.
      const transient = (async () => {
        await Bun.sleep(3_000)
        const madeMs = Math.floor(performance.now() - controlWatch.began)
        await writeFile(control, "{}", { flag: "wx" })
        await Bun.sleep(200)
        await unlink(control)
        const removedMs = Math.ceil(performance.now() - controlWatch.began)
        return { type: "made and removed" as const, madeMs, removedMs }
      })().catch((error: Error) => ({ type: "failed" as const, reason: error.message }))
      const carrier = controlled(homes, { type: "boot", fixtureAncestry: windows, returnFence: true }, { shape: "launcher" })
      const outcome = await homes.startToExit(a, carrier, 60_000).then((value) => ({ value }), (error: unknown) => ({ error }))
      const registration = await watched.stop()
      const controlTransient = await transient
      const controlSeen = await controlWatch.stop()
      if ("error" in outcome) throw outcome.error
      requireFact((await canonical(folder, "folder")) === folder, "A's state folder is no longer its plain fixture folder")
      const still = await liveIncarnation(homes, hold.child)
      return { records, diagnostic, carrier, result: outcome.value, registration, controlSeen, controlTransient, still }
    })
    const released = await hold.release()
    const { result, carrier } = exited
    // The run's terminal fence: the child's clock when the native run returned, and how many cuts it had emitted, so the
    // stream up to it is complete and its absent cuts are a complete negative.
    const returned = carrier.returned()
    const cuts = returned ? fencedCuts(carrier.events, returned) : undefined
    const wait = cuts && returned ? busyWait(cuts, returned.mono) : undefined
    const registration = neverPresent(exited.registration, REGISTRATION_WATCH.resolutionMs)
    const controlCheck = controlCaught(exited.controlSeen, exited.controlTransient, REGISTRATION_WATCH.resolutionMs)
    await record(homes, "nth-busy-helper", {
      holderKind: HELPER_KIND_HOLDER, realHelper: REAL_HELPER_LANE,
      hold: { pid: hold.pid, born: hold.born, holder: hold.holder, released }, diagnostic: exited.diagnostic,
      start: { pid: result.child.process.pid, birth: result.child.birth, witness: result.witness, code: result.code,
        stdout: result.stdout, stderr: result.stderr, endToEndMs: result.endToEndMs, events: carrier.events },
      returned: returned ?? null, wait: wait ?? null,
      registrationWatch: { ...exited.registration, ...REGISTRATION_WATCH, judged: registration },
      controlWatch: { ...exited.controlSeen, transient: exited.controlTransient, judged: controlCheck },
    })
    requireFact(!windows || carrier.events.some((event) => event.type === "fixture-ancestry"),
      "The Windows start did not acknowledge the fixture-ancestry wrapper")
    problemsFact(environmentProblems(carrier.events, profileFolder(homes.run)), "The child did not see the launcher's environment")
    problemsFact(helperExitProblems(result, { home: a.roots.home, pid: hold.pid, diagnostic: exited.diagnostic! }),
      "The start did not end in the lease deadline naming the helper")
    problemsFact(registration.problems, "A's registration name was not absent while the helper held A's lease")
    requireFact(exited.still.pid === hold.pid, "The holder did not stay live through the start's window")
    if (!returned) throw new CaseInconclusive("The start's run sent no terminal fence: its cut stream is not known complete")
    requireFact(returned.outcome === "returned" && returned.exitCode === 75, "The run's own return was not the busy return with exit 75")
    if (!cuts) throw new CaseInconclusive("The start's cut stream up to its run's return is incomplete or out of order")
    problemsFact(busyHeldProblems(cuts), "The start's complete stream is not busy attempts with no lock, completion or kept lease")
    if (!wait || wait.type === "inconclusive") throw new CaseInconclusive(`The wait has no start: ${wait?.reason ?? "no stream"}`)
    problemsFact(wait.problems, "The start's wait in its own clock was not the 2 s setup wait and the 15 s window")
    if (controlCheck.length)
      throw new CaseInconclusive(`The registration watch did not catch its own control transient: ${controlCheck.join("; ")}`)
    if (registration.lost) throw new CaseInconclusive(`A's registration watch lost observations: ${registration.lost}`)
    const retried = await activeStart(kit, a, "a", "FixtureNTHBusyRetry", [])
    const retriedExit = await stopped(homes, retried.child)
    await record(homes, "nth-busy-helper-retry", { ...runningRecord(retried), own: retried.own, exit: retriedExit })
    return proved(undefined,
      `With ${HELPER_KIND_HOLDER} holding A's lease and the registry guard, A's start ended in exit 75 after the 2 s setup ` +
        `wait and its 15 s window, naming that helper; no registration observed at the stated resolution ` +
        `(${exited.registration.maxBracketMs} ms); the pinned busy return precedes native registration`,
      `A's registration name was absent at all ${exited.registration.observations} observations, from before the start was ` +
        `spawned until after it exited: a ${REGISTRATION_WATCH.intervalMs} ms poll whose largest bracket, from one read's start ` +
        `to the next read's completion, was ${exited.registration.maxBracketMs} ms (the poll-start interval at most ` +
        `${exited.registration.maxStartIntervalMs} ms); a presence shorter than that could fall between reads, so polling ` +
        "does not prove uninterrupted absence. The same kind of watch saw a ~200 ms control present within its own " +
        "interval. That no registration is made at all is the source's: the busy return (cli/src/server-process.ts:121-125) " +
        "returns before `start` (:128), whose listener registers (:178-187). Its complete cut " +
        `stream up to its run's return shows ${wait.attempts} busy setup attempts, no lock, none completed and no kept lease; ` +
        `in its own clock the first attempt to the return took ${wait.totalMs} ms (at least 2 s + 15 s) and the last ` +
        `attempt to the return ${wait.afterLastCheckMs} ms (at least the 15 s window; the 2 s / 15 s split is the source's, ` +
        "no cut marks the first contention). The busy line repeats the lease's own diagnostic read just before and names " +
        `the holder child's PID; released, the next launcher-shaped start kept its lease and read links on. Not covered ` +
        `here: ${REAL_HELPER_LANE}`,
      { exit: result.code, endToEndMs: Math.round(result.endToEndMs), waitMs: wait.totalMs, afterLastCheckMs: wait.afterLastCheckMs,
        firstToLastCheckMs: wait.firstToLastCheckMs, registrationObservations: exited.registration.observations,
        registrationMaxBracketMs: exited.registration.maxBracketMs, registrationMaxStartIntervalMs: exited.registration.maxStartIntervalMs,
        holder: HELPER_KIND_HOLDER, realHelper: REAL_HELPER_LANE })
  })
}

export async function nthRun(suite: NthSuite, kit: NthKit) {
  switch (suite) {
    case "h-no-test-home":
      return noTestHome(kit)
    case "h-no-test-home-busy":
      return noTestHomeBusy(kit)
    case "h-no-test-home-timing":
      return noTestHomeTiming(kit)
    case "h-no-test-home-heartbeat":
      return noTestHomeHeartbeat(kit)
  }
}
