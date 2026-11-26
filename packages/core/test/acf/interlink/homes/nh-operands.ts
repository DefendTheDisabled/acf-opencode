// CP-ocp-115 §9.1: CP-ocp-114 §14.21's H-NO-TEST-HOME rows as pure operands: the schedules, what each start's cut
// stream must show, C20's timing binder and verdict, and the guard-busy exit. No process effects; the drivers are in
// `nh-suites.ts`.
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
 * `server/src/interlink-peer.ts:110`), and the locks it took after its last completed check: on Windows only a lock
 * created exclusively fires (`store.win32.ts:184`), on Linux every successful lock (`store.posix.ts:332`); after the
 * check that is a lease (an attempt on a held lease fires nothing).
 */
export function bootTrace(cuts: readonly Cut[]) {
  const names = cuts.map((cut) => cut.name)
  const lastChecked = names.lastIndexOf("n.store.binding-checked")
  return {
    checks: names.filter((name) => name === "n.store.binding-check").length,
    checked: names.filter((name) => name === "n.store.binding-checked").length,
    leased: names.includes("n.lease.acquired"),
    locksAfterCheck: lastChecked < 0 ? 0 : names.slice(lastChecked + 1).filter((name) => name === "n.store.lock-acquired").length,
  }
}
export type BootTrace = ReturnType<typeof bootTrace>

/** An active start: one binding check, completed, and the lease kept. */
export const activeProblems = (trace: BootTrace) => [
  ...(trace.checks === 1 && trace.checked === 1 ? [] : [`binding checks begun ${trace.checks}, completed ${trace.checked}; expected one each`]),
  ...(trace.leased ? [] : ["the lease was not kept (no n.lease.acquired)"]),
]
/**
 * A start refused at N1's binding check (a nested copy, a renamed data or state folder): its one check completed and
 * no lease was kept or, where `leaseFree`, even taken after it.
 */
export const bindingRefusedProblems = (trace: BootTrace, leaseFree: boolean) => [
  ...(trace.checks === 1 && trace.checked === 1 ? [] : [`binding checks begun ${trace.checks}, completed ${trace.checked}; expected one each`]),
  ...(trace.leased ? ["the lease was kept"] : []),
  ...(leaseFree && trace.locksAfterCheck ? [`${trace.locksAfterCheck} lock(s) taken after the binding check: a lease attempt`] : []),
]
/** A start refused before N1's binding check (a beside copy at its database check): no check begun, no lease kept. */
export const beforeBindingProblems = (trace: BootTrace) => [
  ...(trace.checks || trace.checked ? [`binding checks begun ${trace.checks}, completed ${trace.checked}; expected none`] : []),
  ...(trace.leased ? ["the lease was kept"] : []),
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

/**
 * Guard busy (b): the start ended in the lease deadline's exit 75 after at least the product's window, with exactly one
 * tagged busy line naming `home` and a helper holder that repeats the lease's own diagnostic record, read just before,
 * and is the owned holder child (`pid`).
 */
export function helperExitProblems(
  result: { readonly code: number; readonly stderr: string; readonly endToEndMs: number },
  expected: { readonly home: string; readonly pid: number; readonly diagnostic: Readonly<Record<string, unknown>> },
) {
  const problems = [
    ...(result.code === 75 ? [] : [`exit ${result.code}, not the lease deadline's 75`]),
    ...(result.endToEndMs >= LEASE_WINDOW_MS ? [] : [`ended after ${Math.round(result.endToEndMs)} ms, inside the ${LEASE_WINDOW_MS} ms window`]),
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
