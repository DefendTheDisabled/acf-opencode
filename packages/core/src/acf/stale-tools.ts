export * as StaleTools from "./stale-tools.js"

import { and, asc, eq, gte, sql } from "drizzle-orm"
import { Cause, Effect, Schema } from "effect"
import type { Database } from "../database/database.js"
import type { Session } from "@opencode/schema/session"
import { SessionChangeLog } from "../session/change-log.js"
import { SessionHistory } from "../session/history.js"
import { SessionMessageTable } from "../session/sql.js"

type DB = Database.Interface["db"]
const Position = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(-1),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
)
const Mark = Schema.Struct({ H: Position, T: Schema.String, B: Schema.UndefinedOr(Position) })
type Mark = typeof Mark.Type
// Database-handle lifetime, never persisted. A new issuer must earn its first full scan.
const scopes = new WeakMap<DB, Map<Session.ID, Mark>>()
const recover = <A>(effect: Effect.Effect<A>) =>
  effect.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(undefined),
    ),
  )

export function make(db: DB) {
  const marks = scopes.get(db) ?? new Map<Session.ID, Mark>()
  scopes.set(db, marks)
  return Effect.fn("StaleTools.prepare")(function* (sessionID: Session.ID) {
    // Capture the old mark, opaque S14 token and MAX position together, before any bodies or boundary.
    const captured = yield* recover(
      Effect.suspend(() =>
        db
          .transaction(() =>
            Effect.gen(function* () {
              const stored = marks.get(sessionID)
              const mark = Schema.is(Mark)(stored) ? stored : undefined
              const change = yield* SessionChangeLog.inspect(db, sessionID, mark?.T)
              const newest = yield* db
                .select({ seq: sql<number | null>`max(${SessionMessageTable.seq})` })
                .from(SessionMessageTable)
                .where(eq(SessionMessageTable.session_id, sessionID))
                .get()
                .pipe(Effect.orDie)
              if (!newest) return
              const H = newest.seq ?? -1
              if (
                !change ||
                !Schema.is(Position)(H) ||
                !Schema.is(Position)(change.token.seq) ||
                H > change.token.seq ||
                !Schema.is(Position)(change.removed) ||
                typeof change.token.life !== "string"
              )
                return
              return { mark, change, H }
            }),
            // A pure read: deferred keeps it on the committed snapshot while another connection writes (w1-db B1).
            { behavior: "deferred" },
          )
          .pipe(Effect.orDie),
      ),
    )
    // Deliberately outside recovery: malformed compactions must still fail on an empty delta.
    const boundary = yield* SessionHistory.latestCompaction(db, sessionID, "latest")
    const B = boundary?.seq
    const prior = captured?.mark
    const reusable =
      captured &&
      prior &&
      !captured.change.reset &&
      prior.H <= (captured.change.after?.seq ?? -1) &&
      (prior.B === undefined || (B !== undefined && B >= prior.B))
    const rows = reusable
      ? yield* recover(
          Effect.suspend(() =>
            db
              .select({ row: SessionMessageTable })
              .from(
                sql`(with candidates as materialized (
        select id from session_message where session_id = ${sessionID} and type = 'assistant' and seq > ${prior.H}
        union select id from _acf_message_update where session_id = ${sessionID} and seq > ${captured.change.after?.seq ?? -1}
      ) select id from candidates) as candidates`,
              )
              .crossJoin(SessionMessageTable)
              .where(
                and(
                  eq(SessionMessageTable.id, sql`candidates.id`),
                  eq(SessionMessageTable.session_id, sessionID),
                  eq(SessionMessageTable.type, "assistant"),
                  B === undefined ? undefined : gte(SessionMessageTable.seq, B),
                  SessionHistory.staleToolPredicate,
                ),
              )
              .orderBy(asc(SessionMessageTable.seq))
              .all()
              .pipe(
                Effect.orDie,
                Effect.map((rows) => rows.map((item) => item.row)),
              ),
          ),
        )
      : undefined
    // Recover only statement failures, never the original query, decoder, or publications.
    const messages = yield* rows === undefined
      ? SessionHistory.staleTools(db, sessionID, boundary ?? null)
      : SessionHistory.decodeMessageRows(db, rows)
    const once = { done: false }
    return {
      messages,
      complete: Effect.sync(() => {
        if (once.done) return
        once.done = true
        if (captured) marks.set(sessionID, { H: captured.H, T: JSON.stringify(captured.change.token), B })
      }),
    }
  })
}
