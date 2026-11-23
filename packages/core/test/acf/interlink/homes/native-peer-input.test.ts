// CP-ocp-115: one peer input's native record by ID, from a synthetic stopped file. No process runs.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { nativePeerInput, type StoppedHome } from "./assert"
import type { Home } from "./home"
import { canonical } from "./manifest"

const metadata = {
  acf: {
    origin: { kind: "agent", channel: "interlink-peer", attested: { service: "srv_fixtureb", sessionID: "ses_fixtureholder" } },
    interlink: { kind: "notice", task: "msg_fixturetask" },
  },
}

async function stopped(rows: (database: Database) => void) {
  const parent = await canonical(await mkdtemp(path.join(os.tmpdir(), "cp115-peer-input-")), "folder")
  const file = path.join(parent, "Fixture.db")
  const database = new Database(file, { create: true, strict: true })
  database.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL)")
  database.run("CREATE TABLE session_inbox (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL)")
  rows(database)
  database.close(true)
  const home = { roots: { home: parent, database: file } } as unknown as Home
  const source: StoppedHome = { home, stopped: await canonical(file, "file") }
  return { parent, source }
}

test("a queued peer input's type comes from native's inbox column, not its payload", async () => {
  const { parent, source } = await stopped((database) =>
    database.run("INSERT INTO session_inbox VALUES (?, ?, ?, ?)",
      ["msg_fixturereport", "ses_fixturecaller", "synthetic", JSON.stringify({ text: "Fixture report", metadata })]))
  try {
    expect(await nativePeerInput(source, "msg_fixturereport")).toEqual({
      id: "msg_fixturereport", where: "inbox", session: "ses_fixturecaller", type: "synthetic", text: "Fixture report",
      channel: "interlink-peer", attested: { service: "srv_fixtureb", session: "ses_fixtureholder" },
      relation: { kind: "notice", task: "msg_fixturetask" },
    })
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

test("a promoted peer input reads from history; one in both places, or neither, is refused", async () => {
  const data = JSON.stringify({ text: "Fixture report", metadata })
  const history = await stopped((database) =>
    database.run("INSERT INTO session_message VALUES (?, ?, ?, ?)", ["msg_fixturereport", "ses_fixturecaller", "synthetic", data]))
  const both = await stopped((database) => {
    database.run("INSERT INTO session_message VALUES (?, ?, ?, ?)", ["msg_fixturereport", "ses_fixturecaller", "synthetic", data])
    database.run("INSERT INTO session_inbox VALUES (?, ?, ?, ?)", ["msg_fixturereport", "ses_fixturecaller", "synthetic", data])
  })
  try {
    expect(await nativePeerInput(history.source, "msg_fixturereport")).toMatchObject({ where: "history", type: "synthetic" })
    await expect(nativePeerInput(both.source, "msg_fixturereport")).rejects.toThrow("not exactly one native input")
    await expect(nativePeerInput(history.source, "msg_fixtureabsent")).rejects.toThrow("not exactly one native input")
  } finally {
    await rm(history.parent, { recursive: true, force: true })
    await rm(both.parent, { recursive: true, force: true })
  }
})
