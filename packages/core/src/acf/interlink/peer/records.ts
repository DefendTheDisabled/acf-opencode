export * as InterlinkPeerRecords from "./records.js"

import { and, eq, type SQL } from "drizzle-orm"
import type { SQLiteUpdateSetSource } from "drizzle-orm/sqlite-core"
import { Effect } from "effect"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import type { Database } from "../../../database/database.js"
import { InterlinkSql } from "../tables.js"
import type { FrozenItem } from "../network/contract.js"
import { InterlinkPeerTables } from "./tables.js"

// ACF: CP-ocp-113 (K 2.2-2.4a). One writer for each record K keeps: a receipt, an inbound peer row, an outbox row, a
// scope on first contact, and a single outbox row's update. Each flow decides what to write and in which transaction;
// these write it the one way, so a column is set in one place.

type DB = Database.Interface["db"]
type ID = InterlinkSql.Row["id"]
type Decision = (typeof InterlinkPeerTables.ReceiptTable.$inferSelect)["decision"]

const Rows = InterlinkPeerTables.PeerInterlinkTable
const Receipts = InterlinkPeerTables.ReceiptTable
const Out = InterlinkPeerTables.OutboxTable
const Scopes = InterlinkPeerTables.ScopeTable

/** A receipt's key and the item it records (K 2.4). */
export interface ReceiptKey {
  readonly service: string
  readonly id: string
  readonly context: string
  readonly kind: string
  readonly digest: string | null
}

/**
 * One receipt (K 2.4), inside its caller's transaction. A final decision is decided at `at`; `pending` is not.
 * `ifNew` keeps a receipt already there, for a concurrent copy that lost the key.
 */
export const putReceipt = (
  db: DB,
  key: ReceiptKey,
  input: {
    readonly decision: Decision
    readonly result?: unknown
    readonly reason?: unknown
    readonly rowID?: ID
    readonly target?: ID
    readonly pendingInput?: Record<string, unknown>
    readonly epoch: number
    readonly at: number
  },
  ifNew = false,
) => {
  const insert = db.insert(Receipts).values({
    peer_service: key.service,
    id: key.id as ID,
    context: key.context,
    kind: key.kind,
    digest: key.digest,
    decision: input.decision,
    ...(input.result === undefined ? {} : { result: input.result as Record<string, unknown> }),
    ...(input.reason === undefined ? {} : { reason: input.reason as Record<string, unknown> }),
    ...(input.rowID === undefined ? {} : { row_id: input.rowID }),
    ...(input.target === undefined ? {} : { target: input.target }),
    ...(input.pendingInput === undefined ? {} : { pending_input: input.pendingInput }),
    epoch: input.epoch,
    time_created: input.at,
    ...(input.decision === "pending" ? {} : { time_decided: input.at }),
  })
  return (ifNew ? insert.onConflictDoNothing().run() : insert.run()).pipe(Effect.orDie, Effect.asVoid)
}

/** Where an inbound row came from (K 2.2): the sender's service, host, context and session, its clock, the lifetime. */
export interface From {
  readonly service: string
  readonly host: string | null
  readonly context: string
  readonly session: string | null
  readonly sentAt: number | null
  readonly epoch: number
}

/**
 * One inbound peer row (K 2.2), through K's declaration: native's columns with the sender NULL, admission `pending`,
 * a task `open`, and `peer_*` set.
 */
export const putRow = (
  db: DB,
  input: {
    readonly id: ID
    readonly kind: InterlinkSql.Row["kind"]
    readonly recipient: InterlinkSql.Row["recipient_session"]
    readonly payload: InterlinkSql.Payload
    readonly from: From
    readonly at: number
    readonly task?: ID
    readonly notice?: InterlinkSql.Notice
    readonly created?: boolean
  },
) =>
  db
    .insert(Rows)
    .values({
      id: input.id,
      schema_version: InterlinkSql.SCHEMA_VERSION,
      kind: input.kind,
      task: input.task ?? null,
      ...(input.notice === undefined ? {} : { notice: input.notice }),
      sender_session: null,
      recipient_session: input.recipient,
      created: input.created ?? false,
      payload: input.payload,
      admitted: "pending",
      state: input.kind === "task" ? "open" : null,
      followups: 0,
      time_created: input.at,
      peer_service: input.from.service,
      peer_host: input.from.host,
      peer_context: input.from.context,
      peer_session: input.from.session,
      peer_sent_at: input.from.sentAt,
      peer_epoch: input.from.epoch,
    })
    .run()
    .pipe(Effect.orDie, Effect.asVoid)

/**
 * One outbox row's values (K 2.3): a frozen item from a local session to a peer, owed (or `ended`, never sent), with
 * no attempt yet. The caller inserts them, with its own conflict rule and anything it adds.
 */
export const outValues = (input: {
  readonly frozen: FrozenItem
  readonly task: ID | null
  readonly key?: string
  readonly context: string
  readonly epoch: number
  readonly peer: { readonly service: string; readonly host: string | null; readonly session: string | null }
  readonly local: (typeof Out.$inferInsert)["local_session"]
  readonly call?: { readonly message: ID; readonly call: string }
  readonly attestation?: AcfAgentIdentity.Info | null
  readonly resources?: readonly string[]
  readonly delivery?: "owed" | "ended"
  readonly expires: number
  readonly at: number
}): typeof Out.$inferInsert => ({
  id: input.frozen.item.id as ID,
  schema_version: InterlinkSql.SCHEMA_VERSION,
  kind: input.frozen.item.kind as (typeof Out.$inferInsert)["kind"],
  task: input.task,
  ...(input.key === undefined ? {} : { notice_key: input.key }),
  context: input.context,
  epoch: input.epoch,
  peer_service: input.peer.service,
  peer_host: input.peer.host,
  peer_session: input.peer.session,
  local_session: input.local,
  ...(input.call === undefined ? {} : { local_message: input.call.message, local_call: input.call.call }),
  ...(input.attestation === undefined ? {} : { attestation: input.attestation }),
  payload: input.frozen.item as unknown as Record<string, unknown>,
  digest: input.frozen.digest,
  resources: input.resources ?? [],
  delivery: input.delivery ?? "owed",
  attempts: 0,
  expires_at: input.expires,
  time_created: input.at,
})

/** One outbox row's update, with the caller's further condition where it has one (no claim in flight, say). */
export const setOut = (db: DB, id: string, values: SQLiteUpdateSetSource<typeof Out>, guard?: SQL) =>
  db
    .update(Out)
    .set(values)
    .where(guard === undefined ? eq(Out.id, id as ID) : and(eq(Out.id, id as ID), guard))
    .run()
    .pipe(Effect.orDie, Effect.asVoid)

/**
 * The scope on first contact (K 2.4a): `valid`, epoch 1, with the pair N's snapshot holds and this home's ServiceID
 * (the copy rule's evidence, K 3.8).
 */
export const firstScope = (
  db: DB,
  service: string,
  context: string,
  pair: { readonly admission: string; readonly ownAdmission: string },
  ownService: string | undefined,
  at: number,
) =>
  db
    .insert(Scopes)
    .values({
      peer_service: service,
      context,
      admission: pair.admission,
      own_admission: pair.ownAdmission,
      own_service: ownService ?? null,
      epoch: 1,
      state: "valid",
      since: at,
      swept: false,
    })
    .run()
    .pipe(Effect.orDie, Effect.asVoid)
