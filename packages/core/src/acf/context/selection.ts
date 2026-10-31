export * as ContextSelection from "./selection.js"

import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Session } from "@opencode/schema/session"
import type { ContextRecord, SeqInterval } from "@opencode/plugin/effect/acf-context"
import type { Database } from "../../database/database.js"
import type { SessionMessageTable } from "../../session/sql.js"
import { complement, contains, omitted } from "./intervals.js"
import { applies, type Lineage } from "./present.js"

/** Load metadata only: masks are already structural, independent of this population. */
interface Metadata {
  readonly id: string
  readonly masked: boolean
  readonly unit?: string
  readonly anchorSeq?: number
}
export type Record = Metadata &
  (
    | {
        readonly kind: "omit"
        readonly omission: { readonly intervals: readonly SeqInterval[]; readonly keep: readonly number[] }
      }
    | { readonly kind: Exclude<ContextRecord["kind"], "omit">; readonly omission?: never }
  )

export const applicable = (record: Record, window: SeqInterval, index: Lineage) =>
  applies(record, window, index) &&
  (record.kind !== "carrier" || (record.anchorSeq !== undefined && contains([window], record.anchorSeq)))

export const active = <T extends Record>(records: readonly T[], window: SeqInterval, index: Lineage): T[] =>
  records.filter((record) => !record.masked && applicable(record, window, index))

export const intervals = (records: readonly Record[], window: SeqInterval, index: Lineage, through = window.hi) =>
  complement(
    omitted(
      active(records, window, index).flatMap((record) =>
        record.omission
          ? [
              {
                intervals: record.omission.intervals,
                keep: record.omission.keep,
              },
            ]
          : [],
      ),
    ),
    window.lo,
    through,
  )

/** The proven derived relation: one indexed interval read, no ORDER BY over bodies. */
export const read = Effect.fn("ContextSelection.read")(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  ranges: readonly SeqInterval[],
) {
  type Row = typeof SessionMessageTable.$inferSelect
  const rows = yield* db
    .all<Omit<Row, "data"> & { readonly data: string }>(
      sql`
    SELECT m.* FROM (
      SELECT json_extract(value,'$[0]') AS lo, json_extract(value,'$[1]') AS hi FROM json_each(${JSON.stringify(ranges.map((range) => [range.lo, range.hi]))})
    ) AS j CROSS JOIN session_message AS m
    WHERE m.session_id = ${sessionID} AND m.seq BETWEEN j.lo AND j.hi
  `,
    )
    .pipe(Effect.orDie)
  return rows.map((row): Row => ({ ...row, data: JSON.parse(row.data) }))
})
