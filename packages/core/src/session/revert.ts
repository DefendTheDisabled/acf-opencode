export * as SessionRevert from "./revert.js"

import { and, asc, eq, gte, lt } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "../database/database.js"
import { Bus } from "../bus.js"
import { Instance } from "../instance/service.js"
import { RelativePath } from "../schema.js"
import { Snapshot } from "../snapshot.js"
import { SessionEvent } from "./event.js"
import { MessageNotFoundError } from "./error.js"
import { SessionMessage } from "./message.js"
import { SessionSchema } from "./schema.js"
import { SessionHistory } from "./history.js"
import { SessionInbox } from "./inbox.js"
import { SessionMessageTable } from "./sql.js"
import { SessionStore } from "./store.js"

interface BoundaryInput {
  readonly sessionID: SessionSchema.ID
  readonly messageID: SessionMessage.ID
}

export const stage = Effect.fn("SessionRevert.stage")(function* (input: {
  session: SessionSchema.Info
  messageID: SessionMessage.ID
  files?: boolean
}) {
  const instances = yield* Instance.Service
  const database = yield* Database.Service
  const bus = yield* Bus.Service

  return yield* Effect.gen(function* () {
    const snapshot = yield* Snapshot.Service
    const next = yield* plan(database.db, { sessionID: input.session.id, messageID: input.messageID })
    const old = input.session.revert
    if (old) yield* saved(old)
    const paths = input.files === false ? [] : Array.from(next.files.keys())
    const original =
      old?.snapshot ??
      (paths.length
        ? yield* snapshot.capture().pipe(Effect.catchTag("Snapshot.Error", () => refused("baseline_unavailable")))
        : undefined)
    if (paths.length && !original) return yield* refused("baseline_unavailable")
    // Reset the OLD exact selection before applying the NEW one, never a union or preview-derived list.
    const reset = old?.snapshot
    if (old?.restoreFiles?.length && reset)
      yield* snapshot.restore({ files: new Map(old.restoreFiles.map((file) => [file, reset])) })
    if (paths.length)
      yield* snapshot
        .restore({ files: next.files })
        .pipe(
          Effect.catchTag("Snapshot.Error", (error) =>
            old?.restoreFiles?.length
              ? Effect.fail(new Snapshot.Error({ operation: "restore", message: error.message, cause: error }))
              : Effect.fail(error),
          ),
        )
    const files =
      paths.length === 0
        ? []
        : yield* Effect.gen(function* () {
            const to = yield* snapshot.capture()
            if (!to || !original) return undefined
            return yield* snapshot.diff({ from: original, to, paths })
          }).pipe(Effect.catchTag("Snapshot.Error", () => Effect.undefined))
    const revert = {
      messageID: input.messageID,
      snapshot: original,
      files,
      restoreFiles: paths,
      messagesOnly: next.messagesOnly,
    } satisfies SessionSchema.Info["revert"]
    yield* bus.publish(SessionEvent.RevertEvent.Staged, {
      sessionID: input.session.id,
      revert,
    })
    return revert
  }).pipe(instances.provide(input.session))
})

export const clear = Effect.fn("SessionRevert.clear")(function* (session: SessionSchema.Info) {
  const instances = yield* Instance.Service
  const bus = yield* Bus.Service
  yield* Effect.gen(function* () {
    const snapshot = yield* Snapshot.Service
    if (!session.revert) return
    yield* saved(session.revert)
    const original = session.revert.snapshot
    if (original && session.revert.restoreFiles?.length)
      yield* snapshot.restore({
        files: new Map(session.revert.restoreFiles.map((file) => [file, original])),
      })
    yield* bus.publish(SessionEvent.RevertEvent.Cleared, {
      sessionID: session.id,
    })
  }).pipe(instances.provide(session))
})

export const commit = Effect.fn("SessionRevert.commit")(function* (bus: Bus.Interface, session: SessionSchema.Info) {
  const store = yield* SessionStore.Service
  yield* SessionInbox.serialized(
    session.id,
    Effect.gen(function* () {
      const fresh = yield* store.get(session.id)
      if (fresh) yield* commitUnlocked(bus, fresh)
    }),
  )
})

/** Caller owns the inbox gate through reload, guarded deletion, admission and synchronous wake. */
export const commitUnlocked = Effect.fn("SessionRevert.commitUnlocked")(function* (
  bus: Bus.Interface,
  session: SessionSchema.Info,
) {
  if (!session.revert) return
  yield* saved(session.revert, "unresolved_marker")
  const database = yield* Database.Service
  yield* plan(database.db, { sessionID: session.id, messageID: session.revert.messageID }, "unresolved_marker").pipe(
    Effect.catchTag("Session.MessageNotFoundError", () => refused("unresolved_marker")),
  )
  yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: session.id, to: session.revert.messageID })
})

export const refused = (reason: Snapshot.Refusal["reason"]) =>
  Effect.fail(new Snapshot.Error({ operation: "restore", message: reason, refusal: { reason } }))

const saved = (revert: SessionSchema.Revert, reason: Snapshot.Refusal["reason"] = "saved_authority_unavailable") =>
  revert.restoreFiles === undefined || (revert.restoreFiles.length > 0 && !revert.snapshot)
    ? refused(reason)
    : Effect.void

const plan = Effect.fn("SessionRevert.plan")(function* (
  db: Database.Interface["db"],
  input: BoundaryInput,
  reason: Snapshot.Refusal["reason"] = "incomplete_coverage",
) {
  const boundary = yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, input.sessionID), eq(SessionMessageTable.id, input.messageID)))
    .get()
    .pipe(Effect.orDie)
  if (!boundary) return yield* new MessageNotFoundError(input)
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, input.sessionID),
        eq(SessionMessageTable.type, "assistant"),
        gte(SessionMessageTable.seq, boundary.seq),
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  const files = new Map<RelativePath, Snapshot.ID>()
  const decoded = yield* Effect.forEach(rows, (row) =>
    SessionHistory.decodeMessageRow(row).pipe(Effect.catchTag("Session.MessageDecodeError", () => refused(reason))),
  )
  const messages = decoded.filter((message) => message.type === "assistant")
  const unavailable = messages.some((message) => message.snapshotCoverage?.status === "unavailable")
  if (
    messages.some(
      (message) =>
        message.time.completed === undefined ||
        (message.snapshotCoverage?.status !== "unavailable" &&
          (message.snapshotCoverage?.status !== "covered" ||
            !message.snapshot?.start ||
            !message.snapshot.end ||
            message.snapshot.files === undefined)),
    )
  )
    return yield* refused(reason)
  if (unavailable) {
    if (messages.some((message) => message.snapshotCoverage?.status !== "unavailable")) return yield* refused(reason)
    // DD-3: do not erase an unavailable tail after surviving file-authority (or unknown) history.
    const prefix = yield* db
      .select()
      .from(SessionMessageTable)
      .where(
        and(
          eq(SessionMessageTable.session_id, input.sessionID),
          eq(SessionMessageTable.type, "assistant"),
          lt(SessionMessageTable.seq, boundary.seq),
        ),
      )
      .all()
      .pipe(Effect.orDie)
    const preceding = yield* Effect.forEach(prefix, (row) =>
      SessionHistory.decodeMessageRow(row).pipe(Effect.catchTag("Session.MessageDecodeError", () => refused(reason))),
    )
    if (
      preceding.some(
        (message) =>
          message.type === "assistant" &&
          (message.snapshotCoverage?.status !== "unavailable" || message.time.completed === undefined),
      )
    )
      return yield* refused(reason)
  }
  for (const message of messages) {
    if (message.type !== "assistant" || !message.snapshot?.start) continue
    for (const file of message.snapshot.files ?? []) if (!files.has(file)) files.set(file, message.snapshot.start)
  }
  return { files, messagesOnly: unavailable }
})
