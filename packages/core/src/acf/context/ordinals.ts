export * as ContextOrdinals from "./ordinals.js"

import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Database } from "../../database/database.js"
import { ContextStore } from "./store.js"
import { numbered, NUMBERED_TYPES } from "./labels.js"

export interface RowKey {
  readonly seq: number
  readonly id: SessionMessage.ID
  readonly type: SessionMessage.Type
}

/** One covering-index count statement for the prefix, gaps and (if imported) the import cut. No bodies. */
export const resolve = Effect.fn("ContextOrdinals.resolve")(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  input: readonly RowKey[],
) {
  if (!input.length) return new Map<SessionMessage.ID, number | undefined>()
  const rows = [...input].sort((a, b) => a.seq - b.seq)
  const imported = yield* ContextStore.labels(db, sessionID)
  const cut = imported.length
    ? yield* db
        .get<{ seq: number | null }>(
          sql`
        SELECT max(m.seq) AS seq FROM json_each(${JSON.stringify(imported.map((row) => row.messageID))}) AS j
        CROSS JOIN session_message AS m WHERE m.session_id = ${sessionID} AND m.id = j.value
      `,
        )
        .pipe(Effect.orDie)
    : undefined
  const through = cut?.seq ?? -1
  const ranges = rows.map((row, index) => [index ? rows[index - 1]!.seq + 1 : 0, row.seq - 1])
  if (imported.length) ranges.push([0, through])
  const counts = yield* db
    .all<{ n: number; count: number }>(
      sql`
    SELECT CAST(j.key AS INTEGER) AS n,
      (SELECT count(*) FROM session_message AS m INDEXED BY session_message_session_type_seq_idx
       WHERE m.session_id = ${sessionID} AND m.type IN (${sql.join(
         NUMBERED_TYPES.map((type) => sql`${type}`),
         sql`,`,
       )})
       AND m.seq BETWEEN json_extract(j.value,'$[0]') AND json_extract(j.value,'$[1]')) AS count
    FROM json_each(${JSON.stringify(ranges)}) AS j
  `,
    )
    .pipe(Effect.orDie)
  const gaps = new Map(counts.map((row) => [row.n, row.count]))
  const mapped = new Map(imported.map((row) => [row.messageID, row.ordinal]))
  const maximum = imported.reduce((max, row) => Math.max(max, row.ordinal), -1)
  const numberedThrough = gaps.get(rows.length) ?? 0
  const cursor = { next: 0 }
  return new Map(
    rows.map((row, index): readonly [SessionMessage.ID, number | undefined] => {
      cursor.next += gaps.get(index) ?? 0
      if (!numbered(row.type)) return [row.id, undefined]
      const native = cursor.next++
      if (mapped.has(row.id)) return [row.id, mapped.get(row.id)!]
      if (imported.length && row.seq <= through) return [row.id, undefined]
      return [row.id, imported.length ? maximum + 1 + native - numberedThrough : native]
    }),
  )
})
