export * as ContextHandover from "./handover.js"

import { and, desc, eq, not } from "drizzle-orm"
import { Cause, Effect, Option, Schema } from "effect"
import { userOnly, type PresentedRow } from "@opencode/plugin/effect/acf-context"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { Event } from "@opencode/schema/event"
import { Money } from "@opencode/schema/money"
import type { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionEvent } from "@opencode/schema/session-event"
import { Bus } from "../../bus.js"
import { Database } from "../../database/database.js"
import { InstructionState } from "../../session/instruction-state.js"
import { SessionBlob } from "../../session/blob.js"
import { SessionHistory } from "../../session/history.js"
import { SessionMessageTable, SessionMessageUserOnly } from "../../session/sql.js"
import { SessionSnapshot } from "../../session/snapshot-coverage.js"
import { ContextHandoverProjector } from "./handover-projector.js"
import { ContextFigure } from "./figure.js"

export interface Input {
  readonly owner: string
  readonly revision: number
  readonly newestSeq: number
  /** Recheck the Location's deliberate signal/current registration after the presentation read. */
  readonly check: Effect.Effect<boolean>
}
export type Result = "handed-over" | "stale" | "deferred"

/** Shared mechanism: preserve presented rows, never inherited execution, usage or filesystem authority. */
export const copies = (rows: readonly PresentedRow[], eventID: Event.ID) => {
  const head = rows.find((row) => row.message.type === "compaction" && row.message.status === "completed")
  const selected = rows.filter(
    (row) => row !== head && !userOnly(row.message) && InstructionState.kind(row.message) !== "update",
  )
  const messages = selected
    .flatMap((row): SessionMessage.Info[] => {
      const message = row.message
      const acf = message.metadata?.acf
      const fields =
        acf !== null &&
        typeof acf === "object" &&
        (Object.getPrototypeOf(acf) === Object.prototype || Object.getPrototypeOf(acf) === null)
          ? acf
          : {}
      const copy: SessionMessage.Info = {
        ...message,
        id: SessionMessage.ID.fromEvent(eventID),
        metadata: {
          ...message.metadata,
          acf: { ...fields, copyOf: message.id },
        },
        ...(message.type === "assistant" || (message.type === "compaction" && message.status !== "running")
          ? { cost: Money.USD.make(0), tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }
          : {}),
        ...(message.type === "assistant"
          ? { snapshot: undefined, snapshotCoverage: undefined, snapshotNotice: undefined }
          : {}),
      }
      // Snapshot notices have client/coverage readers, not just the converter. Retain the recovered model text
      // at its exact converter position without carrying an episode, coverage, acknowledgement or restore proof.
      if (message.type !== "assistant" || !message.snapshotNotice?.resumed) return [copy]
      return [
        copy,
        {
          type: "synthetic",
          id: SessionMessage.ID.fromEvent(eventID),
          text: SessionSnapshot.RECOVERED,
          metadata: { acf: { copyOf: message.id } },
          time: { created: message.time.created },
        },
      ]
    })
    .map((message, index) => ({
      ...message,
      id: SessionMessage.ID.make(`${SessionMessage.ID.fromEvent(eventID)}_${index + 1}`),
    }))
  return { head, messages }
}

export const handover = Effect.fn("ContextHandover.handover")(function* (
  sessionID: Session.ID,
  input: Input,
): Effect.fn.Return<Result, never, Database.Service | Bus.Service> {
  const db = (yield* Database.Service).db
  const bus = yield* Bus.Service
  for (const attempt of [0, 1]) {
    const shown = yield* SessionHistory.loadPresentedEntries(db, sessionID, "local")
    const state = shown.presentation?.state
    if (!state || state.owner !== input.owner) return "stale"
    const newest = yield* db
      .select({ seq: SessionMessageTable.seq, type: SessionMessageTable.type, data: SessionMessageTable.data })
      .from(SessionMessageTable)
      .where(and(eq(SessionMessageTable.session_id, sessionID), not(SessionMessageUserOnly)))
      .orderBy(desc(SessionMessageTable.seq))
      .limit(1)
      .get()
      .pipe(Effect.orDie)
    // Resolve also defers retries. Never hide an already-created assistant behind a new checkpoint.
    if (
      newest?.type === "assistant" &&
      (!("completed" in newest.data.time) || newest.data.time.completed === undefined)
    )
      return "deferred"
    if (attempt === 0 && (state.revision !== input.revision || shown.presentation!.watermark !== input.newestSeq))
      continue
    if (!(yield* input.check)) return "stale"
    const eventID = Event.ID.create()
    const converted = copies(shown.entries, eventID)
    const head = converted.head?.message
    const checkpoint = head?.type === "compaction" && head.status === "completed" ? head : undefined
    // Split is pure. Blob insertion and reference ownership are committed with the event, never during the read.
    const split = converted.messages.map((message) => {
      const { id, type, ...data } = Schema.encodeSync(SessionMessage.Info)(message)
      const pending = SessionBlob.split(data)
      return { pending, message: Schema.decodeUnknownSync(SessionMessage.MediaInfo)({ id, type, ...pending.data }) }
    })
    const published = yield* bus
      .publish(
        AcfContextEvent.HandedOver,
        {
          sessionID,
          owner: input.owner,
          base: state.revision,
          newestSeq: shown.presentation!.watermark,
          summary: checkpoint?.summary ?? "Context management handed over to native compaction.",
          metadata: checkpoint?.metadata,
          model: checkpoint?.model,
          rows: split.map((row) => row.message),
        },
        {
          id: eventID,
          commit: (seq) =>
            Effect.gen(function* () {
              // A replacement while Bus awaited its transaction rolls back the event and all projected rows.
              if (!(yield* input.check)) return yield* Effect.die(new ContextHandoverProjector.Stale())
              const blobs = split.flatMap((row) => row.pending.blobs)
              if (blobs.length === 0) return
              yield* SessionBlob.save(db, blobs)
              // The projector already records existing refs. Newly externalized inline blobs become visible here.
              for (const [index, row] of split.entries())
                yield* SessionBlob.recordRefs(
                  db,
                  { sessionID, messageID: row.message.id, seq: seq + index + 1 },
                  row.pending.data,
                )
            }),
        },
      )
      .pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          cause.reasons.length === 1 &&
          Cause.isDieReason(cause.reasons[0]) &&
          cause.reasons[0].defect instanceof ContextHandoverProjector.Stale
            ? Effect.succeed(false)
            : Effect.failCause(cause),
        ),
      )
    if (published) {
      // A return may run only /compact, with no project hook to replace an old owner observation.
      const figures = Option.getOrUndefined(yield* Effect.serviceOption(ContextFigure.Service))
      figures?.delete(sessionID)
      // Follow the committed unit; never publish recursively from its projector or expose its private payload.
      yield* bus.publish(SessionEvent.ContextHandedOver, { sessionID })
      return "handed-over"
    }
  }
  return "stale"
})
