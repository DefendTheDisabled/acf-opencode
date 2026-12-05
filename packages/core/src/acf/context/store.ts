export * as ContextStore from "./store.js"

import { and, asc, eq, getTableColumns, inArray, isNull, sql } from "drizzle-orm"
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors"
import { Cause, Context, DateTime, Effect, Layer, Schema } from "effect"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type {
  CommitView,
  LabelOrdinal,
  LabelTemplate,
  OwnerState,
  RecordView,
} from "@opencode/plugin/effect/acf-context"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Database } from "../../database/database.js"
import { ContextCommitTable, ContextLabelTable, ContextRecordTable, ContextSessionTable, type Omission } from "./tables.js"
import { decodable, type RecordEntry } from "./validate.js"

type DB = Database.Interface["db"]
export const CONTEXT_SCHEMA_VERSION = 1
const unreadable = new WeakMap<DB, Set<Session.ID>>()
export class ContextRecordIncompatible extends Schema.TaggedError<ContextRecordIncompatible>()(
  "ContextRecordIncompatible",
  {
    sessionID: Schema.String,
    recordID: Schema.String,
  },
) {}
export const incompatible = (db: DB, sessionID: Session.ID) => unreadable.get(db)?.has(sessionID) ?? false
export const retry = (db: DB, sessionID: Session.ID) => void unreadable.get(db)?.delete(sessionID)
const mark = (db: DB, sessionID: Session.ID) => {
  const sessions = unreadable.get(db) ?? new Set<Session.ID>()
  unreadable.set(db, sessions)
  sessions.add(sessionID)
}
const refuse = (db: DB, sessionID: Session.ID, recordID: string): never => {
  mark(db, sessionID)
  throw new ContextRecordIncompatible({ sessionID, recordID })
}
/** The driver's JSON decoder can fail before entry validation. Storage failures are not incompatibility. */
const decoding = (db: DB, sessionID: Session.ID) =>
  Effect.catchCause((cause: Cause.Cause<never>) => {
    const error = Cause.squash(cause)
    const failure =
      error instanceof EffectDrizzleQueryError && Cause.isCause(error.cause) ? Cause.squash(error.cause) : error
    if (failure instanceof SyntaxError) mark(db, sessionID)
    return Effect.failCause(cause)
  })
const kinds = new Set(["omit", "carrier", "replace", "dropItem", "hideCarrier"])

// CP-ocp-097: private, lazily ensured tables, outside upstream's migration chain.
export const ensure = (db: DB) =>
  db
    .transaction(
      () =>
        Effect.gen(function* () {
          yield* Effect.forEach(
            [
              "CREATE TABLE IF NOT EXISTS _acf_context_session (session_id TEXT NOT NULL PRIMARY KEY REFERENCES session_v2(id) ON DELETE CASCADE, owner TEXT, owner_source TEXT, handover_id TEXT REFERENCES session_message(id) ON DELETE SET NULL, schema_version INTEGER NOT NULL, api_version INTEGER NOT NULL, revision INTEGER NOT NULL, state_version INTEGER, state TEXT, template TEXT, released_seq INTEGER, enrolled_seq INTEGER NOT NULL, tenure_seq INTEGER, fork_parent TEXT, fork_through INTEGER)",
              "CREATE TABLE IF NOT EXISTS _acf_context_record (session_id TEXT NOT NULL REFERENCES session_v2(id) ON DELETE CASCADE, id TEXT NOT NULL, owner TEXT NOT NULL, kind TEXT NOT NULL, targets TEXT NOT NULL, body TEXT NOT NULL, omission TEXT, author_message_id TEXT REFERENCES session_message(id) ON DELETE CASCADE, author_seq INTEGER NOT NULL, created_seq INTEGER NOT NULL, commit_rev INTEGER NOT NULL, ordinal INTEGER NOT NULL, anchor_seq INTEGER, anchor_time INTEGER, unit TEXT, supersedes TEXT NOT NULL, target_message_id TEXT REFERENCES session_message(id) ON DELETE CASCADE, retired_rev INTEGER, retired_reason TEXT, content_hash TEXT, meta TEXT, PRIMARY KEY(session_id, id))",
              "CREATE INDEX IF NOT EXISTS _acf_context_record_author_idx ON _acf_context_record(session_id, author_seq)",
              "CREATE INDEX IF NOT EXISTS _acf_context_record_target_idx ON _acf_context_record(session_id, target_message_id)",
              "CREATE INDEX IF NOT EXISTS _acf_context_record_author_message_idx ON _acf_context_record(author_message_id)",
              "CREATE INDEX IF NOT EXISTS _acf_context_record_target_message_idx ON _acf_context_record(target_message_id)",
              "CREATE TABLE IF NOT EXISTS _acf_context_commit (session_id TEXT NOT NULL REFERENCES session_v2(id) ON DELETE CASCADE, revision INTEGER NOT NULL, author_kind TEXT NOT NULL, author_message_id TEXT NOT NULL REFERENCES session_message(id) ON DELETE CASCADE, author_seq INTEGER NOT NULL, delta TEXT, delta_stale INTEGER NOT NULL, normalized TEXT NOT NULL, PRIMARY KEY(session_id, revision))",
              "CREATE TABLE IF NOT EXISTS _acf_context_reading (session_id TEXT NOT NULL REFERENCES session_v2(id) ON DELETE CASCADE, assistant_message_id TEXT NOT NULL, revision INTEGER NOT NULL, attempt INTEGER NOT NULL, PRIMARY KEY(session_id, assistant_message_id))",
              "CREATE TABLE IF NOT EXISTS _acf_context_label (session_id TEXT NOT NULL REFERENCES session_v2(id) ON DELETE CASCADE, message_id TEXT NOT NULL REFERENCES session_message(id) ON DELETE CASCADE, ordinal INTEGER NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(session_id, message_id))",
              "CREATE INDEX IF NOT EXISTS _acf_context_commit_author_idx ON _acf_context_commit(author_message_id)",
              "CREATE INDEX IF NOT EXISTS _acf_context_label_message_idx ON _acf_context_label(message_id)",
            ],
            (statement) => db.run(sql.raw(statement)),
            { discard: true },
          )
          // Part 2 extends the landed 1239 table in place; old provenance is unknown, never an uninstall signal.
          const session = yield* db.all<{ name: string }>(sql`PRAGMA table_info(_acf_context_session)`)
          if (!session.some((column) => column.name === "owner_source"))
            yield* db.run(sql`ALTER TABLE _acf_context_session ADD COLUMN owner_source TEXT`)
          if (!session.some((column) => column.name === "handover_id"))
            yield* db.run(
              sql`ALTER TABLE _acf_context_session ADD COLUMN handover_id TEXT REFERENCES session_message(id) ON DELETE SET NULL`,
            )
          if (!session.some((column) => column.name === "tenure_seq"))
            yield* db.run(sql`ALTER TABLE _acf_context_session ADD COLUMN tenure_seq INTEGER`)
          // ff09's landed table has no seq. Derive only that new column, once, without changing the frozen map.
          const columns = yield* db.all<{ name: string }>(sql`PRAGMA table_info(_acf_context_label)`)
          if (!columns.some((column) => column.name === "seq")) {
            yield* db.run(sql`ALTER TABLE _acf_context_label ADD COLUMN seq INTEGER NOT NULL DEFAULT 0`)
            yield* db.run(sql`UPDATE _acf_context_label SET seq =
      (SELECT m.seq FROM session_message AS m WHERE m.id = _acf_context_label.message_id)`)
          }
          yield* db.run(
            sql`CREATE INDEX IF NOT EXISTS _acf_context_label_seq_idx ON _acf_context_label(session_id, seq)`,
          )
          yield* db.run(
            sql`CREATE INDEX IF NOT EXISTS _acf_context_label_ordinal_idx ON _acf_context_label(session_id, ordinal)`,
          )
        }),
      { behavior: "immediate" },
    )
    .pipe(Effect.orDie)

export interface SessionState {
  readonly sessionID: Session.ID
  readonly owner?: string
  readonly ownerSource?: string
  readonly handoverID?: SessionMessage.ID
  readonly schemaVersion: number
  readonly apiVersion: number
  readonly revision: number
  readonly state?: OwnerState
  readonly template: LabelTemplate | null
  readonly enrolledSeq: number
  readonly tenureStart?: number
  readonly fork?: { readonly parent: Session.ID; readonly through: number }
}
export interface StoredRecord extends RecordView {
  readonly owner: string
  readonly commitRev: number
  readonly commitOrdinal: number
  readonly anchorTime?: DateTime.Utc
  /** Present for omit records; feed directly to intervals.omitted without loading a body or resolving row IDs. */
  readonly omission?: Omission
  /** Only with bodies:true. Input for the frozen present/validate functions. */
  readonly entry?: RecordEntry
}
/** Unretired load inputs, including masked records. No covered-ID list, opaque meta or product bodies. */
export type SelectionRecord = Omit<StoredRecord, "targets" | "meta" | "record" | "entry"> & {
  /** Single-row target of any kind (carrier anchor, or a one-row omit too); inspect kind for body selection. */
  readonly target?: SessionMessage.ID
}

type MetadataRow = Omit<typeof ContextRecordTable.$inferSelect, "targets" | "meta" | "body" | "content_hash">
const describe = (row: MetadataRow, masked: ReadonlySet<string>): Omit<SelectionRecord, "target"> => ({
  id: row.id,
  kind: row.kind,
  owner: row.owner,
  ...(row.omission === null ? {} : { omission: row.omission }),
  ...(row.author_message_id === null ? {} : { authorMessageID: row.author_message_id, authorSeq: row.author_seq }),
  createdSeq: row.created_seq,
  commitRev: row.commit_rev,
  commitOrdinal: row.ordinal,
  supersedes: row.supersedes,
  masked: masked.has(row.id),
  ...(row.anchor_seq === null ? {} : { anchorSeq: row.anchor_seq }),
  ...(row.unit === null ? {} : { unit: row.unit }),
  ...(row.anchor_time === null ? {} : { anchorTime: DateTime.makeUnsafe(row.anchor_time) }),
  ...(row.retired_rev === null ? {} : { retired: { reason: row.retired_reason!, rev: row.retired_rev } }),
})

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
  | "unit"
  | "retired_rev"
  | "retired_reason"
>
const entry = (row: EntryRow, db: DB, sessionID: Session.ID): RecordEntry => {
  if (!row.body || !decodable(row.body.record)) refuse(db, sessionID, row.body?.record?.id ?? "unknown")
  return {
    record: row.body.record,
    effective:
      row.body.record.kind === "omit" && row.body.keep ? { ...row.body.record, keep: row.body.keep } : row.body.record,
    owner: row.owner,
    authorMessageID: row.author_message_id ?? row.body.authorMessageID!,
    authorSeq: row.author_seq,
    createdSeq: row.created_seq,
    supersedes: row.supersedes,
    ...(row.anchor_seq === null ? {} : { anchorSeq: row.anchor_seq }),
    ...(row.unit === null ? {} : { unit: row.unit }),
    ...(row.anchor_time === null ? {} : { anchorTime: DateTime.makeUnsafe(row.anchor_time) }),
    ...(row.retired_rev === null ? {} : { retired: { reason: row.retired_reason!, rev: row.retired_rev } }),
  }
}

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
    ...(row.owner_source === null ? {} : { ownerSource: row.owner_source }),
    ...(row.handover_id === null ? {} : { handoverID: row.handover_id }),
    ...(row.state_version === null ? {} : { state: { version: row.state_version, blob: row.state } }),
    template: row.template,
    enrolledSeq: row.enrolled_seq,
    ...(row.tenure_seq === null ? {} : { tenureStart: row.tenure_seq }),
    ...(row.fork_parent === null || row.fork_through === null
      ? {}
      : { fork: { parent: row.fork_parent, through: row.fork_through } }),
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
    .pipe(Effect.orDie, decoding(db, sessionID))
  const masked = new Set(rows.filter((row) => row.retired_rev === null).flatMap((row) => row.supersedes))
  return rows
    .sort((a, b) => a.created_seq - b.created_seq || a.ordinal - b.ordinal)
    .map((row): StoredRecord => {
      const payload = row.body
      const record = payload?.record
      if (!kinds.has(row.kind)) refuse(db, sessionID, row.id)
      const decoded = options.bodies ? entry({ ...row, body: payload! }, db, sessionID) : undefined
      return {
        ...describe(row, masked),
        targets: row.targets,
        ...(row.meta === null ? {} : { meta: row.meta.value }),
        ...(record && payload
          ? {
              record,
              entry: decoded,
            }
          : {}),
      }
    })
})

/** One indexed load read. Omitted populations can be large; do not parse their full covered-ID arrays per request. */
export const selections = Effect.fn("ContextStore.selections")(function* (db: DB, sessionID: Session.ID) {
  const {
    body: _body,
    content_hash: _hash,
    targets: _targets,
    meta: _meta,
    ...columns
  } = getTableColumns(ContextRecordTable)
  const rows = yield* db
    .select(columns)
    .from(ContextRecordTable)
    .where(and(eq(ContextRecordTable.session_id, sessionID), isNull(ContextRecordTable.retired_rev)))
    .all()
    .pipe(Effect.orDie, decoding(db, sessionID))
  const masked = new Set(rows.flatMap((row) => row.supersedes))
  return rows
    .sort((a, b) => a.created_seq - b.created_seq || a.ordinal - b.ordinal)
    .map((row): SelectionRecord => {
      if (!kinds.has(row.kind)) refuse(db, sessionID, row.id)
      return {
        ...describe(row, masked),
        ...(row.target_message_id === null ? {} : { target: row.target_message_id }),
      }
    })
})

/** Selected bodies after load filtering; undefined reads all entries for commit validation, [] performs no query. */
export const entries = (
  db: DB,
  sessionID: Session.ID,
  ids?: readonly string[],
): Effect.Effect<readonly RecordEntry[]> =>
  ids?.length === 0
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
          unit: ContextRecordTable.unit,
          retired_rev: ContextRecordTable.retired_rev,
          retired_reason: ContextRecordTable.retired_reason,
        })
        .from(ContextRecordTable)
        .where(
          and(
            eq(ContextRecordTable.session_id, sessionID),
            ids === undefined ? undefined : inArray(ContextRecordTable.id, ids),
          ),
        )
        .orderBy(asc(ContextRecordTable.created_seq), asc(ContextRecordTable.ordinal))
        .all()
        .pipe(
          Effect.orDie,
          decoding(db, sessionID),
          Effect.map((rows) => rows.map((row) => entry(row, db, sessionID))),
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
  readonly incompatible?: (sessionID: Session.ID) => boolean
  readonly session: (sessionID: Session.ID) => Effect.Effect<SessionState | undefined>
  readonly selections: (sessionID: Session.ID) => Effect.Effect<readonly SelectionRecord[]>
  readonly records: (
    sessionID: Session.ID,
    options?: { readonly bodies?: boolean; readonly unretired?: boolean },
  ) => Effect.Effect<readonly StoredRecord[]>
  readonly entries: (sessionID: Session.ID, ids?: readonly string[]) => Effect.Effect<readonly RecordEntry[]>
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
        incompatible: (id) => incompatible(db, id),
        session: (id) => session(db, id),
        selections: (id) => selections(db, id),
        records: (id, options) => records(db, id, options),
        entries: (id, ids) => entries(db, id, ids),
        labels: (id) => labels(db, id),
        commits: (id) => commits(db, id),
      }
    }),
  ),
})
