// CP-ocp-115 §9.1: CP-ocp-114 §14.21's H-NO-TEST-HOME rows as pure operands: the schedules, what each start's cut
// stream must show, C20's timing binder and verdict, and the guard-busy exit. No process effects; the drivers are in
// `nh-suites.ts`.
import { HEARTBEAT, heartbeatControls, type HeartbeatControl } from "../../../../../cli/script/interlink-homes-heartbeat"
import type { NthSuite } from "../../../../../cli/script/interlink-homes-suites"
import { InterlinkNetworkText as text } from "../../../../src/acf/interlink/network/text"
import { holderMismatches, parseBusy } from "./n-operands"
import type { Case } from "./report"

/**
 * C20's pre-lease timing bound, set beforehand by the co-owner (CP-ocp-114 §14.21): over a run's active starts the
 * binding check's span is at most 250 ms and none reaches 1 s; the guard's hold is reported, not bounded. Fewer than
 * `minSamples` bound samples is no verdict.
 */
export const C20 = { spanMaxMs: 250, spanNoneMs: 1_000, minSamples: 5 } as const
/** The product's one lease window (`cli/src/server-process.ts`, `server/src/interlink-peer.ts`). */
export const LEASE_WINDOW_MS = 15_000
/** The timing suite's launcher-shaped active starts, each one C20 sample (at least `C20.minSamples`, with a margin). */
export const TIMING_STARTS = 6

/** Guard busy (b)'s holder, as its row names it: N's real helper cannot be held mid-action without a product seam. */
export const HELPER_KIND_HOLDER =
  "a helper-kind holder: an owned child that takes the home lease as the stopped-home helper does (same holder record)"
/** Where the real stopped-home helper as the lease holder is proved instead. */
export const REAL_HELPER_LANE = "the real stopped-home helper as holder: N's unit lane (server/test/interlink-peer.test.ts)"

/** N1's store-busy cause: the setup wait stayed busy, so the binding is unproved (`network/bootstrap.ts:123-128`). */
export const storeBusyCause = text.failure("store-busy")

export function nthRows(windows: boolean) {
  // Both platforms' starts here are owned carriers (the cut stream C20 reads), as N's held starts are.
  const lane: Case["lane"] = "instrumented"
  const route = windows
    ? "Windows: the fixture-ancestry carrier, launcher environment shape"
    : "ELF Linux: the owned carrier on the real ancestor walk (its cut stream), launcher environment shape"
  const row = (id: string, extra?: string): Case => ({ id, lane, qualification: extra ? `${route}; ${extra}` : route })
  return {
    provision: { id: "Fixture-NTH-Plain-Provision", lane: "ordinary" } as Case,
    enrolled: { id: "Fixture-NTH-Enrolled-A", lane: (windows ? "instrumented" : "ordinary") as Case["lane"] },
    active: row("H-NO-TEST-HOME active"),
    activeOrdinary: {
      id: "H-NO-TEST-HOME active, ordinary CLI", lane: "ordinary",
      qualification: "ELF Linux: the plain managed CLI start (serve --service), launcher environment shape; no cut stream",
    } as Case,
    copyBeside: row("H-NO-TEST-HOME copy beside"),
    copyNested: row("H-NO-TEST-HOME copy nested",
      "the original is not disabled, so its disabled-startup diagnostic residual is not set up"),
    renamedData: row("H-NO-TEST-HOME renamed data"),
    renamedState: row("H-NO-TEST-HOME renamed state"),
    timing: row("H-NO-TEST-HOME pre-lease timing (C20)",
      `${TIMING_STARTS} active starts, each linked, stopped between; the child's own monotonic clock, integer milliseconds; ` +
        "judged against the co-owner's bound set beforehand; exclusive timing claim"),
    heartbeat: row("H-NO-TEST-HOME boot publication heartbeat (C20(c))",
      "a no-op control, six measured active starts and a known-delay control, each linked, stopped between; the " +
        "service thread's setImmediate heartbeat on process.hrtime from the lease through K's state publication; the longest " +
        "loop turn touching the publication window judged against the co-owner's bound set beforehand; exclusive timing claim"),
    busyFree: row("H-NO-TEST-HOME guard busy (a) no lease holder",
      "the vault's real registry guard held by an owned stopped auxiliary past the 2 s setup wait"),
    busyHelper: row("H-NO-TEST-HOME guard busy (b) helper holds the lease",
      `${HELPER_KIND_HOLDER}, and the registry guard; the real helper as holder is N's unit lane`),
  } as const satisfies Record<string, Case>
}

/**
 * Each H-NO-TEST-HOME suite's own cases. Only the timing suite is judged on time (exclusive timing claim); the other two
 * run under an ordinary load claim, `h-no-test-home` recording its active starts' samples for information only.
 */
export function nthSchedule(suite: NthSuite, windows: boolean): readonly Case[] {
  const rows = nthRows(windows)
  switch (suite) {
    case "h-no-test-home":
      return [rows.provision, rows.enrolled, rows.active, ...(windows ? [] : [rows.activeOrdinary]), rows.copyBeside, rows.copyNested,
        rows.renamedData, rows.renamedState]
    case "h-no-test-home-busy":
      return [rows.provision, rows.enrolled, rows.busyFree, rows.busyHelper]
    case "h-no-test-home-timing":
      return [rows.provision, rows.enrolled, rows.timing]
    case "h-no-test-home-heartbeat":
      return [rows.provision, rows.enrolled, rows.heartbeat]
  }
}

type Event = Readonly<Record<string, unknown>>
export type Cut = { readonly name: string; readonly sequence: number; readonly mono: number; readonly action: string }

/**
 * A boot's whole cut stream up to a clock-beacon fence: every cut it emitted, sequences 1 to the fence's count with no
 * gap, in emission order, each with its child-clock time. Undefined when the stream before the fence is incomplete.
 */
export function fencedCuts(events: readonly Event[], fence: { readonly cursor: number; readonly cutSequence: number }) {
  const cuts = events.slice(0, fence.cursor).filter((event) => event.type === "cut")
  if (cuts.length !== fence.cutSequence) return undefined
  const read: Cut[] = []
  for (const [index, cut] of cuts.entries()) {
    const { name, sequence, mono, action } = cut
    if (sequence !== index + 1 || typeof name !== "string" || typeof mono !== "number" || !Number.isSafeInteger(mono) ||
        typeof action !== "string" || (read.length && mono < read.at(-1)!.mono))
      return undefined
    read.push({ name, sequence, mono, action })
  }
  return read
}

/**
 * What a fenced boot's N path did, from its cut stream: binding checks begun (`binding-check`) and completed
 * (`binding-checked`, `network/store.ts:1003-1015`), whether it kept its lease (`n.lease.acquired`,
 * `server/src/interlink-peer.ts:110`), and where every lock it took lies. The boot path has two lock sites, the lease
 * (`store.ts:1069`) and the binding check's own guard (`store.ts:1005,1123`). On Windows only a lock created
 * exclusively cuts (`store.win32.ts:184,460`): the lease's, never the existing-only guard's. On Linux every successful
 * lock cuts (`store.posix.ts:332`), the guard's included. A failed attempt on a held lock cuts nothing on either.
 *
 * The check's guard (`store.ts:1121-1127`) cuts `guard-acquired` once its lock is taken, on both platforms; on Linux the
 * backend's `lock-acquired` (`store.posix.ts:332`) is the last thing its synchronous `lock` does before returning to
 * that cut, so the guard's own lock cut is the one immediately before its `guard-acquired`.
 */
export function bootTrace(cuts: readonly Cut[]) {
  const names = cuts.map((cut) => cut.name)
  const check = names.indexOf("n.store.binding-check")
  const firstChecked = names.indexOf("n.store.binding-checked")
  const end = check < 0 ? -1 : names.indexOf("n.store.binding-checked", check + 1)
  const lastChecked = names.lastIndexOf("n.store.binding-checked")
  const leasedAt = names.indexOf("n.lease.acquired")
  const locks = names.flatMap((name, index) => (name === "n.store.lock-acquired" ? [index] : []))
  const inWindow = (index: number) => end >= 0 && index > check && index < end
  const windowLocks = locks.filter(inWindow)
  return {
    checks: names.filter((name) => name === "n.store.binding-check").length,
    checked: names.filter((name) => name === "n.store.binding-checked").length,
    /** The first completion comes after the first check began (false when either is missing). */
    ordered: check >= 0 && firstChecked > check,
    leased: leasedAt >= 0,
    /** Locks before the first binding check began; every lock, when none began. */
    locksBeforeCheck: locks.filter((index) => check < 0 || index < check).length,
    /** `guard-acquired` cuts inside the first check's window (none when it never completed). */
    guardsInWindow: names.filter((name, index) => name === "n.store.guard-acquired" && inWindow(index)).length,
    /** Locks inside the window that are not immediately followed by a `guard-acquired` cut: no guard's own lock. */
    strayLocksInWindow: windowLocks.filter((index) => names[index + 1] !== "n.store.guard-acquired").length,
    /** Locks inside the first check's window, up to the completion that ends it (none when it never completed). */
    locksInWindow: windowLocks.length,
    /** Locks after the last completed check. */
    locksAfterCheck: lastChecked < 0 ? 0 : locks.filter((index) => index > lastChecked).length,
    /** A lock between the last completed check and the kept lease's cut: the lease's own lock, seen as a cut. */
    leaseLock: leasedAt >= 0 && locks.some((index) => index > lastChecked && index < leasedAt),
  }
}
export type BootTrace = ReturnType<typeof bootTrace>

/** The lock cuts the binding check's own guard makes: one on Linux, none on Windows (see `bootTrace`). */
export const guardLockCuts = (platform: NodeJS.Platform) => (platform === "win32" ? 0 : 1)

/**
 * An active start: one binding check, completed, and the lease kept; and its window well formed, as a refusal's must be
 * (`bindingRefusedProblems`): the check begun before it completed, exactly one `guard-acquired` inside it (the check's
 * own guard, `store.ts:1005,1126`), and inside it only the guard's own lock cuts for `platform`, each immediately before
 * that marker. Locks after the window are the lease's and later registry work's, and are not judged here; no time bound.
 */
export const activeProblems = (trace: BootTrace, platform: NodeJS.Platform) => {
  const one = trace.checks === 1 && trace.checked === 1
  return [
    ...(one ? [] : [`binding checks begun ${trace.checks}, completed ${trace.checked}; expected one each`]),
    ...(trace.leased ? [] : ["the lease was not kept (no n.lease.acquired)"]),
    ...(!one || trace.ordered ? [] : ["the binding check's completion precedes its start"]),
    // With no ordered window there is nothing inside it to judge: the ordering problem above is the finding.
    ...(!one || !trace.ordered || trace.guardsInWindow === 1 ? []
      : [`${trace.guardsInWindow} guard-acquired cut(s) inside the binding check's window; its own guard is exactly one`]),
    ...(!one || !trace.ordered || trace.locksInWindow === guardLockCuts(platform) ? []
      : [`${trace.locksInWindow} lock(s) inside the binding check's window; its own guard makes ${guardLockCuts(platform)} here`]),
    ...(!one || !trace.ordered || !trace.strayLocksInWindow ? []
      : [`${trace.strayLocksInWindow} lock(s) inside the binding check's window not immediately before its guard's marker`]),
  ]
}
/**
 * The lock cut a lease taken on a free lease leaves, on this platform: an active start's lease lock seen between its
 * completed check and its kept lease. The positive control for the refusals' "no lock" negatives.
 */
export const leaseLockProblems = (trace: BootTrace) =>
  trace.leaseLock ? [] : ["no lock cut between the completed binding check and the kept lease: the lease's lock was not seen"]
/**
 * A start refused at N1's binding check (a nested copy, a renamed data or state folder): its one check began and then
 * completed, in that order; inside its window exactly one `guard-acquired` (the check's own guard, `store.ts:1005,1126`)
 * and exactly the guard's own lock cuts for `platform`, each immediately before that guard's marker; no lease kept,
 * and no lock outside the window, before or after it. With the start's lease free, a lease taken before or after the
 * check would show as such a lock; with it held by another, an attempt cuts nothing, so the lock negatives then say
 * only that no lock was taken.
 */
export const bindingRefusedProblems = (trace: BootTrace, platform: NodeJS.Platform) => {
  const one = trace.checks === 1 && trace.checked === 1
  return [
    ...(one ? [] : [`binding checks begun ${trace.checks}, completed ${trace.checked}; expected one each`]),
    ...(!one || trace.ordered ? [] : ["the binding check's completion precedes its start"]),
    ...(!one || !trace.ordered || trace.guardsInWindow === 1 ? []
      : [`${trace.guardsInWindow} guard-acquired cut(s) inside the binding check's window; its own guard is exactly one`]),
    ...(trace.leased ? ["the lease was kept"] : []),
    ...(trace.locksBeforeCheck ? [`${trace.locksBeforeCheck} lock(s) taken before the binding check`] : []),
    ...(trace.locksAfterCheck ? [`${trace.locksAfterCheck} lock(s) taken after the binding check`] : []),
    ...(trace.locksInWindow === guardLockCuts(platform) ? []
      : [`${trace.locksInWindow} lock(s) inside the binding check's window; its own guard makes ${guardLockCuts(platform)} here`]),
    ...(trace.strayLocksInWindow
      ? [`${trace.strayLocksInWindow} lock(s) inside the binding check's window not immediately before its guard's marker`] : []),
  ]
}
/**
 * A start refused before N1's binding check (a beside copy at its database check): no check begun, no lease kept and
 * no lock taken at all. With the original's lease held, an attempt on it would cut nothing: that no attempt was made
 * follows from the source order (the database check precedes the lease), not from this stream.
 */
export const beforeBindingProblems = (trace: BootTrace) => [
  ...(trace.checks || trace.checked ? [`binding checks begun ${trace.checks}, completed ${trace.checked}; expected none`] : []),
  ...(trace.leased ? ["the lease was kept"] : []),
  ...(trace.locksBeforeCheck ? [`${trace.locksBeforeCheck} lock(s) taken`] : []),
]

/** One active start's C20 sample, or why its window is not one. */
export type TimingSample =
  | { readonly type: "sample"; readonly spanMs: number; readonly holdMs: number; readonly check: number; readonly checked: number; readonly guard: number }
  | { readonly type: "inconclusive"; readonly reason: string }

/**
 * C20's binder over one active start's fenced cuts: exactly one `n.store.binding-check`, exactly one
 * `n.store.binding-checked` after it, and exactly one `n.store.guard-acquired` between them, which is that check's own
 * guard (`bindsBeforeLease` takes one guard, `store.ts:1005`, cut at `:1126`). Span is check to checked; hold is guard to
 * checked; both in the child's own clock. Two checks (a busy retry), a missing end, or no or two guard cuts inside the
 * window are no sample. Guard cuts outside the window belong to later registry work (attach, publication).
 */
export function timingSample(cuts: readonly Cut[]): TimingSample {
  const at = (name: string) => cuts.flatMap((cut, index) => (cut.name === name ? [index] : []))
  const checks = at("n.store.binding-check")
  if (checks.length !== 1) return { type: "inconclusive", reason: `${checks.length} binding checks begun; a sample needs exactly one` }
  const start = checks[0]!
  const ends = at("n.store.binding-checked")
  const after = ends.filter((index) => index > start)
  if (ends.length !== 1 || after.length !== 1)
    return { type: "inconclusive", reason: `${ends.length} binding checks completed, ${after.length} after the check; a sample needs exactly one` }
  const end = after[0]!
  const guards = at("n.store.guard-acquired").filter((index) => index > start && index < end)
  if (guards.length !== 1)
    return { type: "inconclusive", reason: `${guards.length} guard cuts inside the check's window; its own guard must be exactly one` }
  const [check, guard, checked] = [cuts[start]!, cuts[guards[0]!]!, cuts[end]!]
  return { type: "sample", spanMs: checked.mono - check.mono, holdMs: checked.mono - guard.mono, check: check.sequence, checked: checked.sequence, guard: guard.sequence }
}

/** C20's verdict over the run's samples: pass, fail with the reason, or inconclusive (too few samples, any unbound). */
export function c20Verdict(samples: readonly TimingSample[]) {
  const bound = samples.flatMap((sample) => (sample.type === "sample" ? [sample] : []))
  const spanMaxMs = bound.length ? Math.max(...bound.map((sample) => sample.spanMs)) : undefined
  const holdMaxMs = bound.length ? Math.max(...bound.map((sample) => sample.holdMs)) : undefined
  const unbound = samples.length - bound.length
  const verdict = unbound
    ? { result: "inconclusive" as const, reason: `${unbound} of ${samples.length} active starts had no bound window` }
    : bound.length < C20.minSamples
      ? { result: "inconclusive" as const, reason: `${bound.length} samples; C20 needs at least ${C20.minSamples}` }
      : bound.some((sample) => sample.spanMs >= C20.spanNoneMs)
        ? { result: "failed" as const, reason: `a binding check span reached ${C20.spanNoneMs} ms` }
        : spanMaxMs! > C20.spanMaxMs
          ? { result: "failed" as const, reason: `the span's maximum ${spanMaxMs} ms exceeds ${C20.spanMaxMs} ms` }
          : { result: "passed" as const, reason: `span maximum ${spanMaxMs} ms within ${C20.spanMaxMs} ms; none reached ${C20.spanNoneMs} ms` }
  return { ...verdict, samples: bound.length, spanMaxMs, holdMaxMs }
}

/** The timing suite's private record (`<privateDir>/nth-c20-timing.json`); its SHA-256 is the timing row's `recordSha256`. */
export const C20_RECORD = "nth-c20-timing"

/**
 * One attempted C20 start, as the timing record keeps it: completed only once active, linked and stopped; its whole
 * fenced cut stream and child-clock values, so each span and hold can be recomputed from the record alone.
 */
export type TimingStart = {
  start: number
  completed: boolean
  pid?: number
  birth?: unknown
  readyMs?: number
  sample?: TimingSample
  cuts?: readonly Cut[]
  failure?: string
}

/** What the record's `verdict.rowDisposition` is, written beside it. */
export const ROW_DISPOSITION_MEANING =
  "The timing row's expected disposition from this verdict alone, written before the run ends. Not the run's final " +
  "result: a later interrupt, source drift or teardown failure can still invalidate the run (cases.ts, report.ts)."

/**
 * The C20 record's counts and verdict: judged over completed starts only, and a schedule that did not complete is
 * failed whatever its samples. `rowDisposition` is the row-local disposition that verdict gives the timing row
 * (`ROW_DISPOSITION_MEANING`), not the run's final result.
 */
export function c20Record(starts: readonly TimingStart[], failure: string | undefined) {
  const completed = starts.filter((start) => start.completed)
  const verdict = failure !== undefined
    ? { result: "failed" as const, reason: `the schedule did not complete: ${failure}` }
    : c20Verdict(completed.map((start): TimingSample => start.sample ?? { type: "inconclusive", reason: "no sample recorded" }))
  return {
    attempted: starts.length,
    completed: completed.length,
    rowDispositionMeaning: ROW_DISPOSITION_MEANING,
    verdict: { ...verdict, rowDisposition: verdict.result === "inconclusive" ? ("invalidated" as const) : verdict.result },
  }
}

const sameSample = (left: TimingSample, right: TimingSample) => JSON.stringify(left) === JSON.stringify(right)

/**
 * The C20 record's own validity, checked before it is written: each start has an integer ordinal equal to its place
 * (1, 2, ...), so unique, and a Boolean `completed`; its kept cuts contiguous from sequence 1 with ticks that never go
 * back; a bound sample's span and hold are non-negative integers with the hold inside the span, and recompute exactly
 * from that start's own cuts; a completed start has its PID, cuts and
 * sample; the counts match the starts; and no two completed starts repeat one witnessed incarnation (PID and birth).
 * A start without a witnessed birth is left to the capture's own incarnation check.
 */
export function c20RecordProblems(record: { readonly attempted: number; readonly completed: number; readonly starts: readonly TimingStart[] }) {
  const problems: string[] = []
  const seen = new Map<string, number>()
  record.starts.forEach((start, index) => {
    const label = `start ${index + 1}`
    if (!Number.isInteger(start.start) || start.start !== index + 1) problems.push(`${label}: ordinal ${JSON.stringify(start.start)} is not ${index + 1}`)
    if (typeof start.completed !== "boolean") problems.push(`${label}: completed ${JSON.stringify(start.completed)} is not a Boolean`)
    const sample = start.sample
    if (sample?.type === "sample") {
      for (const [name, value] of [["spanMs", sample.spanMs], ["holdMs", sample.holdMs]] as const)
        if (!Number.isInteger(value) || value < 0) problems.push(`${label}: ${name} ${JSON.stringify(value)} is not a non-negative integer`)
      if (sample.holdMs > sample.spanMs) problems.push(`${label}: hold ${sample.holdMs} ms exceeds span ${sample.spanMs} ms`)
    }
    // The kept cuts are the fenced stream as read (`fencedCuts`): sequences 1, 2, ... with no gap, integer ticks that
    // never go back.
    const broken = start.cuts?.findIndex((cut, at, all) => cut.sequence !== at + 1 || !Number.isSafeInteger(cut.mono) ||
      (at > 0 && cut.mono < all[at - 1]!.mono))
    if (broken !== undefined && broken >= 0) problems.push(`${label}: its cuts break at position ${broken + 1} (sequence or tick)`)
    if (sample && start.cuts && !sameSample(sample, timingSample(start.cuts)))
      problems.push(`${label}: its sample does not recompute from its own cuts`)
    if (start.completed === true) {
      if (!Number.isInteger(start.pid) || start.pid! <= 0) problems.push(`${label}: completed without a PID`)
      if (!start.cuts) problems.push(`${label}: completed without its cuts`)
      if (!sample) problems.push(`${label}: completed without a sample`)
      if (start.birth !== undefined && start.birth !== null) {
        const key = JSON.stringify([start.pid, start.birth])
        const earlier = seen.get(key)
        if (earlier !== undefined) problems.push(`${label}: repeats start ${earlier}'s incarnation`)
        else seen.set(key, index + 1)
      }
    }
  })
  if (record.attempted !== record.starts.length) problems.push(`attempted ${record.attempted}, but ${record.starts.length} starts`)
  const completed = record.starts.filter((start) => start.completed === true).length
  if (record.completed !== completed) problems.push(`completed ${record.completed}, but ${completed} completed starts`)
  return problems
}

/**
 * C20(c)'s boot publication bound, stated by the co-owner before the data (CP-ocp-114 §14.13; its 2026-11-30 03:44
 * disposition): per enrolled boot, the largest heartbeat gap inside N's publication window (`n.address.before-publish`
 * to `k.publish.after-state`) is at most 250 ms and none reaches 1 s; 100-250 ms passes with the note that the
 * off-thread tail is owed for republish (CP-ocp-114's 1b-own list). The heartbeat's controls must behave: the no-op's
 * own turn is the baseline (at most `toleranceMs`) and its window is as clean as a passing start's; the known delay's
 * block (300 to `delayBlockMaxMs`) reads about 300 ms (its turn at least the block and at most `delayReadMaxMs`), is
 * its window's longest turn, and would fail the bound.
 *
 * Recorded times are floored microseconds, so a recorded interval of d µs lasted more than d-1 and less than d+1 µs.
 * A pass needs every turn touching the window, taken whole, under 250 ms (at most 249,999 µs recorded): a conservative
 * upper bound. A fail needs the part of one turn inside the window over 250 ms (at least 250,002 µs recorded). A long
 * turn that crosses the window's edge without its inside part proving an overrun decides nothing.
 */
export const PUBLICATION = { gapMaxMs: 250, gapNoneMs: 1_000, noteFromMs: 100, measuredStarts: 6, delayMs: HEARTBEAT.delayMs,
  delayBlockMaxMs: 310, delayReadMaxMs: 350, toleranceMs: 50 } as const
/** The largest recorded whole turn that proves a pass, and the smallest recorded inside part that proves a fail. */
export const PASS_MAX_US = PUBLICATION.gapMaxMs * 1_000 - 1
export const FAIL_MIN_US = PUBLICATION.gapMaxMs * 1_000 + 2
const NONE_MIN_US = PUBLICATION.gapNoneMs * 1_000 + 2
/** The heartbeat suite's private record (`<privateDir>/nth-publication-heartbeat.json`). */
export const HEARTBEAT_RECORD = "nth-publication-heartbeat"
export type HeartbeatRole = "measured" | HeartbeatControl
/** The no-op control first, the six measured starts, the known-delay control last: controls bracket the measurement. */
export const HEARTBEAT_ORDER: readonly HeartbeatRole[] = ["no-op", ...Array<HeartbeatRole>(PUBLICATION.measuredStarts).fill("measured"), "known-delay"]

/**
 * One start's heartbeat, read against its own fenced cut stream: the window, its coverage, the longest turn touching it
 * (whole, the pass bound) and the longest part of a turn inside it (the fail bound), the control's block. Integers only:
 * microseconds on the heartbeat's clock, except `windowMonoMs` on the cut stream's integer milliseconds.
 */
export type HeartbeatReading = {
  readonly windowStartUs: number
  readonly windowEndUs: number
  readonly windowUs: number
  readonly windowMonoMs: number
  readonly covered: boolean
  readonly coverage: { readonly firstTickBeforeWindow: boolean; readonly lastTickAfterWindow: boolean }
  /** The longest kept turn touching the window, whole; null when every turn in it was below the kept threshold. */
  readonly wholeMaxUs: number | null
  /** The longest part of a kept turn inside the window; null as above. */
  readonly insideMaxUs: number | null
  readonly longest: { readonly startUs: number; readonly endUs: number; readonly cuts: readonly string[] } | null
  readonly turnsInWindow: number
  readonly small: { readonly count: number; readonly sumUs: number; readonly maxUs: number }
  readonly ticks: number
  readonly block: {
    readonly kind: HeartbeatControl
    readonly requestedMs: number
    readonly beginUs: number
    readonly endUs: number
    readonly blockUs: number
    /**
     * The longest kept turn that could hold the whole block: a conservative bound, since a floored endpoint shared by two
     * turns makes both candidates. Null only when no kept turn could hold it (its turn below the kept threshold).
     */
    readonly gapUs: number | null
    readonly inWindow: boolean
  } | null
}

const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value)
const record_ = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : undefined)
/** Display milliseconds from recorded microseconds. */
export const heartbeatMs = (us: number) => us / 1000

/**
 * The heartbeat's report, validated and read against the start's fenced stream. Its own arithmetic: kept gaps ordered,
 * non-overlapping, at least the threshold and inside the ticks; small gaps below it with count, sum and largest
 * consistent, and enough of them to fill every stretch between kept gaps; kept plus small the ticks' span; ticks one
 * more than gaps; stopped by its tail, after the window's end plus the tail. Its binding: its cuts are the stream's from
 * the one start cut on, consecutive, same names, each reading on the same hrtime clock as that cut's `mono` (no earlier,
 * at most 2 ms later). Exactly one window, in the stream and the heartbeat. A malformed report is refused, never read.
 */
export function heartbeatReading(input: unknown, stream: readonly Cut[], role: HeartbeatRole): { problems: string[]; reading?: HeartbeatReading } {
  const problems: string[] = []
  const report = record_(input)
  if (!report) return { problems: ["no heartbeat report"] }
  for (const [key, expected] of [["type", "heartbeat"], ["stopped", "tail"], ["startAt", HEARTBEAT.startAt], ["windowStart", HEARTBEAT.windowStart],
    ["windowEnd", HEARTBEAT.windowEnd], ["keepUs", HEARTBEAT.keepUs], ["tailUs", HEARTBEAT.tailUs], ["capUs", HEARTBEAT.capUs]] as const)
    if (report[key] !== expected) problems.push(`${key} ${JSON.stringify(report[key])}, not ${JSON.stringify(expected)}`)
  const { originNs, ticks, firstUs, lastUs, sumGapUs, gaps, cuts, control } = report
  const small = record_(report.small)
  if (typeof originNs !== "string" || !/^[0-9]+$/.test(originNs)) problems.push("originNs is not a decimal integer")
  if (!integer(ticks) || ticks < 2) problems.push(`ticks ${JSON.stringify(ticks)}: fewer than two`)
  if (!integer(firstUs) || !integer(lastUs) || firstUs < 0 || lastUs < firstUs) problems.push("first and last ticks are not ordered integers")
  if (!integer(sumGapUs)) problems.push("sumGapUs is not an integer")
  if (!small || Object.keys(small).length !== 3 || !integer(small.count) || !integer(small.sumUs) || !integer(small.maxUs) ||
      small.count < 0 || small.sumUs < 0 || small.maxUs < 0 || small.maxUs >= HEARTBEAT.keepUs)
    problems.push("small gaps are not non-negative integers below the kept threshold")
  if (!Array.isArray(gaps) || gaps.some((gap) => !Array.isArray(gap) || gap.length !== 2 || !integer(gap[0]) || !integer(gap[1])))
    problems.push("gaps are not pairs of integers")
  if (!Array.isArray(cuts) || !cuts.length || cuts.some((cut) => {
    const item = record_(cut)
    return !item || Object.keys(item).length !== 3 || !integer(item.sequence) || typeof item.name !== "string" || !integer(item.us) || item.us < 0
  })) problems.push("the recorded cuts are missing or malformed")
  if (problems.length) return { problems }
  const [first, last, count, sumUs, maxUs] = [firstUs as number, lastUs as number, small!.count as number, small!.sumUs as number, small!.maxUs as number]
  const kept = (gaps as [number, number][]).map(([start, end]) => [start, end] as const)
  for (const [index, [start, end]] of kept.entries()) {
    if (end - start < HEARTBEAT.keepUs) problems.push(`gap ${index + 1} is below the kept threshold`)
    if (start < first || end > last) problems.push(`gap ${index + 1} lies outside the ticks`)
    if (index && start < kept[index - 1]![1]) problems.push(`gap ${index + 1} begins before the previous one ends`)
  }
  if (count === 0 ? sumUs !== 0 || maxUs !== 0 : maxUs > sumUs || sumUs > count * maxUs)
    problems.push(`small gaps: ${count} with sum ${sumUs} µs and largest ${maxUs} µs are impossible together`)
  const span = last - first
  const keptSum = kept.reduce((sum, [start, end]) => sum + end - start, 0)
  if (sumGapUs !== span || keptSum + sumUs !== span) problems.push(`gaps sum ${keptSum} + ${sumUs} µs, recorded ${sumGapUs}, ticks span ${span}`)
  if ((ticks as number) - 1 !== kept.length + count) problems.push(`${ticks} ticks, but ${kept.length} kept and ${count} small gaps`)
  if (!problems.length) {
    // Every stretch between kept turns is filled by small gaps, each at most the largest: enough of them must exist.
    const edges = [first, ...kept.flat(), last]
    let needed = 0
    for (let index = 0; index + 1 < edges.length; index += 2) {
      const free = edges[index + 1]! - edges[index]!
      if (free > 0) needed += maxUs > 0 ? Math.ceil(free / maxUs) : Number.POSITIVE_INFINITY
    }
    if (needed > count) problems.push(`the stretches between kept turns need at least ${needed} small gaps; ${count} recorded`)
  }
  const origin = BigInt(originNs as string)
  const seen = (cuts as Record<string, unknown>[]).map((cut) => ({ sequence: cut.sequence as number, name: cut.name as string, us: cut.us as number }))
  for (const [index, at] of seen.entries()) {
    const previous = seen[index - 1]
    if (previous && (at.sequence !== previous.sequence + 1 || at.us < previous.us)) problems.push(`cut ${index + 1} does not follow the previous one`)
    const own = stream[at.sequence - 1]
    if (!own || own.sequence !== at.sequence || own.name !== at.name) { problems.push(`cut ${index + 1} (${at.sequence} ${at.name}) is not the stream's`); continue }
    const low = (origin + BigInt(at.us) * 1000n) / 1_000_000n
    const high = (origin + BigInt(at.us) * 1000n + 999n) / 1_000_000n
    if (BigInt(own.mono) > high || low - BigInt(own.mono) > 2n) problems.push(`cut ${at.sequence}'s reading is not on its mono ${own.mono}`)
  }
  const named = (name: string) => stream.filter((cut) => cut.name === name)
  if (named(HEARTBEAT.startAt).length !== 1 || seen[0]!.name !== HEARTBEAT.startAt) problems.push("the heartbeat did not start at the stream's one start cut")
  const opens = seen.filter((cut) => cut.name === HEARTBEAT.windowStart)
  const closes = seen.filter((cut) => cut.name === HEARTBEAT.windowEnd)
  if (opens.length !== 1 || closes.length !== 1 || named(HEARTBEAT.windowStart).length !== 1 || named(HEARTBEAT.windowEnd).length !== 1 ||
      closes[0]!.sequence < opens[0]!.sequence) {
    problems.push(`${opens.length} window starts and ${closes.length} ends seen; the window needs exactly one of each, in order, in the stream and the heartbeat`)
    return { problems }
  }
  const [open, close] = [opens[0]!.us, closes[0]!.us]
  if (last < close + HEARTBEAT.tailUs) problems.push("the last tick does not reach the window's end plus the tail")

  // The control's block: present exactly for the controls, its own kind and size.
  let block: HeartbeatReading["block"] = null
  if (role === "measured") { if (control !== null) problems.push("a measured start carries a control") }
  else {
    const item = record_(control)
    const requested = role === "known-delay" ? HEARTBEAT.delayMs : 0
    if (!item || Object.keys(item).length !== 5 || item.kind !== role || item.requestedMs !== requested || !integer(item.scheduledUs) ||
        !integer(item.beginUs) || !integer(item.endUs) || item.beginUs < item.scheduledUs || item.endUs < item.beginUs)
      problems.push(`the ${role} control's block is missing or malformed`)
    else {
      const holding = kept.filter(([start, end]) => start <= (item.beginUs as number) && end >= (item.endUs as number))
      block = {
        kind: role, requestedMs: requested, beginUs: item.beginUs as number, endUs: item.endUs as number,
        blockUs: (item.endUs as number) - (item.beginUs as number),
        gapUs: holding.length ? Math.max(...holding.map(([start, end]) => end - start)) : null,
        inWindow: (item.scheduledUs as number) >= open && (item.endUs as number) <= close,
      }
    }
  }
  if (problems.length) return { problems }

  const touching = kept.filter(([start, end]) => start < close && end > open)
  const inside = (gap: readonly [number, number]) => Math.min(gap[1], close) - Math.max(gap[0], open)
  const longest = touching.reduce<(readonly [number, number]) | undefined>((max, gap) => (!max || gap[1] - gap[0] > max[1] - max[0] ? gap : max), undefined)
  const coverage = { firstTickBeforeWindow: first < open, lastTickAfterWindow: last > close }
  return {
    problems,
    reading: {
      windowStartUs: open, windowEndUs: close, windowUs: close - open,
      windowMonoMs: stream[closes[0]!.sequence - 1]!.mono - stream[opens[0]!.sequence - 1]!.mono,
      covered: coverage.firstTickBeforeWindow && coverage.lastTickAfterWindow, coverage,
      wholeMaxUs: longest ? longest[1] - longest[0] : null,
      insideMaxUs: touching.length ? Math.max(...touching.map(inside)) : null,
      longest: longest ? { startUs: longest[0], endUs: longest[1], cuts: seen.filter((cut) => cut.us >= longest[0] && cut.us <= longest[1]).map((cut) => cut.name) } : null,
      turnsInWindow: touching.length, small: { count, sumUs, maxUs }, ticks: ticks as number, block,
    },
  }
}

/** One attempted heartbeat start, as the record keeps it: its role, the raw report and fenced stream, and their reading. */
export type HeartbeatStart = {
  start: number
  role: HeartbeatRole
  completed: boolean
  pid?: number
  birth?: unknown
  /** From the owned launch: the report's arrival, then authenticated readiness (both controller milliseconds). */
  reportMs?: number
  readyMs?: number
  cuts?: readonly Cut[]
  /** The clock beacon that closed `cuts`: every cut emitted by then is in them. */
  fence?: { readonly cursor: number; readonly cutSequence: number; readonly at: number; readonly mono: number }
  heartbeat?: unknown
  reading?: HeartbeatReading
  problems?: readonly string[]
  failure?: string
}

/** Why a control did not behave, or undefined when it did. */
export function controlProblem(role: HeartbeatControl, reading: HeartbeatReading | undefined) {
  if (!reading) return `the ${role} control has no reading`
  if (!reading.covered) return `the ${role} control's window is not covered by its heartbeat`
  const block = reading.block
  if (!block || block.kind !== role || !block.inWindow) return `the ${role} control's block is not inside its window`
  if (role === "no-op") {
    if ((block.gapUs ?? 0) > PUBLICATION.toleranceMs * 1000) return `the no-op control's own turn read ${heartbeatMs(block.gapUs!)} ms, above ${PUBLICATION.toleranceMs} ms`
    if ((reading.wholeMaxUs ?? 0) > PASS_MAX_US) return `the no-op control's window holds a ${heartbeatMs(reading.wholeMaxUs!)} ms turn, not a passing start's`
    return undefined
  }
  if (block.blockUs < PUBLICATION.delayMs * 1000 || block.blockUs > PUBLICATION.delayBlockMaxMs * 1000)
    return `the known delay blocked ${heartbeatMs(block.blockUs)} ms, not ${PUBLICATION.delayMs}-${PUBLICATION.delayBlockMaxMs} ms`
  if (block.gapUs === null || block.gapUs < block.blockUs || block.gapUs > PUBLICATION.delayReadMaxMs * 1000)
    return `the known delay of ${heartbeatMs(block.blockUs)} ms read ${block.gapUs === null ? "no kept turn" : `${heartbeatMs(block.gapUs)} ms`}, not about ${PUBLICATION.delayMs} ms`
  if (reading.wholeMaxUs !== block.gapUs) return `the known delay's turn (${heartbeatMs(block.gapUs)} ms) is not the window's longest (${heartbeatMs(reading.wholeMaxUs ?? 0)} ms)`
  if ((reading.insideMaxUs ?? 0) < FAIL_MIN_US) return `the known delay's turn inside the window (${heartbeatMs(reading.insideMaxUs ?? 0)} ms) would not fail the bound`
  return undefined
}

/**
 * The heartbeat verdict, from completed starts. FAIL: a covered measured start whose turn's part inside the window
 * proves an overrun, whatever else holds (a heartbeat gap is never longer than the thread really ran). PASS: all six
 * measured starts read and covered, every turn touching each window under 250 ms taken whole, and both controls
 * behaving. Anything else, including a long turn crossing a window's edge that proves nothing, is INCONCLUSIVE.
 */
export function heartbeatVerdict(starts: readonly HeartbeatStart[]) {
  const measured = starts.filter((start) => start.role === "measured" && start.completed)
  const read = measured.flatMap((start) => (start.reading?.covered
    ? [{ start: start.start, whole: start.reading.wholeMaxUs ?? 0, inside: start.reading.insideMaxUs ?? 0 }] : []))
  const wholeMaxUs = read.length ? Math.max(...read.map((item) => item.whole)) : undefined
  const overrun = read.filter((item) => item.inside >= FAIL_MIN_US)
  const crossing = read.filter((item) => item.whole > PASS_MAX_US && item.inside < FAIL_MIN_US)
  const controls = heartbeatControls.map((role) => {
    const start = starts.find((item) => item.role === role && item.completed)
    const reading = start?.reading
    return { role, problem: controlProblem(role, reading) ?? null, blockUs: reading?.block?.blockUs ?? null, gapUs: reading?.block?.gapUs ?? null,
      wholeMaxUs: reading?.wholeMaxUs ?? null }
  })
  const misbehaving = controls.flatMap((control) => (control.problem ? [control.problem] : []))
  const verdict = overrun.length
    ? { result: "failed" as const, reason: `start ${overrun[0]!.start}'s turn lasted ${heartbeatMs(overrun[0]!.inside)} ms inside the window, over ` +
        `${PUBLICATION.gapMaxMs} ms${overrun[0]!.inside >= NONE_MIN_US ? ` and past ${PUBLICATION.gapNoneMs} ms` : ""}` }
    : read.length !== PUBLICATION.measuredStarts || measured.length !== PUBLICATION.measuredStarts
      ? { result: "inconclusive" as const, reason: `${read.length} of ${PUBLICATION.measuredStarts} measured starts read with a covered window` }
      : crossing.length
        ? { result: "inconclusive" as const, reason: `start ${crossing[0]!.start}'s longest touching turn, ${heartbeatMs(crossing[0]!.whole)} ms whole, ` +
            `is not shown under ${PUBLICATION.gapMaxMs} ms, and the longest part of any turn inside its window (${heartbeatMs(crossing[0]!.inside)} ms) ` +
            "does not prove an overrun at recorded precision" }
        : misbehaving.length
          ? { result: "inconclusive" as const, reason: misbehaving.join("; ") }
          : { result: "passed" as const, reason: `every turn touching the window under ${PUBLICATION.gapMaxMs} ms on all ${read.length} starts ` +
              `(longest ${heartbeatMs(wholeMaxUs!)} ms whole); none reached ${PUBLICATION.gapNoneMs} ms; both controls behaved` }
  const note = verdict.result === "passed" && wholeMaxUs! >= PUBLICATION.noteFromMs * 1000
    ? "a turn of 100-250 ms: the off-thread tail is owed for republish (CP-ocp-114's 1b-own list)" : undefined
  return { ...verdict, ...(note ? { note } : {}), samples: read.length, gapMaxMs: wholeMaxUs === undefined ? null : heartbeatMs(wholeMaxUs),
    wholeMaxUs: wholeMaxUs ?? null, insideMaxUs: read.length ? Math.max(...read.map((item) => item.inside)) : null, controls }
}

/** The record's counts and verdict; a schedule that did not complete is failed, as C20's is. */
export function heartbeatRecord(starts: readonly HeartbeatStart[], failure: string | undefined) {
  const verdict = failure !== undefined
    ? { result: "failed" as const, reason: `the schedule did not complete: ${failure}` }
    : heartbeatVerdict(starts)
  return {
    attempted: starts.length,
    completed: starts.filter((start) => start.completed).length,
    rowDispositionMeaning: ROW_DISPOSITION_MEANING,
    verdict: { ...verdict, rowDisposition: verdict.result === "inconclusive" ? ("invalidated" as const) : verdict.result },
  }
}

/**
 * The heartbeat record's own validity, checked before it is written: ordinals 1, 2, ... in the planned roles' order;
 * Boolean completion; each kept stream contiguous from sequence 1 with ticks that never go back, closed by its fence;
 * each reading recomputes exactly from that start's own report and stream; a completed start has its PID, fence, stream,
 * report and reading; the counts match; no incarnation repeats; and the verdict recomputes from the starts.
 */
export function heartbeatRecordProblems(record: {
  readonly attempted: number; readonly completed: number; readonly starts: readonly HeartbeatStart[]
  readonly verdict: { readonly result: string }
}, failure: string | undefined) {
  const problems: string[] = []
  const seen = new Map<string, number>()
  record.starts.forEach((start, index) => {
    const label = `start ${index + 1}`
    if (!Number.isInteger(start.start) || start.start !== index + 1) problems.push(`${label}: ordinal ${JSON.stringify(start.start)} is not ${index + 1}`)
    if (start.role !== HEARTBEAT_ORDER[index]) problems.push(`${label}: role ${JSON.stringify(start.role)} is not ${HEARTBEAT_ORDER[index]}`)
    if (typeof start.completed !== "boolean") problems.push(`${label}: completed ${JSON.stringify(start.completed)} is not a Boolean`)
    const broken = start.cuts?.findIndex((cut, at, all) => cut.sequence !== at + 1 || !Number.isSafeInteger(cut.mono) ||
      (at > 0 && cut.mono < all[at - 1]!.mono))
    if (broken !== undefined && broken >= 0) problems.push(`${label}: its cuts break at position ${broken + 1} (sequence or tick)`)
    if (start.cuts && start.fence && (start.fence.cutSequence !== start.cuts.length || start.fence.mono < (start.cuts.at(-1)?.mono ?? 0)))
      problems.push(`${label}: its fence does not close its cuts`)
    if (start.cuts && start.heartbeat !== undefined) {
      const again = heartbeatReading(start.heartbeat, start.cuts, start.role)
      if (JSON.stringify(again.reading) !== JSON.stringify(start.reading) || JSON.stringify(again.problems) !== JSON.stringify(start.problems ?? []))
        problems.push(`${label}: its reading does not recompute from its own report and stream`)
    }
    if (start.completed === true) {
      if (!Number.isInteger(start.pid) || start.pid! <= 0) problems.push(`${label}: completed without a PID`)
      if (!start.cuts || !start.fence || start.heartbeat === undefined) problems.push(`${label}: completed without its fence, stream and report`)
      if (start.birth !== undefined && start.birth !== null) {
        const key = JSON.stringify([start.pid, start.birth])
        const earlier = seen.get(key)
        if (earlier !== undefined) problems.push(`${label}: repeats start ${earlier}'s incarnation`)
        else seen.set(key, index + 1)
      }
    }
  })
  if (record.attempted !== record.starts.length) problems.push(`attempted ${record.attempted}, but ${record.starts.length} starts`)
  const completed = record.starts.filter((start) => start.completed === true).length
  if (record.completed !== completed) problems.push(`completed ${record.completed}, but ${completed} completed starts`)
  if (record.verdict.result !== heartbeatRecord(record.starts, failure).verdict.result) problems.push("its verdict does not recompute from its starts")
  return problems
}

/**
 * The child's own report of the environment native sees in the launcher's shape: exactly one, with the test home and
 * config folder variables absent and the user's home folder the run's profile.
 */
export function environmentProblems(events: readonly Event[], profile: string) {
  const reports = events.filter((event) => event.type === "fixture-environment")
  if (reports.length !== 1) return [`${reports.length} environment reports; expected exactly one`]
  const [report] = reports
  return [
    ...(report!.testHome === "absent" ? [] : ["OPENCODE_TEST_HOME was present in the child"]),
    ...(report!.configDir === "absent" ? [] : ["OPENCODE_CONFIG_DIR was present in the child"]),
    ...(report!.homedir === profile ? [] : [`the child's home folder ${JSON.stringify(report!.homedir)} is not the run's profile`]),
  ]
}

/** The product's registry setup wait (`network/settings.ts:21`), one monotonic budget from the first try (`setup.ts:32`). */
export const SETUP_WAIT_MS = 2_000

/**
 * Guard busy (b)'s wait in the child's own clock, from its complete cut stream up to the run's terminal fence
 * (`returnedMono`). The setup wait's budget starts just before the first binding check (`network/setup.ts:32-39`) and
 * runs out before the start goes on; the lease window opens at the first contention, which follows the last setup
 * attempt, and runs `LEASE_WINDOW_MS` before the busy return (`cli/src/server-process.ts:92`,
 * `server/src/interlink-peer.ts:86-129`). So the first check to the return is at least both, and the last check to the
 * return at least the window. Both endpoints are integer milliseconds of one clock, so each bound is less one. The
 * 2 s / 15 s split itself is source-attributed: no cut marks the first contention.
 */
export function busyWait(cuts: readonly Cut[], returnedMono: number) {
  const checks = cuts.filter((cut) => cut.name === "n.store.binding-check")
  if (!checks.length) return { type: "inconclusive" as const, reason: "no binding check cut: the wait has no start" }
  const first = checks[0]!.mono
  const last = checks.at(-1)!.mono
  const totalMs = returnedMono - first
  const afterLastCheckMs = returnedMono - last
  const problems = [
    ...(totalMs >= SETUP_WAIT_MS + LEASE_WINDOW_MS - 1 ? []
      : [`first binding check to the return ${totalMs} ms, under the ${SETUP_WAIT_MS} ms setup wait and ${LEASE_WINDOW_MS} ms window`]),
    ...(afterLastCheckMs >= LEASE_WINDOW_MS - 1 ? []
      : [`last setup attempt to the return ${afterLastCheckMs} ms, under the ${LEASE_WINDOW_MS} ms window`]),
  ]
  return { type: "measured" as const, totalMs, afterLastCheckMs, firstToLastCheckMs: last - first, attempts: checks.length, problems }
}

/**
 * Guard busy (b)'s complete stream up to the run's return, with the helper holding both the lease and the guard: setup
 * attempts begun, none completed, no lease kept and no lock taken (every guard and lease attempt was busy, which cuts
 * nothing on either platform).
 */
export function busyHeldProblems(cuts: readonly Cut[]) {
  const trace = bootTrace(cuts)
  const locks = cuts.filter((cut) => cut.name === "n.store.lock-acquired").length
  return [
    ...(trace.checks ? [] : ["no binding check was begun"]),
    ...(trace.checked ? [`${trace.checked} binding check(s) completed while the guard was held`] : []),
    ...(trace.leased ? ["the lease was kept"] : []),
    ...(locks ? [`${locks} lock(s) taken while the helper held the lease and the guard`] : []),
  ]
}

/**
 * Guard busy (a), with only the guard held: no lock during the busy setup attempts (a busy guard cuts nothing), then
 * exactly one after the last of them, the free lease taken to fence and let go (`server/src/interlink-peer.ts:93-98`).
 */
export function busyFreeLockProblems(cuts: readonly Cut[]) {
  const names = cuts.map((cut) => cut.name)
  const last = names.lastIndexOf("n.store.binding-check")
  const locks = names.flatMap((name, index) => (name === "n.store.lock-acquired" ? [index] : []))
  const before = locks.filter((index) => index < last).length
  const after = locks.filter((index) => index > last).length
  return [
    ...(last >= 0 ? [] : ["no binding check was begun"]),
    ...(before ? [`${before} lock(s) during the busy setup attempts`] : []),
    ...(after === 1 ? [] : [`${after} lock(s) after the last setup attempt; the fenced free lease is exactly one`]),
  ]
}

/**
 * Guard busy (b)'s registration watch: one `lstat` about every 25 ms; a bracket (one read's start to the next read's
 * completion, `presence.ts`) above 500 ms is a lost observation.
 */
export const REGISTRATION_WATCH = { intervalMs: 25, resolutionMs: 500 } as const

type Watched = {
  readonly maxBracketMs: number
  readonly notAbsentCount: number
  readonly presentCount: number
  readonly notAbsent: readonly { readonly atMs: number; readonly endMs: number; readonly result: string }[]
}

const lostAt = (watch: Pick<Watched, "maxBracketMs">, resolutionMs: number) =>
  watch.maxBracketMs > resolutionMs
    ? `the largest bracket between observations (a read's start to the next read's completion) was ${watch.maxBracketMs} ms, ` +
      `above the ${resolutionMs} ms resolution`
    : undefined

/**
 * A watched "not observed present" negative: every observation absent, and none lost (no bracket above
 * `resolutionMs`). A present or unreadable observation is a failure whatever the brackets; a lost observation alone is
 * no negative and no failure. Polling cannot prove uninterrupted absence: a presence shorter than the bracket can
 * fall between reads, so the negative holds only at the watch's stated resolution.
 */
export function neverPresent(watch: Watched, resolutionMs: number) {
  return {
    problems: watch.notAbsentCount
      ? [`${watch.notAbsentCount} observation(s) not absent, the first ${JSON.stringify(watch.notAbsent[0])}`] : [],
    lost: lostAt(watch, resolutionMs),
  }
}

/**
 * The control a watch's negative is calibrated by: a name the controller made and removed once while the same kind of
 * watch ran, `transient` giving when, in the watch's own frame (milliseconds after it began): `madeMs` before the
 * create began, `removedMs` after the removal completed. The watch caught it only if at least one read saw the name
 * **present** within that interval (a read's start no later than `removedMs`, its completion no earlier than
 * `madeMs`); an unreadable reading saw nothing and is not a catch. A present reading outside it is not this control's
 * and refuses the instrument. A bracket above `resolutionMs` is lost, as for the negative.
 */
export function controlCaught(
  watch: Watched,
  transient: { readonly type: "made and removed"; readonly madeMs: number; readonly removedMs: number } | { readonly type: "failed"; readonly reason: string },
  resolutionMs: number,
) {
  if (transient.type !== "made and removed") return [`the control transient was not made and removed: ${transient.reason}`]
  const present = watch.notAbsent.filter((item) => item.result === "present")
  const inside = present.filter((item) => item.atMs <= transient.removedMs && item.endMs >= transient.madeMs)
  const lost = lostAt(watch, resolutionMs)
  return [
    ...(inside.length ? [] : [`no read saw the control present between ${transient.madeMs} and ${transient.removedMs} ms ` +
      `(${watch.presentCount} present, ${watch.notAbsentCount - watch.presentCount} unreadable)`]),
    ...(present.length > inside.length ? [`${present.length - inside.length} present reading(s) outside the control's own interval`] : []),
    ...(lost ? [lost] : []),
  ]
}

/**
 * Guard busy (b): the start ended in the lease deadline's exit 75, with exactly one tagged busy line naming `home` and a
 * helper holder that repeats the lease's own diagnostic record, read just before, and is the owned holder child
 * (`pid`). How long it waited is `busyWait`'s, in the child's clock.
 */
export function helperExitProblems(
  result: { readonly code: number; readonly stderr: string },
  expected: { readonly home: string; readonly pid: number; readonly diagnostic: Readonly<Record<string, unknown>> },
) {
  const problems = [
    ...(result.code === 75 ? [] : [`exit ${result.code}, not the lease deadline's 75`]),
  ]
  let busy: ReturnType<typeof parseBusy>
  try {
    busy = parseBusy(result.stderr)
  } catch (error) {
    return [...problems, `no single busy line: ${error instanceof Error ? error.message : String(error)}`]
  }
  if (busy.home !== expected.home) problems.push("the busy line names another home")
  if (busy.holder === "unreadable") return [...problems, "the busy line's holder is unreadable"]
  if (busy.holder.kind !== "helper") problems.push(`the holder is ${busy.holder.kind}, not a helper`)
  if (busy.holder.pid !== expected.pid) problems.push("the holder is not the owned holder child")
  return [...problems, ...holderMismatches(busy.holder, expected.diagnostic).map((field) => `the line's ${field} differs from the lease record`)]
}
