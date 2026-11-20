export * as InterlinkPeerReceipts from "./receipts.js"

import { and, eq } from "drizzle-orm"
import { Effect } from "effect"
import { SessionLegacy } from "@opencode/schema/session-legacy"
import type { Database } from "../../../database/database.js"
import { SessionMessageTable } from "../../../session/sql.js"
import { InterlinkSql } from "../tables.js"
import type {
  CancelResult,
  ClosedTaskState,
  Decider,
  FinalDecision,
  InputFacts,
  InputKind,
  OriginalInputReceipt,
  ServiceID,
  TombstoneDecision,
} from "../network/contract.js"
import { InterlinkPeerItems } from "./items.js"
import { InterlinkPeerInputs } from "./inputs.js"
import { RELATIONSHIP_ENDED, WITHDRAWN_BY_USER } from "./scope.js"
import { InterlinkPeerTables } from "./tables.js"

// ACF: CP-ocp-113 (K 2.4, 3.4 step 8, 3.6 step 4; slice 3). B's receipts: a start's decision from its row's facts
// with the origin-qualified first-input witness (C21), the one conditional settlement every settler shares, a
// cancel's outcome from its target's facts, and the start's reservation write. Receive's flows (slice 4) and peer
// resume (slice 6) call these; nothing here decides from which code path ran.

type DB = Database.Interface["db"]
type ID = InterlinkSql.Row["id"]
const Receipts = InterlinkPeerTables.ReceiptTable

export type Receipt = typeof Receipts.$inferSelect

export const receiptOf = (db: DB, peerService: string, id: string) =>
  db
    .select()
    .from(Receipts)
    .where(and(eq(Receipts.peer_service, peerService), eq(Receipts.id, id as ID)))
    .get()
    .pipe(Effect.orDie)

/** The facts of a start's row a settler reads, as they stand before its own item writes anything (K 3.4 step 8). */
export type StartFacts = Pick<
  InterlinkSql.Row,
  | "id"
  | "kind"
  | "task"
  | "created_at"
  | "admitted"
  | "admitted_reason"
  | "enqueued_seq"
  | "read_seq"
  | "state"
  | "reason"
> & { readonly time_closed: number | null }

/**
 * A start's settlement, from facts alone (K 3.4 step 8's table; v0.11.5 and v0.11.7 for the witness):
 * - `pending`: the input is still pending, or the facts fit no row (logged by the caller);
 * - `refused`: the input is undeliverable, whatever its reason;
 * - `tombstone`: withdrawn before its session was created;
 * - `accepted`: created, with the first-input witness: `enqueued_seq` (qualified wherever it is set for a marked
 *   row), or a `read` whose transcript message under the ID carries the row's own origin with type `user`;
 * - `closed-before-input`: created, the input terminal with no witness, the task closed (any state but `returned`);
 * - `closed-input-unconfirmed`: created, `read` by the projector alone with nothing left under the ID, the task
 *   closed. Open, it waits for native's undo close (`pending`);
 * - `conflict`: `read` by the projector alone, with a present entry that is not the row's own. Never acceptance:
 *   the receipt stays `pending` and the worker repairs the row in the recipient's gate.
 */
export type StartDecision =
  | { readonly type: "pending" }
  | { readonly type: "refused"; readonly reason: string }
  | { readonly type: "tombstone" }
  | { readonly type: "accepted" }
  | { readonly type: "closed-before-input" }
  | { readonly type: "closed-input-unconfirmed" }
  | { readonly type: "conflict" }

/** What a settler reads under the start's ID in the transcript, by primary key, in its own transaction. */
export type Transcript = "own" | "other" | "none"

export const startDecision = (row: StartFacts, transcript: Transcript): StartDecision => {
  if (row.admitted === "pending") return { type: "pending" }
  if (row.admitted === "undeliverable") return { type: "refused", reason: row.admitted_reason ?? "undeliverable" }
  if (row.created_at === null) return row.admitted === "withdrawn" ? { type: "tombstone" } : { type: "pending" }
  if (row.enqueued_seq !== null) return { type: "accepted" }
  if (row.admitted === "read") {
    if (transcript === "own") return { type: "accepted" }
    if (transcript === "other") return { type: "conflict" }
    return row.state === "open" || row.state === null ? { type: "pending" } : { type: "closed-input-unconfirmed" }
  }
  if (row.admitted === "withdrawn" && row.state !== null && row.state !== "open" && row.state !== "returned")
    return { type: "closed-before-input" }
  return { type: "pending" }
}

/**
 * The transcript message under a start's ID, read by primary key inside the settler's transaction: no gate, no
 * inbox, no presence (C21). `own` only with the row's own origin and type `user`.
 */
export const transcriptOf = Effect.fnUntraced(function* (db: DB, row: StartFacts, peerService: string) {
  if (row.admitted !== "read" || row.enqueued_seq !== null) return "none" as Transcript
  const found = yield* db
    .select({ type: SessionMessageTable.type, data: SessionMessageTable.data })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.id, row.id))
    .get()
    .pipe(Effect.orDie)
  if (found === undefined) return "none" as Transcript
  const metadata = (SessionLegacy.message(found.type, found.data) as { readonly metadata?: unknown }).metadata
  return (found.type === "user" && InterlinkPeerInputs.owns(metadata, row, peerService) ? "own" : "other") as Transcript
})

/** The decider K names on its own receipts: this service's Interlink kernel. */
export const kernel = (serviceID: ServiceID): Decider => ({ serviceID, component: "interlink" })

/** What a settler writes: the decision, with `result` (accepted, the closed forms, a tombstone) or `reason`. */
export interface Settlement {
  readonly decision: "accepted" | "refused" | "tombstone" | "closed-before-input" | "closed-input-unconfirmed"
  readonly result?: Record<string, unknown>
  readonly reason?: Record<string, unknown>
}

/**
 * The one settlement every settler shares: a conditional update keyed by the receipt and `pending`, inside the
 * caller's transaction. Returns the receipt as it then stands, so a losing settler reads and reuses the winner's
 * decision and never applies the table twice (K 3.4 step 8, v0.10).
 */
export const settle = Effect.fnUntraced(function* (
  db: DB,
  receipt: Pick<Receipt, "peer_service" | "id">,
  settlement: Settlement,
  at: number,
) {
  yield* db
    .update(Receipts)
    .set({
      decision: settlement.decision,
      result: settlement.result ?? null,
      reason: settlement.reason ?? null,
      pending_input: null,
      time_decided: at,
    })
    .where(
      and(
        eq(Receipts.peer_service, receipt.peer_service),
        eq(Receipts.id, receipt.id),
        eq(Receipts.decision, "pending"),
      ),
    )
    .run()
    .pipe(Effect.orDie)
  return (yield* receiptOf(db, receipt.peer_service, receipt.id))!
})

/**
 * A start's settlement from its decision: what the receipt stores. `facts` supplies an accepted start's result
 * (K 3.2 step 10's fill, slice 4); the closed forms carry the session, its creation time and the task's state.
 */
export const startSettlement = (
  decision: Exclude<StartDecision, { type: "pending" | "conflict" }>,
  row: StartFacts & { readonly recipient_session: string },
  stamp: InterlinkPeerItems.Stamp,
  decider: Decider,
  at: number,
  facts?: InputFacts,
): Settlement | undefined => {
  const taskState = InterlinkPeerItems.taskState(row, stamp)
  if (decision.type === "accepted")
    return facts === undefined
      ? undefined
      : { decision: "accepted", result: { ...facts, kind: "start-input", taskState } }
  if (decision.type === "refused")
    return {
      decision: "refused",
      reason: {
        type: "refused",
        reason: `the first prompt of the new session failed: ${decision.reason}`,
        decidedBy: decider,
        revisit: "Start a new session.",
      },
    }
  if (decision.type === "tombstone")
    return {
      decision: "tombstone",
      result: {
        type: "tombstone",
        at: stamp(row.time_closed ?? at),
        cause: "cancelled-before-session-created",
        causedByItemID: null,
      } satisfies TombstoneDecision,
    }
  return {
    decision: decision.type,
    result: {
      sessionID: row.recipient_session,
      createdAt: InterlinkPeerItems.createdAt(row, stamp) ?? null,
      taskState: taskState as Exclude<ClosedTaskState, { state: "returned" }>,
    },
  }
}

/** A stored receipt as N's `OriginalInputReceipt`, for a cancel's `original`; undefined while `pending`. */
export const original = (receipt: Receipt): OriginalInputReceipt | undefined => {
  const kind = receipt.kind as InputKind
  if (receipt.decision === "pending") return undefined
  const decision = finalOf(receipt)
  if (decision === undefined) return undefined
  return { itemID: receipt.id, kind, digest: receipt.digest, decision } as OriginalInputReceipt
}

/** A stored receipt's final decision, from its decision and stored body. */
export const finalOf = (receipt: Receipt): FinalDecision | undefined => {
  if (receipt.decision === "pending") return undefined
  if (receipt.decision === "accepted") return { type: "accepted", result: receipt.result } as FinalDecision
  if (receipt.decision === "refused") return receipt.reason as FinalDecision
  if (receipt.decision === "tombstone") return receipt.result as FinalDecision
  return { type: receipt.decision, result: receipt.result } as FinalDecision
}

/** A cancel's target's facts at B, read after the shared cancel entry (K 3.6 step 4). */
export type TargetFacts = Pick<
  InterlinkSql.Row,
  "kind" | "created" | "created_at" | "state" | "reason" | "admitted" | "owed"
> & { readonly time_closed: number | null }

/**
 * A cancel's outcome from its target's facts, never from which cancel's write won (K 3.6 step 4, in its order:
 * R1-M4; F3 M8). `undefined` while the target is still open: the receipt stays `pending`, and a retry re-runs the
 * shared entry.
 */
export const cancelOutcome = (
  target: TargetFacts,
  receipt: Receipt | undefined,
  stamp: InterlinkPeerItems.Stamp,
): CancelResult | undefined => {
  if (target.kind === "message")
    return target.admitted === "pending" ? undefined : ({ kind: "already-delivered" } satisfies CancelResult)
  if (target.state === null || target.state === "open") return undefined
  const at = stamp(target.time_closed ?? 0)
  const asked =
    target.state === "cancelled" && target.reason !== RELATIONSHIP_ENDED && target.reason !== WITHDRAWN_BY_USER
  if (asked && target.admitted === "pending")
    return { kind: "cancelled", at, input: { kind: "first-input-may-still-be-delivered" } }
  if (asked && target.created && target.created_at === null) return { kind: "closed-before-session-created", at }
  if (asked) {
    const cancelOwed = target.owed?.type === "cancel"
    if (target.admitted === "withdrawn") return { kind: "cancelled", at, input: { kind: "withdrawn-before-read" } }
    if (target.admitted === "read" && !cancelOwed) return { kind: "cancelled", at, input: { kind: "notice-stored" } }
    if (target.admitted === "read")
      return { kind: "cancelled", at, input: { kind: "notice-still-owed", inputState: "read" } }
    if (target.admitted === "admitted" && cancelOwed)
      return { kind: "cancelled", at, input: { kind: "withdrawal-still-owed", inputState: "admitted" } }
    if (target.admitted === "undeliverable")
      return { kind: "cancelled", at, input: { kind: "not-delivered", inputState: "undeliverable" } }
  }
  return {
    kind: "already-closed",
    state: InterlinkPeerItems.taskState(target, stamp) as ClosedTaskState,
    original: receipt === undefined ? null : (original(receipt) ?? null),
  }
}

/**
 * The start's reservation write (K 3.4 step 6): its task row through K's declaration, as today's first-task path
 * writes it (`send.ts:480-503`) with the sender columns NULL and `peer_*` set, and its receipt `pending`, both of
 * the current epoch. Inside the caller's decision transaction, which holds the fence and the binding (slice 4).
 */
export const reserveStart = Effect.fnUntraced(function* (
  db: DB,
  input: {
    readonly id: ID
    readonly sessionID: InterlinkSql.Row["recipient_session"]
    readonly payload: InterlinkSql.Payload
    readonly peer: {
      readonly service: string
      readonly host: string | null
      readonly context: string
      readonly session: string | null
      readonly sentAt: number | null
      readonly epoch: number
    }
    readonly digest: string
    readonly at: number
  },
) {
  yield* db
    .insert(InterlinkPeerTables.PeerInterlinkTable)
    .values({
      id: input.id,
      schema_version: InterlinkSql.SCHEMA_VERSION,
      kind: "task",
      recipient_session: input.sessionID,
      created: true,
      payload: input.payload,
      admitted: "pending",
      state: "open",
      followups: 0,
      time_created: input.at,
      peer_service: input.peer.service,
      peer_host: input.peer.host,
      peer_context: input.peer.context,
      peer_session: input.peer.session,
      peer_sent_at: input.peer.sentAt,
      peer_epoch: input.peer.epoch,
    })
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(Receipts)
    .values({
      peer_service: input.peer.service,
      id: input.id,
      context: input.peer.context,
      kind: "start",
      digest: input.digest,
      decision: "pending",
      row_id: input.id,
      epoch: input.peer.epoch,
      time_created: input.at,
    })
    .run()
    .pipe(Effect.orDie)
})
