export * as InterlinkPeerOutbox from "./outbox.js"

import { and, eq, inArray, or, sql } from "drizzle-orm"
import { Cause, Effect } from "effect"
import { SessionMessage } from "../../../session/message.js"
import { InterlinkSql } from "../tables.js"
import { InterlinkText } from "../text.js"
import type { SessionID } from "../contract.js"
import type {
  ClosedTaskState,
  ContextID,
  InputFacts,
  OriginDecision,
  SessionAttestation,
  TaskState,
} from "../network/contract.js"
import type { InterlinkBase } from "../base.js"
import type { InterlinkRows } from "../rows.js"
import { InterlinkPeerItems } from "./items.js"
import { InterlinkPeerReceipts } from "./receipts.js"
import { InterlinkPeerRecords } from "./records.js"
import { InterlinkPeerScope } from "./scope.js"
import { InterlinkPeerTables } from "./tables.js"

// ACF: CP-ocp-113 (K 2.8.3, 3.4 step 8, 3.5, 3.7; slice 3). The outbox's first part, at B: the owed close report
// and its writer, failure notices to remote senders, the holder's return (`answerRemote`'s transaction), and the
// holder-side start settler (C21). A record in a current scope is written under `peerTx`, with N's snapshot held
// through its commit; a record of an end K has already committed is local, under the permit alone (K 2.8.3 item
// 3). Every holder notice is admitted after the commit, outside every transaction, gate and N's guard.

const Rows = InterlinkPeerTables.PeerInterlinkTable
const Out = InterlinkPeerTables.OutboxTable
type PeerRow = InterlinkPeerTables.PeerRow
type ID = InterlinkSql.Row["id"]
/** A tool call's own coordinates within its session. */
export interface Call {
  readonly message: ID
  readonly call: string
}

export const make = (base: InterlinkBase.Part, rowPart: InterlinkRows.Part) =>
  Effect.gen(function* () {
    const db = base.db
    const peer = base.peer
    const now = base.now
    const atomically = base.atomically
    const settings = base.settings.peer

    const peerRow = (id: ID) => db.select().from(Rows).where(eq(Rows.id, id)).get().pipe(Effect.orDie)

    const recorded = (task: ID, key: string) =>
      db
        .select({ id: Out.id })
        .from(Out)
        .where(and(eq(Out.task, task), eq(Out.notice_key, key)))
        .get()
        .pipe(
          Effect.orDie,
          Effect.map((found) => found !== undefined),
        )

    /** This home's own party, from N's fact: only an `active` or `retired` home has one. */
    const own = () => InterlinkPeerScope.own(peer, true)

    /** Clears a `report` marker the facts no longer ask for; native debt never matches (K 2.8.3 item 2). */
    const clearMarker = (id: ID) =>
      db
        .update(Rows)
        .set({ owed: null })
        .where(and(eq(Rows.id, id), sql`json_extract(${Rows.owed}, '$.type') = 'report'`))
        .run()
        .pipe(Effect.orDie, Effect.asVoid)

    type Built = { readonly id: ID; readonly frozen: InterlinkPeerItems.Frozen; readonly expires: number }

    /**
     * One item about a peer row, from B's holder to the row's caller: the envelope from the row's own peer columns
     * and N's fact, the holder's first-hand attestation (read by the caller before any transaction), frozen by N's
     * codec. `too-large` when the frozen item is over N's bound; undefined when a part is missing.
     */
    const assemble = Effect.fnUntraced(function* (
      row: PeerRow,
      body: InterlinkPeerItems.Body,
      at: number,
      attestation: SessionAttestation,
      options: { readonly period?: number; readonly pairReset?: number } = {},
    ) {
      const port = peer.items
      const self = own()
      if (port === undefined || self === undefined) return undefined
      if (row.peer_service === null || row.peer_context === null || row.peer_host === null) return undefined
      const id = SessionMessage.ID.create()
      const expires = at + (options.period ?? settings.settlementPeriodMs)
      const item = InterlinkPeerItems.build(
        {
          id,
          context: row.peer_context as ContextID,
          from: { hostID: self.hostID, serviceID: self.serviceID, sessionID: row.recipient_session },
          to: {
            hostID: row.peer_host,
            serviceID: row.peer_service,
            ...(row.peer_session === null ? {} : { sessionID: row.peer_session }),
          },
          sentAt: port.stamp(at),
          expiresAt: port.stamp(expires),
        },
        attestation,
        body,
        options.pairReset === undefined ? {} : { pairReset: port.stamp(options.pairReset) },
      )
      const frozen = InterlinkPeerItems.freeze(item)
      if (frozen.type !== "frozen") return "too-large" as const
      return { id, frozen, expires } satisfies Built
    })

    /** `assemble` for the writers that park or skip whatever cannot be built (reports, notices). */
    const build = (...input: Parameters<typeof assemble>) =>
      Effect.map(assemble(...input), (built) => (built === "too-large" ? undefined : built))

    /**
     * An outbox row for a built item about `row`, under `key`; a tool call's item records its call triple, so a
     * re-executed call finds it (L-076) and the sender's turn counts it (K 7.1).
     */
    const insert = (row: PeerRow, built: Built, key: string, delivery: "owed" | "ended", at: number, call?: Call) =>
      db
        .insert(Out)
        .values(
          InterlinkPeerRecords.outValues({
            frozen: built.frozen.frozen,
            task: row.id,
            key,
            context: row.peer_context!,
            epoch: row.peer_epoch!,
            peer: { service: row.peer_service!, host: row.peer_host, session: row.peer_session },
            local: row.recipient_session,
            call,
            delivery,
            expires: built.expires,
            at,
          }),
        )
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie, Effect.asVoid)

    /** The receipt-backed origin decision of a peer row (K 5.2); undefined without an accepted receipt. */
    const originOf = Effect.fnUntraced(function* (row: PeerRow) {
      if (row.peer_service === null) return undefined
      const receipt = yield* InterlinkPeerReceipts.receiptOf(db, row.peer_service, row.id)
      return receipt === undefined ? undefined : InterlinkPeerItems.originDecision(receipt)
    })

    /** A close report's body, built from the facts the row closed with (K 3.7). */
    const reportBody = (row: PeerRow, origin: OriginDecision, at: number): InterlinkPeerItems.Body => {
      const stamp = peer.items!.stamp
      const base = { targetItemID: row.id, reportedAt: stamp(at), originDecision: origin }
      if (row.kind === "message")
        return {
          kind: "notice",
          payload: {
            ...base,
            type: "message-undeliverable",
            ...InterlinkPeerItems.undeliverableCause(row.admitted_reason),
          },
        }
      return {
        kind: "notice",
        payload: {
          ...base,
          type: "task-closed",
          state: InterlinkPeerItems.taskState(row, stamp) as ClosedTaskState,
          sourceState: { state: "open" },
        },
      }
    }

    /** The facts `classify` reads for a row: the row, its scope, a created start's receipt, the record's existence. */
    const factsOf = Effect.fnUntraced(function* (row: PeerRow) {
      const scope =
        row.peer_service === null || row.peer_context === null
          ? undefined
          : yield* InterlinkPeerScope.scopeOf(db, row.peer_service, row.peer_context)
      const receipt =
        row.created && row.peer_service !== null
          ? yield* InterlinkPeerReceipts.receiptOf(db, row.peer_service, row.id)
          : undefined
      const verified =
        row.peer_service !== null &&
        row.peer_context !== null &&
        peer.samples.has(InterlinkPeerScope.scopeKey(row.peer_service, row.peer_context))
      return {
        scope,
        verified,
        recorded: yield* recorded(row.id, "close"),
        facts: { ...row, ...(receipt === undefined ? {} : { receipt: receipt.decision }) },
      }
    })

    /**
     * The report in a current scope, inside a transaction its caller holds: written when `classify` says so, from the
     * row's facts as they stand, and the marker cleared. Built outside first (`build` may read the session).
     */
    const writeCurrent = Effect.fnUntraced(function* (row: PeerRow, built: Built, at: number) {
      const current = yield* peerRow(row.id)
      if (current === undefined) return false
      const read = yield* factsOf(current)
      if (InterlinkPeerScope.classify(read.facts, read.scope, read.recorded, read.verified) !== "write") return false
      yield* insert(current, built, "close", read.scope?.state === "ended" ? "ended" : "owed", at)
      yield* clearMarker(current.id)
      yield* InterlinkPeerScope.mark
      return true
    })

    /**
     * The report writer (K 2.8.3 item 3): one K transaction per row. `clear` drops a stale marker; `blocked` and
     * `parked` wait; `write` records the one close report: in a current scope under `peerTx`, `owed`, sent once
     * K is `linked`; in an `other`-ended scope locally, delivery `ended`, never sent, with the holder's passive
     * notice admitted after the commit (§3.7's terminal-evidence rule).
     */
    const writeReport = Effect.fnUntraced(function* (id: ID) {
      const row = yield* peerRow(id)
      if (row === undefined || !InterlinkPeerScope.peerInput(row)) return "none" as const
      const first = yield* factsOf(row)
      const verdict = InterlinkPeerScope.classify(first.facts, first.scope, first.recorded, first.verified)
      if (verdict === "clear") {
        yield* atomically(clearMarker(id))
        return "cleared" as const
      }
      if (verdict !== "write") return verdict
      const at = yield* now
      const origin = yield* originOf(row)
      if (origin === undefined || peer.items === undefined) return "parked" as const
      const built = yield* build(row, reportBody(row, origin, at), at, yield* peer.items.attest(row.recipient_session))
      if (built === undefined) return "parked" as const
      yield* InterlinkPeerScope.cut(peer, "k.report.before-write")
      if (first.scope?.state === "ended") {
        const told = yield* atomically(
          Effect.gen(function* () {
            if (!(yield* writeCurrent(row, built, at))) return undefined
            // Skipped for a relationship-end cancel, whose own notice says it, and when the holder is gone.
            if (row.reason === InterlinkPeerScope.RELATIONSHIP_ENDED) return undefined
            if ((yield* base.store.get(row.recipient_session)) === undefined) return undefined
            return yield* rowPart.tellOnce({
              kind: "delivery",
              recipient: row.recipient_session,
              task: built.id,
              text: InterlinkText.notice.reportEnded(row.id, row.peer_service ?? "", first.scope?.since ?? at),
              passive: true,
            })
          }),
        )
        yield* rowPart.admitAll([told])
        return "written" as const
      }
      const validity = peer.validity
      if (validity === undefined || row.peer_service === null || row.peer_context === null) return "parked" as const
      const written = yield* InterlinkPeerScope.peerTx(
        atomically,
        validity(row.peer_service, row.peer_context as ContextID),
        (snapshot) => (snapshot.value.type === "ended" ? Effect.succeed(false) : writeCurrent(row, built, at)),
        peer,
      )
      return written === true ? ("written" as const) : ("parked" as const)
    })

    /**
     * The holder-side start settler (C21; K 3.4 step 8): one conditional update on a created start's `pending`
     * receipt, from the row's facts as they stand before the caller's own item writes anything, inside the caller's
     * transaction. It reads only the row, the receipt and, for a projector-only `read`, the transcript message by
     * primary key. `facts` is the started session's, read before the transaction (slice 4's fill). Returns the
     * receipt as it then stands: a losing settler reuses the winner's decision.
     */
    const holderSettle = Effect.fnUntraced(function* (row: PeerRow, at: number, facts?: InputFacts) {
      if (row.peer_service === null) return undefined
      const receipt = yield* InterlinkPeerReceipts.receiptOf(db, row.peer_service, row.id)
      if (receipt === undefined || receipt.decision !== "pending" || !row.created) return receipt
      const transcript = yield* InterlinkPeerReceipts.transcriptOf(db, row, row.peer_service)
      const decision = InterlinkPeerReceipts.startDecision(row, transcript)
      if (decision.type === "conflict") {
        // A present entry that is not the start's own: never acceptance. The worker repairs the row in the gate.
        peer.latch.bump()
        return receipt
      }
      const self = own()
      if (decision.type === "pending" || peer.items === undefined || self === undefined) return receipt
      const settlement = InterlinkPeerReceipts.startSettlement(
        decision,
        row,
        peer.items.stamp,
        InterlinkPeerReceipts.kernel(self.serviceID),
        at,
        facts,
      )
      if (settlement === undefined) return receipt
      const after = yield* InterlinkPeerReceipts.settle(db, receipt, settlement, at)
      yield* InterlinkPeerScope.mark
      return after
    })

    /**
     * Failure notices to remote senders (K 3.7): after native's own loop in `failed`, in K's own transactions. One
     * `turn-failed` notice per `(peer_service, peer_session, context)` per failure, keyed `failed:<seq>`, citing the
     * group's first task, else its first message. Only in a current scope (an ended one records nothing for a
     * failure, which is not a close). A cited start whose receipt is still `pending` is settled first; without
     * acceptance the notice is not written (native's accepted residual for a lost failure notice).
     */
    const failureNotices = Effect.fnUntraced(function* (
      sessionID: SessionID,
      failure: { readonly seq: number; readonly error: string | null },
      items: readonly { readonly id: ID; readonly kind: string }[],
    ) {
      if (!InterlinkPeerScope.classified(peer.readiness) || peer.validity === undefined) return
      const rows = yield* db
        .select()
        .from(Rows)
        .where(
          and(
            inArray(
              Rows.id,
              items.map((item) => item.id),
            ),
            sql`${Rows.sender_session} IS NULL`,
            sql`${Rows.peer_service} IS NOT NULL`,
          ),
        )
        .all()
        .pipe(Effect.orDie)
      const groups = new Map<string, PeerRow[]>()
      for (const item of items) {
        const found = rows.find((row) => row.id === item.id)
        if (found === undefined) continue
        const key = `${found.peer_service}\u0000${found.peer_session ?? ""}\u0000${found.peer_context}`
        groups.set(key, [...(groups.get(key) ?? []), found])
      }
      const validity = peer.validity
      for (const group of groups.values()) {
        const cited = group.find((row) => row.kind === "task") ?? group[0]
        const at = yield* now
        if (peer.items === undefined) return
        const facts = cited.created ? yield* peer.items.describe(cited.recipient_session) : undefined
        const attestation = yield* peer.items.attest(cited.recipient_session)
        yield* InterlinkPeerScope.peerTx(
          atomically,
          validity(cited.peer_service!, cited.peer_context as ContextID),
          (snapshot) =>
            Effect.gen(function* () {
              if (snapshot.value.type === "ended") return
              const scope = yield* InterlinkPeerScope.scopeOf(db, cited.peer_service!, cited.peer_context!)
              if (scope === undefined || scope.state === "ended" || cited.peer_epoch !== scope.epoch) return
              const receipt = yield* holderSettle(cited, at, facts)
              const origin = receipt === undefined ? undefined : InterlinkPeerItems.originDecision(receipt)
              if (origin === undefined) return
              const built = yield* build(
                cited,
                {
                  kind: "notice",
                  payload: {
                    type: "turn-failed",
                    targetItemID: cited.id,
                    reportedAt: peer.items!.stamp(at),
                    originDecision: origin,
                    error: failure.error,
                  },
                },
                at,
                attestation,
              )
              if (built === undefined) return
              yield* insert(cited, built, `failed:${failure.seq}`, "owed", at)
              yield* InterlinkPeerScope.mark
            }),
          peer,
        ).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.logWarning("Interlink failure notice to a remote sender was not written").pipe(
                  Effect.annotateLogs({ sessionID, task: cited.id, cause: Cause.pretty(cause) }),
                ),
          ),
        )
      }
    })

    type Returned =
      | { readonly type: "returned"; readonly id: ID }
      | { readonly type: "cited"; readonly id: ID }
      | { readonly type: "existing"; readonly id: ID; readonly kind: string }
      | { readonly type: "not-closable" }
      | {
          readonly type: "refused"
          readonly why:
            | "ended"
            | "not-accepted"
            | "start-pending"
            | "earlier-close"
            | "not-ready"
            | "too-large"
            | "busy"
        }

    /** The outbox row a tool call already wrote, by its call triple (L-076). */
    const byCall = (session: SessionID, call: Call) =>
      db
        .select({ id: Out.id, kind: Out.kind })
        .from(Out)
        .where(and(eq(Out.local_session, session), eq(Out.local_message, call.message), eq(Out.local_call, call.call)))
        .get()
        .pipe(Effect.orDie)

    /**
     * The holder's settlement on a peer task, in one transaction under `peerTx` (K 3.3, 3.5): the fence for the
     * task's epoch; a created start's `pending` receipt settled first (C21), from the facts before any write; a
     * predecessor close report written first when it is writable, and nothing at all when it is due but blocked
     * (V6-M3). Then, for a return (`answerRemote`), the task closed `returned` by native `closable`, measured as native
     * measures it, and the outbound `return` under key `return`; for the holder's citation (a converted return, or a
     * message citing the task), an outbound `message` carrying the task's origin decision and source state, with the
     * ordinary period, under its own key. A start that is not `accepted` gets neither, and nothing closes, though a
     * settlement this call made commits on its own. A tool call's item records its call triple, so a re-executed call
     * finds it and writes nothing (L-076); the next item on a pair a user reset carries `pairReset` (K 7.2).
     */
    const recordSettlement = Effect.fnUntraced(function* (
      task: ID,
      input: {
        readonly kind: "return" | "citation"
        readonly prompt: string
        readonly delivery?: "queue" | "steer"
        readonly call?: Call
      },
      closable: ReturnType<typeof or>,
    ) {
      const row = yield* peerRow(task)
      const validity = peer.validity
      if (row === undefined || row.peer_service === null || row.peer_context === null || row.peer_epoch === null)
        return { type: "refused", why: "ended" } satisfies Returned as Returned
      if (input.call !== undefined) {
        const earlier = yield* byCall(row.recipient_session, input.call)
        if (earlier !== undefined)
          return { type: "existing", id: earlier.id as ID, kind: earlier.kind } satisfies Returned as Returned
      }
      // No active surface here (K 2.8.2a): the links are not ready, as K's own state says; never "busy", which is N's.
      if (validity === undefined || peer.items === undefined || own() === undefined)
        return { type: "refused", why: "not-ready" } satisfies Returned as Returned
      const port = peer.items
      const at = yield* now
      const facts = row.created ? yield* port.describe(row.recipient_session) : undefined
      const attestation = yield* port.attest(row.recipient_session)
      const reset =
        row.peer_session === null
          ? undefined
          : InterlinkPeerScope.carry(
              peer,
              row.recipient_session,
              InterlinkPeerScope.remoteParty(row.peer_service, row.peer_session),
            )
      // ACF: CP-ocp-113 (slice 8): the holder's own return or citation; contention for N's shared guard is waited out
      // briefly before the agent is refused.
      const result = yield* InterlinkPeerScope.peerTxPatient(
        atomically,
        validity(row.peer_service, row.peer_context as ContextID),
        (snapshot) =>
          Effect.gen(function* () {
            const current = (yield* peerRow(task))!
            if (input.call !== undefined) {
              const earlier = yield* byCall(current.recipient_session, input.call)
              if (earlier !== undefined)
                return { type: "existing", id: earlier.id as ID, kind: earlier.kind } satisfies Returned as Returned
            }
            const scope = yield* InterlinkPeerScope.scopeOf(db, current.peer_service!, current.peer_context!)
            if (snapshot.value.type === "ended" || scope === undefined || scope.state === "ended")
              return { type: "refused", why: "ended" } satisfies Returned as Returned
            if (current.peer_epoch !== scope.epoch)
              return { type: "refused", why: "ended" } satisfies Returned as Returned
            // The prospective decision, from the facts before any write.
            const receipt = current.created
              ? yield* InterlinkPeerReceipts.receiptOf(db, current.peer_service!, current.id)
              : undefined
            const transcript = current.created
              ? yield* InterlinkPeerReceipts.transcriptOf(db, current, current.peer_service!)
              : "none"
            const prospective =
              receipt?.decision === "pending"
                ? InterlinkPeerReceipts.startDecision(current, transcript).type
                : undefined
            if (prospective === "pending" || prospective === "conflict")
              return { type: "refused", why: "start-pending" } satisfies Returned as Returned
            const decision = prospective ?? receipt?.decision
            const recordedClose = yield* recorded(current.id, "close")
            const predecessor = { ...current, ...(decision === undefined ? {} : { receipt: decision }) } as const
            const verified = true
            const due = InterlinkPeerScope.reportDue(predecessor, scope, recordedClose)
            const writable = InterlinkPeerScope.reportWritable(predecessor, scope, recordedClose, verified)
            // Due but blocked (a user withdrawal whose finisher has not run): nothing is written, retryably.
            if (due && !writable && (decision === undefined || decision === "accepted"))
              return { type: "refused", why: "earlier-close" } satisfies Returned as Returned
            const settled = receipt === undefined ? undefined : yield* holderSettle(current, at, facts)
            if (current.created && settled?.decision !== "accepted")
              return { type: "refused", why: "not-accepted" } satisfies Returned as Returned
            const origin = yield* originOf(current)
            if (origin === undefined) return { type: "refused", why: "not-accepted" } satisfies Returned as Returned
            const source: TaskState = InterlinkPeerItems.taskState(current, port.stamp)
            const options = { ...(reset === undefined ? {} : { pairReset: reset.at }) }
            const built = yield* assemble(
              current,
              input.kind === "return"
                ? {
                    kind: "return",
                    payload: {
                      taskID: current.id,
                      text: input.prompt,
                      reportedAt: port.stamp(at),
                      sourceState: source,
                      originDecision: origin,
                    },
                  }
                : {
                    kind: "message",
                    payload: {
                      type: "holder-citation",
                      taskID: current.id,
                      text: input.prompt,
                      delivery: input.delivery ?? "steer",
                      sourceState: source,
                      originDecision: origin,
                    },
                  },
              at,
              attestation,
              input.kind === "return" ? options : { ...options, period: settings.ordinaryPeriodMs },
            )
            // ACF: CP-ocp-113 (slice 8): over N's item bound, the agent's own text is what to change. A start's settlement
            // above commits with this refusal (the doc above); a shortened resend finds it settled and goes on.
            if (built === "too-large") return { type: "refused", why: "too-large" } satisfies Returned as Returned
            // A missing part: none here for a row K's receive wrote (its host is the authenticated member's).
            if (built === undefined) return { type: "refused", why: "not-ready" } satisfies Returned as Returned
            // History in order at B: the predecessor's report first, built from the facts it closed with.
            if (due) {
              const report = yield* build(current, reportBody(current, origin, at), at, attestation)
              if (report !== undefined) {
                yield* insert(current, report, "close", "owed", at)
                yield* clearMarker(current.id)
              }
            }
            if (input.kind === "citation") {
              yield* insert(current, built, `message:${built.id}`, "owed", at, input.call)
              yield* InterlinkPeerScope.mark
              return { type: "cited", id: built.id } satisfies Returned as Returned
            }
            const measurement = (yield* rowPart.measured(current.recipient_session, [current])).get(current.id)!
            const closed = yield* db
              .update(InterlinkSql.InterlinkTable)
              .set({ state: "returned", return_id: built.id, time_closed: at, ...measurement })
              .where(
                and(eq(InterlinkSql.InterlinkTable.id, task), eq(InterlinkSql.InterlinkTable.kind, "task"), closable),
              )
              .returning({ id: InterlinkSql.InterlinkTable.id })
              .get()
              .pipe(Effect.orDie)
            if (closed === undefined) return { type: "not-closable" } satisfies Returned as Returned
            yield* insert(current, built, "return", "owed", at, input.call)
            yield* InterlinkPeerScope.mark
            return { type: "returned", id: built.id } satisfies Returned as Returned
          }),
        peer,
      )
      if (InterlinkPeerScope.busyRead(result)) return { type: "refused", why: "busy" } satisfies Returned as Returned
      const settled = result as Returned
      if (reset !== undefined && (settled.type === "returned" || settled.type === "cited")) reset.done()
      return settled
    })

    /**
     * The backstop (K 2.8.3 item 3; slice 5): from `classified`, in every state, each closed peer task or undeliverable
     * peer message the report table says is due and that carries no marker gets one, in its own transaction, and the
     * worker writes it. It catches a close no marker reached, such as one committed by a build that had none. A start
     * whose receipt settled other than `accepted` owes nothing, so it is never marked (K-CTL-7).
     */
    const backstop = Effect.fnUntraced(function* () {
      const rows = yield* db
        .select()
        .from(Rows)
        .where(
          and(
            sql`${Rows.sender_session} IS NULL`,
            sql`${Rows.peer_service} IS NOT NULL`,
            sql`${Rows.owed} IS NULL`,
            inArray(Rows.kind, ["task", "message"]),
            or(inArray(Rows.state, ["stopped", "closed", "cancelled"]), eq(Rows.admitted, "undeliverable")),
          ),
        )
        .all()
        .pipe(Effect.orDie)
      let marked = 0
      for (const row of rows) {
        const read = yield* factsOf(row)
        if (!InterlinkPeerScope.reportDue(read.facts, read.scope, read.recorded)) continue
        yield* atomically(
          Effect.gen(function* () {
            yield* db
              .update(Rows)
              .set({ owed: { type: "report" } })
              .where(and(eq(Rows.id, row.id), sql`${Rows.owed} IS NULL`))
              .run()
              .pipe(Effect.orDie)
            yield* InterlinkPeerScope.mark
          }),
        )
        marked++
      }
      return marked
    })

    /**
     * The duty's size (CP 2.12 item 4; slice 7): peer rows `reportDue` says owe a report, blocked and parked ones
     * included, marked or not. `peers` counts it; the rollback-completion predicate requires none.
     */
    const due = Effect.fnUntraced(function* () {
      const rows = yield* db
        .select()
        .from(Rows)
        .where(
          and(
            sql`${Rows.sender_session} IS NULL`,
            sql`${Rows.peer_service} IS NOT NULL`,
            inArray(Rows.kind, ["task", "message"]),
            or(inArray(Rows.state, ["stopped", "closed", "cancelled"]), eq(Rows.admitted, "undeliverable")),
          ),
        )
        .all()
        .pipe(Effect.orDie)
      let owed = 0
      for (const row of rows) {
        const read = yield* factsOf(row)
        if (InterlinkPeerScope.reportDue(read.facts, read.scope, read.recorded)) owed++
      }
      return owed
    })

    return { peerRow, recorded, writeReport, holderSettle, failureNotices, recordSettlement, byCall, backstop, due }
  })

export type Part = Effect.Success<ReturnType<typeof make>>
