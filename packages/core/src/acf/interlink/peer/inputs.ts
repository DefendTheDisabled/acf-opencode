export * as InterlinkPeerInputs from "./inputs.js"

import { and, eq, inArray, sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../../../database/database.js"
import type { SessionInbox } from "../../../session/inbox.js"
import type { SessionSchema } from "../../../session/schema.js"
import { InterlinkSql } from "../tables.js"
import { InterlinkPeerTables } from "./tables.js"
import { InterlinkPeerScope } from "./scope.js"

// ACF: CP-ocp-113 (K 2.8.5; CP-ocp-113 2.19; slice 3). A peer input at B, inside the recipient's gate its caller
// holds: whose input is stored under its ID (`ownInput`, C23), and whether it may be admitted now (`admission`).
// Neither takes a gate, a lock or N's guard, and neither reads anything outside the database.

type DB = Database.Interface["db"]
type SessionID = SessionSchema.ID
type ID = InterlinkSql.Row["id"]

/** The channel K's peer origin carries (K 6.1); the schema names it in slice 4 (CP-ocp-113 4 item 26). */
export const PEER_CHANNEL = "interlink-peer"

/** Native presence, as `rows.ts` reads it. */
export type Found = { readonly type: "inbox" | "transcript"; readonly seq: number }
export type Presence = (recipient: SessionID, id: ID) => Effect.Effect<Found | { readonly type: "absent" }>

/** A peer row's own input under its ID, a conflicting one, or none (K 2.8.5). */
export type Own =
  | { readonly type: "own"; readonly found: Found }
  | { readonly type: "conflict" }
  | { readonly type: "none" }

/** The input type and delivery native would reconcile with: a start's first prompt is `user`, queued (`send.ts:420`). */
export interface Expect {
  readonly type: "synthetic" | "user"
  readonly delivery: SessionInbox.Delivery
}

/**
 * Chosen from `created` alone (the co-owner's C23 AMEND 1): a created row's own input is always its first prompt,
 * and `created` is never cleared, while native clears `payload` on read, settle, withdrawal and undeliverable. A read
 * start whose payload is gone is still matched as `user`, so its owed cancel is settled and told as native does.
 */
export const expectOf = (row: InterlinkSql.Row): Expect =>
  row.created ? { type: "user", delivery: "queue" } : { type: "synthetic", delivery: row.payload?.delivery ?? "steer" }

/** A peer row's own columns, read through K's declaration (K 2.8.1). Only a marked row has them set. */
export const peerOf = (db: DB, id: string) =>
  db
    .select({
      peer_service: InterlinkPeerTables.PeerInterlinkTable.peer_service,
      peer_host: InterlinkPeerTables.PeerInterlinkTable.peer_host,
      peer_context: InterlinkPeerTables.PeerInterlinkTable.peer_context,
      peer_session: InterlinkPeerTables.PeerInterlinkTable.peer_session,
      peer_epoch: InterlinkPeerTables.PeerInterlinkTable.peer_epoch,
    })
    .from(InterlinkPeerTables.PeerInterlinkTable)
    .where(eq(InterlinkPeerTables.PeerInterlinkTable.id, id as InterlinkSql.Row["id"]))
    .get()
    .pipe(Effect.orDie)

const record = (value: unknown) =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

/**
 * Whether stored metadata is this peer row's own input: K's origin with the row's peer service, and K's
 * `acf.interlink` with the row's kind and task (K 2.8.5, the co-owner's condition 2). Session, type and ID never
 * count: native `matches` compares only those (`session/inbox.ts:80-85`).
 */
export const owns = (
  metadata: unknown,
  row: { readonly id: string; readonly kind: string; readonly task: string | null },
  peerService: string | null,
) => {
  const acf = record(record(metadata)?.acf)
  const origin = record(acf?.origin)
  const interlink = record(acf?.interlink)
  return (
    peerService !== null &&
    origin?.channel === PEER_CHANNEL &&
    record(origin.attested)?.service === peerService &&
    interlink?.kind === row.kind &&
    interlink?.task === (row.kind === "task" ? row.id : (row.task ?? undefined))
  )
}

/**
 * `ownInput`, the one evidence read every peer-input site calls (C23 condition 1): native's typed `reconcile` (its
 * own entry, of this session and type, from the inbox or the transcript), then the stored origin. A conflict is a
 * present entry that is not the row's own; no entry is never a conflict (K 2.8.5, v0.11.7). Called inside the
 * recipient's gate its caller holds; reads only.
 */
export const ownInput = Effect.fnUntraced(function* (
  db: DB,
  inbox: SessionInbox.Interface,
  presence: Presence,
  recipient: SessionID,
  row: { readonly id: ID; readonly kind: string; readonly task: string | null },
  expect: Expect,
) {
  const entry = yield* inbox
    .reconcile({
      id: row.id,
      sessionID: recipient,
      type: expect.type,
      delivery: expect.delivery,
    })
    .pipe(Effect.catchTag("SessionInbox.LifecycleConflict", () => Effect.succeed("conflict" as const)))
  if (entry === "conflict") return { type: "conflict" } satisfies Own as Own
  if (entry === undefined) return { type: "none" } satisfies Own as Own
  const peer = yield* peerOf(db, row.id)
  if (!owns((entry.payload as { readonly metadata?: unknown }).metadata, row, peer?.peer_service ?? null))
    return { type: "conflict" } satisfies Own as Own
  const found = yield* presence(recipient, row.id)
  if (found.type === "absent") return { type: "none" } satisfies Own as Own
  return { type: "own", found } satisfies Own as Own
})

/**
 * The admission guard's verdict for a marked row at a site in the recipient's gate (K 2.8.5): K's readiness, one
 * primary-key read of the row's peer columns and of its scope, and the scope's sample in memory. A `wait` for want of
 * a fresh sample asks the worker to reread that scope (V6-M1). Nothing is read below `classified`.
 */
export const admission = Effect.fnUntraced(function* (
  db: DB,
  peer: InterlinkPeerScope.Peer,
  sampleAgeMs: number,
  row: { readonly id: string; readonly kind: "task" | "message" },
) {
  if (!InterlinkPeerScope.classified(peer.readiness)) return "wait" as InterlinkPeerScope.Admission
  const own = yield* peerOf(db, row.id)
  if (own === undefined || own.peer_service === null || own.peer_context === null)
    return "wait" as InterlinkPeerScope.Admission
  const scope = yield* InterlinkPeerScope.scopeOf(db, own.peer_service, own.peer_context)
  const key = InterlinkPeerScope.scopeKey(own.peer_service, own.peer_context)
  const sample = peer.samples.get(key)
  const verdict = InterlinkPeerScope.peerAdmission({
    readiness: peer.readiness,
    fact: peer.fact,
    kind: row.kind,
    epoch: own.peer_epoch,
    scope,
    verified: sample !== undefined,
    sampled: sample,
    now: yield* InterlinkPeerScope.monotonic,
    sampleAgeMs,
  })
  if (verdict === "wait" && peer.fact.type === "active" && scope !== undefined && scope.state !== "ended")
    yield* InterlinkPeerScope.reread(peer, key)
  return verdict
})

const Rows = InterlinkPeerTables.PeerInterlinkTable

/**
 * A peer input its guard left waiting (K 2.8.0, 3.8): pending, never a start's first prompt. One predicate for what a
 * scope's reread re-drives and for what keeps the open-relationship check armed, so the two cannot drift. It carries
 * native's live predicate, which `admitted = 'pending'` implies, so SQLite can read it through the live partial index
 * (`tables.ts:20-24`): the rows native's idle boot reads. The unary `+` keeps the sender term from steering the planner
 * to the sender index instead, whose rows with no sender are every peer input this home ever held.
 */
export const waiting = and(
  sql.raw(InterlinkSql.LIVE),
  sql`+${Rows.sender_session} IS NULL`,
  inArray(Rows.kind, ["task", "message"]),
  eq(Rows.admitted, "pending"),
  eq(Rows.created, false),
)

/** The scopes where a peer input waits: with an open relationship, what the check rereads (K 3.8). */
export const waitingScopes = (db: DB) =>
  db.selectDistinct({ service: Rows.peer_service, context: Rows.peer_context }).from(Rows).where(waiting)

/** The guard's `withdraw` for a message in the gate: withdrawn, 'relationship ended', its copy cleared (K 2.8.5). */
export const withdrawEnded = (db: DB, id: string) =>
  db
    .update(InterlinkSql.InterlinkTable)
    .set({ admitted: "withdrawn", admitted_reason: InterlinkPeerScope.RELATIONSHIP_ENDED, payload: null })
    .where(
      and(
        eq(InterlinkSql.InterlinkTable.id, id as InterlinkSql.Row["id"]),
        inArray(InterlinkSql.InterlinkTable.admitted, ["pending", "admitted"]),
      ),
    )
    .run()
    .pipe(Effect.orDie, Effect.asVoid)
