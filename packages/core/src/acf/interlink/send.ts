export * as InterlinkSend from "./send.js"

import { and, eq, or, sql } from "drizzle-orm"
import { Cause, Deferred, Effect } from "effect"
import { Agent } from "../../agent.js"
import { SessionInbox } from "../../session/inbox.js"
import { SessionMessage } from "../../session/message.js"
import { SessionSchema } from "../../session/schema.js"
import { InterlinkSql } from "./tables.js"
import { InterlinkText } from "./text.js"
import {
  Table,
  Refused,
  OPEN,
  type ID,
  type SessionID,
  type Row,
  type Interface,
  type Notified,
  type Receipt,
} from "./contract.js"
import type { InterlinkBase } from "./base.js"
import type { InterlinkRows } from "./rows.js"
import type { ContextID } from "./network/contract.js"
import { InterlinkPeerInputs } from "./peer/inputs.js"
import { InterlinkPeerOutbox } from "./peer/outbox.js"
import { InterlinkPeerScope } from "./peer/scope.js"

// Sending and closing: tasks and messages, returns, cancels (and finishing an unfinished one), and a new
// session's first task. One of the AcfInterlink service's parts (CP-ocp-103); service.ts composes them.

export const make = (base: InterlinkBase.Part, rowPart: InterlinkRows.Part) =>
  Effect.gen(function* () {
    const db = base.db
    const store = base.store
    const sessions = base.sessions
    const state = base.state
    const ensure = base.ensure
    const now = base.now
    const atomically = base.atomically
    const row = rowPart.row
    const byCall = rowPart.byCall
    const presence = rowPart.presence
    const settle = rowPart.settle
    const undeliverable = rowPart.undeliverable
    const admitInGate = rowPart.admitInGate
    const admitUnder = rowPart.admitUnder
    const wakeOrCollect = rowPart.wakeOrCollect
    const receipt = rowPart.receipt
    const inputPayload = rowPart.inputPayload
    const insert = rowPart.insert
    const inserted = rowPart.inserted
    const measured = rowPart.measured
    const closeTasks = rowPart.closeTasks
    const withdraw = rowPart.withdraw
    const discharge = rowPart.discharge
    const cancelInbox = rowPart.cancelInbox
    const notice = rowPart.notice
    const tellOnce = rowPart.tellOnce
    const admitAll = rowPart.admitAll
    // ACF: CP-ocp-113 (slice 3): the outbox's first part, at B.
    const outbox = yield* InterlinkPeerOutbox.make(base, rowPart)
    const deliver: Interface["deliver"] = Effect.fn("AcfInterlink.deliver")(function* (input) {
      yield* ensure
      const delivery = input.delivery ?? (input.kind === "task" ? "queue" : "steer")
      const at = yield* now
      const id = SessionMessage.ID.create()
      const started = new Set<SessionID>()
      const written = yield* Effect.uninterruptible(
        state.ordering.withLock(
          Effect.gen(function* () {
            if (input.kind === "task" && (yield* state.ordering.stopped(input.recipient)))
              return yield* new Refused({ message: InterlinkText.refusal.stopping })
            // The row and the follow-up it counts are one transaction, so a crash between them cannot lose the count.
            yield* atomically(
              Effect.gen(function* () {
                const won = yield* inserted({
                  id,
                  schema_version: InterlinkSql.SCHEMA_VERSION,
                  kind: input.kind,
                  task: input.kind === "task" ? null : (input.task ?? null),
                  sender_session: input.sender.sessionID,
                  sender_message: input.sender.messageID,
                  sender_call: input.sender.callID,
                  sender_identity: input.sender.identity,
                  recipient_session: input.recipient,
                  created: false,
                  payload: inputPayload({
                    kind: input.kind,
                    sender: input.sender,
                    task: input.kind === "task" ? id : input.task,
                    prompt: input.prompt,
                    description: input.description,
                    delivery,
                    at,
                    child: input.child,
                  }),
                  admitted: "pending",
                  state: input.kind === "task" ? OPEN : null,
                  followups: 0,
                  time_created: at,
                })
                // Counted only for the write that won the sender triple: a concurrent execution of the same call made
                // one effect, so it is one follow-up (SH-02).
                if (won && input.followup && input.task !== undefined)
                  yield* db
                    .update(Table)
                    .set({ followups: sql`${Table.followups} + 1` })
                    .where(and(eq(Table.id, input.task), eq(Table.state, OPEN)))
                    .run()
                    .pipe(Effect.orDie)
              }),
            )
            // A lost sender triple leaves no row under `id`: undefined, then the earlier row is finished below.
            return yield* admitInGate(input.recipient, id, undefined, started)
          }),
        ),
      )
      if (written === undefined) {
        // A concurrent execution of the same call won the unique sender triple (L-076): finish its row instead.
        const earlier = yield* byCall(input.sender)
        if (earlier !== undefined) return yield* resume(earlier)
      }
      if (written?.admitted === "undeliverable")
        return yield* new Refused({ message: InterlinkText.refusal.recipientGone(input.recipient) })
      return yield* receipt(written, false, undefined, started.has(input.recipient))
    })

    /** A task's state as one conditional write; returns whether this write closed it. */
    const closable = or(
      eq(Table.state, OPEN),
      eq(Table.state, "stopped"),
      and(eq(Table.state, "closed"), eq(Table.reason, "no return tool")),
    )

    /**
     * ACF: CP-ocp-113 (K 3.5). The holder's return on a peer task: K's one transaction (`recordSettlement`) closes the task
     * by native `closable` and writes the outbound `return`; `undefined` when the task was not closable, as `answer`
     * reports it, so the tool's conversion path runs; a refusal names why nothing was written.
     */
    const answerRemote = Effect.fnUntraced(function* (input: Parameters<Interface["answer"]>[0]) {
      const result = yield* outbox.recordSettlement(
        input.task,
        {
          kind: "return",
          prompt: input.prompt,
          call: { message: input.sender.messageID, call: input.sender.callID },
        },
        closable,
      )
      if (result.type === "not-closable") return undefined
      if (result.type === "refused")
        return yield* new Refused({ message: InterlinkText.refusal.remoteReturn(input.task, result.why) })
      const current = (yield* outbox.peerRow(input.task))!
      return {
        id: result.id,
        kind: result.type === "existing" ? (result.kind as Receipt["kind"]) : "return",
        recipient: (current.peer_session ?? "") as SessionID,
        task: input.task,
        closed: result.type !== "existing" || result.kind === "return",
        state: "pending",
        repeated: result.type === "existing",
      } satisfies Receipt
    })

    const answer: Interface["answer"] = Effect.fn("AcfInterlink.answer")(function* (input) {
      yield* ensure
      const task = yield* row(input.task)
      if (task === undefined || task.kind !== "task")
        return yield* new Refused({ message: InterlinkText.refusal.unknownTask(input.task) })
      if (task.recipient_session !== input.sender.sessionID)
        return yield* new Refused({ message: InterlinkText.refusal.notHolder(input.task) })
      // ACF: CP-ocp-113 (K 3.5): a peer task's return goes to its caller's service; the caller check below is local.
      // Below `stored` K reads none of its tables: refused with K's state, never the native path (the C1 amendment).
      if (InterlinkPeerScope.peerInput(task)) {
        const unready = InterlinkPeerScope.unready(base.peer)
        if (unready !== undefined)
          return yield* new Refused({ message: InterlinkText.refusal.peerUnready(input.task, unready) })
        return yield* answerRemote(input)
      }
      const caller = task.sender_session
      if (caller === null || (yield* store.get(caller)) === undefined)
        return yield* new Refused({ message: InterlinkText.refusal.callerDeleted(input.task) })
      const at = yield* now
      const id = SessionMessage.ID.create()
      const delivery = input.delivery ?? "steer"
      // The winner is decided here, with the return row, in one transaction.
      const won = yield* db
        .transaction(
          () =>
            Effect.gen(function* () {
              // The window ends at this close (MF-04): the read shares the closing transaction, which holds the
              // database's only connection permit, so no recipient row commits between them. The returner is the
              // recipient, so its own response is in the window it measures.
              const current = (yield* row(input.task)) ?? task
              const measurement = (yield* measured(current.recipient_session, [current])).get(current.id)!
              const closed = yield* db
                .update(Table)
                .set({ state: "returned", return_id: id, time_closed: at, ...measurement })
                .where(and(eq(Table.id, input.task), eq(Table.kind, "task"), closable))
                .returning({ id: Table.id })
                .get()
                .pipe(Effect.orDie)
              if (closed === undefined) return false
              yield* insert({
                id,
                schema_version: InterlinkSql.SCHEMA_VERSION,
                kind: "return",
                task: input.task,
                sender_session: input.sender.sessionID,
                sender_message: input.sender.messageID,
                sender_call: input.sender.callID,
                sender_identity: input.sender.identity,
                recipient_session: caller,
                created: false,
                payload: inputPayload({
                  kind: "return",
                  sender: input.sender,
                  task: input.task,
                  prompt: input.prompt,
                  description: input.description,
                  delivery,
                  at,
                }),
                admitted: "pending",
                followups: 0,
                time_created: at,
              })
              return true
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie)
      if (!won) return undefined
      const started = new Set<SessionID>()
      const admitted = yield* Effect.uninterruptible(admitUnder(caller, id, undefined, started))
      return yield* receipt(admitted, false, true, started.has(caller))
    })

    /**
     * ACF: CP-ocp-113 (C23, K 2.8.5): the one shared marker predicate chooses the read. A peer row's input counts only
     * as its own (`ownInput`), and a conflicting or missing one reads as absent; a native row reads bare presence.
     * Called inside the recipient's gate its caller holds; takes none.
     */
    const ownOrAbsent = (recipient: SessionID, current: Row) =>
      InterlinkPeerInputs.ownInput(
        base.db,
        base.inbox,
        presence,
        recipient,
        current,
        InterlinkPeerInputs.expectOf(current),
      )
    const inputOf = (recipient: SessionID, current: Row) =>
      InterlinkPeerScope.peerInput(current)
        ? ownOrAbsent(recipient, current).pipe(
            Effect.map((own) => (own.type === "own" ? own.found : ({ type: "absent" } as const))),
          )
        : presence(recipient, current.id)

    /**
     * Finishes a cancel's owed recipient side (§2.4a) from native presence, in the recipient's gate: an input still
     * waiting is withdrawn natively, one gone is withdrawn here, and one the recipient read (native promotion may have
     * read it at any point after the close) is told, with the text the close recorded. The discharge shares the
     * transaction of what it decides, so a failure leaves the fact for the next finisher. Never called for a first task
     * still under preparation: only that task's own first-task step may read its input's absence as final.
     *
     * ACF: CP-ocp-113 (C23, K 2.8.5). For a peer row, the input under its ID counts only with the row's own origin
     * (`ownInput`): a replacement or conflicting input is never cancelled, settled or told about; the row is withdrawn
     * and discharged as for absence. Native rows read bare presence, as before.
     */
    const finishCancel = Effect.fnUntraced(function* (recipient: SessionID, current: Row) {
      const text = current.owed?.type === "cancel" ? current.owed.text : InterlinkText.notice.cancelled(current.id)
      const found = yield* inputOf(recipient, current)
      if (found.type === "transcript")
        return yield* atomically(
          Effect.gen(function* () {
            yield* settle(current.id, found)
            const told = yield* tellOnce({ kind: "cancelled", recipient, task: current.id, text, passive: false })
            yield* discharge(current.id, "cancel")
            return told
          }),
        )
      // Its own transaction: native, so it cannot join ours. If it fails, the owed fact stays.
      if (found.type === "inbox") yield* cancelInbox(recipient, current.id)
      yield* atomically(Effect.all([withdraw(current.id), discharge(current.id, "cancel")], { discard: true }))
      return undefined
    })

    /** A cancel's recipient side still owed, and not a first task under preparation (that is its first-task step's). */
    const unfinishedCancel = (current: Row) =>
      current.kind === "task" && current.owed?.type === "cancel" && current.admitted !== "pending"

    /**
     * What a cancel decided: a noop changed no task (it may still have finished an earlier cancel's owed effect).
     * `first` marks a first task whose owed cancel is its first-task step's to finish.
     */
    type Withdrawal = { readonly type: "noop" | "closed"; readonly decided?: Notified; readonly first?: boolean }

    /**
     * §2.8 cancel, classified and acted on in the recipient's gate from the row and native presence. Used by a
     * caller's own cancel and by a caller's deletion; `notify` is the text a recipient that read the task is told. Each
     * winning close either finishes the recipient side in its own transaction (an unread input withdrawn, a read one
     * told) or records it as owed there (§2.4a).
     */
    const withdrawIn = Effect.fnUntraced(function* (task: ID, close: { readonly reason?: string }, notify: string) {
      const first = yield* row(task)
      if (first === undefined) return { type: "noop" } satisfies Withdrawal
      const recipient = first.recipient_session
      return yield* SessionInbox.serialized(
        recipient,
        Effect.gen(function* () {
          const current = yield* row(task)
          if (current === undefined) return { type: "noop" } satisfies Withdrawal
          if (current.state !== OPEN) {
            // A repeated cancel is a finisher of what an earlier one still owes.
            if (current.owed?.type === "cancel" && current.admitted === "pending")
              return { type: "noop", first: true } satisfies Withdrawal
            if (!unfinishedCancel(current)) return { type: "noop" } satisfies Withdrawal
            const decided = yield* finishCancel(recipient, current)
            return { type: "noop", ...(decided === undefined ? {} : { decided }) } satisfies Withdrawal
          }
          if (current.admitted === "pending") {
            // ACF: CP-ocp-113 (C23, K 2.8.5): a peer row settles only from its own input; a conflicting one makes the
            // row undeliverable, untouched itself, and this cancel then finds the task already closed.
            if (InterlinkPeerScope.peerInput(current)) {
              const own = yield* ownOrAbsent(recipient, current)
              if (own.type === "own") yield* settle(task, own.found)
              if (own.type === "conflict") yield* undeliverable(task, "conflicting input")
            } else {
              const found = yield* presence(recipient, task)
              if (found.type !== "absent") yield* settle(task, found)
            }
          }
          // Stable for this section: native admission and promotion both take this gate.
          const fresh = (yield* row(task))!
          const at = yield* now
          // The one conditional write that decides the cancel. A return does not take this gate and may close the task
          // between the read above and this write; only the write's winner withdraws, tells, records or reports a
          // closure (A1-02). A losing cancel changes nothing and its receipt says the task was already closed. It always
          // runs in a transaction with what it decides, so its measurement ends at the close (MF-04).
          const closeTask = (owed?: InterlinkSql.Owed) =>
            closeTasks(
              {
                state: "cancelled",
                time_closed: at,
                ...(close.reason === undefined ? {} : { reason: close.reason }),
                ...(owed === undefined ? {} : { owed }),
              },
              eq(Table.id, task),
            ).pipe(Effect.map((closed) => closed.length > 0))
          const owed = { type: "cancel", text: notify } satisfies InterlinkSql.Owed
          const outcome = (won: boolean): Withdrawal => ({ type: won ? "closed" : "noop" })
          if (fresh.admitted === "pending") {
            // No inbox entry: withdrawn with the close. A new session's first task still under preparation is decided
            // as a task only and its recipient side is owed: its first-task step settles the input from native
            // presence once the preparation ends (§2.4), whatever native promotion did meanwhile.
            const preparing = fresh.created && fresh.payload?.type === "user"
            const won = yield* atomically(
              Effect.gen(function* () {
                const won = yield* closeTask(preparing ? owed : undefined)
                if (won && !preparing) yield* withdraw(task)
                return won
              }),
            )
            return outcome(won)
          }
          if (fresh.admitted === "admitted") {
            // The native cancellation is its own transaction, so the close records it as owed; it is finished here
            // and, if this fails, by a repeated cancel, the reconcile or boot, from native presence (`finishCancel`).
            const won = yield* atomically(closeTask(owed))
            if (!won) return outcome(won)
            const decided = yield* finishCancel(recipient, (yield* row(task))!)
            return { type: "closed", ...(decided === undefined ? {} : { decided }) } satisfies Withdrawal
          }
          if (fresh.admitted === "read") {
            // The closure and its notice are decided together, so a closure always has its notice.
            const decided = yield* atomically(
              Effect.gen(function* () {
                if (!(yield* closeTask())) return undefined
                return yield* notice({ kind: "cancelled", recipient, task, text: notify, passive: false })
              }),
            )
            return decided === undefined
              ? ({ type: "noop" } satisfies Withdrawal)
              : ({ type: "closed", decided: { recipient, id: decided } } satisfies Withdrawal)
          }
          // Withdrawn or undeliverable already: nothing reaches the recipient, so nothing is owed.
          return outcome(yield* atomically(closeTask()))
        }),
      )
    })

    const cancel: Interface["cancel"] = Effect.fn("AcfInterlink.cancel")(function* (input) {
      yield* ensure
      const task = yield* row(input.task)
      if (task === undefined || task.kind !== "task")
        return yield* new Refused({ message: InterlinkText.refusal.unknownTask(input.task) })
      if (task.sender_session !== input.sender.sessionID)
        return yield* new Refused({ message: InterlinkText.refusal.notCaller(input.task) })
      const decided = yield* cancelEntry(
        input.task,
        {},
        InterlinkText.notice.cancelled(input.task, input.reason),
        false,
      )
      const after = yield* receipt(yield* row(input.task), false)
      return { ...after, kind: "cancel", task: input.task, closed: decided.type === "closed" }
    })

    /**
     * ACF: CP-ocp-113 (C6, K 3.6 step 3). The shared cancel entry: `cancel`'s body, factored with its party check left
     * to each caller (a caller's own cancel, a caller's deletion, a peer's cancel, the end's sweep). `peer` is the
     * caller's reading of the shared marker predicate on the row it checked.
     */
    const cancelEntry = Effect.fnUntraced(function* (
      task: ID,
      close: { readonly reason?: string },
      notify: string,
      peer: boolean,
    ) {
      const decided = yield* Effect.uninterruptible(withdrawIn(task, close, notify))
      yield* admitAll([decided.decided])
      // An owed first task with no first-task step running here (one failed, say) is finished now, outside the gate,
      // by that step; one still running finishes it itself, so the cancel never waits on its preparation.
      if (finishing.has(task)) return decided
      if (decided.first) {
        const current = yield* row(task)
        if (current !== undefined) yield* finishFirst(current)
        return decided
      }
      // ACF: CP-ocp-113 (C16 condition 3): for a peer row, from the row's facts after the close. A first winning cancel
      // of a preparing row returns plain `closed` (`withdrawIn`'s preparing branch), so `decided.first` misses it.
      if (peer) {
        const current = yield* row(task)
        if (current !== undefined && first(current) && current.admitted === "pending") yield* finishFirst(current)
      }
      return decided
    })
    /**
     * §2.4 step 5.4: the first task's settlement from native presence, under the Stop ordering lock and in the new
     * session's gate. A Stop or a cancel during the prompt's preparation decided the task; this settles the input.
     */
    const settleFirst = (sessionID: SessionID, id: ID, collect?: Set<SessionID>, started?: Set<SessionID>) =>
      state.ordering.withLock(
        SessionInbox.serialized(
          sessionID,
          Effect.gen(function* () {
            const current = yield* row(id)
            if (current === undefined) return { row: current }
            // A cancel decided during the preparation owes its recipient side (§2.4a), finished from presence here
            // whatever native promotion did before this step: the preparation has ended, so absence is final (CF-01).
            if (current.state === "cancelled" && (current.owed?.type === "cancel" || current.admitted === "pending")) {
              const told = yield* finishCancel(sessionID, current)
              return { row: yield* row(id), ...(told === undefined ? {} : { notify: told.id }) }
            }
            if (current.admitted !== "pending") return { row: current }
            // ACF: CP-ocp-113 (C23, K 2.8.5): a peer start's first input counts only as its own; a conflicting one is
            // never settled or woken for: open, the row is undeliverable; closed, withdrawn, as for absence.
            const own = InterlinkPeerScope.peerInput(current) ? yield* ownOrAbsent(sessionID, current) : undefined
            const found =
              own === undefined
                ? yield* presence(sessionID, id)
                : own.type === "own"
                  ? own.found
                  : ({ type: "absent" } as const)
            if (current.state === OPEN) {
              if (found.type === "absent") {
                yield* undeliverable(id, own?.type === "conflict" ? "conflicting input" : "the first prompt failed")
                return { row: yield* row(id) }
              }
              yield* settle(id, found)
              const session = yield* store.get(sessionID)
              if (
                found.type === "inbox" &&
                session !== undefined &&
                !session.revert &&
                !(yield* state.ordering.stopped(sessionID))
              )
                yield* wakeOrCollect(sessionID, collect, started)
              return { row: yield* row(id) }
            }
            // Stopped (or otherwise closed): the input stays readable beside the Stop notice, with no wake; one the
            // preparation never admitted is withdrawn.
            if (found.type === "absent") {
              yield* withdraw(id)
              return { row: yield* row(id) }
            }
            yield* settle(id, found)
            return { row: yield* row(id) }
          }),
        ),
      )

    /**
     * ACF: CP-ocp-113 (C16, K 2.4a): the finisher guard, for a peer row's first task. It forbids a fresh preparation
     * of an open row, and nothing else. A closed row's pending input settles natively in every scope state. An ended
     * or older-lifetime open row is closed first (`withdrawIn` with K's relationship-end reason, its decided notice
     * admitted with `collect`), then finished natively from the re-read row, which creates and prompts nothing. An
     * open row prepares only after one short authorization transaction under N's validated snapshot finds the scope
     * `valid` in the row's own lifetime, with its stored pair; otherwise (below `classified`, no `active` fact, `held`,
     * busy, or no N read) it stays `pending` for the re-trigger. It holds no gate or lock across the preparation, and
     * never calls `finishFirst`: it runs inside that task's single flight.
     */
    const finisherGuard = Effect.fnUntraced(function* (current: Row, collect?: Set<SessionID>) {
      type Verdict = { readonly go: Row; readonly stay?: undefined } | { readonly go?: undefined; readonly stay: Row }
      if (current.state !== OPEN) return { go: current } satisfies Verdict as Verdict
      const peer = base.peer
      if (!InterlinkPeerScope.classified(peer.readiness) || peer.fact.type !== "active")
        return { stay: current } satisfies Verdict as Verdict
      const own = yield* InterlinkPeerInputs.peerOf(db, current.id)
      const service = own?.peer_service ?? null
      const context = own?.peer_context ?? null
      const epoch = own?.peer_epoch ?? null
      if (service === null || context === null || epoch === null) return { stay: current } satisfies Verdict as Verdict
      const scope = yield* InterlinkPeerScope.scopeOf(db, service, context)
      if (scope === undefined) return { stay: current } satisfies Verdict as Verdict
      if (scope.state === "ended" || epoch < scope.epoch) {
        const decided = yield* Effect.uninterruptible(
          withdrawIn(
            current.id,
            { reason: InterlinkPeerScope.RELATIONSHIP_ENDED },
            InterlinkText.notice.relationshipEnded(current.id),
          ),
        )
        yield* admitAll([decided.decided], collect)
        const after = yield* row(current.id)
        return (after === undefined ? { stay: current } : { go: after }) satisfies Verdict as Verdict
      }
      const key = InterlinkPeerScope.scopeKey(service, context)
      const validity = peer.validity
      if (scope.state !== "valid" || validity === undefined) return { stay: current } satisfies Verdict as Verdict
      const authorized = yield* InterlinkPeerScope.peerTx(
        atomically,
        validity(service, context as ContextID),
        (snapshot) =>
          InterlinkPeerScope.scopeOf(db, service, context).pipe(
            Effect.map(
              (fence) =>
                fence !== undefined &&
                fence.state === "valid" &&
                fence.epoch === epoch &&
                snapshot.value.type === "valid" &&
                snapshot.value.admission === fence.admission &&
                snapshot.value.ownAdmission === fence.own_admission,
            ),
          ),
        peer,
      )
      if (authorized === true) {
        yield* InterlinkPeerScope.sampled(peer, key, epoch)
        return { go: current } satisfies Verdict as Verdict
      }
      // Busy, held, ended or a changed pair: the reread applies it through the fence, and the re-trigger re-drives.
      peer.samples.delete(key)
      yield* InterlinkPeerScope.reread(peer, key)
      return { stay: current } satisfies Verdict as Verdict
    })

    /**
     * §2.4 steps 4-5 from the row's own retained facts, idempotently: the session under its pre-allocated ID unless it
     * exists, the first prompt (first admission wins by ID, so a repeat finds the first), then the settlement in the
     * new session's gate. Used by a first execution, by a re-executed call and at boot. A session that was created and
     * has since been deleted is never recreated.
     */
    const finishOnce = Effect.fnUntraced(function* (id: ID, collect?: Set<SessionID>, started?: Set<SessionID>) {
      const read = yield* row(id)
      // Only a pending first input needs finishing; anything else was already settled or refused.
      if (read === undefined || read.admitted !== "pending") return read
      // ACF: CP-ocp-113 (C16, K 2.4a): a peer row passes the finisher guard first; native rows are unchanged.
      const guarded = InterlinkPeerScope.peerInput(read) ? yield* finisherGuard(read, collect) : { go: read }
      if (guarded.go === undefined) return guarded.stay
      const current = guarded.go
      const sessionID = current.recipient_session
      const create = current.payload?.create
      const exists = (yield* store.get(sessionID)) !== undefined
      if (!exists) {
        if (current.state === OPEN && current.created_at !== null) {
          // Created, then deleted: never recreated.
          yield* undeliverable(id, "deleted")
          return yield* row(id)
        }
        if (current.state !== OPEN || create === undefined || current.payload === null) {
          // Decided before its session existed (a cancel or a Stop), or deleted after: nothing is created, and a
          // cancel's owed recipient side ends with the withdrawal.
          yield* atomically(Effect.all([withdraw(id), discharge(id, "cancel")], { discard: true }))
          return yield* row(id)
        }
        // Top-level, under the pre-allocated ID; provenance stays out of session metadata, which children inherit.
        yield* sessions
          .create({
            id: sessionID,
            location: create.location,
            agent: Agent.ID.make(create.agent),
            ...(create.model === undefined ? {} : { model: create.model }),
          })
          .pipe(Effect.orDie)
      }
      // A task already decided has no prompt to run: after a restart its input is wherever the first preparation left
      // it, and the settlement below decides from that presence.
      if (current.state === OPEN && current.payload !== null)
        // Outside both locks: it takes the gate itself and its preparation awaits activation and prompt hooks.
        // The first task always queues and never wakes here.
        yield* sessions
          .prompt({
            sessionID,
            id,
            text: current.payload.text,
            metadata: current.payload.metadata,
            delivery: "queue",
            resume: false,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Interlink first task was not admitted", { sessionID, id }).pipe(
                Effect.annotateLogs({ cause: Cause.pretty(cause) }),
              ),
            ),
          )
      const settled = yield* Effect.uninterruptible(settleFirst(sessionID, id, collect, started))
      if (settled.notify !== undefined) yield* admitAll([{ recipient: sessionID, id: settled.notify }], collect)
      return settled.row
    })

    /**
     * One finisher per first task in this process (MF-01). A second finisher, from a re-executed call or boot, waits
     * for the running one, without any lock or gate, and then finishes from the row that one left: so a cancel or a
     * Stop decided during the first preparation is settled by that preparation's own outcome. One service per home
     * makes the process the whole scope; after a restart no earlier preparation can still admit.
     */
    const finishing = new Map<ID, Deferred.Deferred<void>>()
    const finishFirst = (
      current: Row,
      collect?: Set<SessionID>,
      started?: Set<SessionID>,
    ): Effect.Effect<Row | undefined> =>
      Effect.suspend(() => {
        const running = finishing.get(current.id)
        if (running !== undefined)
          return Deferred.await(running).pipe(
            Effect.andThen(Effect.suspend(() => finishFirst(current, collect, started))),
          )
        const done = Deferred.makeUnsafe<void>()
        finishing.set(current.id, done)
        return finishOnce(current.id, collect, started).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              finishing.delete(current.id)
              return Deferred.succeed(done, undefined)
            }),
          ),
        )
      })

    const start: Interface["start"] = Effect.fn("AcfInterlink.start")(function* (input) {
      yield* ensure
      const at = yield* now
      const id = SessionMessage.ID.create()
      const sessionID = SessionSchema.ID.create()
      const payload = inputPayload({
        kind: "task",
        sender: input.sender,
        task: id,
        prompt: input.prompt,
        description: input.description,
        delivery: "queue",
        at,
      })
      // The row first, with its payload: a crash after this leaves a pending new-session task boot can settle.
      yield* insert({
        id,
        schema_version: InterlinkSql.SCHEMA_VERSION,
        kind: "task",
        sender_session: input.sender.sessionID,
        sender_message: input.sender.messageID,
        sender_call: input.sender.callID,
        sender_identity: input.sender.identity,
        recipient_session: sessionID,
        created: true,
        payload: {
          ...payload,
          type: "user",
          create: {
            location: input.location,
            agent: input.agent,
            ...(input.model === undefined ? {} : { model: input.model }),
          },
        },
        admitted: "pending",
        state: OPEN,
        followups: 0,
        time_created: at,
      })
      const written = yield* row(id)
      if (written === undefined || written.recipient_session !== sessionID) {
        const earlier = yield* byCall(input.sender)
        if (earlier !== undefined) return yield* resume(earlier)
        return yield* Effect.die(new Error("Interlink row vanished after its write"))
      }
      const started = new Set<SessionID>()
      const settled = yield* finishFirst(written, undefined, started)
      if (settled?.admitted === "undeliverable")
        return yield* new Refused({ message: InterlinkText.refusal.firstFailed(sessionID) })
      return yield* receipt(settled, false, undefined, started.has(sessionID))
    })

    /** A new-session task's first input: still to be created and prompted, or already decided. */
    const first = (current: Row) => current.created && current.payload?.type === "user"

    /**
     * Finishes a re-executed call's admission from its row (L-076). A new session's first task resumes on the first-task
     * path (A1-03): never as a synthetic, and never "deleted" for a session not yet created. Any outcome that did not
     * reach the recipient is refused with its reason, never reported as accepted.
     */
    const resume: Interface["resume"] = Effect.fn("AcfInterlink.resume")(function* (current) {
      const recipient = current.recipient_session
      const started = new Set<SessionID>()
      const after =
        first(current) && current.admitted === "pending"
          ? yield* finishFirst(current, undefined, started)
          : yield* Effect.uninterruptible(admitUnder(recipient, current.id, undefined, started))
      if (after?.admitted === "undeliverable")
        return yield* new Refused({
          message:
            first(current) && after.admitted_reason !== "deleted"
              ? InterlinkText.refusal.firstFailed(recipient)
              : InterlinkText.refusal.recipientGone(recipient),
        })
      if (after?.admitted === "withdrawn")
        return yield* new Refused({ message: InterlinkText.refusal.withdrawn(current.id, recipient) })
      return yield* receipt(after, true, current.kind === "return" ? true : undefined, started.has(recipient))
    })

    return {
      deliver,
      closable,
      answer,
      finishCancel,
      unfinishedCancel,
      withdrawIn,
      cancel,
      cancelEntry,
      settleFirst,
      finishOnce,
      finishing,
      finishFirst,
      start,
      first,
      resume,
      outbox,
    }
  })

export type Part = Effect.Success<ReturnType<typeof make>>
