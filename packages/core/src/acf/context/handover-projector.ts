export * as ContextHandoverProjector from "./handover-projector.js"

import { desc, eq } from "drizzle-orm"
import { DateTime, Effect, Schema } from "effect"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { Bus } from "../../bus.js"
import type { Database } from "../../database/database.js"
import { InstructionState } from "../../session/instruction-state.js"
import { SessionBlob } from "../../session/blob.js"
import { SessionMessageTable, SessionTable } from "../../session/sql.js"
import { ContextStore } from "./store.js"
import { ContextSessionTable } from "./tables.js"

export class Stale extends Error {}

/** Host integrity: the durable event's CAS and row fence run in Bus's publishing transaction. */
export const register = Effect.fn("ContextHandoverProjector.register")(function* (
  db: Database.Interface["db"],
  bus: Bus.Interface,
) {
  yield* bus.project(AcfContextEvent.HandedOver, (event) =>
    Effect.gen(function* () {
      const data = event.data
      const current = yield* ContextStore.session(db, data.sessionID)
      const newest = yield* db
        .select({ seq: SessionMessageTable.seq })
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, data.sessionID))
        .orderBy(desc(SessionMessageTable.seq))
        .limit(1)
        .get()
        .pipe(Effect.orDie)
      if (
        current?.owner !== data.owner ||
        current.revision !== data.base ||
        current.handoverID !== undefined ||
        (newest?.seq ?? 0) !== data.newestSeq
      )
        return yield* Effect.die(new Stale())
      const id = SessionMessage.ID.fromEvent(event.id)
      const metadata = Object.fromEntries(Object.entries(data.metadata ?? {}).filter(([key]) => key !== "keepID"))
      const acf = metadata.acf
      const fields =
        acf !== null &&
        typeof acf === "object" &&
        (Object.getPrototypeOf(acf) === Object.prototype || Object.getPrototypeOf(acf) === null)
          ? acf
          : {}
      const boundary = Schema.encodeSync(SessionMessage.CompactionCompleted)({
        id,
        type: "compaction",
        status: "completed",
        reason: "auto",
        model: data.model,
        summary: data.summary,
        metadata: {
          ...metadata,
          acf: { ...fields, handover: { owner: data.owner } },
        },
        time: { created: DateTime.makeUnsafe(event.created) },
      })
      for (const [index, message] of [
        boundary,
        ...data.rows.map((row) => Schema.encodeSync(SessionMessage.MediaInfo)(row)),
      ].entries()) {
        const { id: encodedID, type, ...payload } = message
        const messageID = SessionMessage.ID.make(encodedID)
        const seq = event.durable.seq + index
        yield* db
          .insert(SessionMessageTable)
          .values({
            id: messageID,
            session_id: data.sessionID,
            type,
            seq,
            data: payload,
            time_created: message.time.created,
            time_updated: message.time.created,
          })
          .run()
          .pipe(Effect.orDie)
        yield* SessionBlob.recordRefs(db, { sessionID: data.sessionID, messageID, seq }, payload)
      }
      yield* Bus.reserveSequence(db, data.sessionID, event.durable.seq + data.rows.length)
      yield* db
        .update(ContextSessionTable)
        .set({ revision: event.durable.seq, handover_id: id })
        .where(eq(ContextSessionTable.session_id, data.sessionID))
        .run()
        .pipe(Effect.orDie)
      yield* db
        .update(SessionTable)
        .set({ time_updated: event.created })
        .where(eq(SessionTable.id, data.sessionID))
        .run()
        .pipe(Effect.orDie)
      yield* InstructionState.advanceEpoch(db, data.sessionID, event.durable.seq)
    }),
  )
})
