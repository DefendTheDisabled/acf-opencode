// CP-ocp-115 §30: stored creation times bound former absences, under each process's offset range and the controller's
// continuous clock watch.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { ClockStamp } from "../../../../../cli/script/interlink-homes-controls"
import { ClockWatch, derivedFact, judgeOrder, pairGuard, storedText, storedTimes, timedOutcome, watchOver, type WatchRecord } from "./stopped-times"

/** A watch over [0, 100 000] that saw nothing. */
const quiet: WatchRecord = { started: 0, ended: 100_000, samples: 5_000, everyMs: 20, recordMs: 3, blindMs: 1_000, maxGapMs: 25, steps: [], blind: [] }
const steady = pairGuard("child", [{ at: 1_000, mono: 10 }, { at: 21_000, mono: 20_010 }, { at: 27_000, mono: 26_010 }])
const clocks = { guards: [steady], watch: quiet }

/** A scripted reader: each call returns the next stamp. */
function scripted(stamps: readonly ClockStamp[]) {
  let index = 0
  return () => stamps[Math.min(index++, stamps.length - 1)]!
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

test("the watch sees a step that later steps back; sparse pairs at its ends cannot", () => {
  // Ticks every 20 ms. Between ticks 3 and 4 the wall jumps +500; between ticks 6 and 7 it returns -500.
  const stamps: ClockStamp[] = []
  let wall = 10_000
  for (let tick = 0; tick <= 10; tick++) {
    if (tick === 4) wall += 500
    if (tick === 7) wall -= 500
    stamps.push({ at: wall + tick * 20, mono: tick * 20 })
  }
  const watch = new ClockWatch(scripted(stamps), 20, 3, 1_000)
  for (let tick = 1; tick <= 9; tick++) watch.tick()
  const record = watch.stop()
  expect(record.steps.map((step) => step.step)).toEqual([500, -500])
  // The two ends alone agree perfectly: offsetting steps are invisible to them.
  const ends = pairGuard("ends", [stamps[0]!, stamps[10]!])
  expect(ends.drift).toBe(0)
  // A stamp taken while the clock was ahead: wall 10,600 at true 10,100, against a cut at 10,140.
  expect(judgeOrder("offsetting, ends only", 10_600, 10_140, "cut", { guards: [ends], watch: { ...quiet, started: 9_000 } }).label).toBe("stopped-timed")
  expect(judgeOrder("offsetting, watched", 10_600, 10_140, "cut", { guards: [ends], watch: record })).toMatchObject({
    label: "inconclusive", band: 1_000 })
  expect(watchOver(record, 10_000, 10_040).steps).toEqual([])
})

test("a blind span or an uncovered interval settles nothing", () => {
  const stalled = new ClockWatch(scripted([{ at: 0, mono: 0 }, { at: 20, mono: 20 }, { at: 2_020, mono: 2_020 }, { at: 2_040, mono: 2_040 }]))
  stalled.tick()
  stalled.tick()
  const record = stalled.stop()
  expect(record.steps).toEqual([])
  expect(record.blind).toEqual([{ from: 20, to: 2_020, gap: 2_000 }])
  expect(judgeOrder("stalled", 1_500, 100, "cut", { guards: [steady], watch: record }).why).toContain("blind")
  expect(judgeOrder("uncovered", 6_030, 6_000, "cut", { guards: [steady], watch: { ...quiet, started: 6_010 } }).why).toContain("did not cover")
  expect(judgeOrder("open-ended watch", 6_030, 6_000, "cut", { guards: [steady], watch: { ...quiet, ended: null } }).label).toBe("stopped-timed")
})

test("a band past the tolerance, or a stored time before its causal anchor, settles nothing", () => {
  const stepped = pairGuard("stepped", [{ at: 0, mono: 0 }, { at: 18_280, mono: 20_000 }])
  expect(judgeOrder("stepped", 9_000, 1_000, "cut", { guards: [stepped], watch: quiet }).why).toContain("clock band 1720")
  expect(judgeOrder("anchored", 27_020, 6_000, "cut", clocks, { at: 27_001, label: "hook elapsed" }).label).toBe("stopped-timed")
  expect(judgeOrder("before its anchor", 26_990, 6_000, "cut", clocks, { at: 27_001, label: "hook elapsed" }).why).toContain("anchor")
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
