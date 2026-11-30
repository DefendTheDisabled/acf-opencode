// CP-ocp-115 §9.1: CP-ocp-114 §14.21's H-NO-TEST-HOME rows as pure operands: the schedules, what each start's cut
// stream must show, C20's timing binder and verdict, and the guard-busy exit. No process effects; the drivers are in
// `nh-suites.ts`.
import { HEARTBEAT, heartbeatControls, type HeartbeatControl, type HeartbeatCut } from "../../../../../cli/script/interlink-homes-heartbeat"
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
 * disposition): per enrolled boot, the service thread's longest loop turn touching N's publication window
 * (`n.address.before-publish` to `k.publish.after-state`) is at most 250 ms and none reaches 1 s; 100-250 ms passes with
 * the note that the off-thread tail is owed for republish (CP-ocp-114's 1b-own list). The heartbeat's controls must
 * behave: the no-op control's own turn is the baseline (at most `toleranceMs`), and the known-delay control's ~300 ms
 * synchronous block reads as about 300 ms (its turn at least the block and at most `toleranceMs` beyond it).
 */
export const PUBLICATION = { gapMaxMs: 250, gapNoneMs: 1_000, noteFromMs: 100, measuredStarts: 6, delayMs: HEARTBEAT.delayMs, toleranceMs: 50 } as const
/** The heartbeat suite's private record (`<privateDir>/nth-publication-heartbeat.json`). */
export const HEARTBEAT_RECORD = "nth-publication-heartbeat"
export type HeartbeatRole = "measured" | HeartbeatControl
/** The no-op control first, the six measured starts, the known-delay control last: controls bracket the measurement. */
export const HEARTBEAT_ORDER: readonly HeartbeatRole[] = ["no-op", ...Array<HeartbeatRole>(PUBLICATION.measuredStarts).fill("measured"), "known-delay"]

/** One start's heartbeat, read against its own fenced cut stream: the window, its coverage and longest turn, the control's block. */
export type HeartbeatReading = {
  readonly windowStartUs: number
  readonly windowEndUs: number
  /** The window on the heartbeat's microsecond clock, and on the cut stream's integer milliseconds. */
  readonly windowMs: number
  readonly windowMonoMs: number
  readonly covered: boolean
  readonly coverage: { readonly firstTickBeforeWindow: boolean; readonly lastTickAfterWindow: boolean }
  /** The longest kept turn overlapping the window (a whole turn, so conservative at the window's edges). */
  readonly maxGapMs: number
  readonly maxGap: { readonly startUs: number; readonly endUs: number; readonly offsetMs: number; readonly cuts: readonly string[] } | null
  /** No kept turn overlaps the window: every turn in it was shorter than the kept threshold. */
  readonly belowKeep: boolean
  readonly turnsInWindow: number
  /** The heartbeat's own interval: the mean of its unkept gaps, and their largest. Resolution: 1 µs. */
  readonly intervalUs: number | null
  readonly smallMaxUs: number
  readonly ticks: number
  readonly block: {
    readonly kind: HeartbeatControl
    readonly requestedMs: number
    readonly blockMs: number
    /** The kept turn holding the whole block; null when none was kept (the block's turn shorter than the threshold). */
    readonly gapMs: number | null
    readonly inWindow: boolean
  } | null
}

const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value)
const ms3 = (us: number) => Math.round(us) / 1000

/**
 * The heartbeat's report, validated and read against the start's fenced stream. Every check is on the report's own
 * arithmetic (gaps ordered and kept above the threshold, small gaps below it, the gaps' sum the ticks' span) and its
 * binding to the stream: its cuts are the stream's from the start cut on, consecutive, with the same names, and each
 * reading lies on the same hrtime clock as that cut's millisecond `mono` (no earlier, at most 2 ms later).
 */
export function heartbeatReading(input: unknown, stream: readonly Cut[], role: HeartbeatRole): { problems: string[]; reading?: HeartbeatReading } {
  const problems: string[] = []
  if (!input || typeof input !== "object" || Array.isArray(input)) return { problems: ["no heartbeat report"] }
  const report = input as Readonly<Record<string, unknown>>
  for (const [key, expected] of [["type", "heartbeat"], ["stopped", "tail"], ["startAt", HEARTBEAT.startAt], ["windowStart", HEARTBEAT.windowStart],
    ["windowEnd", HEARTBEAT.windowEnd], ["keepUs", HEARTBEAT.keepUs], ["tailUs", HEARTBEAT.tailUs], ["capUs", HEARTBEAT.capUs]] as const)
    if (report[key] !== expected) problems.push(`${key} ${JSON.stringify(report[key])}, not ${JSON.stringify(expected)}`)
  const { originNs, ticks, firstUs, lastUs, sumGapUs, gaps, small, cuts, control } = report
  if (typeof originNs !== "string" || !/^[0-9]+$/.test(originNs)) problems.push("originNs is not a decimal integer")
  if (!integer(ticks) || ticks < 2) problems.push(`ticks ${JSON.stringify(ticks)}: fewer than two`)
  if (!integer(firstUs) || !integer(lastUs) || firstUs < 0 || lastUs < firstUs) problems.push("first and last ticks are not ordered integers")
  if (!integer(sumGapUs)) problems.push("sumGapUs is not an integer")
  const kept: (readonly [number, number])[] = []
  if (!Array.isArray(gaps)) problems.push("gaps is not a list")
  else for (const [index, gap] of gaps.entries()) {
    if (!Array.isArray(gap) || gap.length !== 2 || !integer(gap[0]) || !integer(gap[1])) { problems.push(`gap ${index + 1} is not two integers`); continue }
    const [start, end] = gap as [number, number]
    if (end - start < HEARTBEAT.keepUs) problems.push(`gap ${index + 1} is below the kept threshold`)
    if (kept.length && start < kept.at(-1)![1]) problems.push(`gap ${index + 1} begins before the previous one ends`)
    if (integer(firstUs) && integer(lastUs) && (start < firstUs || end > lastUs)) problems.push(`gap ${index + 1} lies outside the ticks`)
    kept.push([start, end])
  }
  const smallRecord = small && typeof small === "object" && !Array.isArray(small) ? small as Readonly<Record<string, unknown>> : undefined
  const smallCount = smallRecord?.count, smallSum = smallRecord?.sumUs, smallMax = smallRecord?.maxUs
  if (!integer(smallCount) || !integer(smallSum) || !integer(smallMax) || smallCount < 0 || smallSum < 0 || smallMax < 0 ||
      smallMax >= HEARTBEAT.keepUs || (smallCount === 0 && (smallSum !== 0 || smallMax !== 0)))
    problems.push("small gaps are not non-negative integers below the kept threshold")
  if (problems.length) return { problems }
  const span = (lastUs as number) - (firstUs as number)
  const keptSum = kept.reduce((sum, [start, end]) => sum + end - start, 0)
  if (sumGapUs !== span || keptSum + (smallSum as number) !== span) problems.push(`gaps sum ${keptSum} + ${smallSum} µs, recorded ${sumGapUs}, ticks span ${span}`)
  if ((ticks as number) - 1 !== kept.length + (smallCount as number)) problems.push(`${ticks} ticks, but ${kept.length} kept and ${smallCount} small gaps`)

  // The cuts: the stream's, from its one start cut on, consecutive, same names, on the same clock.
  const origin = BigInt(originNs as string)
  const seen: HeartbeatCut[] = []
  if (!Array.isArray(cuts) || !cuts.length) problems.push("no cuts were recorded")
  else for (const [index, cut] of cuts.entries()) {
    const item = cut && typeof cut === "object" && !Array.isArray(cut) ? cut as Readonly<Record<string, unknown>> : {}
    if (!integer(item.sequence) || typeof item.name !== "string" || !integer(item.us) || item.us < 0) { problems.push(`cut ${index + 1} is malformed`); continue }
    const at = { sequence: item.sequence, name: item.name, us: item.us }
    const previous = seen.at(-1)
    if (previous && (at.sequence !== previous.sequence + 1 || at.us < previous.us)) problems.push(`cut ${index + 1} does not follow the previous one`)
    const own = stream[at.sequence - 1]
    if (!own || own.sequence !== at.sequence || own.name !== at.name) problems.push(`cut ${index + 1} (${at.sequence} ${at.name}) is not the stream's`)
    else {
      const low = (origin + BigInt(at.us) * 1000n) / 1_000_000n
      const high = (origin + BigInt(at.us) * 1000n + 999n) / 1_000_000n
      if (BigInt(own.mono) > high || low - BigInt(own.mono) > 2n) problems.push(`cut ${at.sequence}'s reading is not on its mono ${own.mono}`)
    }
    seen.push(at)
  }
  const named = (name: string) => stream.filter((cut) => cut.name === name)
  if (named(HEARTBEAT.startAt).length !== 1 || seen[0]?.name !== HEARTBEAT.startAt) problems.push("the heartbeat did not start at the stream's one start cut")
  const opens = seen.filter((cut) => cut.name === HEARTBEAT.windowStart)
  const closes = seen.filter((cut) => cut.name === HEARTBEAT.windowEnd)
  if (opens.length !== 1 || closes.length !== 1 || named(HEARTBEAT.windowStart).length !== 1 || named(HEARTBEAT.windowEnd).length !== 1)
    problems.push(`${opens.length} window starts and ${closes.length} ends seen; the window needs exactly one of each in the stream and the heartbeat`)
  else if (closes[0]!.sequence < opens[0]!.sequence) problems.push("the window ends before it starts")

  // The control's block: present exactly for the controls, its own kind and size, inside the window.
  let block: HeartbeatReading["block"] = null
  const expectedKind = role === "measured" ? undefined : role
  if (expectedKind === undefined) { if (control !== null) problems.push("a measured start carries a control") }
  else {
    const item = control && typeof control === "object" && !Array.isArray(control) ? control as Readonly<Record<string, unknown>> : undefined
    const requested = expectedKind === "known-delay" ? HEARTBEAT.delayMs : 0
    if (!item || item.kind !== expectedKind || item.requestedMs !== requested || !integer(item.scheduledUs) || !integer(item.beginUs) ||
        !integer(item.endUs) || item.beginUs < item.scheduledUs || item.endUs < item.beginUs)
      problems.push(`the ${expectedKind} control's block is missing or malformed`)
    else if (opens.length === 1 && closes.length === 1) {
      const [open, close] = [opens[0]!.us, closes[0]!.us]
      const holding = kept.filter(([start, end]) => start <= (item.beginUs as number) && end >= (item.endUs as number))
      block = {
        kind: expectedKind, requestedMs: requested, blockMs: ms3((item.endUs as number) - (item.beginUs as number)),
        gapMs: holding.length === 1 ? ms3(holding[0]![1] - holding[0]![0]) : null,
        inWindow: (item.scheduledUs as number) >= open && (item.endUs as number) <= close,
      }
    }
  }
  if (problems.length) return { problems }

  const [open, close] = [opens[0]!, closes[0]!]
  const overlapping = kept.filter(([start, end]) => start < close.us && end > open.us)
  const longest = overlapping.reduce<(readonly [number, number]) | undefined>((max, gap) => (!max || gap[1] - gap[0] > max[1] - max[0] ? gap : max), undefined)
  const coverage = { firstTickBeforeWindow: (firstUs as number) < open.us, lastTickAfterWindow: (lastUs as number) > close.us }
  return {
    problems,
    reading: {
      windowStartUs: open.us, windowEndUs: close.us, windowMs: ms3(close.us - open.us),
      windowMonoMs: stream[close.sequence - 1]!.mono - stream[open.sequence - 1]!.mono,
      covered: coverage.firstTickBeforeWindow && coverage.lastTickAfterWindow, coverage,
      maxGapMs: longest ? ms3(longest[1] - longest[0]) : ms3(HEARTBEAT.keepUs),
      maxGap: longest ? { startUs: longest[0], endUs: longest[1], offsetMs: ms3(longest[0] - open.us),
        cuts: seen.filter((cut) => cut.us >= longest[0] && cut.us <= longest[1]).map((cut) => cut.name) } : null,
      belowKeep: !longest, turnsInWindow: overlapping.length,
      intervalUs: (smallCount as number) > 0 ? Math.round(((smallSum as number) / (smallCount as number)) * 1000) / 1000 : null,
      smallMaxUs: smallMax as number, ticks: ticks as number, block,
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
  readyMs?: number
  cuts?: readonly Cut[]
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
    const baseline = block.gapMs ?? 0
    return baseline <= PUBLICATION.toleranceMs ? undefined : `the no-op control's own turn read ${baseline} ms, above ${PUBLICATION.toleranceMs} ms`
  }
  if (block.blockMs < PUBLICATION.delayMs || block.blockMs > PUBLICATION.delayMs + PUBLICATION.toleranceMs)
    return `the known delay blocked ${block.blockMs} ms, not ${PUBLICATION.delayMs} ms`
  if (block.gapMs === null || block.gapMs < block.blockMs || block.gapMs - block.blockMs > PUBLICATION.toleranceMs)
    return `the known delay of ${block.blockMs} ms read ${block.gapMs} ms, not about ${PUBLICATION.delayMs} ms`
  if (reading.maxGapMs !== block.gapMs) return `the known delay's turn (${block.gapMs} ms) is not the window's longest (${reading.maxGapMs} ms)`
  return undefined
}

/**
 * The heartbeat verdict, from completed starts: a covered measured start whose longest turn exceeds 250 ms (or reaches
 * 1 s) fails whatever else holds, since a heartbeat gap is never longer than the turn the thread really ran. Otherwise
 * it passes only with all six measured starts read and covered and both controls behaving; anything less is inconclusive.
 */
export function heartbeatVerdict(starts: readonly HeartbeatStart[]) {
  const measured = starts.filter((start) => start.role === "measured" && start.completed)
  const read = measured.flatMap((start) => (start.reading?.covered ? [{ start: start.start, gap: start.reading.maxGapMs }] : []))
  const gapMaxMs = read.length ? Math.max(...read.map((item) => item.gap)) : undefined
  const hard = read.filter((item) => item.gap >= PUBLICATION.gapNoneMs)
  const over = read.filter((item) => item.gap > PUBLICATION.gapMaxMs)
  const controls = heartbeatControls.map((role) => {
    const start = starts.find((item) => item.role === role && item.completed)
    return { role, problem: controlProblem(role, start?.reading), gapMs: start?.reading?.block?.gapMs ?? null, blockMs: start?.reading?.block?.blockMs ?? null }
  })
  const misbehaving = controls.flatMap((control) => (control.problem ? [control.problem] : []))
  const verdict = hard.length
    ? { result: "failed" as const, reason: `start ${hard[0]!.start}'s longest turn in the window reached ${PUBLICATION.gapNoneMs} ms (${hard[0]!.gap} ms)` }
    : over.length
      ? { result: "failed" as const, reason: `start ${over[0]!.start}'s longest turn in the window, ${over[0]!.gap} ms, exceeds ${PUBLICATION.gapMaxMs} ms` }
      : read.length !== PUBLICATION.measuredStarts || measured.length !== PUBLICATION.measuredStarts
        ? { result: "inconclusive" as const, reason: `${read.length} of ${PUBLICATION.measuredStarts} measured starts read with a covered window` }
        : misbehaving.length
          ? { result: "inconclusive" as const, reason: misbehaving.join("; ") }
          : { result: "passed" as const, reason: `longest turn ${gapMaxMs} ms within ${PUBLICATION.gapMaxMs} ms on all ${read.length} starts; none reached ${PUBLICATION.gapNoneMs} ms; both controls behaved` }
  const note = verdict.result === "passed" && gapMaxMs! >= PUBLICATION.noteFromMs
    ? "a turn of 100-250 ms: the off-thread tail is owed for republish (CP-ocp-114's 1b-own list)" : undefined
  return { ...verdict, ...(note ? { note } : {}), samples: read.length, gapMaxMs, controls }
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
 * Boolean completion; each kept stream contiguous from sequence 1 with ticks that never go back; each reading recomputes
 * exactly from that start's own report and stream; a completed start has its PID, stream, report and reading; the counts
 * match; no incarnation repeats; and the verdict recomputes from the starts.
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
    if (start.cuts && start.heartbeat !== undefined) {
      const again = heartbeatReading(start.heartbeat, start.cuts, start.role)
      if (JSON.stringify(again.reading) !== JSON.stringify(start.reading) || JSON.stringify(again.problems) !== JSON.stringify(start.problems ?? []))
        problems.push(`${label}: its reading does not recompute from its own report and stream`)
    }
    if (start.completed === true) {
      if (!Number.isInteger(start.pid) || start.pid! <= 0) problems.push(`${label}: completed without a PID`)
      if (!start.cuts || start.heartbeat === undefined) problems.push(`${label}: completed without its stream and report`)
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
