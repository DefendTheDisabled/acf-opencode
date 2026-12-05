export * as ContextSnapshot from "./snapshot.js"

import { asc, eq } from "drizzle-orm"
import { Array, Effect, Struct } from "effect"
import type { ContextRecord } from "@opencode/plugin/effect/acf-context"
import type { AcfContextTransfer } from "@opencode/schema/acf-context-transfer"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { Bus } from "../../bus.js"
import type { Database } from "../../database/database.js"
import { SessionMessageTable } from "../../session/sql.js"
import {
  ContextCommitTable,
  ContextLabelTable,
  ContextReadingTable,
  ContextRecordTable,
  ContextSessionTable,
} from "./tables.js"

type DB = Database.Interface["db"]
type Snapshot = AcfContextTransfer.Snapshot

/** Shared fork/transfer population rule. Units are indivisible; reversible stamps travel with their commit. */
export function select(
  snapshot: Snapshot,
  ids: ReadonlySet<SessionMessage.ID>,
  options: { fork?: boolean } = {},
): Snapshot {
  const commits = snapshot.commits.filter((row) => ids.has(row.author_message_id))
  const revisions = new Set(commits.map((row) => row.revision))
  const eligible = new Set(
    snapshot.records
      .filter(
        (row) => ids.has(row.author_message_id ?? row.target_message_id!) && row.targets.every((id) => ids.has(id)),
      )
      .map((row) => row.id),
  )
  const blocked = new Set(
    snapshot.records
      .filter((row) => !eligible.has(row.id))
      .flatMap((row) => (row.kind === "carrier" ? [row.id] : row.unit === null ? [] : [row.unit])),
  )
  const records = snapshot.records
    .filter((row) => eligible.has(row.id) && !blocked.has(row.kind === "carrier" ? row.id : (row.unit ?? "")))
    .map((row) => {
      const reversible = row.retired_reason === "owner" || row.retired_reason === "closure"
      return !reversible || revisions.has(row.retired_rev!) ? row : { ...row, retired_rev: null, retired_reason: null }
    })
  const created = records.reduce((seq, row) => Math.max(seq, row.created_seq), -1)
  return {
    ...snapshot,
    session: {
      ...snapshot.session,
      handover_id:
        snapshot.session.handover_id && ids.has(snapshot.session.handover_id) ? snapshot.session.handover_id : null,
    },
    seqs: snapshot.seqs.filter((row) => ids.has(row.id)),
    commits,
    records,
    readings: snapshot.readings.filter(
      (row) => ids.has(row.assistant_message_id) && (!options.fork || row.revision >= created),
    ),
    labels: snapshot.labels.filter((row) => ids.has(row.message_id)),
  }
}

export const read = Effect.fn("ContextSnapshot.read")(function* (db: DB, sessionID: Session.ID) {
  const state = yield* db
    .select()
    .from(ContextSessionTable)
    .where(eq(ContextSessionTable.session_id, sessionID))
    .get()
    .pipe(Effect.orDie)
  if (!state) return
  const seqs = yield* db
    .select({ id: SessionMessageTable.id, seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, sessionID))
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  const records = yield* db
    .select()
    .from(ContextRecordTable)
    .where(eq(ContextRecordTable.session_id, sessionID))
    .all()
    .pipe(Effect.orDie)
  const commits = yield* db
    .select()
    .from(ContextCommitTable)
    .where(eq(ContextCommitTable.session_id, sessionID))
    .all()
    .pipe(Effect.orDie)
  const readings = yield* db
    .select()
    .from(ContextReadingTable)
    .where(eq(ContextReadingTable.session_id, sessionID))
    .all()
    .pipe(Effect.orDie)
  const labels = yield* db
    .select()
    .from(ContextLabelTable)
    .where(eq(ContextLabelTable.session_id, sessionID))
    .all()
    .pipe(Effect.orDie)
  return {
    version: state.tenure_seq === null ? 1 : 2,
    seqs,
    session: {
      ...Struct.omit(state, ["session_id", "tenure_seq"]),
      ...(state.tenure_seq === null ? {} : { tenure_seq: state.tenure_seq }),
    },
    records: records.map((row) => Struct.omit(row, ["session_id"])),
    commits: commits.map((row) => Struct.omit(row, ["session_id"])),
    readings: readings.map((row) => Struct.omit(row, ["session_id"])),
    labels: labels.map((row) => Struct.omit(row, ["session_id"])),
  } satisfies Snapshot
})

const record = (item: ContextRecord, remap: (id: SessionMessage.ID) => SessionMessage.ID): ContextRecord => {
  if (item.kind === "omit") return { ...item, ...(item.keep ? { keep: item.keep.map(remap) } : {}) }
  if (item.kind === "carrier") return { ...item, anchor: remap(item.anchor) }
  if (item.kind === "dropItem") return { ...item, target: { ...item.target, messageID: remap(item.target.messageID) } }
  if (item.kind === "replace") {
    if (item.field === "text") return { ...item, target: { ...item.target, messageID: remap(item.target.messageID) } }
    return { ...item, target: { ...item.target, messageID: remap(item.target.messageID) } }
  }
  return item
}

export const write = Effect.fn("ContextSnapshot.write")(function* (
  db: DB,
  sessionID: Session.ID,
  snapshot: Snapshot,
  remap: (id: SessionMessage.ID) => SessionMessage.ID = (id) => id,
  fork?: { parent: Session.ID; through: number },
) {
  const seqs = new Map(snapshot.seqs.map((row) => [row.id, row.seq]))
  const ids = new Set(seqs.keys())
  const inherited = snapshot.records.reduce(
    (seq, row) => Math.max(seq, row.created_seq),
    snapshot.commits.reduce((seq, row) => Math.max(seq, row.revision), 0),
  )
  const revision = fork ? inherited : snapshot.session.revision
  yield* db
    .insert(ContextSessionTable)
    .values({
      ...snapshot.session,
      session_id: sessionID,
      handover_id: snapshot.session.handover_id ? remap(snapshot.session.handover_id) : null,
      tenure_seq: snapshot.version === 2 ? snapshot.session.tenure_seq : null,
      revision,
      ...(fork ? { fork_parent: fork.parent, fork_through: fork.through } : {}),
    })
    .run()
    .pipe(Effect.orDie)
  for (const chunk of Array.chunksOf(snapshot.commits, 100))
    yield* db
      .insert(ContextCommitTable)
      .values(
        chunk.map((row) => ({
          ...row,
          session_id: sessionID,
          author_message_id: remap(row.author_message_id),
          normalized: row.normalized.map((item) => ({
            ...item,
            kept: item.kept.filter((id) => ids.has(id)).map(remap),
          })),
        })),
      )
      .run()
      .pipe(Effect.orDie)
  for (const chunk of Array.chunksOf(snapshot.records, 100))
    yield* db
      .insert(ContextRecordTable)
      .values(
        chunk.map((row) => ({
          ...row,
          session_id: sessionID,
          targets: row.targets.map(remap),
          author_message_id: row.author_message_id === null ? null : remap(row.author_message_id),
          target_message_id: row.target_message_id === null ? null : remap(row.target_message_id),
          body: {
            ...row.body,
            record: record(row.body.record, remap),
            ...(row.body.keep ? { keep: row.body.keep.map(remap) } : {}),
            ...(row.body.authorMessageID
              ? { authorMessageID: remap(row.author_message_id ?? row.target_message_id!) }
              : {}),
          },
          // Digests exclude row IDs. Retain even a stale digest: refreshing it could hide changed content.
          content_hash: row.content_hash?.map((item) => ({
            ...item,
            target: { ...item.target, messageID: remap(item.target.messageID) },
          })),
        })),
      )
      .run()
      .pipe(Effect.orDie)
  for (const chunk of Array.chunksOf(snapshot.readings, 100))
    yield* db
      .insert(ContextReadingTable)
      .values(
        chunk.map((row) => ({
          ...row,
          session_id: sessionID,
          assistant_message_id: remap(row.assistant_message_id),
        })),
      )
      .run()
      .pipe(Effect.orDie)
  for (const chunk of Array.chunksOf(snapshot.labels, 100))
    yield* db
      .insert(ContextLabelTable)
      .values(
        chunk.map((row) => ({
          ...row,
          session_id: sessionID,
          message_id: remap(row.message_id),
          seq: seqs.get(row.message_id)!,
        })),
      )
      .run()
      .pipe(Effect.orDie)
  const watermark = fork
    ? Math.max(
        inherited,
        snapshot.session.enrolled_seq,
        snapshot.seqs.reduce((seq, row) => Math.max(seq, row.seq), 0),
      )
    : Math.max(
        snapshot.seqs.reduce((seq, row) => Math.max(seq, row.seq), revision),
        inherited,
        snapshot.session.enrolled_seq,
        snapshot.readings.reduce((seq, row) => Math.max(seq, row.revision), 0),
        snapshot.records.reduce((seq, row) => Math.max(seq, row.retired_rev ?? 0), 0),
      )
  yield* Bus.reserveSequence(db, sessionID, watermark)
})
