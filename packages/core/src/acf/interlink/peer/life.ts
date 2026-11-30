export * as InterlinkPeerLife from "./life.js"

import { and, eq, inArray, isNotNull, lte, ne, sql } from "drizzle-orm"
import { Effect } from "effect"
import { SessionInbox } from "../../../session/inbox.js"
import { InterlinkText } from "../text.js"
import { InterlinkSql } from "../tables.js"
import type { SessionID } from "../contract.js"
import type { EndEvidence, Validity } from "../network/contract.js"
import type { InterlinkBase } from "../base.js"
import type { InterlinkRows } from "../rows.js"
import type { InterlinkSend } from "../send.js"
import type { InterlinkPeerDispatch } from "./dispatch.js"
import type { InterlinkPeerReceive } from "./receive.js"
import type { InterlinkPeerReconcile } from "./reconcile.js"
import { InterlinkPeerInputs } from "./inputs.js"
import { InterlinkPeerScope } from "./scope.js"
import { InterlinkPeerTables } from "./tables.js"

// ACF: CP-ocp-113 (K 2.4a, 3.8, 2.8.5's input step; slice 6). A relationship's lifetime at both roles: a validity
// read applied through the fence (`apply`), the end handler (`end`: the fence, then the durable sweep) and revival
// as a new lifetime. Carrying out a recorded end is local work: no N call and no store guard (CP-ocp-113 2.17).

const Rows = InterlinkPeerTables.PeerInterlinkTable
const Scopes = InterlinkPeerTables.ScopeTable
const Receipts = InterlinkPeerTables.ReceiptTable
const Out = InterlinkPeerTables.OutboxTable
const Native = InterlinkSql.InterlinkTable

export type EndCause = "peer" | "copy" | "other"

/**
 * The one place an end's cause is decided (K 2.4a, 3.8; the lead's decision of 2026-11-20): `peer` when N's evidence
 * of the ended admission records the peer as the decider, otherwise `other`. A changed pair read without evidence
 * takes `other` until revision 8.3 supplies, on the snapshot, N's evidence of the admission the current one replaced;
 * the changed-pair path then passes it here.
 */
export const endCause = (evidence: EndEvidence | null | undefined): "peer" | "other" =>
  evidence?.peerDecided === true ? "peer" : "other"

/** What applying one validity read did (K 2.4a). */
export type Applied = "none" | "verified" | "restored" | "held" | "ended" | "revived" | "earlier" | "reread"

export const make = (
  base: InterlinkBase.Part,
  rowPart: InterlinkRows.Part,
  sendPart: InterlinkSend.Part,
  dispatch: Pick<InterlinkPeerDispatch.Part, "endItems" | "remaining">,
  receive: Pick<InterlinkPeerReceive.Part, "endPending">,
  reconcile: Pick<InterlinkPeerReconcile.Part, "mark">,
) =>
  Effect.gen(function* () {
    const db = base.db
    const peer = base.peer
    const now = base.now
    const atomically = base.atomically

    /** K 3.8 step 1, the fence: one local transaction that ends the scope with its cause. Nothing else. */
    const fence = (service: string, context: string, cause: EndCause, reason: Record<string, unknown>, at: number) =>
      atomically(
        db
          .update(Scopes)
          .set({ state: "ended", end_cause: cause, reason, since: at, swept: false, reconcile_due: null })
          .where(and(eq(Scopes.peer_service, service), eq(Scopes.context, context), ne(Scopes.state, "ended")))
          .run()
          .pipe(Effect.orDie),
      )

    /** A kept input's replay copy, cleared: no build re-admits it after a revert (K 2.8.5). */
    const clearCopy = (id: string) =>
      db
        .update(Native)
        .set({ payload: null })
        .where(
          and(
            eq(Native.id, id as InterlinkSql.Row["id"]),
            eq(Native.admitted, "admitted"),
            sql`${Native.sender_session} IS NULL`,
          ),
        )
        .run()
        .pipe(Effect.orDie)

    /**
     * K 2.8.5's input step for one recipient, in that recipient's gate, before any task close: every peer input of
     * the ended scope disposed of by `ownInput`. Own evidence keeps the input (its copy cleared, unless an open task's
     * cancel recalls it); a conflicting stored input is never touched; nothing stored withdraws it. A start's first
     * input still `pending` is left to C16 and OE-01 (V6-H2).
     */
    const inputStep = (recipient: SessionID, ids: readonly string[]) =>
      SessionInbox.serialized(
        recipient,
        Effect.gen(function* () {
          for (const id of ids) {
            const current = yield* rowPart.row(id as InterlinkSql.Row["id"])
            if (current === undefined || !InterlinkPeerScope.peerInput(current)) continue
            const open = current.kind === "task" && current.state === "open"
            if (current.admitted === "pending") {
              if (current.created && current.payload?.type === "user") continue
              const own = yield* InterlinkPeerInputs.ownInput(
                db,
                base.inbox,
                rowPart.presence,
                recipient,
                current,
                InterlinkPeerInputs.expectOf(current),
              )
              if (own.type === "own") {
                yield* rowPart.settle(current.id, own.found)
                if (!open) yield* clearCopy(current.id)
              } else if (own.type === "conflict") yield* rowPart.undeliverable(current.id, "conflicting input")
              else yield* InterlinkPeerInputs.withdrawEnded(db, current.id)
              continue
            }
            if (current.admitted !== "admitted") continue
            const own = yield* InterlinkPeerInputs.ownInput(
              db,
              base.inbox,
              rowPart.presence,
              recipient,
              current,
              InterlinkPeerInputs.expectOf(current),
            )
            if (own.type === "own") {
              if (!open) yield* clearCopy(current.id)
              continue
            }
            // An owed cancel is finished by the marked `finishCancel`, through the shared entry below.
            if (current.owed?.type === "cancel") continue
            yield* InterlinkPeerInputs.withdrawEnded(db, current.id)
          }
        }),
      )

    /** A peer's server label for the sweep's texts, from any record of the relationship that names its host. */
    const labelOf = Effect.fnUntraced(function* (service: string, context: string) {
      const inbound = yield* db
        .select({ host: Rows.peer_host })
        .from(Rows)
        .where(and(eq(Rows.peer_service, service), eq(Rows.peer_context, context), isNotNull(Rows.peer_host)))
        .limit(1)
        .get()
        .pipe(Effect.orDie)
      const outbound =
        inbound === undefined
          ? yield* db
              .select({ host: Out.peer_host })
              .from(Out)
              .where(and(eq(Out.peer_service, service), eq(Out.context, context), isNotNull(Out.peer_host)))
              .limit(1)
              .get()
              .pipe(Effect.orDie)
          : undefined
      return InterlinkPeerScope.serverLabel(peer, inbound?.host ?? outbound?.host ?? null, service, context)
    })

    /**
     * K 3.8 step 2, the sweep, idempotent and resumable; `true` once the scope is swept. At A, every outbox item not
     * final ends and each open view closes (`dispatch.endItems`). At B, each recipient's inputs (`inputStep`), then
     * each open inbound task through the shared cancel entry with K's relationship-end reason, then the scope's
     * pending receipts settled from facts, then each row's report by §3.7's terminal-evidence rule. `swept` is set
     * only under K 2.8.5's safety predicate: every row final, no pending receipt or input, no report still due, and
     * no admitted peer row keeping a replay copy. At A, "final" is the disposition's own test (`dispatch.remaining`):
     * no outbox row still live or an open view, including one a claim in flight kept, whose observation resumes it.
     */
    const sweep = Effect.fnUntraced(function* (service: string, context: string) {
      const scope = yield* InterlinkPeerScope.scopeOf(db, service, context)
      if (scope === undefined || scope.state !== "ended") return false
      if (scope.swept === true) return true
      const cause = scope.end_cause ?? "other"
      const at = scope.since ?? (yield* now)
      const label = yield* labelOf(service, context)
      // An item whose claim is in flight stays owed or uncertain until its own observation: the predicate below waits.
      yield* dispatch.endItems(service, context, at, cause)
      const ofScope = and(
        eq(Rows.peer_service, service),
        eq(Rows.peer_context, context),
        sql`${Rows.sender_session} IS NULL`,
        inArray(Rows.kind, ["task", "message"]),
        lte(Rows.peer_epoch, scope.epoch),
      )
      const inbound = yield* db
        .select({ id: Rows.id, recipient: Rows.recipient_session })
        .from(Rows)
        .where(ofScope)
        .all()
        .pipe(Effect.orDie)
      const byRecipient = new Map<string, string[]>()
      for (const row of inbound) byRecipient.set(row.recipient, [...(byRecipient.get(row.recipient) ?? []), row.id])
      for (const [recipient, ids] of byRecipient) yield* inputStep(recipient as SessionID, ids)
      for (const row of inbound) {
        const current = yield* rowPart.row(row.id as InterlinkSql.Row["id"])
        if (current?.kind !== "task" || current.state !== "open") continue
        yield* sendPart.cancelEntry(
          current.id,
          { reason: InterlinkPeerScope.RELATIONSHIP_ENDED },
          InterlinkText.notice.endedBy(current.id, label, at, cause),
          true,
        )
      }
      const pending = yield* db
        .select()
        .from(Receipts)
        .where(and(eq(Receipts.peer_service, service), eq(Receipts.context, context), eq(Receipts.decision, "pending")))
        .all()
        .pipe(Effect.orDie)
      let settled = true
      for (const receipt of pending) if ((yield* receive.endPending(receipt)).decision === "pending") settled = false
      let reported = true
      for (const row of inbound) {
        const written = yield* sendPart.outbox.writeReport(row.id as InterlinkSql.Row["id"])
        if (written === "blocked" || written === "parked") reported = false
      }
      const rest = yield* db
        .select({ id: Rows.id })
        .from(Rows)
        .where(
          and(
            ofScope,
            sql`(${Rows.admitted} = 'pending' OR (${Rows.kind} = 'task' AND ${Rows.state} = 'open') OR (${Rows.admitted} = 'admitted' AND ${Rows.payload} IS NOT NULL))`,
          ),
        )
        .limit(1)
        .get()
        .pipe(Effect.orDie)
      // ACF: CP-ocp-113 (slice 8): the disposition's own predicate, so a row a claim in flight kept, live or an
      // accepted open view after its observation, keeps the scope unswept; that observation resumes the sweep.
      const left = yield* dispatch.remaining(service, context)
      if (!settled || !reported || rest !== undefined || left) return false
      yield* atomically(
        db
          .update(Scopes)
          .set({ swept: true })
          .where(
            and(
              eq(Scopes.peer_service, service),
              eq(Scopes.context, context),
              eq(Scopes.state, "ended"),
              eq(Scopes.epoch, scope.epoch),
            ),
          )
          .run()
          .pipe(Effect.orDie),
      )
      return true
    })

    /** K 3.8, the end handler: the fence, then the sweep. Idempotent: a scope already ended only resumes its sweep. */
    const end = Effect.fnUntraced(function* (
      service: string,
      context: string,
      cause: EndCause,
      reason: Record<string, unknown>,
    ) {
      yield* fence(service, context, cause, reason, yield* now)
      peer.samples.delete(InterlinkPeerScope.scopeKey(service, context))
      yield* InterlinkPeerScope.cut(peer, "k.end.after-fence")
      return yield* sweep(service, context)
    })

    /**
     * Revival as a new lifetime (K 2.4a, RK2): a swept scope returns to `valid` with `epoch + 1` under the pair N now
     * reads, when either admission differs from the one it ended under. Old rows keep their epoch and stay inert.
     */
    const revive = Effect.fnUntraced(function* (
      scope: InterlinkPeerScope.Scope,
      value: Extract<Validity, { type: "valid" }>,
    ) {
      const at = yield* now
      const epoch = scope.epoch + 1
      yield* atomically(
        db
          .update(Scopes)
          .set({
            state: "valid",
            epoch,
            admission: value.admission,
            own_admission: value.ownAdmission,
            since: at,
            reason: null,
            end_cause: null,
            swept: false,
            reconcile_due: null,
          })
          .where(
            and(
              eq(Scopes.peer_service, scope.peer_service),
              eq(Scopes.context, scope.context),
              eq(Scopes.state, "ended"),
              eq(Scopes.swept, true),
              eq(Scopes.epoch, scope.epoch),
            ),
          )
          .run()
          .pipe(Effect.orDie),
      )
      yield* InterlinkPeerScope.sampled(peer, InterlinkPeerScope.scopeKey(scope.peer_service, scope.context), epoch)
      return "revived" as Applied
    })

    /**
     * One validity read applied through the fence (K 2.4a, 3.8), as every read's result is: the prepass's, the
     * reread's, the open-relationship check's, or N's membership event. A busy read is never passed here.
     * - `valid` with the stored pair: sampled; a `held` scope is restored and re-driven (the re-trigger), with a
     *   reconcile round marked;
     * - `valid` with a changed pair: the old lifetime ends (`endCause(replaced)`, `other` until revision 8.3), then
     *   revives once swept;
     * - `held`: the scope is held, never ended;
     * - `ended`: applied only when its evidence names the scope's current pair; an end of an earlier admission
     *   changes nothing current; evidence without admission IDs has no effect of its own (F3 M5): the scope is reread.
     */
    const apply = Effect.fnUntraced(function* (
      service: string,
      context: string,
      value: Validity,
      replaced?: EndEvidence | null,
    ) {
      const scope = yield* InterlinkPeerScope.scopeOf(db, service, context)
      if (scope === undefined) return "none" as Applied
      const key = InterlinkPeerScope.scopeKey(service, context)
      if (value.type === "ended") {
        if (scope.state === "ended")
          return (scope.swept === true ? "ended" : yield* resumed(service, context)) as Applied
        const ids = value.evidence.affectedAdmissionIDs as readonly string[]
        if (ids.length === 0) {
          yield* InterlinkPeerScope.reread(peer, key)
          return "reread" as Applied
        }
        if (!ids.includes(scope.admission ?? "") && !ids.includes(scope.own_admission ?? "")) {
          yield* Effect.logWarning("Interlink peer end names an earlier admission; nothing current changes").pipe(
            Effect.annotateLogs({ service, context }),
          )
          return "earlier" as Applied
        }
        yield* end(service, context, endCause(value.evidence), { what: "ended", records: value.evidence.endRecordIDs })
        return "ended" as Applied
      }
      if (value.type === "held") {
        if (scope.state === "ended") return "ended" as Applied
        if (scope.state === "valid")
          yield* atomically(
            db
              .update(Scopes)
              .set({ state: "held", since: yield* now, reason: { what: "held", hold: value.evidence.reason } })
              .where(and(eq(Scopes.peer_service, service), eq(Scopes.context, context), eq(Scopes.state, "valid")))
              .run()
              .pipe(Effect.orDie),
          )
        yield* InterlinkPeerScope.sampled(peer, key, scope.epoch)
        return "held" as Applied
      }
      const same = value.admission === scope.admission && value.ownAdmission === scope.own_admission
      if (scope.state === "ended") {
        if (scope.swept !== true) return yield* resumed(service, context)
        if (same) {
          yield* Effect.logWarning(
            "Interlink peer validity reads valid the pair that ended; the scope stays ended",
          ).pipe(Effect.annotateLogs({ service, context }))
          return "ended" as Applied
        }
        return yield* revive(scope, value)
      }
      if (!same) {
        if (!(yield* end(service, context, endCause(replaced), { what: "admission changed" })))
          return "ended" as Applied
        const after = yield* InterlinkPeerScope.scopeOf(db, service, context)
        return after === undefined ? ("ended" as Applied) : yield* revive(after, value)
      }
      yield* InterlinkPeerScope.sampled(peer, key, scope.epoch)
      if (scope.state !== "held") return "verified" as Applied
      const at = yield* now
      yield* atomically(
        db
          .update(Scopes)
          .set({ state: "valid", since: at, reason: null })
          .where(and(eq(Scopes.peer_service, service), eq(Scopes.context, context), eq(Scopes.state, "held")))
          .run()
          .pipe(Effect.orDie),
      )
      // The re-trigger (K 2.4a): what waited on the hold is re-driven by the worker's reread, and a round is due.
      yield* InterlinkPeerScope.reread(peer, key)
      yield* reconcile.mark(service, context, at)
      return "restored" as Applied
    })

    /** An ended scope whose sweep has not finished: resumed, idempotently. */
    const resumed = Effect.fnUntraced(function* (service: string, context: string) {
      yield* sweep(service, context)
      return "ended" as Applied
    })

    return { apply, end, sweep, endCause }
  })

export type Part = Effect.Success<ReturnType<typeof make>>
