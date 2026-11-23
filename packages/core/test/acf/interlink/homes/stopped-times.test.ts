// CP-ocp-115 §30: stored creation times bound former absences, under each process's offset range and the controller's
// sampled clock watch; same-process monotonic fences are exact.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { ClockStamp } from "../../../../../cli/script/interlink-homes-controls"
import {
  ClockWatch, cutBeforeBeacon, derivedFact, judgeAnchor, judgeOrder, judgePresent, monoFence, pairGuard, storedText, storedTimes, timedOutcome,
  watchOver, watchSummary, type WatchRecord,
} from "./stopped-times"
import { s75WallOrder } from "./tranche-operands"

/** A steady watch: a sample every 20 ms over wall [0, 100 000], offset 0. */
function steadyWatch(from = 0, to = 100_000): WatchRecord {
  const series = []
  for (let at = from; at <= to; at += 20) series.push({ at, offset: 0 })
  return { started: from, ended: to, samples: series.length, everyMs: 20, recordMs: 3, blindMs: 250, maxGapMs: 20, steps: [], blind: [], series }
}
const quiet = steadyWatch()
const steady = pairGuard("child", [{ at: 1_000, mono: 1_000 }, { at: 21_000, mono: 21_000 }, { at: 27_000, mono: 27_000 }])
const clocks = { guards: [steady], watch: quiet }

/** A scripted reader: each call returns the next stamp. */
function scripted(stamps: readonly ClockStamp[]) {
  let index = 0
  return () => stamps[Math.min(index++, stamps.length - 1)]!
}

function watched(stamps: readonly ClockStamp[], blindMs = 250) {
  const watch = new ClockWatch(scripted(stamps), 20, 3, blindMs)
  for (let tick = 1; tick < stamps.length - 1; tick++) watch.tick()
  return watch.stop()
}

test("the guard is the full range of one process's offsets, not distance from its first reading", () => {
  expect(steady).toEqual({ kind: "child", drift: 0, low: 1_000, high: 27_000, pairs: 3 })
  // The review's counterexample: offsets 1000, 1150, 850, 1000. Distance from the first is 150; the excursion is 300.
  const excursion = pairGuard("excursion", [{ at: 1_000, mono: 0 }, { at: 5_050, mono: 3_900 }, { at: 5_850, mono: 5_000 }, { at: 7_000, mono: 6_000 }])
  expect(excursion.drift).toBe(300)
  // Reversal control: a row at 5,140 (mono 3,990) was written 10 ms before a cut at 4,850 (mono 4,000). It must not pass.
  expect(judgeOrder("reversed", 5_140, 4_850, "cut", { guards: [excursion], watch: quiet }).label).toBe("inconclusive")
  expect(() => pairGuard("alone", [{ at: 0, mono: 0 }])).toThrow()
})

test("the band is symmetric: settled only outside it, in either direction, and an exact tie settles nothing", () => {
  expect(judgeOrder("tie", 6_000, 6_000, "cut", clocks).label).toBe("inconclusive")
  expect(judgeOrder("after", 6_001, 6_000, "cut", clocks).label).toBe("stopped-timed")
  expect(judgeOrder("before", 5_999, 6_000, "cut", clocks).label).toBe("mismatch")
  const banded = { guards: [pairGuard("five", [{ at: 0, mono: 0 }, { at: 10_005, mono: 10_000 }])], watch: quiet }
  expect(judgeOrder("at the band", 6_005, 6_000, "cut", banded).label).toBe("inconclusive")
  expect(judgeOrder("at the negative band", 5_995, 6_000, "cut", banded).label).toBe("inconclusive")
  expect(judgeOrder("past the negative band", 5_994, 6_000, "cut", banded).label).toBe("mismatch")
  expect(judgeOrder("past the band", 6_006, 6_000, "cut", banded).label).toBe("stopped-timed")
  expect(judgeOrder("absent", undefined, 6_000, "cut", clocks).label).toBe("missing")
})

test("the watch's offset range bounds any excursion longer than a tick, which sparse end pairs cannot see", () => {
  // Ticks every 20 ms. Between ticks 3 and 4 the wall jumps +500; between ticks 6 and 7 it returns -500.
  const stamps: ClockStamp[] = []
  let wall = 10_000
  for (let tick = 0; tick <= 10; tick++) {
    if (tick === 4) wall += 500
    if (tick === 7) wall -= 500
    stamps.push({ at: wall + tick * 20, mono: tick * 20 })
  }
  const record = watched(stamps)
  expect(record.steps.map((step) => step.step)).toEqual([500, -500])
  const ends = pairGuard("ends", [stamps[0]!, stamps[10]!])
  expect(ends.drift).toBe(0)
  // A stamp taken while the clock was ahead: wall 10,600 at true 10,100, against a cut at 10,140.
  expect(judgeOrder("offsetting, ends only", 10_600, 10_140, "cut", { guards: [ends], watch: steadyWatch(9_000, 12_000) }).label).toBe("stopped-timed")
  expect(judgeOrder("offsetting, watched", 10_600, 10_140, "cut", { guards: [ends], watch: record })).toMatchObject({ label: "inconclusive", band: 500 })
  expect(watchOver(record, 10_000, 10_040)).toMatchObject({ range: 0, steps: [] })
  // A drift below the step threshold still lands in the band through the offset range.
  const creep = watched([0, 1, 2, 3, 4, 5].map((tick) => ({ at: tick * 20 + tick * 2, mono: tick * 20 })))
  expect(creep.steps).toEqual([])
  expect(watchOver(creep, 0, 110).range).toBe(10)
})

test("a gap over the blind limit, as in the review's 300 ms example, settles nothing; an uncovered interval neither", () => {
  // (1000,0), (1300,300), (1800,800): a +500 step and its return inside the first gap are invisible to the samples.
  const coarse = watched([{ at: 1_000, mono: 0 }, { at: 1_300, mono: 300 }, { at: 1_800, mono: 800 }, { at: 1_820, mono: 820 }])
  expect(coarse.blind.map((gap) => gap.gap)).toEqual([300, 500])
  expect(judgeOrder("row stamped during the excursion", 1_620, 1_350, "cut", { guards: [], watch: coarse }).why).toContain("sampled no tick")
  // A blind gap outside the compared interval vetoes it too: its wall endpoints cannot place it.
  expect(judgeOrder("interval after the gaps", 1_819, 1_801, "cut", { guards: [], watch: coarse })).toMatchObject({
    label: "inconclusive", why: expect.stringContaining("during the run") })
  expect(judgeOrder("uncovered", 6_030, 6_000, "cut", { guards: [steady], watch: steadyWatch(6_010) }).why).toContain("did not cover")
  expect(judgeOrder("open-ended watch", 6_030, 6_000, "cut", { guards: [steady], watch: { ...quiet, ended: null } }).label).toBe("stopped-timed")
})

test("the stated residual: an excursion that begins and ends inside one 20 ms tick gap is not seen", () => {
  // +500 at mono 5, back at mono 15: a row stamped at mono 10 reads wall 1,510 though it preceded a cut at mono 30.
  const fine = watched(Array.from({ length: 31 }, (_, tick) => ({ at: 1_000 + tick * 20, mono: tick * 20 })))
  expect(fine).toMatchObject({ steps: [], blind: [], maxGapMs: 20 })
  expect(judgeOrder("inside one gap", 1_510, 1_030, "cut", { guards: [], watch: fine }).label).toBe("stopped-timed")
  expect(watchSummary(fine)).toMatchObject({ series: 31, maxGapMs: 20 })
})

test("a same-process monotonic fence is exact and reads no wall clock; not after it settles nothing", () => {
  expect(monoFence("after", { at: 0, mono: 5_001 }, { at: 99_999, mono: 5_000 }, "beacon")).toMatchObject({ label: "stopped-timed", basis: "monotonic", margin: 1 })
  expect(monoFence("equal", { at: 0, mono: 5_000 }, { at: 0, mono: 5_000 }, "beacon").label).toBe("inconclusive")
  expect(monoFence("before", { at: 9_999, mono: 4_999 }, { at: 0, mono: 5_000 }, "beacon").label).toBe("inconclusive")
  expect(monoFence("absent", undefined, { at: 0, mono: 5_000 }, "beacon").label).toBe("missing")
})

test("presence: a stored time before the probe holds; one after it settles nothing, never contradicts", () => {
  expect(judgePresent("delivered before", 9_000, 6_000, "history", clocks).label).toBe("stopped-timed")
  expect(judgePresent("delivered after (queued at the probe)", 9_000, 9_500, "history", clocks)).toMatchObject({ label: "inconclusive" })
  expect(judgePresent("absent", 9_000, undefined, "history", clocks).label).toBe("missing")
})

test("a stored row before its own causal anchor, by any amount, voids the clock", () => {
  expect(judgeAnchor("after its hook", 8_001, 8_000, "hook elapsed").label).toBe("stopped-timed")
  expect(judgeAnchor("at its hook", 8_000, 8_000, "hook elapsed").label).toBe("stopped-timed")
  expect(judgeAnchor("before its hook", 7_999, 8_000, "hook elapsed").label).toBe("inconclusive")
  expect(judgeAnchor("absent", undefined, 8_000, "hook elapsed").label).toBe("missing")
})

test("the outcome fails on a mismatch or a missing value and holds anything unsettled as inconclusive", () => {
  const facts = [judgeOrder("a", 6_030, 6_000, "c", clocks), judgeOrder("b", 5_000, 6_000, "c", clocks), judgeOrder("c", 6_000, 6_000, "c", clocks)]
  const { failed, unsettled } = timedOutcome(facts)
  expect(failed.map((fact) => fact.fact)).toEqual(["b"])
  expect(unsettled.map((fact) => fact.fact)).toEqual(["c"])
})

test("a derived boolean must equal the live one; unsettled is inconclusive, contradicted is not a derivation", () => {
  const holds = judgeOrder("after", 6_030, 6_000, "c", clocks)
  expect(derivedFact("x.prompted", false, false, [holds])).toMatchObject({ derived: false, label: "equal" })
  expect(derivedFact("x.prompted", true, false, [holds])).toMatchObject({ derived: false, label: "different" })
  expect(derivedFact("x.prompted", false, false, [judgeOrder("tie", 6_000, 6_000, "c", clocks)])).toMatchObject({ derived: null, label: "inconclusive" })
  expect(derivedFact("x.prompted", false, false, [judgeOrder("before", 5_000, 6_000, "c", clocks)])).toMatchObject({ derived: null, label: "contradicted" })
})
test("stored times are read from a stopped database: sessions, first user rows, messages, next replies, K rows and inputs", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "cp115-times-"))
  const file = path.join(folder, "Fixture.db")
  try {
    const db = new Database(file, { create: true, strict: true })
    db.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, time_created INTEGER)")
    db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT)")
    db.run("CREATE TABLE session_inbox (id TEXT PRIMARY KEY, session_id TEXT)")
    db.run("CREATE TABLE _acf_interlink (id TEXT PRIMARY KEY, created_at INTEGER, time_created INTEGER, time_admitted INTEGER)")
    db.query("INSERT INTO session_v2 VALUES ('ses_p', 6030)").run()
    db.query("INSERT INTO session_message VALUES ('msg_p', 'ses_p', 'user', 4, 27020, '{}')").run()
    db.query("INSERT INTO session_message VALUES ('msg_n', 'ses_p', 'synthetic', 5, 27030, ?)").run(JSON.stringify({ text: "Notice" }))
    db.query("INSERT INTO session_message VALUES ('msg_r', 'ses_p', 'assistant', 6, 27035, ?)").run(
      JSON.stringify({ content: [{ type: "text", text: "Fixture " }, { type: "tool" }, { type: "text", text: "read" }] }))
    db.query("INSERT INTO session_inbox VALUES ('msg_q', 'ses_p')").run()
    db.query("INSERT INTO _acf_interlink VALUES ('msg_p', 6030, 1000, 27010)").run()
    db.close()
    const stored = storedTimes(file, { sessions: ["ses_p", "ses_absent"], messages: ["msg_n", "msg_absent"], kernel: ["msg_p"], inputs: ["msg_p", "msg_q", "msg_x"] })
    expect(stored.sessions.get("ses_p")).toBe(6030)
    expect(stored.sessions.has("ses_absent")).toBe(false)
    expect(stored.firstUser.get("ses_p")).toEqual({ id: "msg_p", time: 27020, seq: 4 })
    expect(stored.messages.get("msg_n")).toMatchObject({ session: "ses_p", type: "synthetic", time: 27030 })
    expect(stored.messages.has("msg_absent")).toBe(false)
    expect(storedText(stored.nextAssistant.get("msg_n")!.data)).toBe("Fixture read")
    expect(storedText(stored.messages.get("msg_n")!.data)).toBe("Notice")
    expect(stored.kernel.get("msg_p")).toEqual({ created_at: 6030, time_created: 1000, time_admitted: 27010 })
    expect(stored.inputs.get("msg_p")).toEqual([{ where: "history", session: "ses_p" }])
    expect(stored.inputs.get("msg_q")).toEqual([{ where: "inbox", session: "ses_p" }])
    expect(stored.inputs.get("msg_x")).toEqual([])
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

test("only the asked queries are prepared, and a failed preparation still closes the database", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "cp115-times-absent-"))
  const file = path.join(folder, "Fixture.db")
  try {
    const db = new Database(file, { create: true, strict: true })
    db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT)")
    db.close()
    // No session_v2, inbox or K table: a notice-only ask must not prepare their queries.
    expect(storedTimes(file, { messages: ["msg_none"] }).messages.size).toBe(0)
    expect(() => storedTimes(file, { kernel: ["msg_none"] })).toThrow()
    // The failed preparation's handle is closed: the folder can be removed (Windows refuses while a handle is open).
    await rm(folder, { recursive: true })
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

test("S75's cut order: one report write at or before B's beacon settles; after it contradicts; two or none do not settle", () => {
  const beacon = { cutSequence: 41 }
  const write = (sequence: number) => ({ sequence })
  expect(cutBeforeBeacon("report", [write(37)], beacon, "beacon")).toMatchObject({ label: "stopped-timed", basis: "cut-order", margin: 4 })
  expect(cutBeforeBeacon("report", [write(41)], beacon, "beacon").label).toBe("stopped-timed")
  // Confusable near misses: the write after the beacon, a second write, no write, no beacon.
  expect(cutBeforeBeacon("report", [write(42)], beacon, "beacon").label).toBe("mismatch")
  expect(cutBeforeBeacon("report", [write(30), write(40)], beacon, "beacon").label).toBe("inconclusive")
  expect(cutBeforeBeacon("report", [], beacon, "beacon").label).toBe("missing")
  expect(cutBeforeBeacon("report", [write(37)], undefined, "beacon").label).toBe("missing")
  // A cut-order fact reads no wall clock: the Windows per-fact qualifier passes it through (`os-clock-facts.py`).
  expect(timedOutcome([cutBeforeBeacon("report", [write(37)], beacon, "beacon")])).toEqual({ failed: [], unsettled: [] })
})

test("the S75 reversal rule names K's own wall-order check word for word", async () => {
  const source = await Bun.file(path.join(import.meta.dir, "..", "peer", "h", "verdicts.ts")).text()
  expect(source.split(JSON.stringify(s75WallOrder)).length).toBe(2)
})