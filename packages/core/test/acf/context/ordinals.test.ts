import { expect } from "bun:test"
import { sql, type SQL } from "drizzle-orm"
import { SQLiteDialect } from "drizzle-orm/sqlite-core"
import { Effect } from "effect"
import { SessionMessage } from "@opencode/schema/session-message"
import { userOnly, type StoredRow } from "@opencode/plugin/effect/acf-context"
import { ContextLabelMap } from "@opencode/core/acf/context/label-map"
import { ContextOrdinals } from "@opencode/core/acf/context/ordinals"
import { ordinals } from "@opencode/core/acf/context/labels"
import { testEffect } from "../../lib/effect"
import { fixtureRows } from "./suite"
import { graph, observe, seed } from "./real-fixture"

const it = testEffect(graph)
const dialect = new SQLiteDialect()
const ranges = (query: SQL) => JSON.parse(String(dialect.sqlToQuery(query).params.at(-1))) as number[][]
it.effect("ordinals: one batched covering and filtered-JSON count agrees with C0 over sparse seqs and every type", () =>
  Effect.gen(function* () {
    const rows = fixtureRows()
    // C0's pool enforces globally unique seqs and IDs.
    const unique = rows
    const fixture = yield* seed(unique)
    const selected = unique.filter((_, index) => index % 3 === 0).sort((a, b) => a.seq - b.seq)
    const queries: SQL[] = []
    const result = yield* ContextOrdinals.resolve(
      observe(fixture.db, queries),
      fixture.sessionID,
      selected.map((row) => ({
        id: row.message.id,
        type: row.message.type,
        seq: row.seq,
        ...(userOnly(row.message) ? { userOnly: true as const } : {}),
      })),
      { intervals: selected.map((row) => ({ lo: row.seq, hi: row.seq })) },
    )
    const expected = ordinals(unique)
    for (const row of selected) expect(result.get(row.message.id)).toEqual(expected.get(row.message.id))
    const counts = queries.filter((query) => new SQLiteDialect().sqlToQuery(query).sql.includes("count(*)"))
    expect(counts).toHaveLength(1)
    const plan = yield* fixture.db.all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${counts[0]!}`)
    const covering = (rows: readonly { detail: string }[]) =>
      rows.some((row) => row.detail.includes("SEARCH m USING COVERING INDEX session_message_session_type_seq_idx"))
    expect(covering(plan)).toBe(true)
    expect(
      covering(
        yield* fixture.db.all<{ detail: string }>(
          sql`EXPLAIN QUERY PLAN SELECT count(*) FROM session_message AS m NOT INDEXED WHERE session_id=${fixture.sessionID}`,
        ),
      ),
    ).toBe(false)
  }),
)

it.effect("ordinals: frozen v1 map, unmapped imported rows and native continuation use the same resolver", () =>
  Effect.gen(function* () {
    const all = fixtureRows()
    const rows = [...new Map(all.map((row) => [row.seq, row])).values()].sort((a, b) => a.seq - b.seq)
    const fixture = yield* seed(rows)
    const mapped = [
      { messageID: rows[1]!.message.id, ordinal: 19 },
      { messageID: rows[4]!.message.id, ordinal: 25 },
    ]
    yield* ContextLabelMap.write(fixture.db, fixture.sessionID, mapped)
    const keys = rows.map((row) => ({
      id: row.message.id,
      seq: row.seq,
      type: row.message.type,
      ...(userOnly(row.message) ? { userOnly: true as const } : {}),
    }))
    const result = yield* ContextOrdinals.resolve(fixture.db, fixture.sessionID, keys, {
      intervals: [{ lo: 0, hi: keys.at(-1)!.seq }],
    })
    const expected = ordinals(rows, mapped)
    expect(result).toEqual(expected)
    expect(
      yield* ContextOrdinals.resolve(fixture.db, fixture.sessionID, keys.slice(-3), {
        intervals: [{ lo: keys.at(-3)!.seq, hi: keys.at(-1)!.seq }],
      }),
    ).toEqual(new Map(keys.slice(-3).map((row) => [row.id, expected.get(row.id)])))
    const sparse = [keys[0]!, keys[2]!, keys.at(-1)!]
    expect(
      yield* ContextOrdinals.resolve(fixture.db, fixture.sessionID, sparse, {
        intervals: sparse.map((row) => ({ lo: row.seq, hi: row.seq })),
      }),
    ).toEqual(new Map(sparse.map((row) => [row.id, expected.get(row.id)])))
  }),
)

it.effect("ordinals count omitted intervals, while fetched-but-skipped numbered keys advance in memory", () =>
  Effect.gen(function* () {
    const source = fixtureRows()
    const shape = [
      [2, "user"],
      [5, "system"],
      [8, "assistant"],
      [11, "compaction"],
      [14, "synthetic"],
      [17, "shell"],
      [20, "user"],
      [23, "system"],
      [26, "synthetic"],
    ] as const
    const rows = shape.map(
      ([seq, type]): StoredRow => ({
        seq,
        message: {
          ...source.find((row) => row.message.type === type)!.message,
          id: SessionMessage.ID.make(`msg_ordinal_${seq}`),
        },
      }),
    )
    const host = yield* seed(rows)
    const selected = rows
      .filter((row) => [8, 20, 23, 26].includes(row.seq))
      .map((row) => ({ id: row.message.id, type: row.message.type, seq: row.seq }))
    const queries: SQL[] = []
    const result = yield* ContextOrdinals.resolve(observe(host.db, queries), host.sessionID, selected, {
      intervals: [
        { lo: 8, hi: 11 },
        { lo: 20, hi: 26 },
      ],
      skipped: [{ seq: 11, type: "compaction" }],
    })
    const expected = ordinals(rows)
    expect([...result.values()]).toEqual([1, 5, undefined, 6])
    for (const row of selected) expect(result.get(row.id)).toBe(expected.get(row.id))
    const counts = queries.filter((query) => dialect.sqlToQuery(query).sql.includes("count(*)"))
    expect(counts).toHaveLength(1)
    expect(ranges(counts[0]!)).toEqual([
      [0, 7],
      [12, 19],
    ])
    expect(ranges(counts[0]!)).not.toEqual([
      [0, 7],
      [9, 19],
      [21, 22],
      [24, 25],
    ])
    const local = yield* ContextOrdinals.resolve(host.db, host.sessionID, selected, {
      intervals: [
        { lo: 8, hi: 11 },
        { lo: 14, hi: 17 },
        { lo: 20, hi: 26 },
      ],
      skipped: [
        { seq: 11, type: "compaction" },
        { seq: 14, type: "synthetic" },
        { seq: 17, type: "shell" },
      ],
    })
    expect(local).toEqual(result)
    const suffix = selected.filter((row) => row.seq >= 20)
    expect(
      yield* ContextOrdinals.resolve(host.db, host.sessionID, suffix, {
        intervals: [{ lo: 8, hi: 26 }],
        skipped: rows.filter((row) => row.seq < 20).map((row) => ({ seq: row.seq, type: row.message.type })),
      }),
    ).toEqual(new Map(suffix.map((row) => [row.id, expected.get(row.id)])))
  }),
)

it.effect("a long contiguous shown span has only a prefix range, not a range per output row", () =>
  Effect.gen(function* () {
    const source = fixtureRows().find((row) => row.message.type === "user")!.message
    const rows = Array.from(
      { length: 500 },
      (_, index): StoredRow => ({
        seq: index * 3 + 2,
        message: { ...source, id: SessionMessage.ID.make(`msg_contiguous_${index}`) },
      }),
    )
    const host = yield* seed(rows)
    const selected = rows.slice(100).map((row) => ({ id: row.message.id, type: row.message.type, seq: row.seq }))
    const queries: SQL[] = []
    const result = yield* ContextOrdinals.resolve(observe(host.db, queries), host.sessionID, selected, {
      intervals: [{ lo: selected[0]!.seq, hi: selected.at(-1)!.seq }],
    })
    expect(result.get(selected[0]!.id)).toBe(100)
    expect(result.get(selected.at(-1)!.id)).toBe(499)
    const counts = queries.filter((query) => dialect.sqlToQuery(query).sql.includes("count(*)"))
    expect(counts).toHaveLength(1)
    expect(ranges(counts[0]!)).toEqual([[0, 301]])
  }),
)

it.effect("empty shown sets read no ordinal state, and seq-zero contiguous input needs no count range", () =>
  Effect.gen(function* () {
    const source = fixtureRows().find((row) => row.message.type === "user")!.message
    const host = yield* seed([{ seq: 0, message: { ...source, id: SessionMessage.ID.make("msg_ordinal_zero") } }])
    const queries: SQL[] = []
    const db = observe(host.db, queries)
    expect(yield* ContextOrdinals.resolve(db, host.sessionID, [], { intervals: [] })).toEqual(new Map())
    expect(queries).toHaveLength(0)
    expect(
      yield* ContextOrdinals.resolve(db, host.sessionID, [{ id: host.rows[0]!.message.id, seq: 0, type: "user" }], {
        intervals: [{ lo: 0, hi: 0 }],
      }),
    ).toEqual(new Map([[host.rows[0]!.message.id, 0]]))
    expect(queries.some((query) => dialect.sqlToQuery(query).sql.includes("count(*)"))).toBe(false)
  }),
)
