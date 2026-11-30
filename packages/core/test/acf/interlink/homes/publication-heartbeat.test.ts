// CP-ocp-115 §9.1: C20(c)'s boot publication heartbeat. The instrument live in this process (known turns must read as
// themselves through the same cut path the carrier uses), then the reader and verdict on synthetic reports, each check
// against a confusable case that must give the opposite.
import { expect, test } from "bun:test"
import { fixtureCuts } from "../../../../../cli/script/interlink-homes-controls"
import { HEARTBEAT, type HeartbeatControl, type HeartbeatReport, serviceHeartbeat } from "../../../../../cli/script/interlink-homes-heartbeat"
import {
  controlProblem, type Cut, HEARTBEAT_ORDER, heartbeatReading, heartbeatRecord, heartbeatRecordProblems, type HeartbeatRole,
  type HeartbeatStart, heartbeatVerdict, PUBLICATION,
} from "./nh-operands"

const turn = () => new Promise<void>((resolve) => setImmediate(resolve))
const busy = (ms: number) => {
  const end = performance.now() + ms
  while (performance.now() < end) {
    /* a synchronous block on this thread */
  }
}

/**
 * One heartbeat driven exactly as the carrier drives it: the real `fixtureCuts` sender hands every cut to the
 * heartbeat before sending it; `body` runs between the window's start and end cuts.
 */
async function live(role: HeartbeatRole, body: (observe: (name: string) => number) => Promise<void>) {
  const control: HeartbeatControl | undefined = role === "measured" ? undefined : role
  let report: HeartbeatReport | undefined
  const events: Record<string, unknown>[] = []
  const beat = serviceHeartbeat(control, (sent) => (report = sent))
  const cuts = fixtureCuts([], (event) => {
    beat.cut(event)
    events.push(event)
  })
  cuts.observe("n.store.vault-resolved")
  cuts.observe(HEARTBEAT.startAt)
  for (let index = 0; index < 5; index++) await turn()
  cuts.observe(HEARTBEAT.windowStart)
  beat.control()
  await body(cuts.observe)
  cuts.observe(HEARTBEAT.windowEnd)
  cuts.observe("n.dispatch.before-open")
  const deadline = performance.now() + 2_000
  while (!report && performance.now() < deadline) await turn()
  const stream: Cut[] = events.map((event) => ({ name: event.name as string, sequence: event.sequence as number, mono: event.mono as number,
    action: event.action as string }))
  return { report, stream, ...heartbeatReading(report, stream, role) }
}

test("live: an idle window reads tiny turns, covered, bound to the stream, with no false long turn", async () => {
  const { report, problems, reading } = await live("measured", async () => {
    for (let index = 0; index < 20; index++) await turn()
  })
  expect(problems).toEqual([])
  expect(report!.stopped).toBe("tail")
  expect(reading!.covered).toBe(true)
  expect(reading!.maxGapMs).toBeLessThan(25)
  expect(reading!.ticks).toBeGreaterThan(20)
  expect(reading!.intervalUs).not.toBeNull()
})

test("live: a 20 ms synchronous turn in the window reads as one ~20 ms turn, named by the cuts inside it", async () => {
  const { problems, reading } = await live("measured", async (observe) => {
    await turn()
    observe("n.store.before-read")
    busy(20)
    observe("n.store.after-read")
    await turn()
  })
  expect(problems).toEqual([])
  expect(reading!.maxGapMs).toBeGreaterThanOrEqual(20)
  expect(reading!.maxGapMs).toBeLessThan(60)
  expect(reading!.maxGap!.cuts).toEqual(["n.store.before-read", "n.store.after-read"])
})

test("live: two 10 ms blocks separated by a real yield read as two turns; microtask hops do not split one", async () => {
  const split = await live("measured", async () => {
    busy(10)
    await turn()
    busy(10)
    await turn()
  })
  expect(split.problems).toEqual([])
  expect(split.reading!.maxGapMs).toBeGreaterThanOrEqual(10)
  expect(split.reading!.maxGapMs).toBeLessThan(19)
  const hops = await live("measured", async () => {
    await turn()
    busy(10)
    await Promise.resolve()
    await Promise.resolve()
    busy(10)
    await turn()
  })
  expect(hops.problems).toEqual([])
  expect(hops.reading!.maxGapMs).toBeGreaterThanOrEqual(20)
})

test("live controls: the no-op control's own turn is small; the known delay's ~300 ms block reads about 300 ms", async () => {
  const noop = await live("no-op", async () => {
    for (let index = 0; index < 5; index++) await turn()
  })
  expect(noop.problems).toEqual([])
  expect(controlProblem("no-op", noop.reading)).toBeUndefined()
  expect(noop.reading!.block!.blockMs).toBeLessThan(1)
  const delay = await live("known-delay", async () => {
    for (let index = 0; index < 5; index++) await turn()
  })
  expect(delay.problems).toEqual([])
  const block = delay.reading!.block!
  expect(block.blockMs).toBeGreaterThanOrEqual(PUBLICATION.delayMs)
  expect(block.gapMs! - block.blockMs).toBeGreaterThanOrEqual(0)
  expect(block.gapMs! - block.blockMs).toBeLessThanOrEqual(PUBLICATION.toleranceMs)
  expect(delay.reading!.maxGapMs).toBe(block.gapMs!)
  expect(controlProblem("known-delay", delay.reading)).toBeUndefined()
  // The same delay read as a no-op control misbehaves (its role does not match its block).
  expect(heartbeatReading(delay.report, delay.stream, "no-op").problems.length).toBeGreaterThan(0)
}, 10_000)

test("live: a start whose cuts never reach the start cut sends nothing; one that never publishes is not read", async () => {
  let sent = 0
  const beat = serviceHeartbeat(undefined, () => sent++)
  const cuts = fixtureCuts([], (event) => beat.cut(event))
  cuts.observe("n.store.vault-resolved")
  for (let index = 0; index < 5; index++) await turn()
  expect(sent).toBe(0)
  expect(heartbeatReading(undefined, [], "measured").problems).toEqual(["no heartbeat report"])
})

// ---- synthetic reports: the reader's arithmetic and binding, and the verdict

const ORIGIN = 7_000_000_000_123n
const monoAt = (us: number) => Number((ORIGIN + BigInt(us) * 1000n) / 1_000_000n)
type Shape = {
  readonly gaps: (readonly [number, number])[]
  readonly windowEndUs?: number
  readonly lastUs?: number
  readonly block?: HeartbeatReport["control"]
}
/** A stream and its heartbeat report: start cut at 0 µs, window 10,000 µs to `windowEndUs`, ticks 500 µs to `lastUs`. */
function synthetic(shape: Shape) {
  const end = shape.windowEndUs ?? 150_000
  const last = shape.lastUs ?? end + HEARTBEAT.tailUs + 50
  const names: [string, number][] = [[HEARTBEAT.startAt, 0], ["k.resume.before-gate", 2_000], [HEARTBEAT.windowStart, 10_000],
    ["n.store.after-read", 11_000], [HEARTBEAT.windowEnd, end], ["n.dispatch.before-open", end + 100]]
  const stream: Cut[] = [{ name: "n.store.vault-resolved", sequence: 1, mono: monoAt(0) - 5, action: "observe" },
    ...names.map(([name, us], index) => ({ name, sequence: index + 2, mono: monoAt(us), action: "observe" }))]
  const first = 500
  const keptSum = shape.gaps.reduce((sum, [start, finish]) => sum + finish - start, 0)
  const smallSum = last - first - keptSum
  const count = Math.max(1, Math.ceil(smallSum / 100))
  const report: HeartbeatReport = {
    type: "heartbeat", clock: "process.hrtime.bigint; integer microseconds after originNs, floored", originNs: String(ORIGIN),
    startAt: HEARTBEAT.startAt, windowStart: HEARTBEAT.windowStart, windowEnd: HEARTBEAT.windowEnd,
    keepUs: HEARTBEAT.keepUs, tailUs: HEARTBEAT.tailUs, capUs: HEARTBEAT.capUs,
    ticks: shape.gaps.length + count + 1, firstUs: first, lastUs: last, sumGapUs: last - first, gaps: shape.gaps,
    small: { count, sumUs: smallSum, maxUs: smallSum ? 100 : 0 },
    cuts: names.map(([name, us], index) => ({ sequence: index + 2, name, us })), stopped: "tail", control: shape.block ?? null,
  }
  return { report, stream }
}
const measured = (gapMs: number) => synthetic({ gaps: [[10_500, 10_500 + Math.round(gapMs * 1000)]], windowEndUs: 10_500 + Math.round(gapMs * 1000) + 20_000 })
const noopShape = () => synthetic({ gaps: [[10_400, 11_400]], block: { kind: "no-op", requestedMs: 0, scheduledUs: 10_050, beginUs: 10_600, endUs: 10_601 } })
const delayShape = (blockUs = 300_100, extraUs = 2_000) =>
  synthetic({ gaps: [[11_900, 12_000 + blockUs + extraUs]], windowEndUs: 400_000,
    block: { kind: "known-delay", requestedMs: 300, scheduledUs: 10_050, beginUs: 12_000, endUs: 12_000 + blockUs } })

test("reader: a bound report reads its window, coverage, longest turn and the cuts inside it", () => {
  const { report, stream } = measured(120)
  const { problems, reading } = heartbeatReading(report, stream, "measured")
  expect(problems).toEqual([])
  expect(reading!.covered).toBe(true)
  expect(reading!.maxGapMs).toBe(120)
  expect(reading!.maxGap!.cuts).toEqual(["n.store.after-read"])
  expect(reading!.windowMs).toBe(reading!.windowEndUs / 1000 - 10)
})

test("reader: a turn straddling the window's start or end counts whole; one wholly before or after it does not", () => {
  const straddle = synthetic({ gaps: [[9_000, 130_000]], windowEndUs: 150_000 })
  expect(heartbeatReading(straddle.report, straddle.stream, "measured").reading!.maxGapMs).toBe(121)
  const after = synthetic({ gaps: [[140_000, 400_000]], windowEndUs: 150_000, lastUs: 410_000 })
  expect(heartbeatReading(after.report, after.stream, "measured").reading!.maxGapMs).toBe(260)
  const outside = synthetic({ gaps: [[1_000, 9_999], [150_001, 160_000]], windowEndUs: 150_000, lastUs: 161_000 })
  const read = heartbeatReading(outside.report, outside.stream, "measured").reading!
  expect(read.belowKeep).toBe(true)
  expect(read.turnsInWindow).toBe(0)
})

test("reader: each confusable report is refused or uncovered", () => {
  const read = (mutate: (shape: ReturnType<typeof measured>) => void, role: HeartbeatRole = "measured") => {
    const shape = measured(120)
    mutate(shape)
    return heartbeatReading(shape.report, shape.stream, role)
  }
  const refused = (mutate: (shape: ReturnType<typeof measured>) => void, role?: HeartbeatRole) => read(mutate, role).problems.length > 0
  const set = (shape: ReturnType<typeof measured>, values: Partial<HeartbeatReport>) => Object.assign(shape.report, values)
  expect(refused(() => {})).toBe(false)
  expect(refused((s) => set(s, { gaps: [[10_500, 10_600]] }))).toBe(true) // a kept gap below the threshold
  expect(refused((s) => set(s, { gaps: [[10_500, 20_000], [19_000, 30_000]] }))).toBe(true) // overlapping turns
  expect(refused((s) => set(s, { sumGapUs: s.report.sumGapUs + 1 }))).toBe(true) // sums disagree
  expect(refused((s) => set(s, { ticks: s.report.ticks + 1 }))).toBe(true) // tick count disagrees
  expect(refused((s) => set(s, { small: { ...s.report.small, maxUs: HEARTBEAT.keepUs } }))).toBe(true) // a small gap at the threshold
  expect(refused((s) => set(s, { stopped: "cap" }))).toBe(true) // stopped by its cap
  expect(refused((s) => set(s, { cuts: s.report.cuts.map((cut, i) => (i === 3 ? { ...cut, name: "n.store.before-read" } : cut)) }))).toBe(true)
  expect(refused((s) => set(s, { cuts: s.report.cuts.filter((_, i) => i !== 1) }))).toBe(true) // a skipped cut
  expect(refused((s) => s.stream.splice(4, 1, { ...s.stream[4]!, mono: s.stream[4]!.mono - 3 }))).toBe(true) // off its mono
  expect(refused((s) => set(s, { originNs: String(ORIGIN + 3_000_000n) }))).toBe(true) // another clock origin
  expect(refused((s) => set(s, { cuts: s.report.cuts.slice(1) }))).toBe(true) // not started at the start cut
  expect(refused((s) => s.stream.push({ name: HEARTBEAT.windowStart, sequence: 8, mono: s.stream.at(-1)!.mono, action: "observe" }))).toBe(true)
  expect(refused((s) => set(s, { control: { kind: "no-op", requestedMs: 0, scheduledUs: 10_050, beginUs: 10_100, endUs: 10_101 } }))).toBe(true)
  expect(refused(() => {}, "no-op")).toBe(true) // a control without its block
  // Uncovered: the first tick after the window opened, or the last before it closed.
  expect(read((s) => set(s, { firstUs: 10_200, sumGapUs: s.report.lastUs! - 10_200, small: { ...s.report.small, sumUs: s.report.small.sumUs - 9_700 } })).reading?.covered).toBe(false)
})

const startOf = (index: number, role: HeartbeatRole, shape: { report: HeartbeatReport; stream: Cut[] }): HeartbeatStart => {
  const { problems, reading } = heartbeatReading(shape.report, shape.stream, role)
  return { start: index + 1, role, completed: true, pid: 1000 + index, birth: { born: index }, cuts: shape.stream, heartbeat: shape.report,
    ...(reading ? { reading } : {}), problems }
}
const run = (gaps: readonly number[], noop = noopShape(), delay = delayShape()) =>
  HEARTBEAT_ORDER.map((role, index) =>
    startOf(index, role, role === "no-op" ? noop : role === "known-delay" ? delay : measured(gaps[index - 1] ?? 50)))

test("verdict: pass at the bound, fail just past it or at 1 s, a note from 100 ms; fail beats a misbehaving control", () => {
  expect(heartbeatVerdict(run([20, 30, 40, 50, 60, 70])).result).toBe("passed")
  expect(heartbeatVerdict(run([20, 30, 40, 50, 60, 70])).note).toBeUndefined()
  const atBound = heartbeatVerdict(run([20, 30, 40, 50, 60, 250]))
  expect(atBound.result).toBe("passed")
  expect(atBound.note).toContain("off-thread tail")
  expect(heartbeatVerdict(run([20, 30, 40, 50, 60, 250.001])).result).toBe("failed")
  expect(heartbeatVerdict(run([20, 30, 40, 1_000, 60, 70])).reason).toContain("reached 1000 ms")
  expect(heartbeatVerdict(run([20, 30, 40, 300, 60, 70], noopShape(), delayShape(300_100, 80_000))).result).toBe("failed")
})

test("verdict: inconclusive without six covered measured starts or with a control misbehaving", () => {
  const short = run([20, 30, 40, 50, 60, 70])
  short[3] = { ...short[3]!, completed: false }
  expect(heartbeatVerdict(short).result).toBe("inconclusive")
  const uncovered = run([20, 30, 40, 50, 60, 70])
  uncovered[2] = { ...uncovered[2]!, reading: { ...uncovered[2]!.reading!, covered: false } }
  expect(heartbeatVerdict(uncovered).result).toBe("inconclusive")
  // The no-op's own turn above the tolerance; the known delay read beyond its block's tolerance or short of it.
  const noisy = synthetic({ gaps: [[10_400, 10_400 + 50_001]], windowEndUs: 80_000,
    block: { kind: "no-op", requestedMs: 0, scheduledUs: 10_050, beginUs: 10_600, endUs: 10_601 } })
  expect(heartbeatVerdict(run([20, 30, 40, 50, 60, 70], noisy)).result).toBe("inconclusive")
  expect(heartbeatVerdict(run([20, 30, 40, 50, 60, 70], noopShape(), delayShape(300_100, 50_001))).result).toBe("inconclusive")
  expect(heartbeatVerdict(run([20, 30, 40, 50, 60, 70], noopShape(), delayShape(200_000))).result).toBe("inconclusive")
  // The known delay's turn not the window's longest: the reading names the longer one.
  const longer = synthetic({ gaps: [[11_900, 314_100], [320_000, 640_000]], windowEndUs: 700_000,
    block: { kind: "known-delay", requestedMs: 300, scheduledUs: 10_050, beginUs: 12_000, endUs: 312_100 } })
  expect(controlProblem("known-delay", heartbeatReading(longer.report, longer.stream, "known-delay").reading)).toContain("not the window's longest")
})

test("record: recomputes; a tampered reading, role order, ordinal or verdict is refused", () => {
  const starts = run([20, 30, 40, 50, 60, 70])
  const record = { ...heartbeatRecord(starts, undefined), starts }
  expect(heartbeatRecordProblems(record, undefined)).toEqual([])
  const tampered = starts.map((start, index) => (index === 2 ? { ...start, reading: { ...start.reading!, maxGapMs: 10 } } : start))
  expect(heartbeatRecordProblems({ ...record, starts: tampered }, undefined).join()).toContain("does not recompute")
  const swapped = [starts[1]!, starts[0]!, ...starts.slice(2)].map((start, index) => ({ ...start, start: index + 1 }))
  expect(heartbeatRecordProblems({ ...record, starts: swapped }, undefined).join()).toContain("role")
  expect(heartbeatRecordProblems({ ...record, verdict: { ...record.verdict, result: "failed" } }, undefined).join()).toContain("verdict")
  const repeated = starts.map((start, index) => (index === 4 ? { ...start, pid: starts[3]!.pid, birth: starts[3]!.birth } : start))
  expect(heartbeatRecordProblems({ ...record, starts: repeated }, undefined).join()).toContain("incarnation")
  expect(heartbeatRecord(starts, "boom").verdict.result).toBe("failed")
})
