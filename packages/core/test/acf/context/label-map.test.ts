import { expect } from "bun:test"
import { eq, sql, type SQL } from "drizzle-orm"
import { SQLiteDialect } from "drizzle-orm/sqlite-core"
import { Effect, Exit } from "effect"
import { SessionMessage } from "@opencode/schema/session-message"
import type { StoredRow } from "@opencode/plugin/effect/acf-context"
import { ContextLabelMap } from "@opencode/core/acf/context/label-map"
import { ContextOrdinals } from "@opencode/core/acf/context/ordinals"
import { ContextStore } from "@opencode/core/acf/context/store"
import { SessionMessageTable } from "@opencode/core/session/sql"
import { ordinals } from "@opencode/core/acf/context/labels"
import { testEffect } from "../../lib/effect"
import { graph, observe, seed } from "./real-fixture"
import { fixtureRows } from "./suite"

const it = testEffect(graph)
const dialect = new SQLiteDialect()
const source = () => fixtureRows().find((row) => row.message.type === "user")!.message
const rows = () =>
  Array.from(
    { length: 30 },
    (_, n): StoredRow => ({
      seq: n * 3,
      message: { ...source(), id: SessionMessage.ID.make(`msg_label_map_${n}`) },
    }),
  )
const old = sql`CREATE TABLE _acf_context_label (
  session_id TEXT NOT NULL REFERENCES session_v2(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES session_message(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL, PRIMARY KEY(session_id, message_id))`

it.effect("label map: upgrade the landed ff09 shape once; preserve map and message bytes, then use both indexes", () =>
  Effect.gen(function* () {
    const raw = rows()
    const host = yield* seed(raw)
    const messages = yield* host.db.select().from(SessionMessageTable).all()
    yield* host.db.run(sql`DROP TABLE _acf_context_label`)
    yield* host.db.run(old)
    yield* host.db.run(sql`INSERT INTO _acf_context_label VALUES
      (${host.sessionID}, ${raw[1]!.message.id}, 73), (${host.sessionID}, ${raw[9]!.message.id}, 11)`)
    const before = (yield* ContextStore.labels(host.db, host.sessionID)).toSorted((a, b) => a.ordinal - b.ordinal)
    yield* ContextStore.ensure(host.db)
    expect(
      (yield* host.db.all<{ name: string }>(sql`PRAGMA table_info(_acf_context_label)`)).some(
        (row) => row.name === "seq",
      ),
    ).toBe(true)
    expect(yield* host.db.all(sql`SELECT message_id, ordinal, seq FROM _acf_context_label ORDER BY seq`)).toEqual([
      { message_id: raw[1]!.message.id, ordinal: 73, seq: 3 },
      { message_id: raw[9]!.message.id, ordinal: 11, seq: 27 },
    ])
    expect((yield* ContextStore.labels(host.db, host.sessionID)).toSorted((a, b) => a.ordinal - b.ordinal)).toEqual(
      before,
    )
    expect(yield* host.db.select().from(SessionMessageTable).all()).toEqual(messages)
    const indexes = yield* host.db.all<{ name: string }>(sql`PRAGMA index_list(_acf_context_label)`)
    expect(indexes.map((row) => row.name)).toContain("_acf_context_label_seq_idx")
    expect(indexes.map((row) => row.name)).toContain("_acf_context_label_ordinal_idx")
    expect(yield* ContextLabelMap.read(host.db, host.sessionID, [raw[1]!.message.id])).toEqual({
      through: 27,
      maximum: 73,
      labels: [{ messageID: raw[1]!.message.id, ordinal: 73 }],
    })
    yield* ContextStore.ensure(host.db)
    expect((yield* ContextStore.labels(host.db, host.sessionID)).toSorted((a, b) => a.ordinal - b.ordinal)).toEqual(
      before,
    )
    expect(yield* host.db.all(sql`PRAGMA foreign_key_check`)).toEqual([])
    expect(yield* host.db.all(sql`PRAGMA quick_check`)).toEqual([{ quick_check: "ok" }])
  }),
)

it.effect("label map: a backfill failure rolls back ADD COLUMN; the unchanged ff09 table can retry", () =>
  Effect.gen(function* () {
    const raw = rows()
    const host = yield* seed(raw)
    yield* host.db.run(sql`DROP TABLE _acf_context_label`)
    yield* host.db.run(old)
    yield* host.db.run(sql`INSERT INTO _acf_context_label VALUES (${host.sessionID}, ${raw[2]!.message.id}, 19)`)
    yield* host.db.run(sql`CREATE TRIGGER label_upgrade_control BEFORE UPDATE ON _acf_context_label
      BEGIN SELECT RAISE(ABORT, 'backfill control'); END`)
    expect(Exit.isFailure(yield* ContextStore.ensure(host.db).pipe(Effect.exit))).toBe(true)
    expect(
      (yield* host.db.all<{ name: string }>(sql`PRAGMA table_info(_acf_context_label)`)).some(
        (row) => row.name === "seq",
      ),
    ).toBe(false)
    expect(yield* ContextStore.labels(host.db, host.sessionID)).toEqual([
      { messageID: raw[2]!.message.id, ordinal: 19 },
    ])
    yield* host.db.run(sql`DROP TRIGGER label_upgrade_control`)
    yield* ContextStore.ensure(host.db)
    expect(yield* ContextLabelMap.read(host.db, host.sessionID, [raw[2]!.message.id])).toEqual({
      through: 6,
      maximum: 19,
      labels: [{ messageID: raw[2]!.message.id, ordinal: 19 }],
    })
  }),
)

it.effect("label map: shown-only PK reads and independent indexed bounds match C0, including suffix deletion", () =>
  Effect.gen(function* () {
    const raw = rows()
    const host = yield* seed(raw)
    const labels = raw
      .slice(0, 25)
      .filter((_, n) => n % 2 === 0)
      .map((row, n) => ({ messageID: row.message.id, ordinal: 100 - n * 3 }))
    yield* ContextLabelMap.write(host.db, host.sessionID, labels)
    const selected = [raw[0]!, raw[7]!, raw[24]!, raw[28]!, raw[29]!]
    const queries: SQL[] = []
    const input = selected.map((row) => ({ id: row.message.id, seq: row.seq, type: row.message.type }))
    const actual = yield* ContextOrdinals.resolve(observe(host.db, queries), host.sessionID, input, {
      intervals: selected.map((row) => ({ lo: row.seq, hi: row.seq })),
    })
    const expected = ordinals(raw, labels)
    expect(actual).toEqual(new Map(selected.map((row) => [row.message.id, expected.get(row.message.id)])))
    const bound = queries.find((query) => dialect.sqlToQuery(query).sql.includes("ORDER BY seq DESC LIMIT 1"))!
    const plan = yield* host.db.all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${bound}`)
    expect(plan.some((row) => row.detail.includes("COVERING INDEX _acf_context_label_seq_idx"))).toBe(true)
    expect(plan.some((row) => row.detail.includes("COVERING INDEX _acf_context_label_ordinal_idx"))).toBe(true)
    const lookup = queries.find((query) => dialect.sqlToQuery(query).sql.includes("l.message_id AS messageID"))!
    expect(JSON.parse(String(dialect.sqlToQuery(lookup).params[0]))).toEqual(selected.map((row) => row.message.id))
    const lookupPlan = yield* host.db.all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${lookup}`)
    expect(lookupPlan.some((row) => row.detail.includes("session_id=? AND message_id=?"))).toBe(true)
    // Confusable whole-map scan cannot pass the same plan assertion.
    const negative = yield* host.db.all<{ detail: string }>(
      sql`EXPLAIN QUERY PLAN SELECT * FROM _acf_context_label WHERE session_id=${host.sessionID}`,
    )
    expect(negative.some((row) => row.detail.includes("session_id=? AND message_id=?"))).toBe(false)
    const removed = raw[24]!
    yield* host.db.delete(SessionMessageTable).where(eq(SessionMessageTable.id, removed.message.id)).run()
    const rest = raw.filter((row) => row !== removed)
    const retained = labels.filter((label) => label.messageID !== removed.message.id)
    const keys = rest.map((row) => ({ id: row.message.id, seq: row.seq, type: row.message.type }))
    expect(yield* ContextOrdinals.resolve(host.db, host.sessionID, keys, { intervals: [{ lo: 0, hi: 87 }] })).toEqual(
      ordinals(rest, retained),
    )
    expect((yield* ContextLabelMap.read(host.db, host.sessionID, []))?.through).toBe(raw[22]!.seq)
  }),
)
