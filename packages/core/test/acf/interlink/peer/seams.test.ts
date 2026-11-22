// ACF: CP-ocp-113 slice 1, source checks: K-T-SEAMS' K-port part (2.21), K-T-MIGRATE's import check (C7) and K-T-LIVE
// (C14), the last against committed fixture bytes of native's table at dd5a, never a Git lookup.
import { describe, expect, test } from "bun:test"
import path from "node:path"
import Sqlite from "bun:sqlite"
import { getTableConfig } from "drizzle-orm/sqlite-core"
import { InterlinkPeerTables } from "@opencode/core/acf/interlink/peer/tables"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"

const packages = path.resolve(import.meta.dir, "../../../../..")
const sources = await Promise.all(
  Array.from(new Bun.Glob("*/src/**/*.{ts,tsx}").scanSync({ cwd: packages })).map(async (file) => ({
    file: file.replaceAll("\\", "/"),
    text: await Bun.file(path.join(packages, file)).text(),
  })),
)
const own = (file: string) => file.startsWith("core/src/acf/interlink/")

describe("K-T-SEAMS, K's ports (CP-ocp-113 2.21)", () => {
  test("no production source passes test controls to the Interlink service", () => {
    const calls = sources.flatMap(({ file, text }) =>
      [...text.matchAll(/AcfInterlink\.configured\(([^)]*)\)/g)].map((match) => ({ file, argument: match[1] })),
    )
    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) expect(call.argument).not.toMatch(/\btest\b/)
  })

  test("the cut names are read only inside Interlink's own files: no configuration, route or tool input names one", () => {
    const naming = sources.filter(({ text }) =>
      /["']k\.(branch|tx|claim|end|report|resume|publish|open|decision)\./.test(text),
    )
    expect(naming.length).toBeGreaterThan(0)
    for (const { file } of naming) expect(own(file)).toBe(true)
  })
})

describe("K-T-MIGRATE's import check (C7 condition 1)", () => {
  test("only K's own files use K's declaration of `_acf_interlink`", () => {
    for (const { file, text } of sources)
      if (text.includes("PeerInterlinkTable")) expect(file.startsWith("core/src/acf/interlink/peer/")).toBe(true)
  })

  test("no relational query or `SELECT *` touches either declaration", () => {
    for (const { file, text } of sources) {
      if (!text.includes("_acf_interlink") && !text.includes("InterlinkTable")) continue
      expect({ file, star: /SELECT\s+\*\s+FROM\s+_acf_interlink/i.test(text) }).toEqual({ file, star: false })
      expect({ file, relational: /\.query\.\w*[Ii]nterlink/.test(text) }).toEqual({ file, relational: false })
    }
  })
})

// Native's live predicate and its partial index at dd5a (packages/core/src/acf/interlink/sql.ts:22,106,118), as bytes.
const DD5A_LIVE = "(admitted IN ('pending', 'admitted') OR (kind = 'task' AND state = 'open') OR owed IS NOT NULL)"
const DD5A_LIVE_INDEX = `CREATE INDEX _acf_interlink_live_idx ON _acf_interlink(id) WHERE ${DD5A_LIVE}`

describe("K-T-LIVE (C14)", () => {
  test("`LIVE` and both definitions of the live index are byte-equal to dd5a's", () => {
    expect(InterlinkSql.LIVE).toBe(DD5A_LIVE)
    const declared = getTableConfig(InterlinkSql.InterlinkTable).indexes.find(
      (entry) => entry.config.name === "_acf_interlink_live_idx",
    )
    // A raw predicate is one string chunk in the declared `where`.
    const chunks = (declared?.config.where?.queryChunks ?? []) as { value?: unknown }[]
    expect(chunks.map((chunk) => (typeof chunk.value === "string" ? chunk.value : "")).join("")).toBe(DD5A_LIVE)
  })

  test("on a migrated table the stage's and `loadedHolders`' reads still use the partial index", () => {
    const db = new Sqlite(":memory:")
    try {
      db.run(
        "CREATE TABLE _acf_interlink (id TEXT NOT NULL PRIMARY KEY, schema_version INTEGER NOT NULL, kind TEXT NOT NULL, notice TEXT, task TEXT, sender_session TEXT, sender_message TEXT, sender_call TEXT, sender_identity TEXT, recipient_session TEXT NOT NULL, created INTEGER NOT NULL, created_at INTEGER, payload TEXT, admitted TEXT NOT NULL, admitted_reason TEXT, enqueued_seq INTEGER, read_seq INTEGER, state TEXT, reason TEXT, owed TEXT, return_id TEXT, followups INTEGER NOT NULL, ends INTEGER, models TEXT, time_created INTEGER NOT NULL, time_admitted INTEGER, time_read INTEGER, time_closed INTEGER)",
      )
      db.run(DD5A_LIVE_INDEX)
      for (const [name, type] of InterlinkPeerTables.peerColumns)
        db.run(`ALTER TABLE _acf_interlink ADD COLUMN ${name} ${type}`)
      db.run(InterlinkPeerTables.PEER_INDEX)
      const stored = db
        .query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name = '_acf_interlink_live_idx'")
        .get()
      expect(stored?.sql).toBe(DD5A_LIVE_INDEX)
      const plan = (query: string) =>
        db
          .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${query}`)
          .all()
          .map((row) => row.detail)
          .join(" | ")
      expect(plan(`SELECT id FROM _acf_interlink WHERE ${DD5A_LIVE} AND time_created < 5`)).toContain(
        "_acf_interlink_live_idx",
      )
      expect(
        plan(
          `SELECT DISTINCT recipient_session FROM _acf_interlink WHERE ${DD5A_LIVE} AND kind = 'task' AND state = 'open'`,
        ),
      ).toContain("_acf_interlink_live_idx")
    } finally {
      db.close()
    }
  })
})
