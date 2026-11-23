export * as InterlinkPeerWorker from "./worker.js"

import { and, eq, gt, inArray, isNull, lte, ne, or, sql } from "drizzle-orm"
import { Cause, Deferred, Effect, Exit, Fiber, Option } from "effect"
import type { Database } from "../../../database/database.js"
import type { ContextID, ServiceID } from "../network/contract.js"
import type { SessionID } from "../contract.js"
import type { InterlinkBase } from "../base.js"
import { InterlinkSql } from "../tables.js"
import type { InterlinkRows } from "../rows.js"
import type { InterlinkPeerDispatch } from "./dispatch.js"
import { InterlinkPeerInputs } from "./inputs.js"
import type { InterlinkPeerLife } from "./life.js"
import type { InterlinkPeerOutbox } from "./outbox.js"
import type { InterlinkPeerReceive } from "./receive.js"
import type { InterlinkPeerReconcile } from "./reconcile.js"
import { InterlinkPeerScope } from "./scope.js"
import { InterlinkPeerTables } from "./tables.js"

// ACF: CP-ocp-113 (K 2.8.8; slice 5). K's one scheduler: a fiber that scans its work set, does what is runnable, and
// sleeps on the latch until a bump or the earliest deadline. Local safety work runs in every state from
// `classified`; claims and reconcile pages only while `linked`. Parked work (a report in an unverified scope, an
// input waiting for its scope, an owed item while K is not linked) is not found work, so a home that stays
// `links-off` is idle but for real deadlines. Peer resume starts it (slice 6).

const Out = InterlinkPeerTables.OutboxTable
const Rows = InterlinkPeerTables.PeerInterlinkTable
const Scopes = InterlinkPeerTables.ScopeTable
const Receipts = InterlinkPeerTables.ReceiptTable

type DB = Database.Interface["db"]

/**
 * The scopes with a relationship this home sent and the peer accepted or may have (K 3.8). It carries the open-outbox
 * index's predicate verbatim (`InterlinkPeerTables.OPEN_OUT`), so SQLite reads that index's open rows. The unary `+`
 * keeps the delivery term from steering the planner to the schedule index, whose accepted rows are every item this
 * home ever had accepted.
 */
export const sentScopes = (db: DB) =>
  db
    .selectDistinct({ service: Out.peer_service, context: Out.context })
    .from(Out)
    .where(
      and(
        sql.raw(InterlinkPeerTables.OPEN_OUT),
        inArray(Out.kind, ["task", "start"]),
        sql`+${Out.delivery} IN (${"uncertain"}, ${"accepted"})`,
      ),
    )

/**
 * The scopes with an open task this home holds for a peer (K 3.8). Native's live predicate covers an open task, so
 * SQLite reads native's live partial index; the unary `+` keeps the sender term from steering it to the sender index,
 * which the planner, once the table is analysed, may pass over for a full scan.
 */
export const heldScopes = (db: DB) =>
  db
    .selectDistinct({ service: Rows.peer_service, context: Rows.peer_context })
    .from(Rows)
    .where(
      and(
        sql.raw(InterlinkSql.LIVE),
        sql`+${Rows.sender_session} IS NULL`,
        eq(Rows.kind, "task"),
        eq(Rows.state, "open"),
      ),
    )

/** A scheduler gap: woken this long after its own deadline, the worker counts the time between as not running. */
const GAP_MS = 60_000

/** One retry set's tries: per key, the failed tries and the next time (K 2.8.8). */
type Tries = Map<string, { tries: number; next: number }>

export interface Pass {
  /** Runnable work was done: the loop scans again at once. */
  readonly found: boolean
  /** The earliest deadline of the work it left, if any. */
  readonly deadline?: number
}

export const make = (
  base: InterlinkBase.Part,
  rowPart: InterlinkRows.Part,
  dispatch: InterlinkPeerDispatch.Part,
  outbox: InterlinkPeerOutbox.Part,
  reconcile: InterlinkPeerReconcile.Part,
  receive: Pick<InterlinkPeerReceive.Part, "resumePending">,
  life: Pick<InterlinkPeerLife.Part, "apply" | "sweep">,
) =>
  Effect.gen(function* () {
    const db = base.db
    const peer = base.peer
    const now = base.now
    const settings = base.settings.peer

    const notices: Tries = new Map()
    const owners: Tries = new Map()
    const rereads: Tries = new Map()
    /** Due groups whose claim read N busy, by scope key: retried on the reread schedule (K 2.8.8). */
    const busyClaims: Tries = new Map()
    let fiber: Fiber.Fiber<void> | undefined
    /** When the open-relationship check is next due; undefined while no relationship is open (slice 6). */
    let check: number | undefined

    /**
     * The scopes the check rereads (K 3.8): an open relationship (an open task this home holds for a peer, or one it
     * sent that the peer accepted or may have; an item still owed was never exposed, so no relationship holds it open),
     * or a peer input a guard left waiting there (slice 8), so a hold that resolves, or the peer's end, is read.
     */
    const openScopes = Effect.gen(function* () {
      // ACF: CP-ocp-113 (slice 8, the co-owner's notes): these reads run on every scan with no check armed, so each
      // reads a partial index's live rows, never a table's history (`sentScopes`, `heldScopes`,
      // `InterlinkPeerInputs.waitingScopes`).
      const sent = yield* sentScopes(db).all().pipe(Effect.orDie)
      const held = yield* heldScopes(db).all().pipe(Effect.orDie)
      const waiting = yield* InterlinkPeerInputs.waitingScopes(db).all().pipe(Effect.orDie)
      const keys = new Set<string>()
      for (const row of [...sent, ...held, ...waiting])
        if (row.service !== null && row.context !== null)
          keys.add(InterlinkPeerScope.scopeKey(row.service, row.context))
      return [...keys]
    })

    /**
     * One retry set (K 2.8.8): each key whose time has come is tried once. `done` (work found) and `dropped` forget
     * it; `retry` waits for its next step, then every `every`, never each pass. Returns whether work was done.
     */
    const retried = Effect.fnUntraced(function* (
      keys: readonly string[],
      tries: Tries,
      wait: { readonly steps: readonly number[]; readonly every: number },
      at: number,
      deadlines: number[],
      run: (key: string) => Effect.Effect<"done" | "retry" | "dropped">,
    ) {
      let found = false
      for (const key of keys) {
        const entry = tries.get(key)
        if (entry !== undefined && at < entry.next) {
          deadlines.push(entry.next)
          continue
        }
        const result = yield* run(key)
        if (result === "retry") {
          const next = entry ?? { tries: 0, next: at }
          next.tries++
          next.next = at + InterlinkPeerScope.step(wait.steps, wait.every, next.tries)
          tries.set(key, next)
          deadlines.push(next.next)
          continue
        }
        tries.delete(key)
        if (result === "done") found = true
      }
      return found
    })

    const failed = <A>(effect: Effect.Effect<A>) =>
      effect.pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(false),
        ),
      )

    /**
     * A scope's reread (K 2.8.0, V6-M1): one validity read outside any transaction, its guard released at once. A
     * read of the scope's own stored pair (or of its hold) samples the lifetime; then the inputs and reservations the
     * guards left waiting there are re-driven through native entries (V5-M2: after the fresh sample, never before).
     * A busy read is retried on the reread steps; any other answer is left to the scope's own transitions (slice 6).
     */
    const reread = Effect.fnUntraced(function* (key: string) {
      const [service, context] = key.split("\u0000") as [string, string]
      const scope = yield* InterlinkPeerScope.scopeOf(db, service, context)
      // Slice 8: a request consumed before a step that may sweep is restored if that step does not complete.
      const consumed = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
        peer.rereads.delete(key)
        return effect.pipe(
          Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : Effect.sync(() => peer.rereads.add(key)))),
        )
      }
      // ACF: CP-ocp-113 (slice 8): an ended scope's reread resumes its sweep, which a claim in flight kept waiting;
      // carrying out a recorded end needs no N read (CP 2.17). The request is consumed before the sweep runs, so one
      // a claim's observation adds meanwhile is kept for the next scan, not cleared after the sweep.
      if (scope?.state === "ended") {
        if (scope.swept === true) return "dropped" as const
        yield* consumed(life.sweep(service, context))
        return peer.rereads.has(key) ? ("again" as const) : ("dropped" as const)
      }
      const validity = peer.validity
      // With no `active` fact nothing is verified (K 2.8.2a): every scope stays parked, and no N read is made.
      if (scope === undefined || validity === undefined || peer.fact.type !== "active") return "dropped" as const
      // The value is copied out and the guard released before anything is applied: the end handler takes the
      // database's permit and recipients' gates, never while holding N's guard (K 2.4a's lock order).
      const read = yield* Effect.acquireUseRelease(
        validity(service as ServiceID, context as ContextID),
        (taken) =>
          Effect.succeed(
            "type" in taken
              ? { busy: taken.failure }
              : { value: taken.value, contact: structuredClone(taken.registeredContact) },
          ),
        (taken) => ("type" in taken ? Effect.void : Effect.sync(() => taken.release())),
      )
      // ACF: CP-ocp-113 (local revision 8.4): a read that fails verification marks the scope unverified from its
      // first such read; contention does not; the next read that is not busy clears it.
      if ("busy" in read) {
        const failure = read.busy
        if (failure !== undefined)
          peer.unverified.set(key, {
            since: peer.unverified.get(key)?.since ?? (yield* now),
            observation: failure.observation,
          })
        return "busy" as const
      }
      peer.unverified.delete(key)
      const value = read.value
      // ACF: CP-ocp-113 (R1-M1; slice 6): a changed endpoint or incarnation since the last read asks for a round; a
      // value appearing or disappearing does not (K 3.8).
      const seen = peer.contacts.get(key)
      peer.contacts.set(key, read.contact)
      if (seen !== undefined && InterlinkPeerScope.contactChanged(seen, read.contact))
        yield* reconcile.mark(service, context, yield* now)
      const verified =
        (value.type === "valid" &&
          scope.state === "valid" &&
          value.admission === scope.admission &&
          value.ownAdmission === scope.own_admission) ||
        (value.type === "held" && scope.state === "held")
      if (!verified) {
        // ACF: CP-ocp-113 (slice 6): any other answer is applied through the fence: a hold, an end, a changed pair
        // (the old lifetime ends, then revives), or a restore, whose re-trigger rereads it once more. Slice 8: that
        // re-trigger is answered `again`, so the key it set is kept, not cleared below. The request is consumed
        // first: an end found here is swept at once, and a claim's observation may ask again meanwhile; that request
        // is kept. Evidence naming no admission re-asks inside `apply` and is dropped, as before.
        const applied = yield* consumed(life.apply(service, context, value))
        if (applied === "restored" || (applied === "ended" && peer.rereads.has(key))) return "again" as const
        return "dropped" as const
      }
      yield* InterlinkPeerScope.sampled(peer, key, scope.epoch)
      const waiting = yield* db
        .select({ id: Rows.id, recipient: Rows.recipient_session })
        .from(Rows)
        .where(and(eq(Rows.peer_service, service), eq(Rows.peer_context, context), InterlinkPeerInputs.waiting))
        .all()
        .pipe(Effect.orDie)
      for (const row of waiting) yield* rowPart.admitUnder(row.recipient as SessionID, row.id)
      const pending = yield* db
        .select()
        .from(Receipts)
        .where(and(eq(Receipts.peer_service, service), eq(Receipts.context, context), eq(Receipts.decision, "pending")))
        .all()
        .pipe(Effect.orDie)
      for (const receipt of pending) yield* receive.resumePending(receipt)
      return "verified" as const
    })

    /** The earliest expiry or grace end of an item still owed or uncertain, with no claim (K 2.5, 4.1). */
    const expiryDeadline = Effect.fnUntraced(function* (at: number) {
      const rows = yield* db
        .select({ expires: Out.expires_at, grace: Out.grace_attempt })
        .from(Out)
        .where(and(inArray(Out.delivery, ["owed", "uncertain"]), isNull(Out.in_flight)))
        .all()
        .pipe(Effect.orDie)
      let next: number | undefined
      for (const row of rows) {
        const end =
          row.expires > at
            ? row.expires
            : dispatch.graceEligible({ expires_at: row.expires, grace_attempt: row.grace }, at)
              ? row.expires + settings.restartGraceMs
              : undefined
        if (end !== undefined && (next === undefined || end < next)) next = end
      }
      return next
    })

    /** Due claims, per relationship whose scope is valid in the item's lifetime (K 4.1: one attempt per peer). */
    const claimable = Effect.fnUntraced(function* (at: number) {
      const live = and(
        inArray(Out.delivery, ["owed", "uncertain"]),
        isNull(Out.in_flight),
        isNull(Out.withdraw),
        eq(Scopes.state, "valid"),
        eq(Scopes.epoch, Out.epoch),
      )
      const joined = (where: ReturnType<typeof and>) =>
        db
          .select({ service: Out.peer_service, context: Out.context, next: Out.next_attempt_at })
          .from(Out)
          .innerJoin(Scopes, and(eq(Scopes.peer_service, Out.peer_service), eq(Scopes.context, Out.context)))
          .where(where)
          .all()
          .pipe(Effect.orDie)
      const due = yield* joined(and(live, or(isNull(Out.next_attempt_at), lte(Out.next_attempt_at, at))))
      const later = yield* joined(and(live, gt(Out.next_attempt_at, at)))
      const groups = new Map<string, { service: string; context: string }>()
      for (const row of due) groups.set(InterlinkPeerScope.scopeKey(row.service, row.context), row)
      const next = later.reduce<number | undefined>(
        (min, row) => (row.next !== null && (min === undefined || row.next < min) ? row.next : min),
        undefined,
      )
      return { groups: [...groups.values()], next }
    })

    /** One scan of the work set, doing what is runnable now (K 2.8.8). */
    const pass = Effect.gen(function* () {
      if (!InterlinkPeerScope.classified(peer.readiness)) return { found: false } satisfies Pass as Pass
      const at = yield* now
      const deadlines: number[] = []
      let found = false

      // ACF: CP-ocp-113 (K 2.8.2, 3.8, 4.4; slice 6). N's local events, in arrival order: a contact brings attempts
      // forward and may start a round; an address change starts one; a membership change goes through the fence.
      // `dispatch-off` was handled where it arrived (`linkDown`); the 1b-own events are not produced in 1a.
      for (const event of peer.events.splice(0)) {
        found = true
        if (event.type === "reachable") yield* reconcile.reachable(event.serviceID, event.context, event.bootID)
        else if (event.type === "address-changed") yield* reconcile.addressChanged(event.serviceID)
        else if (event.type === "membership-changed") yield* life.apply(event.serviceID, event.context, event.value)
      }
      // The open-relationship check (K 3.8, the co-owner's five bounds): once a minute, only while an open relationship
      // exists or a peer input waits, each such scope reread outside any transaction through the same path as a
      // reread, so an end N recorded and could not announce closes through the one fence, and a resolved hold is read.
      // No relationship open and no peer input waiting, no timer.
      if (peer.fact.type === "active" && (check === undefined || at >= check)) {
        const keys = yield* openScopes
        for (const key of keys) peer.rereads.add(key)
        check = keys.length === 0 ? undefined : at + settings.openCheckMs
      }
      if (check !== undefined) deadlines.push(check)

      const rereadSteps = { steps: settings.rereadSteps, every: settings.rereadEveryMs }
      // Notices whose admission failed after their commit: 1, 5 and 30 s, then every 5 minutes, never each pass.
      const notice = { steps: settings.noticeRetrySteps, every: settings.noticeRetryEveryMs }
      if (
        yield* retried([...peer.noticeRetry.keys()], notices, notice, at, deadlines, (id) =>
          Effect.gen(function* () {
            const recipient = peer.noticeRetry.get(id) as SessionID
            if (!(yield* failed(rowPart.admitAll([{ id: id as Parameters<typeof rowPart.admitUnder>[1], recipient }]))))
              return "retry" as const
            peer.noticeRetry.delete(id)
            return "done" as const
          }),
        )
      )
        found = true
      // Deleted owners: the boot branch's handoff, and those a busy store kept (K 2.8.4, V5-M4, V6-M2).
      if (
        yield* retried([...peer.owners], owners, rereadSteps, at, deadlines, (id) =>
          Effect.map(dispatch.deletedOwner(id), (done) => (done === "disposed" ? "done" : "retry")),
        )
      )
        found = true
      // Scopes a guard found without a fresh sample (K 2.8.0): reread, then re-drive what waits on them.
      if (
        yield* retried([...peer.rereads], rereads, rereadSteps, at, deadlines, (key) =>
          Effect.map(reread(key), (read) => {
            if (read === "busy") return "retry" as const
            // A restore's re-trigger (K 2.4a): the scope is reread at once, now `valid`, and what waited is re-driven.
            // Slice 8: likewise a request a claim's observation made while an ended scope's sweep ran.
            if (read === "again") return "done" as const
            peer.rereads.delete(key)
            return read === "verified" ? ("done" as const) : ("dropped" as const)
          }),
        )
      )
        found = true

      // Owed close reports (K 2.8.3): written or cleared is work done; blocked and parked rows wait for a bump.
      const marked = yield* db
        .select({ id: Rows.id })
        .from(Rows)
        .where(sql`json_extract(${Rows.owed}, '$.type') = 'report'`)
        .limit(100)
        .all()
        .pipe(Effect.orDie)
      for (const row of marked) {
        const written = yield* outbox.writeReport(row.id)
        if (written === "written" || written === "cleared") found = true
      }

      // Expiry, in every state (K 2.5): independent of any claim window.
      if ((yield* dispatch.expire()) > 0) found = true
      const expiry = yield* expiryDeadline(at)
      if (expiry !== undefined) deadlines.push(expiry)

      if (peer.readiness === "linked") {
        const claims = yield* claimable(at)
        // A due group whose claim read N busy (K 2.8.8) is retried on the reread schedule, like every busy read here:
        // nothing was attempted, so the item's own delivery steps do not apply and its next attempt stays due. A
        // claim that is not busy forgets the group, and so does a group no longer due.
        const due = new Map(
          claims.groups.map((group) => [InterlinkPeerScope.scopeKey(group.service, group.context), group]),
        )
        for (const key of busyClaims.keys()) if (!due.has(key)) busyClaims.delete(key)
        if (
          yield* retried([...due.keys()], busyClaims, rereadSteps, at, deadlines, (key) =>
            Effect.map(dispatch.attemptDue(due.get(key)!.service, due.get(key)!.context), (observed) =>
              observed === "busy" ? "retry" : observed.length > 0 ? "done" : "dropped",
            ),
          )
        )
          found = true
        if (claims.next !== undefined) deadlines.push(claims.next)
        for (const scope of yield* reconcile.due) {
          const page = yield* reconcile.page(scope.service, scope.context)
          if (page.applied) found = true
          if (page.next !== undefined && page.next > at) deadlines.push(page.next)
        }
      }

      const deadline = deadlines.length === 0 ? undefined : Math.min(...deadlines)
      return { found, ...(deadline === undefined ? {} : { deadline }) } satisfies Pass as Pass
    })

    /**
     * The loop (K 2.8.8): read the generation, scan; with nothing runnable, register the waiter, then recheck the
     * generation, so a bump between the scan and the registration is never lost; sleep until a bump or the earliest
     * deadline. A timer that fires more than a minute late marks a scheduler gap: the time between is not running
     * (K 2.5, 4.1; the restart grace applies to an item whose period ended in it).
     */
    const run: Effect.Effect<void> = Effect.gen(function* () {
      yield* outbox.backstop()
      while (true) {
        const generation = peer.latch.generation()
        const result = yield* pass
        if (result.found) continue
        yield* InterlinkPeerScope.cut(peer, "k.worker.after-scan")
        const signal = peer.latch.register()
        if (peer.latch.generation() !== generation) continue
        if (result.deadline === undefined) {
          yield* Deferred.await(signal)
          continue
        }
        const at = yield* now
        const woken = yield* Deferred.await(signal).pipe(Effect.timeoutOption(Math.max(0, result.deadline - at)))
        const after = yield* now
        if (Option.isNone(woken) && after - result.deadline > GAP_MS)
          peer.gaps.push({ from: result.deadline, to: after })
      }
    })

    /** Starts the worker once, in the service's scope (peer resume, slice 6). */
    const start = Effect.suspend(() =>
      fiber !== undefined
        ? Effect.succeed(fiber)
        : run.pipe(
            Effect.forkIn(base.scope, { startImmediately: true }),
            Effect.tap((started) => Effect.sync(() => (fiber = started))),
          ),
    )

    /**
     * The rollback inventory's K rows (K 8.1, 16; S82): every outbox item not yet final, with its delivery, claim and
     * expiry; every pending receipt; every scope not plainly valid, or with a round due. `session_status peers`
     * words it (slice 7).
     */
    const inventory = Effect.gen(function* () {
      const items = yield* db
        .select({
          id: Out.id,
          kind: Out.kind,
          delivery: Out.delivery,
          claim: Out.in_flight,
          expires: Out.expires_at,
          service: Out.peer_service,
          context: Out.context,
        })
        .from(Out)
        .where(inArray(Out.delivery, ["owed", "uncertain"]))
        .all()
        .pipe(Effect.orDie)
      const receipts = yield* db
        .select({ id: Receipts.id, kind: Receipts.kind, service: Receipts.peer_service, context: Receipts.context })
        .from(Receipts)
        .where(eq(Receipts.decision, "pending"))
        .all()
        .pipe(Effect.orDie)
      const scopes = yield* db
        .select({
          service: Scopes.peer_service,
          context: Scopes.context,
          state: Scopes.state,
          swept: Scopes.swept,
          due: Scopes.reconcile_due,
        })
        .from(Scopes)
        .where(or(ne(Scopes.state, "valid"), sql`${Scopes.reconcile_due} IS NOT NULL`))
        .all()
        .pipe(Effect.orDie)
      return { items, receipts, scopes, owners: [...peer.owners], notices: peer.noticeRetry.size }
    })

    return { pass, run, start, inventory }
  })

export type Part = Effect.Success<ReturnType<typeof make>>
