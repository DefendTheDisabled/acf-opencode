export * as ContextHandoverUnit from "./handover-unit.js"

import { and, asc, desc, eq, gt, lte, sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Database } from "../../database/database.js"
import { SessionMessageTable } from "../../session/sql.js"

/** Historical marks, not the active handover pointer: units remain indivisible after return. */
export const containing = Effect.fn("ContextHandoverUnit.containing")(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  seq: number,
) {
  const boundary = yield* db
    .select({ id: SessionMessageTable.id, seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "compaction"),
        lte(SessionMessageTable.seq, seq),
        sql`json_extract(${SessionMessageTable.data}, '$.status') = 'completed'`,
        sql`json_type(${SessionMessageTable.data}, '$.metadata.acf.handover.owner') = 'text'`,
      ),
    )
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  if (!boundary) return
  const next = yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        gt(SessionMessageTable.seq, boundary.seq),
        sql`json_type(${SessionMessageTable.data}, '$.metadata.acf.copyOf') IS NOT 'text'`,
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  if (next && seq >= next.seq) return
  const last = yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        next ? sql`${SessionMessageTable.seq} < ${next.seq}` : undefined,
      ),
    )
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return { id: boundary.id, from: boundary.seq, to: last?.seq ?? boundary.seq }
})

export const normalize = Effect.fn("ContextHandoverUnit.normalize")(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  messageID: SessionMessage.ID,
) {
  const row = yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.id, messageID)))
    .get()
    .pipe(Effect.orDie)
  if (!row) return
  const unit = yield* containing(db, sessionID, row.seq)
  return { id: unit?.id ?? messageID, seq: unit?.from ?? row.seq }
})
