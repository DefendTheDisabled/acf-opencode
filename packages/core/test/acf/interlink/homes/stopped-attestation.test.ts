// CP-ocp-115: the stopped re-read of live verdict inputs, calibrated with a positive and confusable negatives.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { type Attested, stoppedAttestation } from "./assert"

async function withDatabase(run: (file: string, db: Database) => void | Promise<void>) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "cp115-attest-"))
  const file = path.join(folder, "Fixture.db")
  const db = new Database(file, { create: true, strict: true })
  try {
    db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, data TEXT)")
    db.run("CREATE TABLE session_part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, type TEXT, call_id TEXT, data TEXT)")
    db.run("CREATE TABLE session_inbox (id TEXT PRIMARY KEY, session_id TEXT, payload TEXT)")
    const tool = (metadata: unknown) => ({ type: "tool", id: "FixtureCall1", name: "session_status",
      state: { status: "completed", content: [{ type: "text", text: "Links to other services: on." }], metadata } })
    db.query("INSERT INTO session_message VALUES (?, ?, 'assistant', 5, ?)").run("msg_inline", "ses_x",
      JSON.stringify({ content: [tool({ kind: "status", b: 1, a: 2 })] }))
    db.query("INSERT INTO session_message VALUES (?, ?, 'synthetic', 6, ?)").run("msg_notice", "ses_x", JSON.stringify({ text: "Notice text" }))
    db.close()
    await run(file, db)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

const live: Attested = { kind: "tool", name: "b.on", session: "ses_x", call: "FixtureCall1", message: "msg_inline", state: "completed",
  output: "Links to other services: on.", metadata: { a: 2, kind: "status", b: 1 } }
const notice: Attested = { kind: "notice", name: "told", session: "ses_x", id: "msg_notice", text: "Notice text" }

test("an unchanged stored part and notice re-read exactly, independent of key order", async () => {
  await withDatabase((file) => {
    const results = stoppedAttestation(file, [live, notice])
    expect(results.map((result) => result.difference)).toEqual([undefined, undefined])
  })
})

test("a changed field, another message, another call or a missing row is a difference, never a match", async () => {
  await withDatabase((file) => {
    const results = stoppedAttestation(file, [
      { ...live, metadata: { kind: "status", b: 1, a: 3 } },
      { ...live, output: "Links to other services: off." },
      { ...live, message: "msg_other" },
      { ...live, call: "FixtureCall2" },
      { ...notice, text: "Notice text, changed" },
      { ...notice, id: "msg_absent" },
    ])
    expect(results.map((result) => result.difference === undefined)).toEqual([false, false, false, false, false, false])
  })
})
