// ACF: CP-ocp-113 (K 2.8.1, CP-ocp-113 2.1 and Step 0). K's private tables, outside upstream's migration chain. Not
// named sql.ts: drizzle-kit's schema globs (packages/core/drizzle.config.ts) would add them to that chain
// (test/acf/private-tables.test.ts).
export * as InterlinkPeerTables from "./tables.js"

import { sql } from "drizzle-orm"
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"
import { Effect } from "effect"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Database } from "../../../database/database.js"
import type { InterlinkSql } from "../tables.js"

type DB = Database.Interface["db"]

/**
 * K's own declaration of native's `_acf_interlink`: today's columns, with native's types, plus the six `peer_*`. Only
 * K's code uses it, from `stored` on; native code keeps its own declaration, so its full-row reads never name a column
 * a home has not migrated. Hand-written single-table statements only: never a schema generator, `SELECT *`, or a
 * join of the two declarations. K-T-PARITY holds the two equal but for the six `peer_*`.
 */
export const PeerInterlinkTable = sqliteTable("_acf_interlink", {
  id: text().$type<SessionMessage.ID>().primaryKey(),
  schema_version: integer().notNull(),
  kind: text().$type<InterlinkSql.RowKind>().notNull(),
  notice: text().$type<InterlinkSql.Notice>(),
  task: text().$type<SessionMessage.ID>(),
  sender_session: text().$type<Session.ID>(),
  sender_message: text().$type<SessionMessage.ID>(),
  sender_call: text(),
  sender_identity: text({ mode: "json" }).$type<AcfAgentIdentity.Info>(),
  recipient_session: text().$type<Session.ID>().notNull(),
  created: integer({ mode: "boolean" }).notNull(),
  created_at: integer(),
  payload: text({ mode: "json" }).$type<InterlinkSql.Payload>(),
  admitted: text().$type<InterlinkSql.Admitted>().notNull(),
  admitted_reason: text(),
  enqueued_seq: integer(),
  read_seq: integer(),
  state: text().$type<InterlinkSql.TaskState>(),
  reason: text(),
  owed: text({ mode: "json" }).$type<InterlinkSql.Owed>(),
  return_id: text().$type<SessionMessage.ID>(),
  followups: integer().notNull(),
  ends: integer(),
  models: text({ mode: "json" }).$type<readonly string[]>(),
  time_created: integer().notNull(),
  time_admitted: integer(),
  time_read: integer(),
  time_closed: integer(),
  /** The remote party's ServiceID. */
  peer_service: text(),
  /** The remote party's HostID; descriptive only, never used to route or authorize. */
  peer_host: text(),
  /** The relationship's tagged context (`host:<HostID>`), fixed by the item that began it. */
  peer_context: text(),
  /** The remote party's session ID. */
  peer_session: text(),
  /** The remote party's `sent at`, on its own clock. */
  peer_sent_at: integer(),
  /** The scope lifetime the relationship began in. */
  peer_epoch: integer(),
})
export type PeerRow = typeof PeerInterlinkTable.$inferSelect

/** The six columns K adds to native's table, with their SQLite types, in the order the base step adds them. */
export const peerColumns = [
  ["peer_service", "TEXT"],
  ["peer_host", "TEXT"],
  ["peer_context", "TEXT"],
  ["peer_session", "TEXT"],
  ["peer_sent_at", "INTEGER"],
  ["peer_epoch", "INTEGER"],
] as const

/**
 * An outbox row whose relationship is open: the open-outbox partial index's own predicate. The worker's idle scan
 * carries it verbatim, so SQLite reads that index's open rows, never the outbox's history (slice 8).
 */
export const OPEN_OUT = "task_state = 'open'"

/** The outbox: one row per item this service originates for a peer (K 2.3). */
export const OutboxTable = sqliteTable(
  "_acf_interlink_out",
  {
    id: text().$type<SessionMessage.ID>().primaryKey(),
    schema_version: integer().notNull(),
    kind: text().$type<"task" | "message" | "start" | "cancel" | "return" | "notice">().notNull(),
    /** The cited task or message. */
    task: text().$type<SessionMessage.ID>(),
    /** For a return or notice: `return`, `close`, `failed:<seq>`; for the deletion cancel, `cancel:owner-gone`. */
    notice_key: text(),
    context: text().notNull(),
    epoch: integer().notNull(),
    peer_service: text().notNull(),
    peer_host: text(),
    peer_session: text(),
    local_session: text().$type<Session.ID>().notNull(),
    local_message: text().$type<SessionMessage.ID>(),
    local_call: text(),
    attestation: text({ mode: "json" }).$type<AcfAgentIdentity.Info>(),
    payload: text({ mode: "json" }).$type<Record<string, unknown>>(),
    digest: text(),
    resources: text({ mode: "json" }).$type<readonly string[]>(),
    delivery_mode: text().$type<"steer" | "queue">(),
    delivery: text().notNull(),
    attempts: integer().notNull(),
    first_sent_at: integer(),
    last_attempt_at: integer(),
    next_attempt_at: integer(),
    expires_at: integer().notNull(),
    /** The claimed attempt's number, or NULL; with its claim time. */
    in_flight: integer(),
    in_flight_at: integer(),
    in_flight_binding: text({ mode: "json" }).$type<Record<string, unknown>>(),
    withdraw: text(),
    grace_attempt: integer(),
    last_observation: text({ mode: "json" }).$type<Record<string, unknown>>(),
    decided_at: integer(),
    refusal: text({ mode: "json" }).$type<Record<string, unknown>>(),
    ended: text({ mode: "json" }).$type<Record<string, unknown>>(),
    result: text({ mode: "json" }).$type<Record<string, unknown>>(),
    /** The native notice row that tells the local party the final outcome. */
    told: text().$type<SessionMessage.ID>(),
    admission: text(),
    task_state: text().$type<InterlinkSql.TaskState>(),
    task_reason: text(),
    /** A's own cause for a close it made itself (K 5.3's local causes); NULL when the state is B's. */
    task_local: text(),
    cancel: text({ mode: "json" }).$type<Record<string, unknown>>(),
    return_id: text().$type<SessionMessage.ID>(),
    followups: integer(),
    ends: integer(),
    models: text({ mode: "json" }).$type<readonly string[]>(),
    time_closed: integer(),
    closed_seen_at: integer(),
    reconciled_at: integer(),
    time_created: integer().notNull(),
  },
  (table) => [
    index("_acf_interlink_out_local_state_idx").on(table.local_session, table.task_state),
    index("_acf_interlink_out_schedule_idx").on(table.delivery, table.next_attempt_at),
    index("_acf_interlink_out_peer_delivery_idx").on(table.peer_service, table.delivery),
    index("_acf_interlink_out_reconcile_idx").on(table.peer_service, table.context, table.task_state),
    uniqueIndex("_acf_interlink_out_notice_idx").on(table.task, table.notice_key),
    index("_acf_interlink_out_task_idx").on(table.task),
    uniqueIndex("_acf_interlink_out_call_idx").on(table.local_session, table.local_message, table.local_call),
    index("_acf_interlink_out_in_flight_idx")
      .on(table.id)
      .where(sql`in_flight IS NOT NULL`),
    index("_acf_interlink_out_open_idx").on(table.peer_service, table.context).where(sql.raw(OPEN_OUT)),
  ],
)

/** Receipts: one row per item a peer sent here (K 2.4). Never pruned (L13). */
export const ReceiptTable = sqliteTable(
  "_acf_interlink_in",
  {
    peer_service: text().notNull(),
    id: text().$type<SessionMessage.ID>().notNull(),
    context: text().notNull(),
    kind: text().notNull(),
    digest: text(),
    decision: text()
      .$type<"accepted" | "refused" | "tombstone" | "closed-before-input" | "closed-input-unconfirmed" | "pending">()
      .notNull(),
    result: text({ mode: "json" }).$type<Record<string, unknown>>(),
    /** The first exposure of the stored result fixes it (K 2.8.6). */
    result_sealed_at: integer(),
    row_id: text().$type<SessionMessage.ID>(),
    target: text().$type<SessionMessage.ID>(),
    epoch: integer(),
    pending_input: text({ mode: "json" }).$type<Record<string, unknown>>(),
    reason: text({ mode: "json" }).$type<Record<string, unknown>>(),
    time_created: integer().notNull(),
    time_decided: integer(),
  },
  (table) => [primaryKey({ columns: [table.peer_service, table.id] })],
)

/** The relationship fence: one row per peer per context (K 2.4a). */
export const ScopeTable = sqliteTable(
  "_acf_interlink_scope",
  {
    peer_service: text().notNull(),
    context: text().notNull(),
    admission: text(),
    own_admission: text(),
    /** This home's ServiceID when the scope began: a copy, which N gives a new one, ends what it inherited (K 3.8). */
    own_service: text(),
    epoch: integer().notNull(),
    state: text().$type<"valid" | "held" | "ended">().notNull(),
    since: integer(),
    reason: text({ mode: "json" }).$type<Record<string, unknown>>(),
    swept: integer({ mode: "boolean" }),
    end_cause: text().$type<"peer" | "copy" | "other">(),
    last_contact: integer(),
    reconcile_due: integer(),
  },
  (table) => [primaryKey({ columns: [table.peer_service, table.context] })],
)

/** The closed-peer-row partial index the backstop and the sweep read; created by the base step (K 2.2). */
export const PEER_INDEX =
  "CREATE INDEX IF NOT EXISTS _acf_interlink_peer_idx ON _acf_interlink(peer_service, peer_context) WHERE peer_service IS NOT NULL"

/** The peer tables and their indexes, each idempotent (K 2.8.1 step 4). */
export const peerTableStatements = [
  "CREATE TABLE IF NOT EXISTS _acf_interlink_out (id TEXT NOT NULL PRIMARY KEY, schema_version INTEGER NOT NULL, kind TEXT NOT NULL, task TEXT, notice_key TEXT, context TEXT NOT NULL, epoch INTEGER NOT NULL, peer_service TEXT NOT NULL, peer_host TEXT, peer_session TEXT, local_session TEXT NOT NULL, local_message TEXT, local_call TEXT, attestation TEXT, payload TEXT, digest TEXT, resources TEXT, delivery_mode TEXT, delivery TEXT NOT NULL, attempts INTEGER NOT NULL, first_sent_at INTEGER, last_attempt_at INTEGER, next_attempt_at INTEGER, expires_at INTEGER NOT NULL, in_flight INTEGER, in_flight_at INTEGER, in_flight_binding TEXT, withdraw TEXT, grace_attempt INTEGER, last_observation TEXT, decided_at INTEGER, refusal TEXT, ended TEXT, result TEXT, told TEXT, admission TEXT, task_state TEXT, task_reason TEXT, task_local TEXT, cancel TEXT, return_id TEXT, followups INTEGER, ends INTEGER, models TEXT, time_closed INTEGER, closed_seen_at INTEGER, reconciled_at INTEGER, time_created INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS _acf_interlink_out_local_state_idx ON _acf_interlink_out(local_session, task_state)",
  "CREATE INDEX IF NOT EXISTS _acf_interlink_out_schedule_idx ON _acf_interlink_out(delivery, next_attempt_at)",
  "CREATE INDEX IF NOT EXISTS _acf_interlink_out_peer_delivery_idx ON _acf_interlink_out(peer_service, delivery)",
  "CREATE INDEX IF NOT EXISTS _acf_interlink_out_reconcile_idx ON _acf_interlink_out(peer_service, context, task_state)",
  "CREATE UNIQUE INDEX IF NOT EXISTS _acf_interlink_out_notice_idx ON _acf_interlink_out(task, notice_key)",
  "CREATE INDEX IF NOT EXISTS _acf_interlink_out_task_idx ON _acf_interlink_out(task)",
  "CREATE UNIQUE INDEX IF NOT EXISTS _acf_interlink_out_call_idx ON _acf_interlink_out(local_session, local_message, local_call)",
  "CREATE INDEX IF NOT EXISTS _acf_interlink_out_in_flight_idx ON _acf_interlink_out(id) WHERE in_flight IS NOT NULL",
  // ACF: CP-ocp-113 (slice 8): every K boot runs these, so a home whose outbox an earlier build created gains the
  // open-outbox index at its next boot, in this transaction.
  `CREATE INDEX IF NOT EXISTS _acf_interlink_out_open_idx ON _acf_interlink_out(peer_service, context) WHERE ${OPEN_OUT}`,
  "CREATE TABLE IF NOT EXISTS _acf_interlink_in (peer_service TEXT NOT NULL, id TEXT NOT NULL, context TEXT NOT NULL, kind TEXT NOT NULL, digest TEXT, decision TEXT NOT NULL, result TEXT, result_sealed_at INTEGER, row_id TEXT, target TEXT, epoch INTEGER, pending_input TEXT, reason TEXT, time_created INTEGER NOT NULL, time_decided INTEGER, PRIMARY KEY (peer_service, id))",
  "CREATE TABLE IF NOT EXISTS _acf_interlink_scope (peer_service TEXT NOT NULL, context TEXT NOT NULL, admission TEXT, own_admission TEXT, own_service TEXT, epoch INTEGER NOT NULL, state TEXT NOT NULL, since INTEGER, reason TEXT, swept INTEGER, end_cause TEXT, last_contact INTEGER, reconcile_due INTEGER, PRIMARY KEY (peer_service, context))",
]

/** A `peer_*` column that exists with another type, or a table that cannot be read: the base step fails (K 2.8.1). */
export class Malformed extends Error {}

/**
 * The base step (K 2.8.1 step 3), for a table that exists: `PRAGMA table_info`, an `ADD COLUMN` for each missing
 * `peer_*` column, and the closed-peer-row partial index, in one immediate, repeatable transaction. A rerun adds only
 * what is missing. The caller runs native `ensure` first when the table is absent.
 */
export const baseStep = (db: DB) =>
  db
    .transaction(
      () =>
        Effect.gen(function* () {
          const present = new Map(
            (yield* db.all<{ name: string; type: string }>(sql.raw("PRAGMA table_info(_acf_interlink)"))).map(
              (column) => [column.name, column.type.toUpperCase()],
            ),
          )
          if (present.size === 0) return yield* Effect.die(new Malformed("_acf_interlink is absent"))
          for (const [name, type] of peerColumns) {
            const found = present.get(name)
            if (found === type) continue
            if (found !== undefined) return yield* Effect.die(new Malformed(`${name} is ${found}, not ${type}`))
            yield* db.run(sql.raw(`ALTER TABLE _acf_interlink ADD COLUMN ${name} ${type}`))
          }
          yield* db.run(sql.raw(PEER_INDEX))
        }),
      { behavior: "immediate" },
    )
    .pipe(Effect.orDie)

/** The peer tables, in a second transaction, each idempotent (K 2.8.1 step 4). */
export const peerTables = (db: DB) =>
  db
    .transaction(
      () => Effect.forEach(peerTableStatements, (statement) => db.run(sql.raw(statement)), { discard: true }),
      { behavior: "immediate" },
    )
    .pipe(Effect.orDie)
