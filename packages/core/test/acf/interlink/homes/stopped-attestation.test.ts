// CP-ocp-115: the stopped re-read of live verdict inputs, calibrated with positives and confusable negatives.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { type Attested, canonicalJSON, comparedLive, comparedStopped, noticeFacts, stoppedAttestation } from "./assert"

const tool = (metadata: unknown, status = "completed", name = "session_status") => ({ type: "tool", id: "FixtureCall1", name,
  state: { status, content: [{ type: "text", text: "Links to other services: on." }], metadata } })
const noticeData = (kind = "notice", stored: unknown = { producer: "interlink", key: "msg_notice", kind: "event" }) =>
  JSON.stringify({ text: "Notice text", metadata: { acf: { interlink: { kind, task: "msg_task" } }, stored_notice: stored } })

async function withDatabase(run: (file: string) => void | Promise<void>, edit?: (db: Database) => void) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "cp115-attest-"))
  const file = path.join(folder, "Fixture.db")
  const db = new Database(file, { create: true, strict: true })
  try {
    db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, data TEXT)")
    db.run("CREATE TABLE session_part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, type TEXT, call_id TEXT, data TEXT)")
    db.run("CREATE TABLE session_inbox (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, payload TEXT)")
    db.query("INSERT INTO session_message VALUES (?, ?, 'assistant', 5, ?)").run("msg_inline", "ses_x",
      JSON.stringify({ content: [tool({ kind: "status", b: 1, a: 2 })] }))
    db.query("INSERT INTO session_message VALUES (?, ?, 'synthetic', 6, ?)").run("msg_notice", "ses_x", noticeData())
    edit?.(db)
    db.close()
    await run(file)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

const live: Attested = { kind: "tool", name: "b.on", tool: "session_status", session: "ses_x", call: "FixtureCall1", message: "msg_inline",
  state: "completed", output: "Links to other services: on.", metadata: { a: 2, kind: "status", b: 1 } }
const notice: Attested = { kind: "notice", name: "told", session: "ses_x", id: "msg_notice", text: "Notice text",
  facts: noticeFacts("synthetic", noticeData()) }
const count = (ids: string[]): Attested => ({ kind: "count", name: "told.count", session: "ses_x", task: "msg_task",
  selector: "text contains", match: (text) => text.includes("Notice"), ids })
const differences = (file: string, entries: Attested[]) => stoppedAttestation(file, entries).map((result) => result.difference)

test("an unchanged stored part, notice and count re-read exactly, independent of key order", async () => {
  await withDatabase((file) => {
    expect(differences(file, [live, notice, count(["msg_notice"])])).toEqual([undefined, undefined, undefined])
  })
})

test("a notice that moved from the inbox to history keeps its qualifiers and still matches", async () => {
  await withDatabase((file) => {
    expect(differences(file, [notice])).toEqual([undefined])
  }, (db) => {
    db.run("DELETE FROM session_message WHERE id = 'msg_notice'")
    db.query("INSERT INTO session_inbox VALUES (?, ?, 'synthetic', ?)").run("msg_notice", "ses_x", noticeData())
  })
})

test("a changed field, another message, another call, another tool name or a missing row is a difference", async () => {
  await withDatabase((file) => {
    const results = differences(file, [
      { ...live, metadata: { kind: "status", b: 1, a: 3 } },
      { ...live, output: "Links to other services: off." },
      { ...live, message: "msg_other" },
      { ...live, call: "FixtureCall2" },
      { ...live, tool: "interlink" },
      { ...notice, text: "Notice text, changed" },
      { ...notice, id: "msg_absent" },
    ])
    expect(results.every((difference) => difference !== undefined)).toBe(true)
  })
})

test("a same-ID notice from another producer, or an unmarked one, with the same text, is a difference", async () => {
  await withDatabase((file) => {
    expect(differences(file, [notice])[0]).toBe("live and stopped notice differ")
  }, (db) => db.query("UPDATE session_message SET data = ? WHERE id = 'msg_notice'").run(noticeData("message")))
  await withDatabase((file) => {
    expect(differences(file, [notice])[0]).toBe("live and stopped notice differ")
  }, (db) => db.query("UPDATE session_message SET data = ? WHERE id = 'msg_notice'").run(noticeData("notice", null)))
  await withDatabase((file) => {
    expect(differences(file, [notice])[0]).toBe("live and stopped notice differ")
  }, (db) => db.run("UPDATE session_message SET type = 'user' WHERE id = 'msg_notice'"))
})

test("a split part takes precedence over the message's inline content, as native history reads it", async () => {
  await withDatabase((file) => {
    expect(differences(file, [live])[0]).toBe("live and stopped tool part differ")
  }, (db) => db.query("INSERT INTO session_part VALUES ('prt_1', 'ses_x', 'msg_inline', 'tool', 'FixtureCall1', ?)")
    .run(JSON.stringify(tool({ kind: "status", b: 1, a: 9 }))))
})

test("a stopped part that is not terminal is reported per input, not thrown", async () => {
  await withDatabase((file) => {
    const [result] = stoppedAttestation(file, [live])
    expect(result!.difference).toContain("not a terminal tool state (running)")
    expect(result!.stopped).toMatchObject({ message: "msg_inline", tool: "session_status" })
  }, (db) => db.query("UPDATE session_message SET data = ? WHERE id = 'msg_inline'")
    .run(JSON.stringify({ content: [tool({ kind: "status" }, "running")] })))
})

test("a count read as zero live and one stopped, or one live and two stopped, is a difference", async () => {
  await withDatabase((file) => {
    expect(differences(file, [count([])])[0]).toBe("live and stopped counted notices differ")
    expect(differences(file, [count(["msg_notice"])])[0]).toBe("live and stopped counted notices differ")
  }, (db) => db.query("INSERT INTO session_inbox VALUES (?, ?, 'synthetic', ?)").run("msg_second", "ses_x", noticeData()))
  await withDatabase((file) => {
    expect(differences(file, [count([])])[0]).toBe("live and stopped counted notices differ")
  })
})

test("a malformed stopped row is reported as that input's own difference, alongside the others", async () => {
  await withDatabase((file) => {
    const results = differences(file, [live, notice])
    expect(results[0]).toBeUndefined()
    expect(results[1]).toStartWith("malformed stopped row:")
  }, (db) => {
    db.run("UPDATE session_message SET data = '{not json' WHERE id = 'msg_notice'")
  })
  await withDatabase((file) => {
    const results = differences(file, [live, notice])
    expect(results[0]).toStartWith("malformed stopped row:")
    expect(results[1]).toBeUndefined()
  }, (db) => {
    db.query("INSERT INTO session_part VALUES ('prt_1', 'ses_x', 'msg_inline', 'tool', 'FixtureCall1', '{not json')").run()
  })
})
test("the reported digests use the compared projection: equal values show equal forms, a changed one does not", async () => {
  await withDatabase((file) => {
    const forms = (entries: Attested[]) => stoppedAttestation(file, entries).map((result) =>
      [canonicalJSON(comparedLive(result.entry)), canonicalJSON(comparedStopped(result.stopped))] as const)
    for (const [left, right] of forms([live, notice, count(["msg_notice"])])) expect(left).toBe(right)
    const [changedTool, changedNotice] = forms([{ ...live, output: "Links to other services: off." }, { ...notice, text: "Other" }])
    expect(changedTool[0]).not.toBe(changedTool[1])
    expect(changedNotice[0]).not.toBe(changedNotice[1])
    expect(comparedStopped(undefined)).toBeNull()
  })
})