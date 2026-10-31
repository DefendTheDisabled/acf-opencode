export * as ContextView from "./view.js"

import { asc, eq, sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Session } from "@opencode/schema/session"
import type { ViewRow } from "@opencode/plugin/effect/acf-context"
import type { Database } from "../../database/database.js"
import { SessionMessageTable } from "../../session/sql.js"

export interface Key {
  readonly id: ViewRow["id"]
  readonly seq: number
  readonly type: ViewRow["type"]
  readonly goal?: string
}

/** No conversation bodies: only row keys and the two fields that define goal keep-only rows. */
export const keys = Effect.fn("ContextView.keys")(function* (db: Database.Interface["db"], sessionID: Session.ID) {
  const rows = yield* db
    .select({
      id: SessionMessageTable.id,
      type: SessionMessageTable.type,
      seq: SessionMessageTable.seq,
      source: sql<unknown>`CASE WHEN ${SessionMessageTable.type} IN ('user','synthetic') THEN json_extract(${SessionMessageTable.data}, '$.metadata.source') END`,
      goal: sql<
        string | null
      >`CASE WHEN ${SessionMessageTable.type} IN ('user','synthetic') THEN ${SessionMessageTable.data}->'$.metadata.goalID' END`,
    })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, sessionID))
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  return rows.map((row) => ({
    id: row.id,
    type: row.type,
    seq: row.seq,
    ...(row.source === "goal" ? { goal: String(JSON.parse(row.goal ?? "null") ?? "") } : {}),
  }))
})

/** Metadata form of C0's keep-only rule; the fixture gate compares it to keepOnly over actual decoded rows. */
export function describe(rows: readonly Key[], ordinals: ReadonlyMap<string, number | undefined>): ViewRow[] {
  const goals = new Map<string, readonly [Key, Key]>()
  for (const row of rows) {
    if (row.goal === undefined) continue
    const previous = goals.get(row.goal)
    goals.set(
      row.goal,
      previous
        ? [previous[0].seq < row.seq ? previous[0] : row, previous[1].seq > row.seq ? previous[1] : row]
        : [row, row],
    )
  }
  const protecteds = new Set([...goals.values()].flatMap((rows) => rows.map((row) => row.id)))
  return rows.map((row) => ({
    id: row.id,
    seq: row.seq,
    type: row.type,
    keepOnly:
      ["system", "agent-switched", "model-switched", "location-switched", "compaction"].includes(row.type) ||
      protecteds.has(row.id),
    ...(ordinals.get(row.id) === undefined ? {} : { ordinal: ordinals.get(row.id)! }),
  }))
}
