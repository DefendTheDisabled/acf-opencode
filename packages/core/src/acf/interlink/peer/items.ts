export * as InterlinkPeerItems from "./items.js"

import { and, eq } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../../../database/database.js"
import { InterlinkSql } from "../tables.js"
import { InterlinkNetworkCodec } from "../network/codec.js"
import type {
  ClosedCause,
  FrozenItem,
  InputFacts,
  InputKind,
  InputResult,
  Item,
  MessageUndeliverableCause,
  OriginDecision,
  PeerParty,
  SessionAttestation,
  SessionID,
  Timestamp,
  TaskState,
} from "../network/contract.js"
import { RELATIONSHIP_ENDED, WITHDRAWN_BY_USER } from "./scope.js"

// ACF: CP-ocp-113 (K 2.3, 3.2, 5.2; CP-ocp-113 3.2; slices 2, 4). The kernel's side of N's item bodies: building
// each session item from K's facts, the values K computes from native rows (typed causes, `createdAt`,
// `inputUnread`, the origin decision), K's content rules, and the frozen item. N owns framing, scalar encodings, the
// canonical form and the digest: freezing and its check are N-01's codec (`freezeItem`, `verifyFrozen`), never
// re-implemented here; the time encoding arrives as a function (`Stamp`) until N-02 exports its own.

type DB = Database.Interface["db"]

/**
 * N's scalar encoding of a time, from epoch milliseconds.
 * TODO(CP-ocp-113, N-02): N-02 adds a pure, checked `Stamp`; until then the caller sets it (`Port.stamp`).
 */
export type Stamp = (ms: number) => Timestamp

/**
 * The item port's stamp in production (slice 6): RFC 3339 UTC with milliseconds, the form N's codec writes.
 * TODO(CP-ocp-113, N-02): replace with N's checked stamp from `InterlinkNetworkCodec` when N-02 lands.
 */
export const stamp: Stamp = (ms) => new Date(ms).toISOString()

/**
 * What an item K writes needs beyond its row: N's time encoding (`stamp`) and two of K's own reads, the holder
 * session's first-hand attestation (K 6.1) and a session's facts for a stored result (K 3.2 step 10). Until it is set,
 * K's writers leave each duty in place (it is derived from durable facts, K 2.8.3): nothing is fabricated or lost.
 */
export interface Port {
  readonly stamp: Stamp
  readonly attest: (sessionID: SessionID) => Effect.Effect<SessionAttestation>
  readonly describe: (sessionID: SessionID) => Effect.Effect<InputFacts>
}

/** The frozen item's canonical size bound, checked before any native effect or outbox write (CP-ocp-113 3.2). */
export const ITEM_LIMIT = InterlinkNetworkCodec.MAX_ITEM_BYTES

// ---- Building items (K 2.3: frozen at creation; no `reset` kind, `pairReset` is an envelope field) -----------------

export interface Envelope {
  readonly id: string
  readonly context: Item["context"]
  readonly from: PeerParty
  readonly to: PeerParty
  readonly sentAt: Timestamp
  readonly expiresAt: Timestamp
}

type SessionBody = Extract<Item, { kind: "task" | "start" | "message" | "return" | "notice" | "cancel" }>
export type Body = {
  [K in SessionBody["kind"]]: Pick<Extract<SessionBody, { kind: K }>, "kind" | "payload">
}[SessionBody["kind"]]

/** New reach carries the resources the sender's rule authorized; citations and settlements carry none (M5). */
export const newReach = (body: Body) =>
  body.kind === "task" || body.kind === "start" || (body.kind === "message" && body.payload.type === "plain")

/** One session item: the envelope, the first-hand attestation frozen at entry, the body and the reset field. */
export const build = (
  envelope: Envelope,
  attestation: SessionAttestation,
  body: Body,
  options: { readonly resources?: readonly string[]; readonly pairReset?: Timestamp } = {},
): Item =>
  ({
    format: 1,
    ...envelope,
    resources: newReach(body) ? [...(options.resources ?? [])] : [],
    attestation,
    ...(options.pairReset === undefined ? {} : { pairReset: options.pairReset }),
    ...body,
  }) as Item

export type Frozen = { readonly type: "frozen"; readonly frozen: FrozenItem }
export type TooLarge = { readonly type: "too-large"; readonly limit: number }

const sizeError = (error: unknown) => error instanceof InterlinkNetworkCodec.CodecError && error.code === "size"

/**
 * Freezes an item through N's codec: its digest, then the bound on the canonical **full** frozen item (N-01's
 * `freezeItem`), never on the Item's bytes alone. Over the bound nothing is frozen; any other codec error is a defect
 * in what K built.
 */
export const freeze = (item: Item): Frozen | TooLarge => {
  try {
    return { type: "frozen", frozen: InterlinkNetworkCodec.freezeItem(item) }
  } catch (error) {
    if (sizeError(error)) return { type: "too-large", limit: ITEM_LIMIT }
    throw error
  }
}

/**
 * Checks a received frozen item through N's codec (`verifyFrozen`): its digest, and the full canonical frozen item
 * within the bound. Called after replay and reservation precedence and before any new effect or outbox write; it
 * decides nothing about content, permission, party or receipt state, which stay K's.
 */
export const verify = (frozen: FrozenItem): "ok" | "too-large" | "malformed" => {
  try {
    InterlinkNetworkCodec.verifyFrozen(frozen)
    return "ok"
  } catch (error) {
    if (sizeError(error)) return "too-large"
    if (error instanceof InterlinkNetworkCodec.CodecError) return "malformed"
    throw error
  }
}

// ---- What K computes from native rows (CP-ocp-113 3.2) ---------------------------------------------------------

const closedCauses: Record<string, ClosedCause> = {
  "no return tool": "no-return-tool",
  undo: "undo",
  deleted: "deleted",
  undeliverable: "undeliverable",
  [RELATIONSHIP_ENDED]: "relationship-ended",
}

/**
 * A native task row's state as N's typed `TaskState`. Causes come from native constants only: a stored reason
 * is never caller text (V5-H4). A caller's cancel and a Stop store no reason, so theirs stays absent.
 */
export const taskState = (
  row: {
    readonly state: InterlinkSql.TaskState | null
    readonly reason: string | null
    readonly time_closed: number | null
  },
  stamp: Stamp,
): TaskState => {
  const reason = row.reason === null ? {} : { reason: row.reason }
  if (row.state === null || row.state === "open") return { state: "open" }
  const closedAt = stamp(row.time_closed ?? 0)
  if (row.state === "returned") return { state: "returned", closedAt, ...reason }
  if (row.state === "stopped") return { state: "stopped", closedAt, ...reason }
  if (row.state === "cancelled")
    return {
      state: "cancelled",
      closedAt,
      ...reason,
      cause:
        row.reason === null
          ? "caller-cancel"
          : row.reason === WITHDRAWN_BY_USER
            ? "user-withdrawal"
            : row.reason === RELATIONSHIP_ENDED
              ? "relationship-ended"
              : "other",
    }
  return { state: "closed", closedAt, cause: closedCauses[row.reason ?? ""] ?? "other", reason: row.reason ?? "" }
}

const messageCauses: Record<string, MessageUndeliverableCause> = {
  deleted: "recipient-deleted",
  "no stored input": "input-missing",
  "conflicting input": "input-conflict",
}

/** An undeliverable message's typed cause from native's `admitted_reason`; any other reason is `other`, kept. */
export const undeliverableCause = (reason: string | null): { cause: MessageUndeliverableCause; reason?: string } => {
  const cause = messageCauses[reason ?? ""]
  if (cause !== undefined) return { cause }
  return reason === null ? { cause: "other" } : { cause: "other", reason }
}

/**
 * A start's creation time for N's bodies: `undefined` while the session is not created; native writes `0` when
 * Session.Created carries no time (`projectors.ts:94`), reported as `null` and still counted as created.
 */
export const createdAt = (row: { readonly created_at: number | null }, stamp: Stamp): Timestamp | null | undefined =>
  row.created_at === null ? undefined : row.created_at === 0 ? null : stamp(row.created_at)

/** Whether a session holds Interlink input admitted and not yet read; user and shell input are not counted. */
export const inputUnread = (db: DB, sessionID: SessionID) =>
  db
    .select({ id: InterlinkSql.InterlinkTable.id })
    .from(InterlinkSql.InterlinkTable)
    .where(
      and(
        eq(InterlinkSql.InterlinkTable.recipient_session, sessionID as InterlinkSql.Row["recipient_session"]),
        eq(InterlinkSql.InterlinkTable.admitted, "admitted"),
      ),
    )
    .limit(1)
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((found) => found !== undefined),
    )

const resultKinds: Record<InputKind, InputResult["kind"]> = {
  task: "task-input",
  start: "start-input",
  message: "message-input",
}

/**
 * T's origin decision (K 5.2) from B's receipt for T: only an `accepted` input receipt whose stored result is of
 * its kind. Anything else is no proof, and the caller's item is refused at the tool.
 */
export const originDecision = (receipt: {
  readonly id: string
  readonly kind: string
  readonly digest: string | null
  readonly decision: string
  readonly result: unknown
}): OriginDecision | undefined => {
  if (receipt.decision !== "accepted" || receipt.digest === null) return undefined
  if (receipt.kind !== "task" && receipt.kind !== "start" && receipt.kind !== "message") return undefined
  const result = receipt.result as InputResult | null
  if (result === null || typeof result !== "object" || result.kind !== resultKinds[receipt.kind]) return undefined
  return { itemID: receipt.id, kind: receipt.kind, digest: receipt.digest, decision: { type: "accepted", result } }
}

// ---- K's content rules (N 16.2.3: K validates content, resources, native evidence and decisions) ---------------

/** An origin decision that proves acceptance of `target`, of one of `kinds`. */
const proves = (origin: OriginDecision, target: string, kinds: readonly InputKind[]) =>
  origin.itemID === target &&
  kinds.includes(origin.kind) &&
  origin.decision.type === "accepted" &&
  origin.decision.result.kind === resultKinds[origin.kind]

/** A return's source: the task was open, stopped or closed for lack of a return tool, as native allows. */
const returnable = (state: TaskState) =>
  state.state === "open" || state.state === "stopped" || (state.state === "closed" && state.cause === "no-return-tool")

/**
 * K's content rules over a structurally decoded item; the first broken rule, or `undefined`. Structure, scalar
 * encodings and framing bounds are N's codec's.
 */
export const check = (item: Item): string | undefined => {
  if (item.kind === "warning") return item.resources.length === 0 ? undefined : "a warning carries no resources"
  if (!newReach(item) && item.resources.length > 0) return "a citation or settlement carries no resources"
  if (item.kind === "return") {
    if (!proves(item.payload.originDecision, item.payload.taskID, ["task", "start"]))
      return "a return's origin decision must be its task's accepted receipt"
    if (!returnable(item.payload.sourceState)) return "a return's source state must be returnable"
  }
  if (item.kind === "message" && item.payload.type === "holder-citation") {
    if (!proves(item.payload.originDecision, item.payload.taskID, ["task", "start"]))
      return "a holder's citation must carry its task's accepted receipt"
  }
  if (item.kind === "notice") {
    const payload = item.payload
    const kinds: readonly InputKind[] =
      payload.type === "task-closed"
        ? ["task", "start"]
        : payload.type === "message-undeliverable"
          ? ["message"]
          : ["task", "start", "message"]
    if (!proves(payload.originDecision, payload.targetItemID, kinds))
      return "a notice must carry its target's accepted receipt"
    if (payload.type === "task-closed" && payload.sourceState.state !== "open")
      return "a close notice reports a close from open"
  }
  return undefined
}
