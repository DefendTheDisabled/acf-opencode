import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { ContextRecord, LabelTemplate, Normalized, Target } from "@opencode/plugin/effect/acf-context"
import { SessionMessageTable, SessionTable } from "../../session/sql.js"

export interface RecordBody {
  readonly record: ContextRecord
  /** Normalized keeps only; never duplicate a carrier's or replacement's text. */
  readonly keep?: readonly SessionMessage.ID[]
  /** Informational only. Withholding records have no author foreign key. */
  readonly authorMessageID?: SessionMessage.ID
}
export interface TargetHash {
  readonly target: Target
  readonly hash: string
}
export type Retirement = "owner" | "closure" | "released" | "content-changed"
const session = () =>
  text()
    .$type<Session.ID>()
    .notNull()
    .references(() => SessionTable.id, { onDelete: "cascade" })

export const ContextSessionTable = sqliteTable("_acf_context_session", {
  session_id: session().primaryKey(),
  owner: text(),
  schema_version: integer().notNull(),
  api_version: integer().notNull(),
  revision: integer().notNull(),
  state_version: integer(),
  state: text({ mode: "json" }).$type<unknown>(),
  template: text({ mode: "json" }).$type<LabelTemplate>(),
  released_seq: integer(),
  enrolled_seq: integer().notNull(),
})
export const ContextRecordTable = sqliteTable(
  "_acf_context_record",
  {
    session_id: session(),
    id: text().notNull(),
    owner: text().notNull(),
    kind: text().$type<ContextRecord["kind"]>().notNull(),
    targets: text({ mode: "json" }).$type<readonly SessionMessage.ID[]>().notNull(),
    body: text({ mode: "json" }).$type<RecordBody>().notNull(),
    author_message_id: text()
      .$type<SessionMessage.ID>()
      .references(() => SessionMessageTable.id, { onDelete: "cascade" }),
    author_seq: integer().notNull(),
    created_seq: integer().notNull(),
    commit_rev: integer().notNull(),
    ordinal: integer().notNull(),
    anchor_seq: integer(),
    anchor_time: integer(),
    supersedes: text({ mode: "json" }).$type<readonly string[]>().notNull(),
    target_message_id: text()
      .$type<SessionMessage.ID>()
      .references(() => SessionMessageTable.id, { onDelete: "cascade" }),
    retired_rev: integer(),
    retired_reason: text().$type<Retirement>(),
    content_hash: text({ mode: "json" }).$type<readonly TargetHash[]>(),
    meta: text({ mode: "json" }).$type<{ readonly value: unknown }>(),
  },
  (table) => [
    primaryKey({ columns: [table.session_id, table.id] }),
    index("_acf_context_record_author_idx").on(table.session_id, table.author_seq),
    index("_acf_context_record_target_idx").on(table.session_id, table.target_message_id),
    index("_acf_context_record_author_message_idx").on(table.author_message_id),
    index("_acf_context_record_target_message_idx").on(table.target_message_id),
  ],
)
export const ContextCommitTable = sqliteTable(
  "_acf_context_commit",
  {
    session_id: session(),
    revision: integer().notNull(),
    author_kind: text().$type<"tool-call" | "preparation" | "operator" | "import">().notNull(),
    author_message_id: text()
      .$type<SessionMessage.ID>()
      .notNull()
      .references(() => SessionMessageTable.id, { onDelete: "cascade" }),
    author_seq: integer().notNull(),
    delta: text({ mode: "json" }).$type<{ readonly value: unknown }>(),
    delta_stale: integer({ mode: "boolean" }).notNull(),
    normalized: text({ mode: "json" }).$type<readonly Normalized[]>().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.session_id, table.revision] }),
    index("_acf_context_commit_author_idx").on(table.author_message_id),
  ],
)
export const ContextReadingTable = sqliteTable(
  "_acf_context_reading",
  {
    session_id: session(),
    // Written before Step.Started creates the assistant row: deliberately no message FK.
    assistant_message_id: text().$type<SessionMessage.ID>().notNull(),
    revision: integer().notNull(),
    attempt: integer().notNull(),
  },
  (table) => [primaryKey({ columns: [table.session_id, table.assistant_message_id] })],
)
export const ContextLabelTable = sqliteTable(
  "_acf_context_label",
  {
    session_id: session(),
    message_id: text()
      .$type<SessionMessage.ID>()
      .notNull()
      .references(() => SessionMessageTable.id, { onDelete: "cascade" }),
    ordinal: integer().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.session_id, table.message_id] }),
    index("_acf_context_label_message_idx").on(table.message_id),
  ],
)
