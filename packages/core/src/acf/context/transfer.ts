export * as ContextTransfer from "./transfer.js"

import { Effect, Schema } from "effect"
import { eq } from "drizzle-orm"
import type { AcfContextTransfer } from "@opencode/schema/acf-context-transfer"
import type { SessionTransfer } from "@opencode/schema/session-transfer"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Database } from "../../database/database.js"
import type { Instance } from "../../instance/service.js"
import { ContextHooks } from "./hooks.js"
import { ContextSnapshot } from "./snapshot.js"
import { CONTEXT_SCHEMA_VERSION } from "./store.js"
import { ContextSessionTable } from "./tables.js"

export class InvalidContext extends Schema.TaggedError<InvalidContext>()("ContextTransfer.InvalidContext", {
  message: Schema.String,
}) {}

/** Only a managed export needs one read snapshot binding raw rows to their accompanying context revision. */
export const exportData = <E, R>(
  db: Database.Interface["db"],
  input: { sessionID: Session.ID; sanitize?: boolean },
  load: () => Effect.Effect<SessionTransfer.Data, E, R>,
  sanitize: (data: SessionTransfer.Data) => SessionTransfer.Data,
) =>
  Effect.gen(function* () {
    const state = yield* db
      .select({ id: ContextSessionTable.session_id })
      .from(ContextSessionTable)
      .where(eq(ContextSessionTable.session_id, input.sessionID))
      .get()
      .pipe(Effect.orDie)
    if (!state) {
      const data = yield* load()
      return input.sanitize ? sanitize(data) : data
    }
    return yield* db
      .transaction(() =>
        Effect.gen(function* () {
          const data = yield* load()
          if (input.sanitize) return sanitize(data)
          const snapshot = yield* ContextSnapshot.read(db, input.sessionID)
          return snapshot
            ? {
                ...data,
                acfContext: ContextSnapshot.select(snapshot, new Set(data.messages.map((message) => message.id))),
              }
            : data
        }),
        // A pure read: deferred keeps it on the committed snapshot while another connection writes (w1-db B1).
        { behavior: "deferred" },
      )
      .pipe(Effect.catchTag("SqlError", Effect.die))
  })

/** Notify a loaded owner, never start a location/plugin runtime merely to import a transcript. */
export const notify = Effect.fn("ContextTransfer.notify")(function* (
  instances: Instance.Interface,
  info: Session.Info,
  revision: number,
): Effect.fn.Return<void> {
  if (instances.live && !(yield* instances.live(info))) return
  yield* Effect.gen(function* () {
    const hooks = yield* ContextHooks.Service
    yield* hooks.lifecycle({ type: "import", sessionID: info.id, revision })
  }).pipe(
    instances.provide(info),
    Effect.catchCause((cause) =>
      Effect.logWarning("context transfer lifecycle unavailable", { sessionID: info.id, cause }),
    ),
  )
})

/** A malformed seq map must not silently renumber a managed session or collide with later event positions. */
export const prepare = Effect.fn("ContextTransfer.prepare")(function* (
  snapshot: AcfContextTransfer.Snapshot,
  messages: readonly SessionMessage.Info[],
) {
  if (snapshot.session.schema_version !== CONTEXT_SCHEMA_VERSION)
    return yield* new InvalidContext({ message: "Unsupported context snapshot schema version" })
  const tenure = snapshot.session.tenure_seq
  if (
    snapshot.version === 2 &&
    (!snapshot.session.owner || tenure === undefined || tenure <= 0 || tenure > snapshot.session.enrolled_seq)
  )
    return yield* new InvalidContext({ message: "Invalid context snapshot owner tenure" })
  const seqs = new Map(snapshot.seqs.map((row) => [row.id, row.seq]))
  const positions = new Set(snapshot.seqs.map((row) => row.seq))
  if (
    seqs.size !== snapshot.seqs.length ||
    positions.size !== snapshot.seqs.length ||
    snapshot.seqs.some((row) => !Number.isSafeInteger(row.seq) || row.seq < 0) ||
    messages.some((message) => !seqs.has(message.id))
  )
    return yield* new InvalidContext({ message: "Invalid context snapshot message sequence map" })
  return { snapshot: ContextSnapshot.select(snapshot, new Set(messages.map((message) => message.id))), seqs }
})
