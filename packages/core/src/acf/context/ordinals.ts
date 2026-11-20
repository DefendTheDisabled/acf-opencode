export * as ContextOrdinals from "./ordinals.js"

import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { SeqInterval } from "@opencode/plugin/effect/acf-context"
import type { Database } from "../../database/database.js"
import { SessionMessageUserOnly } from "../../session/sql.js"
import { ContextLabelMap } from "./label-map.js"
import { numbered, NUMBERED_TYPES } from "./labels.js"
import { complement } from "./intervals.js"

export interface RowKey {
  readonly seq: number
  readonly id: SessionMessage.ID
  readonly type: SessionMessage.Type
  readonly userOnly?: true
}
export interface Selection {
  readonly intervals: readonly SeqInterval[]
  readonly skipped?: readonly Pick<RowKey, "seq" | "type" | "userOnly">[]
}

interface ImportedCut {
  readonly maximum: number
  readonly numberedThrough: number
}

export interface Tail {
  readonly seq: number
  readonly nativeNext: number
  readonly imported: ImportedCut | undefined
}

const ordinal = (native: number, imported: ImportedCut | undefined) =>
  imported ? imported.maximum + 1 + native - imported.numberedThrough : native
const numberedTypes = sql.join(
  NUMBERED_TYPES.map((type) => sql`${type}`),
  sql`,`,
)

/** One batched covering count minus marked synthetics (JSON reads), over prefix, gaps and the imported cut. */
export const resolveWithTail = Effect.fn("ContextOrdinals.resolve")(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  input: readonly RowKey[],
  selection: Selection,
) {
  if (!input.length) return { ordinals: new Map<SessionMessage.ID, number | undefined>(), tail: undefined }
  const rows = [...input].sort((a, b) => a.seq - b.seq)
  const imported = yield* ContextLabelMap.read(
    db,
    sessionID,
    rows.map((row) => row.id),
  )
  const through = imported?.through ?? -1
  const first = rows[0]!.seq
  const last = rows.at(-1)!.seq
  const omitted = complement(selection.intervals, first, last)
  const prefix = first > 0 ? [[0, first - 1]] : []
  const ranges = [...prefix, ...omitted.map((span) => [span.lo, span.hi])]
  const correction = imported ? ranges.length : undefined
  if (correction !== undefined) ranges.push([0, through])
  const counts = ranges.length
    ? yield* db
        .all<{ n: number; count: number }>(
          sql`
    SELECT CAST(j.key AS INTEGER) AS n,
      (SELECT count(*) FROM session_message AS m INDEXED BY session_message_session_type_seq_idx
       WHERE m.session_id = ${sessionID} AND m.type IN (${numberedTypes})
        AND m.seq BETWEEN json_extract(j.value,'$[0]') AND json_extract(j.value,'$[1]'))
      - (SELECT count(*) FROM session_message
         WHERE session_id = ${sessionID} AND type = 'synthetic' AND ${SessionMessageUserOnly}
         AND seq BETWEEN json_extract(j.value,'$[0]') AND json_extract(j.value,'$[1]')) AS count
    FROM json_each(${JSON.stringify(ranges)}) AS j
  `,
        )
        .pipe(Effect.orDie)
    : []
  const gaps = new Map(counts.map((row) => [row.n, row.count]))
  const mapped = new Map(imported?.labels.map((row) => [row.messageID, row.ordinal]) ?? [])
  const numberedThrough = correction === undefined ? 0 : (gaps.get(correction) ?? 0)
  const cut = imported && { maximum: imported.maximum, numberedThrough }
  const skipped = (selection.skipped ?? [])
    .filter((row) => !row.userOnly && numbered(row.type) && row.seq >= first && row.seq < last)
    .toSorted((left, right) => left.seq - right.seq)
  const cursor = { next: prefix.length ? (gaps.get(0) ?? 0) : 0, gap: 0, skipped: 0 }
  const ordinals = new Map(
    rows.map((row): readonly [SessionMessage.ID, number | undefined] => {
      while (cursor.gap < omitted.length && omitted[cursor.gap]!.hi < row.seq) {
        cursor.next += gaps.get(prefix.length + cursor.gap) ?? 0
        cursor.gap++
      }
      while (cursor.skipped < skipped.length && skipped[cursor.skipped]!.seq < row.seq) {
        cursor.next++
        cursor.skipped++
      }
      if (row.userOnly || !numbered(row.type)) return [row.id, undefined]
      const native = cursor.next++
      if (mapped.has(row.id)) return [row.id, mapped.get(row.id)!]
      if (imported && row.seq <= through) return [row.id, undefined]
      return [row.id, ordinal(native, cut)]
    }),
  )
  // Anchor to a raw key, not the last visible label. The import cut can be beyond the last selected row.
  const tail: Tail = {
    seq: Math.max(last, through),
    nativeNext: last <= through ? numberedThrough : cursor.next,
    imported: cut,
  }
  return { ordinals, tail }
})

export const resolve = (...args: Parameters<typeof resolveWithTail>) =>
  resolveWithTail(...args).pipe(Effect.map((result) => result.ordinals))

/** Continue through actual stored keys, including omitted or interleaved rows, but only up to the last push. */
export const fromTail = Effect.fn("ContextOrdinals.fromTail")(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  watermark: number,
  tail: Tail | undefined,
  lastID: SessionMessage.ID,
) {
  const after = tail?.seq ?? watermark
  const keys = yield* db
    .all<RowKey>(
      sql`
      SELECT id, seq, type FROM session_message INDEXED BY session_message_session_seq_idx
      WHERE session_id = ${sessionID} AND seq > ${after}
      AND seq <= (SELECT seq FROM session_message WHERE id = ${lastID} AND session_id = ${sessionID})
      AND type IN (${numberedTypes}) AND NOT ${SessionMessageUserOnly}
      ORDER BY seq
    `,
    )
    .pipe(Effect.orDie)
  const ordinals = tail
    ? new Map(keys.map((row, index) => [row.id, ordinal(tail.nativeNext + index, tail.imported)]))
    : yield* resolve(db, sessionID, keys, { intervals: [{ lo: after + 1, hi: keys.at(-1)?.seq ?? after }] })
  return { keys, ordinals }
})
