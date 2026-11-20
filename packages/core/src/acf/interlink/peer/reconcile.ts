export * as InterlinkPeerReconcile from "./reconcile.js"

import { and, asc, eq, gt, inArray, isNull, ne, sql } from "drizzle-orm"
import { Cause, Effect, Option } from "effect"
import { InterlinkSql } from "../tables.js"
import { InterlinkText } from "../text.js"
import type { Notified, SessionID } from "../contract.js"
import type {
  ContextID,
  FinalDecision,
  PerTaskAnswer,
  QueryObservation,
  ReconcileQuery,
  ServiceID,
  TaskSnapshot,
} from "../network/contract.js"
import type { InterlinkBase } from "../base.js"
import type { InterlinkRows } from "../rows.js"
import type { InterlinkPeerDispatch } from "./dispatch.js"
import { InterlinkPeerMerge } from "./merge.js"
import { InterlinkPeerScope } from "./scope.js"
import { InterlinkPeerTables } from "./tables.js"

// ACF: CP-ocp-113 (K 4.4; slice 5). Reconciliation on contact at A: a round is marked due on a scope with unsettled
// candidates (contact after a gap, a new boot identity, an unsettled candidate, this service's resume, a changed
// endpoint), its pages are asked of B by N's `query`, one in flight per peer, and each page's answers are merged in
// one transaction, with one notice per caller session. Progress is kept until every candidate is answered.

const Out = InterlinkPeerTables.OutboxTable
const Scopes = InterlinkPeerTables.ScopeTable
const Native = InterlinkSql.InterlinkTable
type OutRow = InterlinkPeerDispatch.OutRow

/** K 4.4: after a round has been due this long with no answer, its page is asked hourly. */
const HOURLY_MS = 3_600_000
/** `last_contact` is written at most once a minute (K 2.4a). */
const CONTACT_WRITE_MS = 60_000
const MARGIN_MS = 2_000

export const make = (base: InterlinkBase.Part, rowPart: InterlinkRows.Part, dispatch: InterlinkPeerDispatch.Part) =>
  Effect.gen(function* () {
    const db = base.db
    const peer = base.peer
    const now = base.now
    const atomically = base.atomically
    const settings = base.settings.peer
    const stamp = dispatch.stamp

    /** Per scope: the next page's time and the failed tries since the last answer; in memory, so a restart asks now. */
    const rounds = new Map<string, { tries: number; next: number }>()
    /** The peers with a page in flight: one per peer (K 4.4). */
    const asking = new Set<string>()
    /** The boot identity N last reported per scope, for the new-boot trigger. */
    const boots = new Map<string, string>()

    const scopeOf = (service: string, context: string) => InterlinkPeerScope.scopeOf(db, service, context)

    /**
     * K 4.4's candidates: A's outbox tasks and starts in the scope's current lifetime, past `owed`, whose view may
     * still return (open, stopped, closed with no return tool).
     */
    const candidates = Effect.fnUntraced(function* (service: string, context: string, epoch: number) {
      const rows = yield* db
        .select()
        .from(Out)
        .where(
          and(
            eq(Out.peer_service, service),
            eq(Out.context, context),
            eq(Out.epoch, epoch),
            inArray(Out.kind, ["task", "start"]),
            ne(Out.delivery, "owed"),
          ),
        )
        .orderBy(asc(Out.id))
        .all()
        .pipe(Effect.orDie)
      return rows.filter((row) => {
        const where = InterlinkPeerMerge.column(InterlinkPeerMerge.viewOf(row, stamp))
        return where === "open" || where === "returnable-closed"
      })
    })

    const unanswered = (row: OutRow, due: number) => row.reconciled_at === null || row.reconciled_at < due

    /** Marks a round due on a valid scope with candidates, unless one is due already (K 4.4). */
    const mark = Effect.fnUntraced(function* (service: string, context: string, at: number) {
      const marked = yield* atomically(
        Effect.gen(function* () {
          const scope = yield* scopeOf(service, context)
          if (scope === undefined || scope.state !== "valid" || scope.reconcile_due !== null) return false
          if ((yield* candidates(service, context, scope.epoch)).length === 0) return false
          yield* db
            .update(Scopes)
            .set({ reconcile_due: at })
            .where(and(eq(Scopes.peer_service, service), eq(Scopes.context, context), isNull(Scopes.reconcile_due)))
            .run()
            .pipe(Effect.orDie)
          return true
        }),
      )
      if (marked) {
        rounds.set(InterlinkPeerScope.scopeKey(service, context), { tries: 0, next: at })
        peer.latch.bump()
      }
      return marked
    })

    /** Due attempts of the scope come forward to now (K 4.1): the peer has just been reached. */
    const forward = (service: string, context: string, at: number) =>
      db
        .update(Out)
        .set({ next_attempt_at: at })
        .where(
          and(
            eq(Out.peer_service, service),
            eq(Out.context, context),
            inArray(Out.delivery, ["owed", "uncertain"]),
            isNull(Out.in_flight),
            gt(Out.next_attempt_at, at),
          ),
        )
        .run()
        .pipe(Effect.orDie, Effect.asVoid)

    /**
     * N's `reachable` for a scope (K 4.1, 4.4): attempts come forward, `last_contact` is written (at most once a
     * minute, read before the write), and a round is marked when the peer was silent past the reconcile gap (an
     * unknown previous contact counts as one), N reports a new boot identity, or a candidate is unsettled and not
     * reconciled since.
     */
    const reachable = Effect.fnUntraced(function* (service: string, context: string, bootID?: string) {
      const at = yield* now
      const scope = yield* scopeOf(service, context)
      if (scope === undefined || scope.state !== "valid") return false
      const key = InterlinkPeerScope.scopeKey(service, context)
      const before = boots.get(key)
      if (bootID !== undefined) boots.set(key, bootID)
      const gap = scope.last_contact === null || at - scope.last_contact > settings.reconcileGapMs
      const rebooted = bootID !== undefined && before !== undefined && before !== bootID
      yield* atomically(
        Effect.gen(function* () {
          if (scope.last_contact === null || at - scope.last_contact >= CONTACT_WRITE_MS)
            yield* db
              .update(Scopes)
              .set({ last_contact: at })
              .where(and(eq(Scopes.peer_service, service), eq(Scopes.context, context)))
              .run()
              .pipe(Effect.orDie)
          yield* forward(service, context, at)
        }),
      )
      const unsettled = (yield* candidates(service, context, scope.epoch)).some(
        (row) =>
          row.reconciled_at === null &&
          (row.delivery === "expired" || row.admission === null || row.admission === "unknown"),
      )
      const marked = gap || rebooted || unsettled ? yield* mark(service, context, at) : false
      peer.latch.bump()
      return marked
    })

    /** N's `addressChanged` (K 4.4): each valid scope of the peer marks a round, and its attempts come forward. */
    const addressChanged = Effect.fnUntraced(function* (service: string) {
      const at = yield* now
      const scopes = yield* db.select().from(Scopes).where(eq(Scopes.peer_service, service)).all().pipe(Effect.orDie)
      for (const scope of scopes) {
        yield* atomically(forward(service, scope.context, at))
        yield* mark(service, scope.context, at)
      }
      peer.latch.bump()
    })

    /** This service's resume (K 4.4, F3 H4): every valid scope with candidates marks a round. Slice 6 calls it. */
    const resume = Effect.fnUntraced(function* () {
      const at = yield* now
      const scopes = yield* db.select().from(Scopes).where(eq(Scopes.state, "valid")).all().pipe(Effect.orDie)
      for (const scope of scopes) yield* mark(scope.peer_service, scope.context, at)
    })

    // ---- One page's answers through the merge (K 4.4, 5.3) ---------------------------------------------------------

    /** B's receipt as merge evidence; a start's session from B's task snapshot. */
    const decided = (decision: FinalDecision, task: TaskSnapshot | null): InterlinkPeerMerge.Evidence => {
      switch (decision.type) {
        case "accepted":
          return { kind: "accepted", ...(task === null ? {} : { sessionID: task.holderSessionID as SessionID }) }
        case "refused":
          return { kind: "refused" }
        case "tombstone":
          return { kind: "tombstoned" }
        default:
          return {
            kind: decision.type,
            sessionID: decision.result.sessionID as SessionID,
            state: decision.result.taskState,
          }
      }
    }

    /** B's account of an accepted task, by its state: running changes nothing; a return or close is merged. */
    const snapshot = (task: TaskSnapshot, returnHere: boolean): InterlinkPeerMerge.Evidence | undefined => {
      const state = task.state
      if (state.state === "open") return undefined
      if (state.state === "returned") {
        const delivery = task.outcomeDelivery?.state
        return {
          kind: "reconcile-returned",
          at: state.closedAt,
          returnDelivery:
            delivery === "accepted"
              ? "delivered"
              : delivery === "owed" || delivery === "uncertain" || delivery === undefined
                ? "pending"
                : "expired",
          returnHere,
        }
      }
      return { kind: "reconcile-close", state, accepted: true }
    }

    type Finding = { readonly line: string; readonly wakes: boolean }

    /** What a caller is told about one task (K 4.4), from the merge's result; undefined when nothing changed. */
    const finding = (
      row: OutRow,
      answer: PerTaskAnswer,
      before: InterlinkPeerMerge.View,
      after: InterlinkPeerMerge.View,
      notify: InterlinkPeerMerge.Merged["notify"],
      server: string,
      at: number,
    ): Finding | undefined => {
      const r = InterlinkText.peer.reconcile
      if (answer.type === "no-record")
        return before.admission === "accepted"
          ? { line: r.noRecordConflict(row.id, server, at), wakes: false }
          : { line: r.noRecord(row.id, server, at), wakes: false }
      if (notify === "return-not-delivered")
        return { line: r.returnNotDelivered(row.id, server, Date.parse(after.closedAt ?? "") || at), wakes: true }
      if (notify === "return-delivered-unrecorded")
        return { line: r.returnUnrecorded(row.id, Date.parse(after.closedAt ?? "") || at), wakes: true }
      if (notify === "closed-before-input") return { line: r.beforeInput(row.id), wakes: true }
      if (after.state !== before.state) {
        if (after.admission === "refused" || after.admission === "tombstoned")
          return { line: r.notAdmitted(row.id), wakes: true }
        const closed = after.closedAt === null ? undefined : Date.parse(after.closedAt)
        return { line: r.closed(row.id, after.state, closed), wakes: true }
      }
      if (after.admission === before.admission) return undefined
      if (after.admission === "reserved") return { line: r.reserved(row.id), wakes: false }
      if (after.admission === "accepted") return { line: r.running(row.id), wakes: false }
      return undefined
    }

    /** Applies one page's answers in one transaction (K 4.4); returns the notices to admit and whether any applied. */
    const apply = Effect.fnUntraced(function* (
      service: string,
      context: string,
      epoch: number,
      at: number,
      answers: readonly PerTaskAnswer[],
    ) {
      const bound: { row: OutRow; session: SessionID }[] = []
      const result = yield* atomically(
        Effect.gen(function* () {
          const scope = yield* scopeOf(service, context)
          if (scope === undefined || scope.state !== "valid" || scope.epoch !== epoch || scope.reconcile_due === null)
            return { told: [] as (Notified | undefined)[], applied: 0, cleared: false }
          let server = service
          const findings = new Map<SessionID, Finding[]>()
          let applied = 0
          for (const answer of answers) {
            if (answer.type === "unavailable") continue
            const row = yield* dispatch.outRow(answer.id)
            if (row === undefined || row.peer_service !== service || row.context !== context || row.epoch !== epoch)
              continue
            if (row.kind !== "task" && row.kind !== "start") continue
            server = dispatch.serverOf(row)
            const before = InterlinkPeerMerge.viewOf(row, stamp)
            const evidence: InterlinkPeerMerge.Evidence[] =
              answer.type === "no-record"
                ? [{ kind: "no-record" }]
                : answer.type === "reserved"
                  ? [{ kind: "reserved" }]
                  : [decided(answer.receipt.decision as FinalDecision, answer.task)]
            if (answer.type === "decided" && answer.task !== null && answer.receipt.decision.type === "accepted") {
              const returnHere =
                (yield* db
                  .select({ id: Native.id })
                  .from(Native)
                  .where(and(eq(Native.kind, "return"), eq(Native.task, row.id)))
                  .get()
                  .pipe(Effect.orDie)) !== undefined
              const more = snapshot(answer.task, returnHere)
              if (more !== undefined) evidence.push(more)
            }
            let view = before
            let notify: InterlinkPeerMerge.Merged["notify"]
            let session: SessionID | undefined
            for (const item of evidence) {
              const merged = InterlinkPeerMerge.merge(view, item)
              view = merged.view
              notify = merged.notify ?? notify
              session = (merged.bound as SessionID | undefined) ?? session
            }
            const accepted = view.admission === "accepted" && (row.delivery === "owed" || row.delivery === "uncertain")
            yield* db
              .update(Out)
              .set({
                ...InterlinkPeerMerge.columnsOf(view, row),
                ...(view.state !== "open" && row.closed_seen_at === null ? { closed_seen_at: at } : {}),
                ...(accepted && row.in_flight === null ? { delivery: "accepted" as const } : {}),
                reconciled_at: at,
              })
              .where(eq(Out.id, row.id))
              .run()
              .pipe(Effect.orDie)
            applied++
            if (session !== undefined) bound.push({ row, session })
            const found = finding(row, answer, before, view, notify, server, at)
            if (found !== undefined) {
              const list = findings.get(row.local_session) ?? []
              list.push(found)
              findings.set(row.local_session, list)
            }
          }
          const told: (Notified | undefined)[] = []
          for (const [session, list] of findings) {
            if ((yield* base.store.get(session)) === undefined) continue
            const id = yield* rowPart.notice({
              kind: "delivery",
              recipient: session,
              task: (answers[0]?.id ?? "") as InterlinkSql.Row["id"],
              text: InterlinkText.peer.reconciled(
                server,
                at,
                list.map((item) => item.line),
              ),
              passive: !list.some((item) => item.wakes),
              bare: true,
            })
            told.push({ recipient: session, id })
          }
          // The round ends when no candidate of it lacks an applied answer (K 4.4, RK5).
          const left = (yield* candidates(service, context, epoch)).filter((row) =>
            unanswered(row, scope.reconcile_due!),
          )
          if (left.length === 0)
            yield* db
              .update(Scopes)
              .set({ reconcile_due: null })
              .where(and(eq(Scopes.peer_service, service), eq(Scopes.context, context)))
              .run()
              .pipe(Effect.orDie)
          return { told, applied, cleared: left.length === 0 }
        }),
      )
      for (const item of bound) yield* dispatch.bindPair(item.row, item.session, at)
      yield* dispatch.admit(result.told)
      return result
    })

    /** The next try after a page with no applied answer (K 4.4): the retry steps, hourly once due for 24 hours. */
    const later = (key: string, due: number, at: number, retryAfter?: string) => {
      const round = rounds.get(key) ?? { tries: 0, next: at }
      round.tries++
      const step =
        at - due >= settings.reconcileHourlyAfterMs
          ? HOURLY_MS
          : (settings.retrySteps[round.tries - 1] ?? settings.retryEveryMs)
      const after = retryAfter === undefined ? Number.NaN : Date.parse(retryAfter)
      round.next = Number.isNaN(after) ? at + step : Math.max(at + step, after)
      rounds.set(key, round)
    }

    /**
     * One page of a due round, when its time has come and no page is in flight to that peer (K 4.4). Returns
     * whether any answer was applied, and the next time this scope's round is due when it is not now.
     */
    const page = Effect.fnUntraced(function* (service: string, context: string) {
      const scope = yield* scopeOf(service, context)
      if (scope === undefined || scope.state !== "valid" || scope.reconcile_due === null) return { applied: false }
      const key = InterlinkPeerScope.scopeKey(service, context)
      const at = yield* now
      const round = rounds.get(key)
      if (round !== undefined && at < round.next) return { applied: false, next: round.next }
      if (asking.has(service) || peer.query === undefined) return { applied: false }
      const due = scope.reconcile_due
      const ids = (yield* candidates(service, context, scope.epoch))
        .filter((row) => unanswered(row, due))
        .slice(0, settings.reconcilePage)
        .map((row) => row.id)
      if (ids.length === 0) {
        yield* apply(service, context, scope.epoch, at, [])
        rounds.delete(key)
        return { applied: true }
      }
      asking.add(service)
      const observation = yield* peer
        .query(context as ContextID, service as ServiceID, {
          kind: "reconcile",
          ids: ids as unknown as ReconcileQuery["ids"],
          return: false,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.succeed({ type: "unknown", observation: "the query failed here" } as QueryObservation),
          ),
          Effect.timeoutOption(peer.attemptDeadline + MARGIN_MS),
          Effect.map((answer) =>
            Option.getOrElse(
              answer,
              (): QueryObservation => ({ type: "unknown", observation: "no answer by the attempt deadline" }),
            ),
          ),
          Effect.ensuring(Effect.sync(() => asking.delete(service))),
        )
      const answered = yield* now
      if (observation.type === "answer" && observation.answer.kind === "reconcile") {
        const result = yield* apply(service, context, scope.epoch, answered, observation.answer.tasks)
        if (result.cleared) rounds.delete(key)
        else if (result.applied > 0) rounds.set(key, { tries: 0, next: answered })
        else later(key, due, answered)
        return { applied: result.applied > 0, next: rounds.get(key)?.next }
      }
      later(key, due, answered, "retryAfter" in observation ? observation.retryAfter : undefined)
      return { applied: false, next: rounds.get(key)?.next }
    })

    /** The scopes with a round due, for the worker's pass. */
    const due = db
      .select({ service: Scopes.peer_service, context: Scopes.context })
      .from(Scopes)
      .where(and(eq(Scopes.state, "valid"), sql`${Scopes.reconcile_due} IS NOT NULL`))
      .all()
      .pipe(Effect.orDie)

    return { candidates, mark, reachable, addressChanged, resume, page, due }
  })

export type Part = Effect.Success<ReturnType<typeof make>>
