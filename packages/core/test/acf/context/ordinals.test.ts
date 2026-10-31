import { expect } from "bun:test"
import { sql, type SQL } from "drizzle-orm"
import { SQLiteDialect } from "drizzle-orm/sqlite-core"
import { Effect } from "effect"
import { ContextLabelTable } from "@opencode/core/acf/context/sql"
import { ContextOrdinals } from "@opencode/core/acf/context/ordinals"
import { ordinals } from "@opencode/core/acf/context/labels"
import { testEffect } from "../../lib/effect"
import { fixtureRows } from "./suite"
import { graph, observe, seed } from "./real-fixture"

const it = testEffect(graph)
it.effect("ordinals: one index-only batched prefix/gap count agrees with C0 over sparse seqs and every type", () =>
  Effect.gen(function* () {
    const rows = fixtureRows()
    // Fixture sets may reuse seqs; pick one row at each seq, as the real table requires.
    const unique = [...new Map(rows.map((row) => [row.seq, row])).values()]
    const fixture = yield* seed(unique)
    const selected = unique.filter((_, index) => index % 3 === 0).sort((a, b) => a.seq - b.seq)
    const queries: SQL[] = []
    const result = yield* ContextOrdinals.resolve(
      observe(fixture.db, queries),
      fixture.sessionID,
      selected.map((row) => ({ id: row.message.id, type: row.message.type, seq: row.seq })),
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
    yield* fixture.db
      .insert(ContextLabelTable)
      .values(mapped.map((row) => ({ session_id: fixture.sessionID, message_id: row.messageID, ordinal: row.ordinal })))
      .run()
    const keys = rows.map((row) => ({ id: row.message.id, seq: row.seq, type: row.message.type }))
    const result = yield* ContextOrdinals.resolve(fixture.db, fixture.sessionID, keys)
    const expected = ordinals(rows, mapped)
    expect(result).toEqual(expected)
    expect(yield* ContextOrdinals.resolve(fixture.db, fixture.sessionID, keys.slice(-3))).toEqual(
      new Map(keys.slice(-3).map((row) => [row.id, expected.get(row.id)])),
    )
  }),
)
