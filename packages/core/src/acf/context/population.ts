export * as ContextPopulation from "./population.js"

import { and, asc, eq, gte } from "drizzle-orm"
import { Effect, Schema } from "effect"
import type { Session } from "@opencode/schema/session"
import type { Population, Boundary } from "@opencode/plugin/effect/acf-context"
import { Database } from "../../database/database.js"
import { SessionHistory } from "../../session/history.js"
import { SessionMessage } from "../../session/message.js"
import { SessionMessageTable } from "../../session/sql.js"
import type { RowKey } from "./ordinals.js"
import type { MessageDecodeError } from "../../session/error.js"

export interface Selected {
  readonly population: Population
  readonly rows: readonly RowKey[]
}

/** View supplies its full ordered key snapshot; selector/replay stay upstream's, with only compaction bodies decoded. */
export const select = Effect.fn("ContextPopulation.select")(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  boundary: Boundary,
  supplied?: readonly RowKey[],
  before?: number,
): Effect.fn.Return<Selected, MessageDecodeError> {
  const latest = yield* SessionHistory.latestCompaction(db, sessionID, boundary, before)
  const compactions = yield* db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "compaction"),
        latest ? gte(SessionMessageTable.seq, latest.seq) : undefined,
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  const decoded = yield* Effect.forEach(compactions, (row) =>
    SessionHistory.decodeMessageRow(row).pipe(Effect.map((message) => ({ seq: row.seq, message }))),
  )
  const first = decoded.find((row) => row.seq === latest?.seq)
  if (latest && first && !SessionHistory.replayable(first.message, boundary))
    return yield* select(db, sessionID, boundary, supplied, latest.seq)
  const read = db
    .select({ id: SessionMessageTable.id, seq: SessionMessageTable.seq, type: SessionMessageTable.type })
    .from(SessionMessageTable)
    .where(
      and(eq(SessionMessageTable.session_id, sessionID), latest ? gte(SessionMessageTable.seq, latest.seq) : undefined),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  const rows = supplied ? supplied.filter((row) => row.seq >= (latest?.seq ?? 0)) : yield* read
  const native = decoded.findLast((row) => SessionHistory.isNativeCompaction(row.message))?.seq
  const replay = new Map(decoded.map((row) => [row.seq, SessionHistory.replayable(row.message, boundary)]))
  const keepID = first?.message.metadata?.keepID
  const keep =
    first && Schema.is(SessionMessage.ID)(keepID)
      ? supplied
        ? supplied.find((row) => row.id === keepID)
        : yield* db
            .select({ seq: SessionMessageTable.seq })
            .from(SessionMessageTable)
            .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.id, keepID)))
            .get()
            .pipe(Effect.orDie)
      : undefined
  return {
    rows,
    population: {
      boundary: latest?.seq ?? 0,
      ...(first && keep ? { kept: { from: keep.seq, to: first.seq } } : {}),
      skipped: rows
        .filter((row) => !SessionHistory.included(row.type, row.seq, native, replay.get(row.seq) ?? true))
        .map((row) => row.seq),
    },
  }
})
