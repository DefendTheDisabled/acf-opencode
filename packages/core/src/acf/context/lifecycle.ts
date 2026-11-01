export * as ContextLifecycle from "./lifecycle.js"

import { and, asc, eq, gte, inArray, isNull, sql } from "drizzle-orm"
import { Array, Cause, Effect, Stream } from "effect"
import type { ContextRecord, LifecycleEvent } from "@opencode/plugin/effect/acf-context"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import type { Event } from "@opencode/schema/event"
import { SessionMessage } from "@opencode/schema/session-message"
import type { Session } from "@opencode/schema/session"
import { AbsolutePath } from "@opencode/schema/schema"
import { Bus } from "../../bus.js"
import type { Database } from "../../database/database.js"
import { SessionEvent } from "../../session/event.js"
import { SessionInboxTable, SessionMessageTable, SessionTable } from "../../session/sql.js"
import { ContextContent } from "./content.js"
import { ContextStore } from "./store.js"
import {
  ContextCommitTable,
  ContextLabelTable,
  ContextReadingTable,
  ContextRecordTable,
  ContextSessionTable,
} from "./sql.js"
import { closure } from "./validate.js"

type DB = Database.Interface["db"]
// Like Bus's private route snapshots: facts accompany the projected event, never its serialized payload.
// Only successfully committed events reach subscribers. Rollback/replay-without-publication cannot deliver a fact.
const facts = new WeakMap<object, LifecycleEvent>()
export const fact = (event: object) => facts.get(event)

export const fork = Effect.fn("ContextLifecycle.fork")(function* (db: DB, event: typeof SessionEvent.Forked.Type) {
  const state = yield* ContextStore.session(db, event.data.parentID)
  if (!state) return
  const rows = yield* db
    .select({ id: SessionMessageTable.id, seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, event.data.sessionID))
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  const parent = yield* db
    .select({ id: SessionMessageTable.id, seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, event.data.parentID))
    .all()
    .pipe(Effect.orDie)
  const seqs = new Map(parent.map((row) => [row.id, row.seq]))
  const copied = new Set(rows.map((row) => row.seq))
  const included = (id: SessionMessage.ID) => copied.has(seqs.get(id)!)
  const remap = (id: SessionMessage.ID) => {
    const seq = seqs.get(id)
    if (seq === undefined) throw new Error(`Fork context references unknown parent row: ${id}`)
    return SessionMessage.ID.make(`${SessionMessage.ID.fromEvent(event.id)}_${seq}`)
  }
  const record = (item: ContextRecord): ContextRecord => {
    if (item.kind === "omit") return { ...item, ...(item.keep ? { keep: item.keep.map(remap) } : {}) }
    if (item.kind === "carrier") return { ...item, anchor: remap(item.anchor) }
    if (item.kind === "dropItem")
      return { ...item, target: { ...item.target, messageID: remap(item.target.messageID) } }
    if (item.kind === "replace") {
      if (item.field === "text") return { ...item, target: { ...item.target, messageID: remap(item.target.messageID) } }
      return { ...item, target: { ...item.target, messageID: remap(item.target.messageID) } }
    }
    return item
  }
  const commits = (yield* db
    .select()
    .from(ContextCommitTable)
    .where(eq(ContextCommitTable.session_id, event.data.parentID))
    .all()
    .pipe(Effect.orDie)).filter((row) => included(row.author_message_id))
  const revisions = new Set(commits.map((row) => row.revision))
  const records = yield* db
    .select()
    .from(ContextRecordTable)
    .where(eq(ContextRecordTable.session_id, event.data.parentID))
    .all()
    .pipe(Effect.orDie)
  const eligible = new Set(
    records
      .filter((row) => included(row.author_message_id ?? row.target_message_id!) && row.targets.every(included))
      .map((row) => row.id),
  )
  const blocked = new Set(
    records
      .filter((row) => !eligible.has(row.id))
      .flatMap((row) => (row.kind === "carrier" ? [row.id] : row.unit === null ? [] : [row.unit])),
  )
  const selected = records.filter(
    (row) => eligible.has(row.id) && !blocked.has(row.kind === "carrier" ? row.id : (row.unit ?? "")),
  )
  const watermark = selected.reduce(
    (seq, row) => Math.max(seq, row.created_seq),
    commits.reduce((seq, row) => Math.max(seq, row.revision), 0),
  )
  yield* db
    .insert(ContextSessionTable)
    .values({
      session_id: event.data.sessionID,
      owner: state.owner,
      schema_version: state.schemaVersion,
      api_version: state.apiVersion,
      revision: watermark,
      state_version: state.state?.version,
      state: state.state?.blob,
      template: state.template,
      released_seq: state.releasedSeq,
      enrolled_seq: state.enrolledSeq,
      fork_parent: event.data.parentID,
      fork_through: rows.at(-1)?.seq ?? -1,
    })
    .run()
    .pipe(Effect.orDie)
  for (const chunk of Array.chunksOf(commits, 100))
    yield* db
      .insert(ContextCommitTable)
      .values(
        chunk.map((row) => ({
          ...row,
          session_id: event.data.sessionID,
          author_message_id: remap(row.author_message_id),
          normalized: row.normalized.map((item) => ({ ...item, kept: item.kept.map(remap) })),
        })),
      )
      .run()
      .pipe(Effect.orDie)
  for (const chunk of Array.chunksOf(selected, 100))
    yield* db
      .insert(ContextRecordTable)
      .values(
        chunk.map((row) => {
          const reversible = row.retired_reason === "owner" || row.retired_reason === "closure"
          const retained = !reversible || revisions.has(row.retired_rev!)
          return {
            ...row,
            session_id: event.data.sessionID,
            targets: row.targets.map(remap),
            author_message_id: row.author_message_id === null ? null : remap(row.author_message_id),
            target_message_id: row.target_message_id === null ? null : remap(row.target_message_id),
            body: {
              ...row.body,
              record: record(row.body.record),
              ...(row.body.keep ? { keep: row.body.keep.map(remap) } : {}),
              ...(row.body.authorMessageID
                ? { authorMessageID: remap(row.author_message_id ?? row.target_message_id!) }
                : {}),
            },
            retired_rev: retained ? row.retired_rev : null,
            retired_reason: retained ? row.retired_reason : null,
            // Content hashes exclude row IDs and selection metadata. Do not refresh a retired record's stale hash.
            content_hash: row.content_hash?.map((item) => ({
              ...item,
              target: { ...item.target, messageID: remap(item.target.messageID) },
            })),
          }
        }),
      )
      .run()
      .pipe(Effect.orDie)
  const created = selected.reduce((seq, row) => Math.max(seq, row.created_seq), -1)
  const readings = (yield* db
    .select()
    .from(ContextReadingTable)
    .where(eq(ContextReadingTable.session_id, event.data.parentID))
    .all()
    .pipe(Effect.orDie)).filter((row) => included(row.assistant_message_id) && row.revision >= created)
  for (const chunk of Array.chunksOf(readings, 100))
    yield* db
      .insert(ContextReadingTable)
      .values(
        chunk.map((row) => ({
          ...row,
          session_id: event.data.sessionID,
          assistant_message_id: remap(row.assistant_message_id),
        })),
      )
      .run()
      .pipe(Effect.orDie)
  const labels = (yield* ContextStore.labels(db, event.data.parentID)).filter((row) => included(row.messageID))
  for (const chunk of Array.chunksOf(labels, 100))
    yield* db
      .insert(ContextLabelTable)
      .values(
        chunk.map((row) => ({
          session_id: event.data.sessionID,
          message_id: remap(row.messageID),
          ordinal: row.ordinal,
        })),
      )
      .run()
      .pipe(Effect.orDie)
  yield* Bus.reserveSequence(db, event.data.sessionID, watermark)
  const originals = new Map(parent.map((row) => [row.seq, row.id]))
  facts.set(event, {
    type: "fork",
    sessionID: event.data.sessionID,
    parentID: event.data.parentID,
    rows: rows.map((row) => [originals.get(row.seq)!, row.id]),
  })
})

export const beforeRevert = Effect.fn("ContextLifecycle.beforeRevert")(function* (
  db: DB,
  sessionID: Session.ID,
  boundary: number,
) {
  if (!(yield* ContextStore.session(db, sessionID))) return
  const assistants = yield* db
    .select({ id: SessionMessageTable.id })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "assistant"),
        gte(SessionMessageTable.seq, boundary),
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  const synthetics = yield* db
    .select({ id: SessionInboxTable.id })
    .from(SessionInboxTable)
    .where(
      and(
        eq(SessionInboxTable.session_id, sessionID),
        eq(SessionInboxTable.type, "synthetic"),
        gte(SessionInboxTable.enqueued_seq, boundary),
      ),
    )
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .all()
    .pipe(Effect.orDie)
  return {
    deletedAssistantIDs: assistants.map((row) => row.id),
    droppedSyntheticIDs: synthetics.map((row) => row.id),
  }
})

export const revert = Effect.fn("ContextLifecycle.revert")(function* (
  db: DB,
  event: typeof SessionEvent.RevertEvent.Committed.Type,
  boundary: number,
  deleted: Effect.Success<ReturnType<typeof beforeRevert>>,
) {
  if (deleted === undefined) return
  yield* db
    .update(ContextRecordTable)
    .set({ retired_rev: null, retired_reason: null })
    .where(
      and(
        eq(ContextRecordTable.session_id, event.data.sessionID),
        inArray(ContextRecordTable.retired_reason, ["owner", "closure"]),
        sql`NOT EXISTS (SELECT 1 FROM _acf_context_commit AS c WHERE c.session_id = ${ContextRecordTable.session_id} AND c.revision = ${ContextRecordTable.retired_rev})`,
      ),
    )
    .run()
    .pipe(Effect.orDie)
  yield* db
    .delete(ContextReadingTable)
    .where(
      and(
        eq(ContextReadingTable.session_id, event.data.sessionID),
        sql`NOT EXISTS (SELECT 1 FROM session_message AS m WHERE m.session_id = ${ContextReadingTable.session_id} AND m.id = ${ContextReadingTable.assistant_message_id})`,
      ),
    )
    .run()
    .pipe(Effect.orDie)
  yield* db
    .update(ContextSessionTable)
    .set({ revision: event.durable.seq })
    .where(eq(ContextSessionTable.session_id, event.data.sessionID))
    .run()
    .pipe(Effect.orDie)
  facts.set(event, { type: "revert", sessionID: event.data.sessionID, boundary, ...deleted })
})

export const update = Effect.fn("ContextLifecycle.update")(function* (
  db: DB,
  event: Event.Payload & {
    readonly data: { readonly sessionID: Session.ID }
    readonly durable: { readonly seq: number }
  },
  message: ContextContent.Message,
  seq: number,
) {
  const state = yield* ContextStore.session(db, event.data.sessionID)
  // A record cannot target a row created after the latest context revision. Ordinary streaming rows take only the PK read.
  if (!state || state.releasedSeq !== undefined || seq > state.revision) return
  const targets = yield* db
    .select({ id: ContextRecordTable.id, hashes: ContextRecordTable.content_hash })
    .from(ContextRecordTable)
    .where(
      and(
        eq(ContextRecordTable.session_id, event.data.sessionID),
        isNull(ContextRecordTable.retired_rev),
        sql`EXISTS (SELECT 1 FROM json_each(${ContextRecordTable.content_hash}) AS h WHERE json_extract(h.value, '$.target.messageID') = ${message.id})`,
      ),
    )
    .all()
    .pipe(Effect.orDie)
  const roots = targets
    .filter((row) =>
      row.hashes?.some(
        (item) => item.target.messageID === message.id && ContextContent.hash(message, item.target) !== item.hash,
      ),
    )
    .map((row) => row.id)
  if (roots.length === 0) return
  const entries = yield* ContextStore.entries(db, event.data.sessionID)
  const reached = new Set([...roots, ...closure(entries, roots, { units: true })])
  const ids = entries
    .filter(
      (entry) =>
        reached.has(entry.record.id) &&
        entry.retired?.reason !== "released" &&
        entry.retired?.reason !== "content-changed",
    )
    .map((entry) => entry.record.id)
  for (const chunk of Array.chunksOf(ids, 500))
    yield* db
      .update(ContextRecordTable)
      .set({ retired_rev: event.durable.seq, retired_reason: "content-changed" })
      .where(and(eq(ContextRecordTable.session_id, event.data.sessionID), inArray(ContextRecordTable.id, chunk)))
      .run()
      .pipe(Effect.orDie)
  yield* db
    .update(ContextSessionTable)
    .set({ revision: event.durable.seq })
    .where(eq(ContextSessionTable.session_id, event.data.sessionID))
    .run()
    .pipe(Effect.orDie)
  facts.set(event, { type: "retired", sessionID: event.data.sessionID, ids, reason: "content-changed" })
})

export const compaction = Effect.fn("ContextLifecycle.compaction")(function* (
  db: DB,
  event: typeof SessionEvent.Compaction.Ended.Type,
) {
  if (!(yield* ContextStore.session(db, event.data.sessionID))) return
  const row = yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, event.data.sessionID), eq(SessionMessageTable.type, "compaction")))
    .orderBy(sql`${SessionMessageTable.seq} DESC`)
    .get()
    .pipe(Effect.orDie)
  if (row) facts.set(event, { type: "compaction", sessionID: event.data.sessionID, boundary: row.seq })
})

/** Publish only from the committed live stream, never recursively from a projector or PublishOptions.commit. */
export const observe = Effect.fn("ContextLifecycle.observe")(function* (db: DB, bus: Bus.Interface) {
  yield* bus.subscribe().pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        const value = facts.get(event)
        if (value?.type !== "retired") return
        const row = yield* db
          .select({ directory: SessionTable.directory, workspace: SessionTable.workspace_id })
          .from(SessionTable)
          .where(eq(SessionTable.id, value.sessionID))
          .get()
          .pipe(Effect.orDie)
        if (!row) return
        yield* bus.publish(
          AcfContextEvent.Retired,
          { sessionID: value.sessionID, ids: [...value.ids], reason: value.reason },
          { location: { directory: AbsolutePath.make(row.directory), workspaceID: row.workspace ?? undefined } },
        )
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logError("context retirement follow-on failed", {
                eventID: event.id,
                eventType: event.type,
                cause,
              }),
        ),
      ),
    ),
    Effect.forkScoped({ startImmediately: true }),
  )
})
