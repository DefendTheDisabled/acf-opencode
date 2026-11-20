// Private, lazily created tables outside upstream's migration chain. Not named sql.ts: drizzle-kit's schema glob
// (packages/core/drizzle.config.ts) would add them to that chain (test/acf/private-tables.test.ts).
export * as InterlinkSql from "./tables.js"

import { sql } from "drizzle-orm"
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"
import { Effect } from "effect"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import type { Location } from "@opencode/schema/location"
import type { Model } from "@opencode/schema/model"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Database } from "../../database/database.js"

// CP-ocp-103 §2.3: one ACF-private table outside upstream's migration chain, created at the first write in the managed
// venue and never at construction. No foreign key to sessions: a deletion must close tasks and tell the other party.

type DB = Database.Interface["db"]

/**
 * The rows boot may have work for (§2.14): an input not yet read, an open task (read or not), or a close that still
 * owes an effect. A partial index over exactly this predicate keeps the idle boot to one indexed query.
 */
export const LIVE = "(admitted IN ('pending', 'admitted') OR (kind = 'task' AND state = 'open') OR owed IS NOT NULL)"

export const SCHEMA_VERSION = 1

export type RowKind = "task" | "return" | "message" | "cancel" | "notice"
// ACF: CP-ocp-113 (C15): `delivery`, a local notice of a remote item's final outcome; its `task` is a correlation key.
export type Notice = "stopped" | "stopped-tasks" | "cancelled" | "unanswerable" | "closed" | "failed" | "delivery"
/** Input state. `read` means promoted into the transcript, not consumed by a provider request. */
export type Admitted = "pending" | "admitted" | "read" | "withdrawn" | "undeliverable"
export type TaskState = "open" | "returned" | "cancelled" | "stopped" | "closed"

/**
 * An effect a winning close still owes (§2.4a). Recorded in the transaction that decided the close and cleared in the
 * transaction that finishes it; every finisher works from this fact, never from how far another actor has got.
 */
export type Owed =
  /** A cancel's recipient side: withdraw its unread input, or, if the recipient read it, tell it with this text. */
  | { readonly type: "cancel"; readonly text: string }
  /**
   * A withdrawal by the user (another client): tell the caller, and record the task's measurements up to `seq`, the
   * withdrawal event's position, so a finisher that runs later measures the same window as one that runs at once.
   */
  | { readonly type: "withdrawal"; readonly seq: number }
  /**
   * ACF: CP-ocp-113 (K 2.8.3). A peer row's close report is owed to its remote party. Only a marker: the duty is derived
   * from durable facts, and an outbox row discharges it. It never overwrites `cancel` or `withdrawal`.
   */
  | { readonly type: "report" }

/** `Owed` for a withdrawal, as the native withdrawal's projector writes it in that withdrawal's own transaction. */
export const withdrawal = (seq: number) => JSON.stringify({ type: "withdrawal", seq } satisfies Owed)

/** The exact admission input, kept while it may still be admitted or re-admitted. */
export interface Payload {
  /** `synthetic` for every input except a new session's first task, which is a `user` prompt. */
  readonly type: "synthetic" | "user"
  readonly text: string
  readonly description?: string
  readonly metadata: Record<string, unknown>
  readonly delivery: "steer" | "queue"
  /** Whether admission wakes an idle recipient. Passive stored notices never do. */
  readonly wake: boolean
  /** A new session's first task: what boot needs to create the session if a crash came before it (§2.14). */
  readonly create?: {
    readonly location: Location.Ref
    readonly agent: string
    readonly model?: Model.Ref
  }
}

export const InterlinkTable = sqliteTable(
  "_acf_interlink",
  {
    id: text().$type<SessionMessage.ID>().primaryKey(),
    schema_version: integer().notNull(),
    kind: text().$type<RowKind>().notNull(),
    notice: text().$type<Notice>(),
    task: text().$type<SessionMessage.ID>(),
    sender_session: text().$type<Session.ID>(),
    sender_message: text().$type<SessionMessage.ID>(),
    sender_call: text(),
    sender_identity: text({ mode: "json" }).$type<AcfAgentIdentity.Info>(),
    recipient_session: text().$type<Session.ID>().notNull(),
    /** Set when this task starts the recipient session. */
    created: integer({ mode: "boolean" }).notNull(),
    /** Written by the `session.created` projector, in creation's own transaction. */
    created_at: integer(),
    payload: text({ mode: "json" }).$type<Payload>(),
    admitted: text().$type<Admitted>().notNull(),
    admitted_reason: text(),
    enqueued_seq: integer(),
    read_seq: integer(),
    state: text().$type<TaskState>(),
    reason: text(),
    owed: text({ mode: "json" }).$type<Owed>(),
    return_id: text().$type<SessionMessage.ID>(),
    followups: integer().notNull(),
    ends: integer(),
    models: text({ mode: "json" }).$type<readonly string[]>(),
    time_created: integer().notNull(),
    time_admitted: integer(),
    time_read: integer(),
    time_closed: integer(),
  },
  (table) => [
    index("_acf_interlink_recipient_state_idx").on(table.recipient_session, table.state),
    index("_acf_interlink_sender_state_idx").on(table.sender_session, table.state),
    index("_acf_interlink_recipient_admitted_idx").on(table.recipient_session, table.admitted),
    index("_acf_interlink_task_idx").on(table.task),
    uniqueIndex("_acf_interlink_sender_call_idx").on(table.sender_session, table.sender_message, table.sender_call),
    index("_acf_interlink_live_idx").on(table.id).where(sql.raw(LIVE)),
  ],
)
export type Row = typeof InterlinkTable.$inferSelect

const statements = [
  "CREATE TABLE IF NOT EXISTS _acf_interlink (id TEXT NOT NULL PRIMARY KEY, schema_version INTEGER NOT NULL, kind TEXT NOT NULL, notice TEXT, task TEXT, sender_session TEXT, sender_message TEXT, sender_call TEXT, sender_identity TEXT, recipient_session TEXT NOT NULL, created INTEGER NOT NULL, created_at INTEGER, payload TEXT, admitted TEXT NOT NULL, admitted_reason TEXT, enqueued_seq INTEGER, read_seq INTEGER, state TEXT, reason TEXT, owed TEXT, return_id TEXT, followups INTEGER NOT NULL, ends INTEGER, models TEXT, time_created INTEGER NOT NULL, time_admitted INTEGER, time_read INTEGER, time_closed INTEGER)",
  "CREATE INDEX IF NOT EXISTS _acf_interlink_recipient_state_idx ON _acf_interlink(recipient_session, state)",
  "CREATE INDEX IF NOT EXISTS _acf_interlink_sender_state_idx ON _acf_interlink(sender_session, state)",
  "CREATE INDEX IF NOT EXISTS _acf_interlink_recipient_admitted_idx ON _acf_interlink(recipient_session, admitted)",
  "CREATE INDEX IF NOT EXISTS _acf_interlink_task_idx ON _acf_interlink(task)",
  "CREATE UNIQUE INDEX IF NOT EXISTS _acf_interlink_sender_call_idx ON _acf_interlink(sender_session, sender_message, sender_call)",
  `CREATE INDEX IF NOT EXISTS _acf_interlink_live_idx ON _acf_interlink(id) WHERE ${LIVE}`,
]

/** Creates the table and its indexes; idempotent. Called only from the managed venue's first write. */
export const ensure = (db: DB) =>
  db
    .transaction(() => Effect.forEach(statements, (statement) => db.run(sql.raw(statement)), { discard: true }), {
      behavior: "immediate",
    })
    .pipe(Effect.orDie)

/** Whether the table exists, without creating it. One catalog read. */
export const exists = (db: DB) =>
  db.all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_acf_interlink'`).pipe(
    Effect.orDie,
    Effect.map((rows) => rows.length > 0),
  )
