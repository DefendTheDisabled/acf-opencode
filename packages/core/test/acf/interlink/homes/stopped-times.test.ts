// CP-ocp-115 §30: stored creation times bound former absences, under one process's clock guard.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { judgeTime, pairGuard, storedText, storedTimes, timedOutcome } from "./stopped-times"

// A child's readings over 26 s with 1 ms of drift; the cut at 6,000 sits inside.
const guard = pairGuard("child", [{ at: 1_000, mono: 10 }, { at: 21_000, mono: 20_010 }, { at: 27_001, mono: 26_010 }])

test("the guard is one process's largest drift from its first reading", () => {
  expect(guard).toEqual({ kind: "child", drift: 1, low: 1_000, high: 27_001, pairs: 3 })
  expect(pairGuard("stepped", [{ at: 0, mono: 0 }, { at: 18_280, mono: 20_000 }]).drift).toBe(1_720)
  expect(() => pairGuard("alone", [{ at: 0, mono: 0 }])).toThrow()
})

test("a stored time later than the cut by more than the drift is stopped-timed; moved before the cut it is a mismatch", () => {
  expect(judgeTime("after", 6_030, 6_000, "release", guard).label).toBe("stopped-timed")
  expect(judgeTime("moved", 5_999, 6_000, "release", guard).label).toBe("mismatch")
  expect(judgeTime("tie", 6_001, 6_000, "release", guard).label).toBe("inconclusive")
  expect(judgeTime("absent", undefined, 6_000, "release", guard).label).toBe("missing")
})

test("a stepped guard, or a cut outside it, settles nothing", () => {
  const stepped = pairGuard("stepped", [{ at: 0, mono: 0 }, { at: 18_280, mono: 20_000 }])
  expect(judgeTime("stepped", 9_000, 1_000, "release", stepped)).toMatchObject({ label: "inconclusive" })
  expect(judgeTime("outside", 6_030, 500, "release", guard)).toMatchObject({ label: "inconclusive" })
})

test("past the span a stored time is settled only through a causal anchor it does not precede", () => {
  expect(judgeTime("no anchor", 27_020, 6_000, "release", guard).label).toBe("inconclusive")
  expect(judgeTime("anchored", 27_020, 6_000, "release", guard, { at: 27_001, label: "hook elapsed" })).toMatchObject({
    label: "stopped-timed", anchor: { tail: 19 } })
  expect(judgeTime("before its anchor", 26_990, 6_000, "release", guard, { at: 27_001, label: "hook elapsed" }).label).toBe("inconclusive")
  expect(judgeTime("anchor at the cut", 27_020, 21_000, "release", guard, { at: 21_000, label: "hook elapsed" }).label).toBe("inconclusive")
})

test("the outcome fails on a mismatch or a missing value and holds anything unsettled as inconclusive", () => {
  const facts = [judgeTime("a", 6_030, 6_000, "c", guard), judgeTime("b", 5_000, 6_000, "c", guard), judgeTime("c", 6_001, 6_000, "c", guard)]
  const { failed, unsettled } = timedOutcome(facts)
  expect(failed.map((fact) => fact.fact)).toEqual(["b"])
  expect(unsettled.map((fact) => fact.fact)).toEqual(["c"])
})

test("stored times are read from a stopped database: sessions, first user rows, messages, next replies and K rows", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "cp115-times-"))
  const file = path.join(folder, "Fixture.db")
  try {
    const db = new Database(file, { create: true, strict: true })
    db.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, time_created INTEGER)")
    db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT)")
    db.run("CREATE TABLE _acf_interlink (id TEXT PRIMARY KEY, created_at INTEGER, time_created INTEGER, time_admitted INTEGER)")
    db.query("INSERT INTO session_v2 VALUES ('ses_p', 6030)").run()
    db.query("INSERT INTO session_message VALUES ('msg_p', 'ses_p', 'user', 4, 27020, '{}')").run()
    db.query("INSERT INTO session_message VALUES ('msg_n', 'ses_p', 'synthetic', 5, 27030, ?)").run(JSON.stringify({ text: "Notice" }))
    db.query("INSERT INTO session_message VALUES ('msg_r', 'ses_p', 'assistant', 6, 27035, ?)").run(
      JSON.stringify({ content: [{ type: "text", text: "Fixture " }, { type: "tool" }, { type: "text", text: "read" }] }))
    db.query("INSERT INTO _acf_interlink VALUES ('msg_p', 6030, 1000, 27010)").run()
    db.close()
    const stored = storedTimes(file, { sessions: ["ses_p", "ses_absent"], messages: ["msg_n", "msg_absent"], kernel: ["msg_p"] })
    expect(stored.sessions.get("ses_p")).toBe(6030)
    expect(stored.sessions.has("ses_absent")).toBe(false)
    expect(stored.firstUser.get("ses_p")).toEqual({ id: "msg_p", time: 27020, seq: 4 })
    expect(stored.messages.get("msg_n")).toMatchObject({ session: "ses_p", type: "synthetic", time: 27030 })
    expect(stored.messages.has("msg_absent")).toBe(false)
    expect(storedText(stored.nextAssistant.get("msg_n")!.data)).toBe("Fixture read")
    expect(storedText(stored.messages.get("msg_n")!.data)).toBe("Notice")
    expect(stored.kernel.get("msg_p")).toEqual({ created_at: 6030, time_created: 1000, time_admitted: 27010 })
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})
