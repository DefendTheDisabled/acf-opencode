import { expect, test } from "bun:test"
import { sql, type SQL } from "drizzle-orm"
import { SQLiteDialect } from "drizzle-orm/sqlite-core"
import { Effect } from "effect"
import { Session } from "@opencode/schema/session"
import { ContextSelection } from "@opencode/core/acf/context/selection"
import { SessionHistory } from "@opencode/core/session/history"
import { graph, observe, seed } from "./real-fixture"
import { fixtureRows } from "./suite"
import { testEffect } from "../../lib/effect"

test("metadata unit test runs before interval computation; structural masks never unmask on a model switch", () => {
  const records: ContextSelection.Record[] = [
    {
      id: "old",
      kind: "omit",
      masked: true,
      unit: "c1",
      anchorSeq: 60,
      omission: { intervals: [{ lo: 60, hi: 96 }], keep: [] },
    },
    {
      id: "next",
      kind: "omit",
      masked: false,
      unit: "c2",
      anchorSeq: 80,
      omission: { intervals: [{ lo: 80, hi: 96 }], keep: [] },
    },
    { id: "prune", kind: "omit", masked: false, omission: { intervals: [{ lo: 98, hi: 98 }], keep: [] } },
  ]
  const index = new Map<string, boolean>() // no presenting carrier reached: the shared gate uses each unit's own anchor
  expect(ContextSelection.intervals(records, { lo: 90, hi: 100 }, index)).toEqual([
    { lo: 90, hi: 97 },
    { lo: 99, hi: 100 },
  ])
  expect(ContextSelection.active(records, { lo: 90, hi: 100 }, index).map((record) => record.id)).toEqual(["prune"])
  expect(ContextSelection.intervals(records, { lo: 40, hi: 100 }, index)).toEqual([
    { lo: 40, hi: 79 },
    { lo: 97, hi: 97 },
    { lo: 99, hi: 100 },
  ])
})

const it = testEffect(graph)
it.effect("shown interval read returns Drizzle-shaped data in one range-probe statement before parts decode", () =>
  Effect.gen(function* () {
    const rows = fixtureRows().filter((row) => ["msg_user", "msg_text", "msg_tools"].includes(row.message.id))
    const fixture = yield* seed(rows)
    const queries: SQL[] = []
    const ranges = rows.filter((row) => row.message.id !== "msg_text").map((row) => ({ lo: row.seq, hi: row.seq }))
    const selected = yield* ContextSelection.read(observe(fixture.db, queries), fixture.sessionID, ranges)
    expect(queries).toHaveLength(1)
    const query = new SQLiteDialect().sqlToQuery(queries[0]!).sql
    expect(query).toContain("CROSS JOIN session_message")
    expect(query).not.toContain("ORDER BY")
    const decoded = yield* SessionHistory.decodeMessageRows(fixture.db, selected)
    expect(decoded).toEqual(rows.filter((row) => row.message.id !== "msg_text").map((row) => row.message))
    expect(selected.every((row) => typeof row.data === "object")).toBe(true)
    const plan = yield* fixture.db.all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${queries[0]!}`)
    expect(plan.some((row) => row.detail.includes("SEARCH m USING INDEX session_message_session_seq_idx"))).toBe(true)
    expect(yield* ContextSelection.read(fixture.db, Session.ID.make("ses_other"), ranges)).toEqual([])
  }),
)
