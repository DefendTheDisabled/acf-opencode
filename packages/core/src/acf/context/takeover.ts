export * as ContextTakeover from "./takeover.js"

import { and, eq } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Bus } from "../../bus.js"
import type { Database } from "../../database/database.js"
import { SessionHistory } from "../../session/history.js"
import { SessionMessageTable } from "../../session/sql.js"
import type { ContextOwners } from "./owners.js"
import type { ContextStore } from "./store.js"

export class Stale extends Schema.TaggedError<Stale>()("ContextStaleTakeover", {}) {}

/** Use the same durable evidence before asking a replacement and in the event projector. */
export const matches = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  handoverID: SessionMessage.ID,
  owner: string,
) {
  const row = yield* db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.id, handoverID),
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "compaction"),
      ),
    )
    .get()
    .pipe(Effect.orDie)
  if (!row) return false
  const decoded = yield* SessionHistory.decodeMessageRow(row).pipe(Effect.option)
  if (Option.isNone(decoded)) return false
  const message = decoded.value
  if (message.type !== "compaction" || message.status !== "completed" || SessionHistory.isNativeCompaction(message))
    return false
  const acf = message.metadata?.acf
  if (!acf || typeof acf !== "object" || "copyOf" in acf || !("handover" in acf)) return false
  const mark = acf.handover
  return !!mark && typeof mark === "object" && "owner" in mark && mark.owner === owner
})

interface Dependencies {
  readonly db: Database.Interface["db"]
  readonly bus: Pick<Bus.Interface, "publish">
  readonly owners: ContextOwners.Interface
  readonly store: ContextStore.Interface
  readonly activation: (owner: string) => object | undefined
  readonly reset: (sessionID: Session.ID) => void
}

export const make = (deps: Dependencies) =>
  Effect.fn("ContextTakeover.resolve")(function* (
    input: ContextOwners.EnrollmentInput,
    state: ContextStore.SessionState,
  ) {
    const sessionID = input.sessionID
    const { owner: previousOwner, handoverID, revision: base } = state
    const candidate = deps.owners.current()
    if (!previousOwner || handoverID === undefined || !candidate || candidate.input.owner === previousOwner)
      return yield* deps.store.session(sessionID)
    const owner = candidate.input.owner
    const activation = deps.activation(owner)
    if (!activation || !(yield* matches(deps.db, sessionID, handoverID, previousOwner)))
      return yield* deps.store.session(sessionID)
    const current = () => deps.owners.current() === candidate && deps.activation(owner) === activation
    if (!current()) return yield* deps.store.session(sessionID)
    deps.owners.refresh(state, sessionID)
    const decision = yield* deps.owners.decide(input, owner, false, current)
    if (decision && Option.isSome(decision.answer) && decision.answer.value && decision.current()) {
      const event = yield* deps.bus
        .publish(
          AcfContextEvent.TakenOver,
          {
            sessionID,
            previousOwner,
            handoverID,
            base,
            enrollment: {
              owner,
              api: candidate.input.api,
              source: candidate.source ?? null,
              template: candidate.input.labels ?? null,
            },
          },
          {
            // Runs in the same transaction as projection, after any wait for the durable writer.
            commit: () => (decision.current() ? Effect.void : Effect.die(new Stale())),
          },
        )
        .pipe(
          Effect.catchDefect((defect) => (defect instanceof Stale ? Effect.succeed(undefined) : Effect.die(defect))),
        )
      const actual = yield* deps.store.session(sessionID)
      if (event && actual?.enrolledSeq === event.durable.seq && actual.owner === owner) {
        deps.owners.takenOver(input, candidate, event.durable.seq)
        deps.reset(sessionID)
      }
      return actual
    }
    return yield* deps.store.session(sessionID)
  })
