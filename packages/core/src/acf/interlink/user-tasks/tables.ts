// A private, lazily created table outside upstream's migration chain. Not named sql.ts: drizzle-kit's schema glob
// (packages/core/drizzle.config.ts) would add it to that chain (test/acf/private-tables.test.ts).
export * as UserTaskSql from "./tables.js"

import { sql } from "drizzle-orm"
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"
import { Effect } from "effect"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import type { Form } from "@opencode/schema/form"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Database } from "../../../database/database.js"

// CP-ocp-121 C1: one row per User Task, an Interlink task whose recipient is the user. Created at the first User Task
// and never at construction. No foreign key: reads join the live session and message, so a deletion or an undo needs
// no write here.

type DB = Database.Interface["db"]

export const SCHEMA_VERSION = 1

/** `answered`: closed by the user's reply in its session; `closed`: closed by the agent's cancel. */
export type State = "open" | "answered" | "closed"

export const UserTaskTable = sqliteTable(
  "_acf_user_task",
  {
    id: text().$type<SessionMessage.ID>().primaryKey(),
    schema_version: integer().notNull(),
    sender_session: text().$type<Session.ID>().notNull(),
    /** The assistant message that holds the call: the message the task points at. */
    sender_message: text().$type<SessionMessage.ID>().notNull(),
    sender_call: text().notNull(),
    sender_identity: text({ mode: "json" }).$type<AcfAgentIdentity.Info>(),
    subject: text().notNull(),
    state: text().$type<State>().notNull(),
    /** v0.8's follow time. CP-ocp-123 4.6: no longer read or written, and left in place (schema_version 1). */
    followed_at: integer(),
    /**
     * What answered it: the inbox ID of the user's reply (CP-ocp-121 v0.8), or the `frm_` ID of the form a waiting call
     * was answered on (CP-ocp-123 4.0). The column is unchanged; only its type here is widened to both.
     */
    answered_by: text().$type<SessionMessage.ID | Form.ID>(),
    time_created: integer().notNull(),
    time_closed: integer(),
  },
  (table) => [
    uniqueIndex("_acf_user_task_sender_call_idx").on(table.sender_session, table.sender_message, table.sender_call),
    index("_acf_user_task_sender_state_idx").on(table.sender_session, table.state),
    index("_acf_user_task_open_idx").on(table.time_created).where(sql.raw("state = 'open'")),
    index("_acf_user_task_answered_idx").on(table.answered_by).where(sql.raw("answered_by IS NOT NULL")),
    // CP-ocp-125 4.2, 4.3: ended tasks, newest closed first, for History and User Activity's form answers.
    index("_acf_user_task_closed_idx").on(table.time_closed, table.id).where(sql.raw("time_closed IS NOT NULL")),
  ],
)
export type Row = typeof UserTaskTable.$inferSelect

/** The table and its indexes, as `ensure` runs them; tests that seed a database file use the same statements. */
export const statements: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS _acf_user_task (id TEXT NOT NULL PRIMARY KEY, schema_version INTEGER NOT NULL, sender_session TEXT NOT NULL, sender_message TEXT NOT NULL, sender_call TEXT NOT NULL, sender_identity TEXT, subject TEXT NOT NULL, state TEXT NOT NULL, followed_at INTEGER, answered_by TEXT, time_created INTEGER NOT NULL, time_closed INTEGER)",
  "CREATE UNIQUE INDEX IF NOT EXISTS _acf_user_task_sender_call_idx ON _acf_user_task(sender_session, sender_message, sender_call)",
  "CREATE INDEX IF NOT EXISTS _acf_user_task_sender_state_idx ON _acf_user_task(sender_session, state)",
  "CREATE INDEX IF NOT EXISTS _acf_user_task_open_idx ON _acf_user_task(time_created) WHERE state = 'open'",
  "CREATE INDEX IF NOT EXISTS _acf_user_task_answered_idx ON _acf_user_task(answered_by) WHERE answered_by IS NOT NULL",
  // CP-ocp-125: added to an existing table by the first User Task send that commits after the update (`ensure`).
  "CREATE INDEX IF NOT EXISTS _acf_user_task_closed_idx ON _acf_user_task(time_closed, id) WHERE time_closed IS NOT NULL",
]

/**
 * Creates the table and its indexes; idempotent. Run inside the first User Task's own transaction (C2), so a rolled-back
 * first insert rolls the DDL back too. No transaction of its own: SQLite does not nest them.
 */
export const ensure = (db: DB) =>
  Effect.forEach(statements, (statement) => db.run(sql.raw(statement)), { discard: true }).pipe(Effect.orDie)

/** Whether the table exists, without creating it. One catalog read. */
export const exists = (db: DB) =>
  db.all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_acf_user_task'`).pipe(
    Effect.orDie,
    Effect.map((rows) => rows.length > 0),
  )
