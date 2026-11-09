export * as InterlinkProjectors from "./projectors.js"

import { and, eq, inArray, sql } from "drizzle-orm"
import { Cause, Effect } from "effect"
import { Bus } from "../../bus.js"
import { SessionEvent } from "../../session/event.js"
import { InterlinkSql } from "./sql.js"
import { Table, live, type DB } from "./contract.js"

/** A projector failure is logged, never raised into the native transaction that published its event. */
const isolated = (effect: Effect.Effect<void>) =>
  effect.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.logWarning("Interlink projector failed; native work continues").pipe(
            Effect.annotateLogs({ cause: Cause.pretty(cause) }),
          ),
    ),
  )

/**
 * The three inline projectors (§2.10). Each is one conditional `UPDATE` keyed by the event's ID, with no payload
 * decode, and none issues SQL before the table exists. A failure of one (a table it cannot read) is logged and the
 * native transaction goes on: failing it would abort the publishing transaction and stall that session's native work,
 * ICM's stored notices included (ISC 87). A failed SQLite statement leaves its transaction usable.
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
