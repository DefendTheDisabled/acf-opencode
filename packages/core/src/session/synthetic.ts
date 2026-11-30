export * as SessionSynthetic from "./synthetic.js"

import { Effect } from "effect"
import { NoticeWithdraw } from "../acf/notice/withdraw.js"
import type { Database } from "../database/database.js"
import { NotFoundError, SyntheticConflictError } from "./error.js"
import { SessionInbox } from "./inbox.js"
import { SessionMessage } from "./message.js"
import { SessionNotice } from "./notice.js"
import type { SessionSchema } from "./schema.js"
import type { SessionStore } from "./store.js"

export const make = (
  store: SessionStore.Interface,
  inbox: SessionInbox.Interface,
  wake: (id: SessionSchema.ID) => Effect.Effect<void>,
  /**
   * ACF CP-ocp-060: stored notices need the database for their one-per-producer-and-key lookup and the CP-ocp-124
   * writer record. A caller that passes none cannot store notices: a marked input is refused, never stored as plain
   * input.
   */
  db?: Database.Interface["db"],
) =>
  Effect.fn("Session.synthetic")(function* (
    input: {
      sessionID: SessionSchema.ID
      id?: SessionMessage.ID
      text: string
      description?: string
      metadata?: Record<string, unknown>
      delivery?: SessionInbox.Delivery
      resume?: boolean
    },
    /** ACF CP-ocp-124: the plugin that stores a notice, so only it can withdraw it. */
    writer?: NoticeWithdraw.Writer,
  ) {
    const sessionID = input.sessionID
    const get = store
      .get(sessionID)
      .pipe(Effect.flatMap((session) => (session ? Effect.succeed(session) : new NotFoundError({ sessionID }))))
    yield* get
    const id = input.id ?? SessionMessage.ID.create()
    // ACF CP-ocp-060: a stored notice is model input but never a turn: validated, always steered, never wakes the
    // Session, and one copy per producer and key. A malformed marker is refused, not stored as plain input.
    const marked = input.metadata?.[SessionNotice.KEY] !== undefined
    const notice = marked ? SessionNotice.input(input.metadata?.[SessionNotice.KEY]) : undefined
    if (marked && (notice === undefined || db === undefined))
      return yield* new SyntheticConflictError({ sessionID, inputID: id })
    const commit = notice && writer && db ? NoticeWithdraw.record(db, writer, id) : undefined
    const admit = inbox
      .admit({
        id,
        sessionID,
        item: {
          type: "synthetic",
          delivery: notice === undefined ? (input.delivery ?? "steer") : "steer",
          payload: SessionInbox.SyntheticPayload.make({
            text: input.text,
            description: input.description,
            metadata: notice === undefined ? input.metadata : { ...input.metadata, [SessionNotice.KEY]: notice },
          }),
        },
        commit,
      })
      .pipe(
        Effect.catchTag("SessionInbox.LifecycleConflict", () => new SyntheticConflictError({ sessionID, inputID: id })),
      )
    if (notice === undefined || db === undefined) {
      const admitted = yield* admit
      if (input.resume !== false && !(yield* get).revert) yield* wake(sessionID)
      return admitted
    }
    return yield* inbox.serialized(
      sessionID,
      Effect.gen(function* () {
        const existing = yield* SessionNotice.find(db, sessionID, notice)
        if (existing !== undefined) return existing
        if (commit) yield* NoticeWithdraw.ensure(db)
        const admitted = yield* admit
        // An ID that already names other input is not this notice.
        const held = SessionNotice.marker(admitted.payload.metadata)
        if (held?.producer !== notice.producer || held.key !== notice.key)
          return yield* new SyntheticConflictError({ sessionID, inputID: id })
        return admitted
      }),
    )
  }, Effect.uninterruptible)
