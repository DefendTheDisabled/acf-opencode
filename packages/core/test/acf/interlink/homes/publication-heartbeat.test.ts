// CP-ocp-115 §9.1: C20(c)'s boot publication heartbeat. The instrument live in this process (known turns must read as
// themselves through the same cut path the carrier uses), then the reader and verdict on synthetic reports, each check
// against a confusable case that must give the opposite.
import { expect, test } from "bun:test"
import { fixtureCuts } from "../../../../../cli/script/interlink-homes-controls"
import { HEARTBEAT, type HeartbeatControl, type HeartbeatReport, serviceHeartbeat } from "../../../../../cli/script/interlink-homes-heartbeat"
import {
  controlProblem, type Cut, FAIL_MIN_US, HEARTBEAT_ORDER, heartbeatReading, heartbeatRecord, heartbeatRecordProblems, type HeartbeatRole,
  type HeartbeatStart, heartbeatVerdict, PASS_MAX_US, PUBLICATION,
} from "./nh-operands"

const turn = () => new Promise<void>((resolve) => setImmediate(resolve))
const busy = (ms: number) => {
  const end = performance.now() + ms
  while (performance.now() < end) {
    /* a synchronous block on this thread */
  }
}

/**
 * One heartbeat driven exactly as the carrier drives it: the real `fixtureCuts` sender hands every cut to the heartbeat
 * before sending it, and the control is awaited right after the window's start cut, as the carrier's hook awaits it.
 * `before` runs synchronously in the turn of the window's start cut, just before it; `after` in the turn of its end, just
 * after it; `body` between them.
 */
async function live(role: HeartbeatRole, body: (observe: (name: string) => number) => Promise<void>,
    edges?: { readonly before?: () => void; readonly after?: () => void }) {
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
  edges?.before?.()
  cuts.observe(HEARTBEAT.windowStart)
  await beat.control()
  await body(cuts.observe)
  cuts.observe(HEARTBEAT.windowEnd)
  edges?.after?.()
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
  expect(reading!.wholeMaxUs ?? 0).toBeLessThan(25_000)
  expect(reading!.ticks).toBeGreaterThan(20)
})

test("live: a 20 ms synchronous turn in the window reads as one ~20 ms turn, wholly inside, named by its cuts", async () => {
  const { problems, reading } = await live("measured", async (observe) => {
    await turn()
    observe("n.store.before-read")
    busy(20)
    observe("n.store.after-read")
    await turn()
  })
  expect(problems).toEqual([])
  expect(reading!.wholeMaxUs!).toBeGreaterThanOrEqual(20_000)
  expect(reading!.wholeMaxUs!).toBeLessThan(60_000)
  expect(reading!.insideMaxUs).toBe(reading!.wholeMaxUs)
  expect(reading!.longest!.cuts).toEqual(["n.store.before-read", "n.store.after-read"])
})

test("live: two 10 ms blocks separated by a real yield read as two turns; microtask hops do not split one", async () => {
  const split = await live("measured", async () => {
    busy(10)
    await turn()
    busy(10)
    await turn()
  })
  expect(split.problems).toEqual([])
  expect(split.reading!.wholeMaxUs!).toBeGreaterThanOrEqual(10_000)
  expect(split.reading!.wholeMaxUs!).toBeLessThan(19_000)
  const hops = await live("measured", async () => {
    await turn()
    busy(10)
    await Promise.resolve()
    await Promise.resolve()
    busy(10)
    await turn()
  })
  expect(hops.problems).toEqual([])
  expect(hops.reading!.wholeMaxUs!).toBeGreaterThanOrEqual(20_000)
})

test("live: a 269 ms block inside the window proves an overrun; one ending before the open or starting after the close does not", async () => {
  const inside = await live("measured", async () => {
    await turn()
    busy(269)
    await turn()
  })
  expect(inside.problems).toEqual([])
  expect(inside.reading!.insideMaxUs!).toBeGreaterThanOrEqual(FAIL_MIN_US)
  // The same block in the turn that opens the window, ended just before its start cut: whole, it touches the window;
  // its part inside is the rest of that turn.
  const before = await live("measured", async () => {
    for (let index = 0; index < 3; index++) await turn()
  }, { before: () => busy(269) })
  expect(before.problems).toEqual([])
  expect(before.reading!.wholeMaxUs!).toBeGreaterThan(PASS_MAX_US)
  expect(before.reading!.insideMaxUs!).toBeLessThan(FAIL_MIN_US)
  const after = await live("measured", async () => {
    for (let index = 0; index < 3; index++) await turn()
  }, { after: () => busy(269) })
  expect(after.problems).toEqual([])
  expect(after.reading!.wholeMaxUs!).toBeGreaterThan(PASS_MAX_US)
  expect(after.reading!.insideMaxUs!).toBeLessThan(FAIL_MIN_US)
}, 10_000)

test("live controls: the no-op's own turn is small and its window clean; the known delay's block reads about 300 ms and would fail", async () => {
  const noop = await live("no-op", async () => {
    for (let index = 0; index < 5; index++) await turn()
  })
  expect(noop.problems).toEqual([])
  expect(controlProblem("no-op", noop.reading)).toBeUndefined()
  expect(noop.reading!.block!.blockUs).toBeLessThan(1_000)
  const delay = await live("known-delay", async () => {
    for (let index = 0; index < 5; index++) await turn()
  })
  expect(delay.problems).toEqual([])
  const block = delay.reading!.block!
  expect(block.blockUs).toBeGreaterThanOrEqual(PUBLICATION.delayMs * 1000)
  expect(block.gapUs! - block.blockUs).toBeGreaterThanOrEqual(0)
  expect(block.gapUs!).toBeLessThanOrEqual(PUBLICATION.delayReadMaxMs * 1000)
  expect(delay.reading!.wholeMaxUs).toBe(block.gapUs)
  expect(controlProblem("known-delay", delay.reading)).toBeUndefined()
  // The same delay read as a no-op control is refused (its role does not match its block).
  expect(heartbeatReading(delay.report, delay.stream, "no-op").problems.length).toBeGreaterThan(0)
  // An empty no-op whose window also holds a long turn elsewhere is not a clean baseline.
  const dirty = await live("no-op", async () => {
    await turn()
    busy(269)
    await turn()
  })
  expect(dirty.problems).toEqual([])
  expect(controlProblem("no-op", dirty.reading)).toContain("not a passing start's")
}, 10_000)

test("live: a start whose cuts never reach the start cut sends nothing; no report is not read", async () => {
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
/**
 * A stream and its heartbeat report: start cut at 0 µs, window 10,000 µs to `windowEndUs`, ticks 500 µs to `lastUs`,
 * every free stretch filled by 100 µs small gaps.
 */
function synthetic(shape: Shape) {
  const end = shape.windowEndUs ?? 150_000
  const last = shape.lastUs ?? end + HEARTBEAT.tailUs + 50
  const names: [string, number][] = [[HEARTBEAT.startAt, 0], ["k.resume.before-gate", 2_000], [HEARTBEAT.windowStart, 10_000],
    ["n.store.after-read", 11_000], [HEARTBEAT.windowEnd, end], ["n.dispatch.before-open", end + 100]]
  const stream: Cut[] = [{ name: "n.store.vault-resolved", sequence: 1, mono: monoAt(0) - 5, action: "observe" },
    ...names.map(([name, us], index) => ({ name, sequence: index + 2, mono: monoAt(us), action: "observe" }))]
  const first = 500
  const edges = [first, ...shape.gaps.flat(), last]
  let count = 0
  let smallSum = 0
  for (let index = 0; index + 1 < edges.length; index += 2) {
    const free = edges[index + 1]! - edges[index]!
    count += Math.ceil(free / 100)
    smallSum += free
  }
  const report: HeartbeatReport = {
    type: "heartbeat", clock: "process.hrtime.bigint; integer microseconds after originNs, floored", originNs: String(ORIGIN),
    startAt: HEARTBEAT.startAt, windowStart: HEARTBEAT.windowStart, windowEnd: HEARTBEAT.windowEnd,
    keepUs: HEARTBEAT.keepUs, tailUs: HEARTBEAT.tailUs, capUs: HEARTBEAT.capUs,
    ticks: shape.gaps.length + count + 1, firstUs: first, lastUs: last, sumGapUs: last - first, gaps: shape.gaps,
    small: { count, sumUs: smallSum, maxUs: count ? 100 : 0 },
    cuts: names.map(([name, us], index) => ({ sequence: index + 2, name, us })), stopped: "tail", control: shape.block ?? null,
  }
  return { report, stream }
}
const measured = (gapUs: number) => synthetic({ gaps: [[10_500, 10_500 + gapUs]], windowEndUs: 10_500 + gapUs + 20_000 })
const noopShape = () => synthetic({ gaps: [[10_400, 11_400]], block: { kind: "no-op", requestedMs: 0, scheduledUs: 10_050, beginUs: 10_600, endUs: 10_601 } })
const delayShape = (blockUs = 300_100, extraUs = 2_000) =>
  synthetic({ gaps: [[11_900, 12_000 + blockUs + extraUs]], windowEndUs: 400_000,
    block: { kind: "known-delay", requestedMs: 300, scheduledUs: 10_050, beginUs: 12_000, endUs: 12_000 + blockUs } })

test("reader: a bound report reads its window, coverage, whole and inside turns and the cuts in the longest", () => {
  const { report, stream } = measured(120_000)
  const { problems, reading } = heartbeatReading(report, stream, "measured")
  expect(problems).toEqual([])
  expect(reading!.covered).toBe(true)
  expect(reading!.wholeMaxUs).toBe(120_000)
  expect(reading!.insideMaxUs).toBe(120_000)
  expect(reading!.longest!.cuts).toEqual(["n.store.after-read"])
  expect(reading!.windowUs).toBe(reading!.windowEndUs - 10_000)
})

test("reader: a turn straddling the window's start or end counts whole for the pass bound and only its inside for the fail bound", () => {
  const straddle = synthetic({ gaps: [[9_000, 130_000]], windowEndUs: 150_000 })
  const early = heartbeatReading(straddle.report, straddle.stream, "measured").reading!
  expect([early.wholeMaxUs, early.insideMaxUs]).toEqual([121_000, 120_000])
  const late = synthetic({ gaps: [[140_000, 400_000]], windowEndUs: 150_000, lastUs: 410_000 })
  const read = heartbeatReading(late.report, late.stream, "measured").reading!
  expect([read.wholeMaxUs, read.insideMaxUs]).toEqual([260_000, 10_000])
  const outside = synthetic({ gaps: [[1_000, 9_999], [150_001, 160_000]], windowEndUs: 150_000, lastUs: 161_000 })
  const none = heartbeatReading(outside.report, outside.stream, "measured").reading!
  expect([none.wholeMaxUs, none.insideMaxUs, none.turnsInWindow]).toEqual([null, null, 0])
})

test("reader: each confusable report is refused or uncovered, and a malformed one never throws", () => {
  const read = (mutate: (shape: ReturnType<typeof measured>) => void, role: HeartbeatRole = "measured") => {
    const shape = measured(120_000)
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
  // Impossible small gaps: one gap carrying thousands of µs below a 249 µs largest, counts and span kept equal.
  expect(refused((s) => set(s, { small: { count: 1, sumUs: s.report.small.sumUs, maxUs: 249 }, ticks: s.report.gaps.length + 2 }))).toBe(true)
  // Enough in total but too few to fill the stretches: one stretch needs more than the count allows.
  expect(refused((s) => set(s, { small: { ...s.report.small, maxUs: 99 } }))).toBe(true)
  // Each small-gap rule alone, against a valid neighbour: a largest above the sum; stretches the count cannot fill.
  const crafted = (gaps: (readonly [number, number])[], small: HeartbeatReport["small"]) => {
    const shape = synthetic({ gaps })
    Object.assign(shape.report, { small, ticks: gaps.length + small.count + 1 })
    return heartbeatReading(shape.report, shape.stream, "measured").problems
  }
  const tight: (readonly [number, number])[] = [[550, 12_000], [12_000, 160_050]]
  expect(crafted(tight, { count: 1, sumUs: 50, maxUs: 50 })).toEqual([])
  expect(crafted(tight, { count: 1, sumUs: 50, maxUs: 100 }).join()).toContain("impossible together")
  const split: (readonly [number, number])[] = [[800, 12_000], [12_010, 160_050]]
  expect(crafted(split, { count: 3, sumUs: 310, maxUs: 150 })).toEqual([])
  expect(crafted(split, { count: 2, sumUs: 310, maxUs: 200 }).join()).toContain("stretches between kept turns")
  expect(refused((s) => set(s, { stopped: "cap" }))).toBe(true) // stopped by its cap
  // Stopped by its tail but short of it: otherwise consistent.
  const short = synthetic({ gaps: [[10_500, 130_500]], windowEndUs: 150_500, lastUs: 150_600 })
  expect(heartbeatReading(short.report, short.stream, "measured").problems).toEqual(["the last tick does not reach the window's end plus the tail"])
  expect(refused((s) => set(s, { cuts: s.report.cuts.map((cut, i) => (i === 3 ? { ...cut, name: "n.store.before-read" } : cut)) }))).toBe(true)
  expect(refused((s) => set(s, { cuts: s.report.cuts.filter((_, i) => i !== 1) }))).toBe(true) // a skipped cut
  expect(refused((s) => s.stream.splice(4, 1, { ...s.stream[4]!, mono: s.stream[4]!.mono - 3 }))).toBe(true) // off its mono
  expect(refused((s) => set(s, { originNs: String(ORIGIN + 3_000_000n) }))).toBe(true) // another clock origin
  expect(refused((s) => set(s, { cuts: s.report.cuts.slice(1) }))).toBe(true) // not started at the start cut
  expect(refused((s) => s.stream.push({ name: HEARTBEAT.windowStart, sequence: 8, mono: s.stream.at(-1)!.mono, action: "observe" }))).toBe(true)
  expect(refused((s) => set(s, { control: { kind: "no-op", requestedMs: 0, scheduledUs: 10_050, beginUs: 10_100, endUs: 10_101 } }))).toBe(true)
  expect(refused(() => {}, "no-op")).toBe(true) // a control without its block
  expect(() => read((s) => set(s, { cuts: [0 as never, ...s.report.cuts] }))).not.toThrow()
  expect(refused((s) => set(s, { cuts: [0 as never, ...s.report.cuts] }))).toBe(true)
  expect(refused((s) => set(s, { gaps: [7 as never] }))).toBe(true)
  // Uncovered: the first tick after the window opened.
  const late = read((s) => {
    const shift = 9_700
    set(s, { firstUs: 10_200, sumGapUs: s.report.lastUs! - 10_200, small: { ...s.report.small, count: s.report.small.count - 97, sumUs: s.report.small.sumUs - shift },
      ticks: s.report.ticks - 97 })
  })
  expect(late.problems).toEqual([])
  expect(late.reading!.covered).toBe(false)
})

const startOf = (index: number, role: HeartbeatRole, shape: { report: HeartbeatReport; stream: Cut[] }): HeartbeatStart => {
  const { problems, reading } = heartbeatReading(shape.report, shape.stream, role)
  return { start: index + 1, role, completed: true, pid: 1000 + index, birth: { born: index }, cuts: shape.stream,
    fence: { cursor: 99, cutSequence: shape.stream.length, at: 1, mono: shape.stream.at(-1)!.mono }, heartbeat: shape.report,
    ...(reading ? { reading } : {}), problems }
}
const run = (gaps: readonly number[], noop = noopShape(), delay = delayShape()) =>
  HEARTBEAT_ORDER.map((role, index) =>
    startOf(index, role, role === "no-op" ? noop : role === "known-delay" ? delay : measured(gaps[index - 1] ?? 50_000)))

test("verdict: pass under the bound, unresolved at it, fail on a proved inside overrun, a note from 100 ms", () => {
  expect(heartbeatVerdict(run([20_000, 30_000, 40_000, 50_000, 60_000, 70_000])).result).toBe("passed")
  expect(heartbeatVerdict(run([20_000, 30_000, 40_000, 50_000, 60_000, 70_000])).note).toBeUndefined()
  const under = heartbeatVerdict(run([20_000, 30_000, 40_000, 50_000, 60_000, PASS_MAX_US]))
  expect(under.result).toBe("passed")
  expect(under.note).toContain("off-thread tail")
  expect(heartbeatVerdict(run([20_000, 30_000, 40_000, 50_000, 60_000, 250_000])).result).toBe("inconclusive")
  expect(heartbeatVerdict(run([20_000, 30_000, 40_000, 50_000, 60_000, 250_001])).result).toBe("inconclusive")
  expect(heartbeatVerdict(run([20_000, 30_000, 40_000, 50_000, 60_000, FAIL_MIN_US])).result).toBe("failed")
  expect(heartbeatVerdict(run([20_000, 30_000, 40_000, 1_000_002, 60_000, 70_000])).reason).toContain("past 1000 ms")
  // A proved overrun fails even with a misbehaving control.
  expect(heartbeatVerdict(run([20_000, 30_000, 40_000, 300_000, 60_000, 70_000], noopShape(), delayShape(300_100, 80_000))).result).toBe("failed")
})

test("verdict: a long turn straddling a window's edge decides nothing; its inside part alone can fail", () => {
  const opening = synthetic({ gaps: [[1_000, 10_400]], windowEndUs: 150_000 })
  expect(heartbeatReading(opening.report, opening.stream, "measured").reading!.insideMaxUs).toBe(400)
  const crossing = synthetic({ gaps: [[140_000, 400_000]], windowEndUs: 150_000, lastUs: 410_000 })
  const starts = run([20_000, 30_000, 40_000, 50_000, 60_000, 70_000])
  starts[3] = startOf(3, "measured", crossing)
  expect(heartbeatVerdict(starts).result).toBe("inconclusive")
  expect(heartbeatVerdict(starts).reason).toContain("does not prove an overrun")
})

test("verdict: inconclusive without six covered measured starts or with a control misbehaving", () => {
  const short = run([20_000, 30_000, 40_000, 50_000, 60_000, 70_000])
  short[3] = { ...short[3]!, completed: false }
  expect(heartbeatVerdict(short).result).toBe("inconclusive")
  const uncovered = run([20_000, 30_000, 40_000, 50_000, 60_000, 70_000])
  uncovered[2] = { ...uncovered[2]!, reading: { ...uncovered[2]!.reading!, covered: false } }
  expect(heartbeatVerdict(uncovered).result).toBe("inconclusive")
  // The no-op's own turn above the tolerance; its window holding a long turn; the known delay read beyond its cap, its
  // block too long or too short; the delay's block after the window's end.
  const noisy = synthetic({ gaps: [[10_400, 10_400 + 50_001]], windowEndUs: 80_000,
    block: { kind: "no-op", requestedMs: 0, scheduledUs: 10_050, beginUs: 10_600, endUs: 10_601 } })
  expect(heartbeatVerdict(run([20_000, 30_000, 40_000, 50_000, 60_000, 70_000], noisy)).result).toBe("inconclusive")
  const dirtyNoop = synthetic({ gaps: [[10_400, 11_400], [20_000, 280_000]], windowEndUs: 300_000,
    block: { kind: "no-op", requestedMs: 0, scheduledUs: 10_050, beginUs: 10_600, endUs: 10_601 } })
  expect(controlProblem("no-op", heartbeatReading(dirtyNoop.report, dirtyNoop.stream, "no-op").reading)).toContain("not a passing start's")
  expect(heartbeatVerdict(run([20_000, 30_000, 40_000, 50_000, 60_000, 70_000], noopShape(), delayShape(300_100, 50_000))).result).toBe("inconclusive")
  expect(heartbeatVerdict(run([20_000, 30_000, 40_000, 50_000, 60_000, 70_000], noopShape(), delayShape(311_000))).result).toBe("inconclusive")
  expect(heartbeatVerdict(run([20_000, 30_000, 40_000, 50_000, 60_000, 70_000], noopShape(), delayShape(200_000))).result).toBe("inconclusive")
  const afterClose = synthetic({ gaps: [[11_900, 314_100]], windowEndUs: 200_000, lastUs: 320_000,
    block: { kind: "known-delay", requestedMs: 300, scheduledUs: 10_050, beginUs: 12_000, endUs: 312_100 } })
  expect(controlProblem("known-delay", heartbeatReading(afterClose.report, afterClose.stream, "known-delay").reading)).toContain("not inside its window")
  // A no-op whose floored time ties the endpoint two kept turns share: either could have held it, so the longer bounds
  // it. Two 60 ms turns refuse it; two short turns, or no kept turn able to hold it, leave a clean baseline.
  const tie = (gaps: (readonly [number, number])[], at: number) => {
    const shape = synthetic({ gaps, windowEndUs: 140_000, block: { kind: "no-op", requestedMs: 0, scheduledUs: 10_050, beginUs: at, endUs: at } })
    return heartbeatReading(shape.report, shape.stream, "no-op").reading!
  }
  const longTie = tie([[10_000 + 100, 70_000], [70_000, 130_000]], 70_000)
  expect(longTie.block!.gapUs).toBe(60_000)
  expect(controlProblem("no-op", longTie)).toContain("above 50 ms")
  expect(controlProblem("no-op", tie([[10_000 + 100, 70_000], [70_000, 130_000]], 70_001))).toContain("above 50 ms")
  const shortTie = tie([[10_100, 10_400], [10_400, 10_800]], 10_400)
  expect(shortTie.block!.gapUs).toBe(400)
  expect(controlProblem("no-op", shortTie)).toBeUndefined()
  const unkept = tie([[10_100, 10_400], [10_500, 10_800]], 10_450)
  expect(unkept.block!.gapUs).toBeNull()
  expect(controlProblem("no-op", unkept)).toBeUndefined()
  // The known delay's turn not the window's longest.
  const longer = synthetic({ gaps: [[11_900, 314_100], [320_000, 640_000]], windowEndUs: 700_000,
    block: { kind: "known-delay", requestedMs: 300, scheduledUs: 10_050, beginUs: 12_000, endUs: 312_100 } })
  expect(controlProblem("known-delay", heartbeatReading(longer.report, longer.stream, "known-delay").reading)).toContain("not the window's longest")
})

test("record: recomputes; a tampered reading, role order, fence, ordinal or verdict is refused", () => {
  const starts = run([20_000, 30_000, 40_000, 50_000, 60_000, 70_000])
  const record = { ...heartbeatRecord(starts, undefined), starts }
  expect(heartbeatRecordProblems(record, undefined)).toEqual([])
  const tampered = starts.map((start, index) => (index === 2 ? { ...start, reading: { ...start.reading!, wholeMaxUs: 10 } } : start))
  expect(heartbeatRecordProblems({ ...record, starts: tampered }, undefined).join()).toContain("does not recompute")
  const swapped = [starts[1]!, starts[0]!, ...starts.slice(2)].map((start, index) => ({ ...start, start: index + 1 }))
  expect(heartbeatRecordProblems({ ...record, starts: swapped }, undefined).join()).toContain("role")
  const unfenced = starts.map((start, index) => (index === 4 ? { ...start, fence: { ...start.fence!, cutSequence: 3 } } : start))
  expect(heartbeatRecordProblems({ ...record, starts: unfenced }, undefined).join()).toContain("fence does not close")
  const fenceEarly = starts.map((start, index) => (index === 4 ? { ...start, fence: { ...start.fence!, mono: start.cuts!.at(-1)!.mono - 1 } } : start))
  expect(heartbeatRecordProblems({ ...record, starts: fenceEarly }, undefined).join()).toContain("fence does not close")
  expect(heartbeatRecordProblems({ ...record, verdict: { ...record.verdict, result: "failed" } }, undefined).join()).toContain("verdict")
  const repeated = starts.map((start, index) => (index === 4 ? { ...start, pid: starts[3]!.pid, birth: starts[3]!.birth } : start))
  expect(heartbeatRecordProblems({ ...record, starts: repeated }, undefined).join()).toContain("incarnation")
  expect(heartbeatRecord(starts, "boom").verdict.result).toBe("failed")
})
