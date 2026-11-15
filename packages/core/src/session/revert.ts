export * as SessionRevert from "./revert.js"

import { and, asc, eq, gte, lt, sql } from "drizzle-orm"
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
import { ContextHandoverUnit } from "../acf/context/handover-unit.js"
import { SessionV1Origin } from "./v1-origin.js"

interface BoundaryInput {
  readonly sessionID: SessionSchema.ID
  readonly messageID: SessionMessage.ID
  readonly files?: boolean
  readonly revert?: SessionSchema.Revert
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
    const next = yield* plan(database.db, {
      sessionID: input.session.id,
      messageID: input.messageID,
      files: input.files,
      revert: input.session.revert,
    })
    const old = input.session.revert
    if (old) yield* saved(old)
    const paths = input.files === false ? [] : Array.from(next.files.keys())
    const original =
      old?.snapshot ??
      (paths.length
        ? yield* snapshot.capture().pipe(Effect.catchTag("Snapshot.Error", () => refused("baseline_unavailable")))
        : undefined)
    if (paths.length && !original) return yield* refused("baseline_unavailable")
    // Reset the OLD exact selection and apply the NEW plan in one validated restore; new trees win on overlap.
    const reset = old?.snapshot
    const restore = new Map<RelativePath, Snapshot.ID>(
      reset ? (old?.restoreFiles ?? []).map((file) => [file, reset]) : [],
    )
    if (paths.length) for (const [file, tree] of next.files) restore.set(file, tree)
    if (restore.size) yield* snapshot.restore({ files: restore })
    const files =
      paths.length === 0
        ? []
        : yield* Effect.gen(function* () {
            const to = yield* snapshot.capture()
            if (!to || !original) return undefined
            return yield* snapshot.diff({ from: original, to, paths })
          }).pipe(Effect.catchTag("Snapshot.Error", () => Effect.undefined))
    const revert = {
      messageID: next.messageID,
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
    const authority = yield* saved(session.revert).pipe(Effect.exit)
    if (authority._tag === "Failure") {
      const database = yield* Database.Service
      const imported = yield* database.db
        .get(
          sql`
        SELECT 1 FROM session_message WHERE id = ${session.revert.messageID}
        AND session_id = ${session.id} AND ${SessionV1Origin.predicate}
      `,
        )
        .pipe(Effect.orDie)
      return yield* imported ? refused("staged_resume") : Effect.failCause(authority.cause)
    }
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
  const database = yield* Database.Service
  const imported = yield* database.db
    .get(
      sql`
      SELECT 1 FROM ${SessionMessageTable}
      WHERE ${SessionMessageTable.session_id} = ${session.id}
        AND ${SessionMessageTable.id} = ${session.revert.messageID} AND ${SessionV1Origin.predicate}
    `,
    )
    .pipe(Effect.orDie)
  // A new prompt confirms the imported pending undo; its old file authority is not needed or used.
  if (!imported) yield* saved(session.revert, "unresolved_marker")
  const next = yield* plan(
    database.db,
    {
      sessionID: session.id,
      messageID: session.revert.messageID,
      files: imported || session.revert.messagesOnly ? false : undefined,
    },
    "unresolved_marker",
  ).pipe(Effect.catchTag("Session.MessageNotFoundError", () => refused("unresolved_marker")))
  yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: session.id, to: next.messageID })
})

export const refused = (reason: Snapshot.Refusal["reason"]) =>
  Effect.fail(
    new Snapshot.Error({
      operation: "restore",
      message:
        reason === "imported_history_files"
          ? "Imported v1 history cannot restore files. Choose messages-only revert (files: false); files will not be restored."
          : reason,
      refusal: { reason },
    }),
  )

const saved = (revert: SessionSchema.Revert, reason: Snapshot.Refusal["reason"] = "saved_authority_unavailable") =>
  revert.restoreFiles === undefined || (revert.restoreFiles.length > 0 && !revert.snapshot)
    ? refused(reason)
    : Effect.void

const plan = Effect.fn("SessionRevert.plan")(function* (
  db: Database.Interface["db"],
  input: BoundaryInput,
  reason: Snapshot.Refusal["reason"] = "incomplete_coverage",
) {
  const boundary = yield* ContextHandoverUnit.normalize(db, input.sessionID, input.messageID)
  if (!boundary) return yield* new MessageNotFoundError(input)
  const imported = yield* db
    .select({ id: SessionMessageTable.id })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, input.sessionID),
        gte(SessionMessageTable.seq, boundary.seq),
        SessionV1Origin.predicate,
        sql`json_type(${SessionMessageTable.data}, '$.metadata.acf.copyOf') IS NOT 'text'`,
      ),
    )
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  if (imported) {
    if (input.revert) yield* saved(input.revert, "staged_resume")
    if (input.files !== false) return yield* refused(reason === "unresolved_marker" ? reason : "imported_history_files")
    // Explicit history-only choice: never inspect or restore legacy diagnostic snapshot tuples.
    return { files: new Map<RelativePath, Snapshot.ID>(), messagesOnly: true, messageID: boundary.id }
  }
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, input.sessionID),
        eq(SessionMessageTable.type, "assistant"),
        gte(SessionMessageTable.seq, boundary.seq),
        sql`json_type(${SessionMessageTable.data}, '$.metadata.acf.copyOf') IS NOT 'text'`,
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
          sql`json_type(${SessionMessageTable.data}, '$.metadata.acf.copyOf') IS NOT 'text'`,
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
          (message.snapshotCoverage?.status !== "unavailable" ||
            message.time.completed === undefined ||
            SessionV1Origin.marked(message)),
      )
    )
      return yield* refused(reason)
  }
  for (const message of messages) {
    if (message.type !== "assistant" || !message.snapshot?.start) continue
    for (const file of message.snapshot.files ?? []) if (!files.has(file)) files.set(file, message.snapshot.start)
  }
  return { files, messagesOnly: unavailable, messageID: boundary.id }
})
