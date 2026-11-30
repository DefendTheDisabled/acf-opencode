// CP-ocp-115: the shared cancel texts and the stopped cancel delivery history.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { InterlinkText } from "../../../../src/acf/interlink/text"
import { cancelTexts, storedCancelTiming } from "./cancel"

test("cancel texts are native's exact accepted outcome and pending acknowledgement", () => {
  const texts = cancelTexts("msg_target", "FixtureB")
  expect(texts.task).toBe("msg_target")
  expect(texts.accepted).toBe(InterlinkText.peer.outcome.cancelled("msg_target", "FixtureB", {
    kind: "cancelled", at: "2000-01-01T00:00:00.000Z", input: { kind: "withdrawn-before-read" },
  }))
  expect(texts.pending).toBe(InterlinkText.peer.withdrawn.requested("msg_target", "FixtureB"))
  expect(texts.accepted).not.toBe(texts.pending)
})

async function withCancel(run: (file: string) => void, rows: (db: Database) => void) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "cp115-cancel-"))
  const file = path.join(folder, "Fixture.db")
  const db = new Database(file, { create: true, strict: true })
  try {
    db.run(`CREATE TABLE _acf_interlink_out (id TEXT, kind TEXT, time_created INTEGER, first_sent_at INTEGER, last_attempt_at INTEGER,
      next_attempt_at INTEGER, decided_at INTEGER, attempts INTEGER, in_flight INTEGER, delivery TEXT, last_observation TEXT)`)
    db.run("CREATE TABLE session_message (id TEXT, type TEXT, time_created INTEGER)")
    rows(db)
    db.close()
    run(file)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

test("stored cancel timing reads the row's history and its notice; inline needs no cause, pending names none", async () => {
  await withCancel((file) => {
    const timing = storedCancelTiming(file, "msg_cancel", "msg_notice", "pending")
    expect(timing).toMatchObject({ created: 1000, firstClaim: 2008, decided: 2044, attempts: 1, inFlight: null, delivery: "accepted",
      lastObservation: { type: "decided", observation: "accepted" }, notice: 2051 })
    expect(timing.cause.startsWith("not established")).toBe(true)
    expect(storedCancelTiming(file, "msg_cancel", "msg_notice", "inline").cause.startsWith("not applicable")).toBe(true)
  }, (db) => {
    db.query("INSERT INTO _acf_interlink_out VALUES ('msg_cancel', 'cancel', 1000, 2008, 2008, NULL, 2044, 1, NULL, 'accepted', ?)")
      .run(JSON.stringify({ type: "decided", observation: "accepted", at: 2044 }))
    db.run("INSERT INTO session_message VALUES ('msg_notice', 'synthetic', 2051)")
  })
})

test("a missing cancel row, a non-cancel row or a missing notice is refused", async () => {
  for (const edit of [
    (db: Database) => db.run("INSERT INTO session_message VALUES ('msg_notice', 'synthetic', 2051)"),
    (db: Database) => {
      db.run("INSERT INTO _acf_interlink_out VALUES ('msg_cancel', 'task', 1000, 1004, 1004, NULL, 1040, 1, NULL, 'accepted', NULL)")
      db.run("INSERT INTO session_message VALUES ('msg_notice', 'synthetic', 2051)")
    },
    (db: Database) => db.run("INSERT INTO _acf_interlink_out VALUES ('msg_cancel', 'cancel', 1000, 1004, 1004, NULL, 1040, 1, NULL, 'accepted', NULL)"),
  ])
    await withCancel((file) => expect(() => storedCancelTiming(file, "msg_cancel", "msg_notice", "pending")).toThrow(), edit)
})