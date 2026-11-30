// CP-ocp-115: a peer start's positive stopped creation witness (R1H2's hazard), with confusable absences refused.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { peerStartCreated } from "./assert"
import type { Home } from "./home"
import { canonical } from "./manifest"

const item = "msg_FixtureStart"
const sender = "srv_FixtureA"
const input = (service = sender) => JSON.stringify({ text: "Fixture start", metadata: { acf: { origin: { channel: "interlink-peer",
  attested: { service, sessionID: "ses_FixtureCaller" } } } } })

async function withDatabase(edit: (db: Database) => void, run: (source: { home: Home; stopped: string }) => Promise<void>) {
  const folder = await canonical(await mkdtemp(path.join(os.tmpdir(), "cp115-start-")), "folder")
  const file = path.join(folder, "Fixture.db")
  const db = new Database(file, { create: true, strict: true })
  try {
    db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, data TEXT)")
    db.run("CREATE TABLE _acf_interlink (id TEXT, peer_service TEXT, kind TEXT, created INTEGER, created_at INTEGER, recipient_session TEXT)")
    db.query("INSERT INTO session_message VALUES (?, 'ses_FixtureStarted', 'user', 1, ?)").run(item, input())
    db.query("INSERT INTO session_message VALUES ('msg_FixtureReply', 'ses_FixtureStarted', 'assistant', 2, '{}')").run()
    db.query("INSERT INTO _acf_interlink VALUES (?, ?, 'task', 1, 1795000000000, 'ses_FixtureStarted')").run(item, sender)
    edit(db)
    db.close()
    await run({ home: { roots: { home: folder, database: file, project: folder } } as unknown as Home, stopped: file })
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

test("the reserved session holding the attested start first, with K's stored creation, is creation", async () => {
  await withDatabase(() => {}, async (source) => {
    expect(await peerStartCreated(source, item, sender)).toEqual({ recipient: "ses_FixtureStarted", seq: 1, createdAt: 1795000000000 })
  })
})

test("a missing K row, a null creation time, another session, a later position or another sender is not creation", async () => {
  const absences: ((db: Database) => void)[] = [
    (db) => db.run("DELETE FROM _acf_interlink"),
    (db) => db.run("UPDATE _acf_interlink SET created_at = NULL"),
    (db) => db.run("UPDATE _acf_interlink SET recipient_session = 'ses_FixtureOther'"),
    (db) => db.run("UPDATE _acf_interlink SET created = 0"),
    (db) => db.run("UPDATE session_message SET seq = 3 WHERE id = '" + item + "'"),
    (db) => db.query("UPDATE session_message SET data = ? WHERE id = ?").run(input("srv_FixtureOther"), item),
    (db) => db.run("DELETE FROM session_message WHERE id = '" + item + "'"),
  ]
  for (const edit of absences)
    await withDatabase(edit, async (source) => {
      await expect(peerStartCreated(source, item, sender)).rejects.toThrow()
    })
})
