export * as InterlinkProjectors from "./projectors.js"

import { resultCode } from "#sqlite"
import { and, eq, inArray, sql } from "drizzle-orm"
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors"
import { Cause, Effect } from "effect"
import { isSqlError } from "effect/sql/SqlError"
import { Bus } from "../../bus.js"
import { SessionEvent } from "../../session/event.js"
import { InterlinkSql } from "./tables.js"
import { Table, live, type DB } from "./contract.js"

// A second reason may mean the transaction rolled back or was interrupted. Only an unambiguous failure can be isolated.
const soleFailure = (cause: Cause.Cause<unknown>) => {
  const reason = cause.reasons.length === 1 ? cause.reasons[0] : undefined
  if (reason === undefined || Cause.isInterruptReason(reason)) return undefined
  return Cause.isFailReason(reason) ? reason.error : reason.defect
}

/** The symbolic SQLite code, or SQLITE_ERROR for its native numeric equivalent. */
export const sqliteCode = (error: unknown): string | undefined => {
  const seen = new Set<unknown>()
  const queue: unknown[] = [error]
  while (queue.length > 0) {
    const item = queue.shift()
    if (typeof item !== "object" || item === null || seen.has(item)) continue
    seen.add(item)
    // ACF: Drizzle wraps the official driver's SqlError in a Cause.
    if (item instanceof EffectDrizzleQueryError && Cause.isCause(item.cause)) {
      const nested = soleFailure(item.cause)
      if (nested === undefined) return undefined
      queue.push(nested)
      continue
    }
    if (isSqlError(item)) {
      queue.push(item.reason.cause)
      continue
    }
    const record = item as { readonly code?: unknown; readonly cause?: unknown; readonly reason?: unknown }
    if (typeof record.code === "string" && record.code.startsWith("SQLITE_")) return record.code
    // Bun has symbolic names; Node reports ERR_SQLITE_ERROR for every SQLite failure. Check the primary result code.
    const native = resultCode(item)
    if (native !== undefined) return (native & 0xff) === 1 ? "SQLITE_ERROR" : undefined
    queue.push(record.cause, record.reason)
  }
  return undefined
}

/**
 * Whether a failure left the publishing transaction intact, so logging it and going on is safe (ICM-core, ISC 304).
 * Only SQLITE_ERROR (a missing or mismatched table or column, the failure a broken table gives) is isolated. SQLite may
 * roll back the whole transaction on FULL, IOERR, BUSY, NOMEM or INTERRUPT, and a trigger's RAISE(ROLLBACK) reports a
 * constraint code; going on then would write the rest of the native event outside any transaction, so every other
 * failure, and one with no SQLite code, is raised as before.
 */
export const intact = (cause: Cause.Cause<unknown>) => {
  const code = sqliteCode(soleFailure(cause))
  return code === "SQLITE_ERROR" || code?.startsWith("SQLITE_ERROR_") === true
}

/** A projector failure that left its transaction intact is logged, not raised into the native transaction. */
const isolated = (effect: Effect.Effect<void>) =>
  effect.pipe(
    Effect.catchCause((cause) =>
      !intact(cause)
        ? Effect.failCause(cause)
        : Effect.logWarning("Interlink projector failed; native work continues").pipe(
            Effect.annotateLogs({ cause: Cause.pretty(cause) }),
          ),
    ),
  )

/**
 * The three inline projectors (§2.10). Each is one conditional `UPDATE` keyed by the event's ID, with no payload
 * decode, and none issues SQL before the table exists. A failure of one that leaves the transaction intact (a table
 * it cannot read) is logged and the native transaction goes on: failing it would abort the publishing transaction and
 * stall that session's native work, ICM's stored notices included (ISC 87). Such a failed statement leaves its
 * transaction usable; the row it would have updated stays stale until the presence reconcile repairs what it can.
 */
export const project = (db: DB, bus: Bus.Interface, state: { readonly ready: boolean }) =>
  Effect.gen(function* () {
    yield* bus.project(SessionEvent.InboxDelivered, (event) =>
      state.ready
        ? db
            .update(Table)
            .set({ admitted: "read", read_seq: event.durable.seq, payload: null, time_read: event.created ?? null })
            .where(and(eq(Table.id, event.data.inboxID), inArray(Table.admitted, live)))
            .run()
            .pipe(Effect.orDie, Effect.asVoid, isolated)
        : Effect.void,
    )
    // A withdrawal by another client closes the task only when the entry is that task's own input, and only if
    // Interlink's own cancel had not closed it first; the task row is its own input's row, so it is the same UPDATE.
    // That close records the caller's notice as owed in this same transaction (§2.4a), with the event's position as
    // the end of the task's measurement window: the subscriber tells the caller and records the measurements, and
    // boot does if a crash came first, over the same window.
    yield* bus.project(SessionEvent.InboxCancelled, (event) =>
      state.ready
        ? db
            .update(Table)
            .set({
              admitted: "withdrawn",
              payload: null,
              state: sql`CASE WHEN ${Table.kind} = 'task' AND ${Table.state} = 'open' THEN 'cancelled' ELSE ${Table.state} END`,
              reason: sql`CASE WHEN ${Table.kind} = 'task' AND ${Table.state} = 'open' THEN 'withdrawn by user' ELSE ${Table.reason} END`,
              time_closed: sql`CASE WHEN ${Table.kind} = 'task' AND ${Table.state} = 'open' THEN ${event.created ?? null} ELSE ${Table.time_closed} END`,
              owed: sql`CASE WHEN ${Table.kind} = 'task' AND ${Table.state} = 'open' THEN ${InterlinkSql.withdrawal(event.durable.seq)} ELSE ${Table.owed} END`,
            })
            .where(and(eq(Table.id, event.data.inboxID), inArray(Table.admitted, live)))
            .run()
            .pipe(Effect.orDie, Effect.asVoid, isolated)
        : Effect.void,
    )
    yield* bus.project(SessionEvent.Created, (event) =>
      state.ready
        ? db
            .update(Table)
            .set({ created_at: event.created ?? 0 })
            .where(
              and(
                eq(Table.recipient_session, event.data.sessionID),
                eq(Table.created, true),
                sql`${Table.created_at} IS NULL`,
              ),
            )
            .run()
            .pipe(Effect.orDie, Effect.asVoid, isolated)
        : Effect.void,
    )
  })
