export * as ContextStore from "./store.js"

import { and, asc, eq, getTableColumns, inArray, isNull, sql } from "drizzle-orm"
import { Context, DateTime, Effect, Layer } from "effect"
import type { Session } from "@opencode/schema/session"
import type {
  CommitView,
  LabelOrdinal,
  LabelTemplate,
  OwnerState,
  RecordView,
} from "@opencode/plugin/effect/acf-context"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Database } from "../../database/database.js"
import { ContextCommitTable, ContextLabelTable, ContextRecordTable, ContextSessionTable } from "./sql.js"
import type { RecordEntry } from "./validate.js"

type DB = Database.Interface["db"]
export const CONTEXT_SCHEMA_VERSION = 1

// CP-ocp-097: private, lazily ensured tables, outside upstream's migration chain.
export const ensure = (db: DB) =>
  Effect.forEach(
    [
      "CREATE TABLE IF NOT EXISTS _acf_context_session (session_id TEXT NOT NULL PRIMARY KEY REFERENCES session_v2(id) ON DELETE CASCADE, owner TEXT, schema_version INTEGER NOT NULL, api_version INTEGER NOT NULL, revision INTEGER NOT NULL, state_version INTEGER, state TEXT, template TEXT, released_seq INTEGER, enrolled_seq INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS _acf_context_record (session_id TEXT NOT NULL REFERENCES session_v2(id) ON DELETE CASCADE, id TEXT NOT NULL, owner TEXT NOT NULL, kind TEXT NOT NULL, targets TEXT NOT NULL, body TEXT NOT NULL, author_message_id TEXT REFERENCES session_message(id) ON DELETE CASCADE, author_seq INTEGER NOT NULL, created_seq INTEGER NOT NULL, commit_rev INTEGER NOT NULL, ordinal INTEGER NOT NULL, anchor_seq INTEGER, anchor_time INTEGER, supersedes TEXT NOT NULL, target_message_id TEXT REFERENCES session_message(id) ON DELETE CASCADE, retired_rev INTEGER, retired_reason TEXT, content_hash TEXT, meta TEXT, PRIMARY KEY(session_id, id))",
      "CREATE INDEX IF NOT EXISTS _acf_context_record_author_idx ON _acf_context_record(session_id, author_seq)",
      "CREATE INDEX IF NOT EXISTS _acf_context_record_target_idx ON _acf_context_record(session_id, target_message_id)",
      "CREATE INDEX IF NOT EXISTS _acf_context_record_author_message_idx ON _acf_context_record(author_message_id)",
      "CREATE INDEX IF NOT EXISTS _acf_context_record_target_message_idx ON _acf_context_record(target_message_id)",
      "CREATE TABLE IF NOT EXISTS _acf_context_commit (session_id TEXT NOT NULL REFERENCES session_v2(id) ON DELETE CASCADE, revision INTEGER NOT NULL, author_kind TEXT NOT NULL, author_message_id TEXT NOT NULL REFERENCES session_message(id) ON DELETE CASCADE, author_seq INTEGER NOT NULL, delta TEXT, delta_stale INTEGER NOT NULL, normalized TEXT NOT NULL, PRIMARY KEY(session_id, revision))",
      "CREATE TABLE IF NOT EXISTS _acf_context_reading (session_id TEXT NOT NULL REFERENCES session_v2(id) ON DELETE CASCADE, assistant_message_id TEXT NOT NULL, revision INTEGER NOT NULL, attempt INTEGER NOT NULL, PRIMARY KEY(session_id, assistant_message_id))",
      "CREATE TABLE IF NOT EXISTS _acf_context_label (session_id TEXT NOT NULL REFERENCES session_v2(id) ON DELETE CASCADE, message_id TEXT NOT NULL REFERENCES session_message(id) ON DELETE CASCADE, ordinal INTEGER NOT NULL, PRIMARY KEY(session_id, message_id))",
      "CREATE INDEX IF NOT EXISTS _acf_context_commit_author_idx ON _acf_context_commit(author_message_id)",
      "CREATE INDEX IF NOT EXISTS _acf_context_label_message_idx ON _acf_context_label(message_id)",
    ],
    (statement) => db.run(sql.raw(statement)),
    { discard: true },
  ).pipe(Effect.orDie)

export interface SessionState {
  readonly sessionID: Session.ID
  readonly owner?: string
  readonly schemaVersion: number
  readonly apiVersion: number
  readonly revision: number
  readonly state?: OwnerState
  readonly template: LabelTemplate | null
  readonly releasedSeq?: number
  readonly enrolledSeq: number
}
export interface StoredRecord extends RecordView {
  readonly owner: string
  readonly commitRev: number
  readonly commitOrdinal: number
  readonly anchorTime?: DateTime.Utc
  /** Only with bodies:true. Input for the frozen present/validate functions. */
  readonly entry?: RecordEntry
}

type EntryRow = Pick<
  typeof ContextRecordTable.$inferSelect,
  | "body"
  | "owner"
  | "author_message_id"
  | "author_seq"
  | "created_seq"
  | "supersedes"
  | "anchor_seq"
  | "anchor_time"
  | "retired_rev"
  | "retired_reason"
>
const entry = (row: EntryRow): RecordEntry => ({
  record: row.body.record,
  effective:
    row.body.record.kind === "omit" && row.body.keep ? { ...row.body.record, keep: row.body.keep } : row.body.record,
  owner: row.owner,
  authorMessageID: row.author_message_id ?? row.body.authorMessageID!,
  authorSeq: row.author_seq,
  createdSeq: row.created_seq,
  supersedes: row.supersedes,
  ...(row.anchor_seq === null ? {} : { anchorSeq: row.anchor_seq }),
  ...(row.anchor_time === null ? {} : { anchorTime: DateTime.makeUnsafe(row.anchor_time) }),
  ...(row.retired_rev === null ? {} : { retired: { reason: row.retired_reason!, rev: row.retired_rev } }),
})

/** Exactly one PK read; undefined means never enrolled, not merely an absent owner. */
export const session = Effect.fn("ContextStore.session")(function* (db: DB, sessionID: Session.ID) {
  const row = yield* db
    .select()
    .from(ContextSessionTable)
    .where(eq(ContextSessionTable.session_id, sessionID))
    .get()
    .pipe(Effect.orDie)
  if (!row) return
  return {
    sessionID,
    schemaVersion: row.schema_version,
    apiVersion: row.api_version,
    revision: row.revision,
    ...(row.owner === null ? {} : { owner: row.owner }),
    ...(row.state_version === null ? {} : { state: { version: row.state_version, blob: row.state } }),
    template: row.template,
    ...(row.released_seq === null ? {} : { releasedSeq: row.released_seq }),
    enrolledSeq: row.enrolled_seq,
  } satisfies SessionState
})

/** One session-prefix indexed read, no body column or body parsing unless requested. */
export const records = Effect.fn("ContextStore.records")(function* (
  db: DB,
  sessionID: Session.ID,
  options: { readonly bodies?: boolean; readonly unretired?: boolean } = {},
) {
  const columns = getTableColumns(ContextRecordTable)
  const { body, content_hash: _hash, ...metadata } = columns
  const rows = yield* db
    .select({ ...metadata, ...(options.bodies ? { body } : {}) })
    .from(ContextRecordTable)
    .where(
      and(
        eq(ContextRecordTable.session_id, sessionID),
        options.unretired ? isNull(ContextRecordTable.retired_rev) : undefined,
      ),
    )
    .all()
    .pipe(Effect.orDie)
  const masked = new Set(rows.filter((row) => row.retired_rev === null).flatMap((row) => row.supersedes))
  return rows
    .sort((a, b) => a.created_seq - b.created_seq || a.ordinal - b.ordinal)
    .map((row): StoredRecord => {
      const payload = row.body
      const record = payload?.record
      const anchorTime = row.anchor_time === null ? undefined : DateTime.makeUnsafe(row.anchor_time)
      const retired = row.retired_rev === null ? undefined : { reason: row.retired_reason!, rev: row.retired_rev }
      return {
        id: row.id,
        kind: row.kind,
        owner: row.owner,
        targets: row.targets,
        ...(row.author_message_id === null
          ? {}
          : { authorMessageID: row.author_message_id, authorSeq: row.author_seq }),
        createdSeq: row.created_seq,
        commitRev: row.commit_rev,
        commitOrdinal: row.ordinal,
        supersedes: row.supersedes,
        masked: masked.has(row.id),
        ...(row.anchor_seq === null ? {} : { anchorSeq: row.anchor_seq }),
        ...(anchorTime === undefined ? {} : { anchorTime }),
        ...(retired ? { retired } : {}),
        ...(row.meta === null ? {} : { meta: row.meta.value }),
        ...(record && payload
          ? {
              record,
              entry: entry({ ...row, body: payload }),
            }
          : {}),
      }
    })
})

/** Selected bodies after live metadata/boundary filtering; empty selection performs no query. */
export const entries = (
  db: DB,
  sessionID: Session.ID,
  ids: readonly string[],
): Effect.Effect<readonly RecordEntry[]> =>
  ids.length === 0
    ? Effect.succeed([])
    : db
        .select({
          body: ContextRecordTable.body,
          owner: ContextRecordTable.owner,
          author_message_id: ContextRecordTable.author_message_id,
          author_seq: ContextRecordTable.author_seq,
          created_seq: ContextRecordTable.created_seq,
          supersedes: ContextRecordTable.supersedes,
          anchor_seq: ContextRecordTable.anchor_seq,
          anchor_time: ContextRecordTable.anchor_time,
          retired_rev: ContextRecordTable.retired_rev,
          retired_reason: ContextRecordTable.retired_reason,
        })
        .from(ContextRecordTable)
        .where(and(eq(ContextRecordTable.session_id, sessionID), inArray(ContextRecordTable.id, ids)))
        .orderBy(asc(ContextRecordTable.created_seq), asc(ContextRecordTable.ordinal))
        .all()
        .pipe(
          Effect.orDie,
          Effect.map((rows) => rows.map(entry)),
        )

export const labels = (db: DB, sessionID: Session.ID): Effect.Effect<readonly LabelOrdinal[]> =>
  db
    .select({ messageID: ContextLabelTable.message_id, ordinal: ContextLabelTable.ordinal })
    .from(ContextLabelTable)
    .where(eq(ContextLabelTable.session_id, sessionID))
    .all()
    .pipe(Effect.orDie)

export const commits = (db: DB, sessionID: Session.ID): Effect.Effect<readonly CommitView[]> =>
  db
    .select()
    .from(ContextCommitTable)
    .where(eq(ContextCommitTable.session_id, sessionID))
    .orderBy(asc(ContextCommitTable.revision))
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) =>
        rows.map((row) => ({
          revision: row.revision,
          authorKind: row.author_kind,
          authorMessageID: row.author_message_id,
          authorSeq: row.author_seq,
          ...(row.delta === null ? {} : { delta: row.delta.value }),
          deltaStale: row.delta_stale,
          normalized: row.normalized,
        })),
      ),
    )

export interface Interface {
  readonly session: (sessionID: Session.ID) => Effect.Effect<SessionState | undefined>
  readonly records: (
    sessionID: Session.ID,
    options?: { readonly bodies?: boolean; readonly unretired?: boolean },
  ) => Effect.Effect<readonly StoredRecord[]>
  readonly entries: (sessionID: Session.ID, ids: readonly string[]) => Effect.Effect<readonly RecordEntry[]>
  readonly labels: (sessionID: Session.ID) => Effect.Effect<readonly LabelOrdinal[]>
  readonly commits: (sessionID: Session.ID) => Effect.Effect<readonly CommitView[]>
}
export class Service extends Context.Service<Service, Interface>()("@opencode/acf/ContextStore") {}
export const node = makeGlobalNode({
  service: Service,
  deps: [Database.node],
  layer: Layer.effect(
    Service,
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      yield* ensure(db)
      return {
        session: (id) => session(db, id),
        records: (id, options) => records(db, id, options),
        entries: (id, ids) => entries(db, id, ids),
        labels: (id) => labels(db, id),
        commits: (id) => commits(db, id),
      }
    }),
  ),
})
