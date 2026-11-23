export * as InterlinkPeerDispatch from "./dispatch.js"

import { and, asc, eq, inArray, isNotNull, isNull, lte, or, sql, type SQL } from "drizzle-orm"
import { Cause, Effect } from "effect"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import { SessionMessage } from "../../../session/message.js"
import { InterlinkText } from "../text.js"
import type { Notified, SessionID } from "../contract.js"
import type {
  Binding,
  CancelResult,
  ContextID,
  FrozenItem,
  HostID,
  Item,
  ServiceID,
  SessionAttestation,
  SessionDescriptor,
  Timestamp,
  TransportObservation,
} from "../network/contract.js"
import type { InterlinkBase } from "../base.js"
import type { InterlinkRows } from "../rows.js"
import type { InterlinkLimits } from "../limits.js"
import { InterlinkPeerItems } from "./items.js"
import { InterlinkPeerMerge } from "./merge.js"
import { InterlinkPeerRecords } from "./records.js"
import { InterlinkPeerScope } from "./scope.js"
import { InterlinkPeerTables } from "./tables.js"

// ACF: CP-ocp-113 (K 2.5, 3.1 steps 7-8, 3.6 at A, 4.1, 4.2, 5.2, 2.8.4; slice 5). The outbox's dispatch at A: the
// outbox write for new reach and a caller's citation (under N's snapshot, with the A-side link cut for new reach), the
// claim (one transaction per peer, its binding from that snapshot), the attempt through N, and K 2.5's transition
// table, each observation in its own transaction with the final notice decided in it. Expiry, the restart grace, a
// withdrawal during a claim, the causal hold and the deletion dispositions are rows of that one table. No lock or
// gate is held across a claim, an attempt or an observation (G1 constraint 2).

const Out = InterlinkPeerTables.OutboxTable
export type OutRow = typeof Out.$inferSelect
type ID = SessionMessage.ID

/** The retry-stop states (K 2.5): an item in one of them is never claimed again. */
const FINAL = new Set(["accepted", "refused", "expired", "withdrawn", "ended"])
/** New reach and the plain messages that go with it: their owner session must exist at the claim (K 2.8.4 item 4). */
const OWNED = new Set(["task", "start", "message"])
/** The deliveries the worker claims again at the item's next attempt (K 2.5, 4.1; the worker's `claimable`). */
const CLAIMABLE = new Set(["owed", "uncertain"])
/** A claim whose read of N was busy: nothing was claimed or committed (the worker then sets its short backoff). */
const BUSY = "busy" as const
/** K's margin past N's attempt deadline before a claim with no observation resolves `unknown` (K 2.5). */
const DEADLINE_MARGIN_MS = 2_000

/** What an observation's transaction decided, for the caller's tool result and the worker. */
export interface Observed {
  readonly row: OutRow
  readonly observation: TransportObservation
}

/** A new item at A (K 3.1 step 7): new reach, or a caller's citation of its own outbox task. */
export interface Intent {
  readonly kind: "task" | "start" | "message"
  readonly caller: SessionID
  readonly call: { readonly message: ID; readonly call: string }
  readonly service: ServiceID
  readonly host: HostID
  readonly context: ContextID
  /** The target session; a start has none until B names it. */
  readonly session?: SessionID
  readonly body: InterlinkPeerItems.Body
  readonly attestation: SessionAttestation
  readonly identity: AcfAgentIdentity.Info
  /** The resources the sender's rule authorized; new reach only. */
  readonly resources: readonly string[]
  /** A citation's task: the caller's own outbox task row. */
  readonly cites?: OutRow
}

export type Enqueued =
  | { readonly type: "written"; readonly row: OutRow }
  | { readonly type: "existing"; readonly row: OutRow }
  | {
      readonly type: "refused"
      readonly why: "ended" | "older-lifetime" | "links-off" | "busy" | "too-large" | "no-port"
    }

export const make = (base: InterlinkBase.Part, rowPart: InterlinkRows.Part, limits?: InterlinkLimits.Limits) =>
  Effect.gen(function* () {
    const db = base.db
    const peer = base.peer
    const now = base.now
    const atomically = base.atomically
    const settings = base.settings.peer

    /** N's time encoding when its port is set; A's own clock as ISO time otherwise (A's local labels only). */
    const stamp = (ms: number): Timestamp => peer.items?.stamp(ms) ?? new Date(ms).toISOString()
    const own = () => InterlinkPeerScope.own(peer)
    const linked = () => InterlinkPeerScope.linked(peer)
    const serverOf = (row: Pick<OutRow, "peer_host" | "peer_service" | "context">) =>
      InterlinkPeerScope.serverLabel(peer, row.peer_host, row.peer_service, row.context)
    const setOut = (id: string, values: Parameters<typeof InterlinkPeerRecords.setOut>[2], guard?: SQL) =>
      InterlinkPeerRecords.setOut(db, id, values, guard)

    const outRow = (id: string) =>
      db
        .select()
        .from(Out)
        .where(eq(Out.id, id as ID))
        .get()
        .pipe(Effect.orDie)

    /** The schedule (K 4.1): after attempt `attempts`, the next step, then every `retryEveryMs`. */
    const nextAt = (attempts: number, at: number, retryAfter?: Timestamp) =>
      InterlinkPeerScope.retryAt(
        at,
        InterlinkPeerScope.step(settings.retrySteps, settings.retryEveryMs, attempts),
        retryAfter,
      )

    /**
     * The restart grace (K 2.5, 4.1): one attempt, within 15 minutes of the period's end, for an item whose period
     * ended while this service was not running: before this process started, or inside a scheduler gap.
     */
    const graceEligible = (row: Pick<OutRow, "expires_at" | "grace_attempt">, at: number) =>
      row.grace_attempt === null &&
      at < row.expires_at + settings.restartGraceMs &&
      (row.expires_at < peer.startedAt ||
        peer.gaps.some((gap) => row.expires_at >= gap.from && row.expires_at < gap.to))

    /** "Past its envelope" (K 2.5): the period has ended and the restart grace does not apply. */
    const past = (row: Pick<OutRow, "expires_at" | "grace_attempt">, at: number) =>
      at >= row.expires_at && !graceEligible(row, at)

    const isView = (row: OutRow) => row.kind === "task" || row.kind === "start"

    /**
     * K 7.2 (R-M8): a start's pair, bound once, after the merge's write that first set its session (the once-guard),
     * from whatever accepted evidence carried it; skipped when the local session is gone, so a deleted session's pair
     * is never re-created. It refunds nothing.
     */
    const bindPair = Effect.fnUntraced(function* (row: OutRow, session: SessionID, at: number) {
      if (limits === undefined || row.kind !== "start") return
      if ((yield* base.store.get(row.local_session)) === undefined) return
      const item = row.payload as unknown as Extract<Item, { kind: "start" }> | null
      const local = row.local_session as SessionID
      limits.observe(local, InterlinkPeerScope.remoteParty(row.peer_service, session) as SessionID, {
        id: row.id,
        kind: "task",
        from: local,
        at,
        first: InterlinkText.firstLine(item?.payload.text ?? ""),
      })
    })

    /** The merge's write-back for a task or start row (K 5.3), with A's own close time the first time it closes. */
    const merged = (row: OutRow, evidence: InterlinkPeerMerge.Evidence, at: number) => {
      const result = InterlinkPeerMerge.merge(InterlinkPeerMerge.viewOf(row, stamp), evidence)
      return { result, set: InterlinkPeerMerge.setOf(result.view, row, at) }
    }

    /**
     * A final notice to the row's owner (K 4.2 F8): a native pending row decided in the caller's transaction, and
     * recorded in the row's own `told`. Notices come in classes (slice 8, K 4.2):
     * - a final one (an expiry's, a final decision's) is decided once per row: its key is the row's `told`, so another
     *   class's notice about the same task never suppresses it;
     * - an interim one (a reconciliation round's, `reconcile.ts`) never writes `told` and dedupes among its own kind
     *   only, once per row and round (a row is applied once in a round);
     * - `ending`, a relationship end's (F10): always decided, its transition in the same transaction guarding it, as
     *   the user was told the outcome could still come while the relationship lasted.
     */
    const tell = Effect.fnUntraced(function* (row: OutRow, text: string, passive: boolean, ending = false) {
      if ((yield* base.store.get(row.local_session)) === undefined) return undefined
      if (!ending && ((yield* outRow(row.id))?.told ?? null) !== null) return undefined
      const id = yield* rowPart.notice({ kind: "delivery", recipient: row.local_session, task: row.id, text, passive })
      yield* setOut(row.id, { told: id })
      return { recipient: row.local_session, id } satisfies Notified
    })

    /** Admits notices decided in a transaction that has committed; a failure waits for the worker's retry. */
    const admit = (told: readonly (Notified | undefined)[]) =>
      rowPart.admitAll(told).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.sync(() => {
                for (const item of told) if (item !== undefined) peer.noticeRetry.set(item.id, item.recipient)
                peer.latch.bump()
              }),
        ),
      )

    // ---- Items K writes at A ------------------------------------------------------------------------------------

    /** The envelope from A's own party to the row's peer, frozen by N's codec. */
    const frozen = (
      envelope: Omit<InterlinkPeerItems.Envelope, "sentAt" | "expiresAt">,
      attestation: SessionAttestation,
      body: InterlinkPeerItems.Body,
      at: number,
      expires: number,
      resources: readonly string[] = [],
      pairReset?: number,
    ) => {
      if (peer.items === undefined) return undefined
      return InterlinkPeerItems.freeze(
        InterlinkPeerItems.build({ ...envelope, sentAt: stamp(at), expiresAt: stamp(expires) }, attestation, body, {
          resources,
          ...(pairReset === undefined ? {} : { pairReset: stamp(pairReset) }),
        }),
      )
    }

    /**
     * A cancel or withdrawal item for T (K 3.6), in the caller's transaction: one per `(T, key)`, the caller's own
     * attestation frozen with T, T's relationship epoch. T is never sent again; its view stays open, `cancelling`.
     */
    const cancelItem = Effect.fnUntraced(function* (
      target: OutRow,
      key: "cancel" | "cancel:owner-gone",
      reason: string,
      at: number,
    ) {
      const self = own()
      if (self === undefined) return undefined
      const item = target.payload as unknown as Item
      const id = SessionMessage.ID.create()
      const expires = at + settings.ordinaryPeriodMs
      const built = frozen(
        {
          id,
          context: target.context as ContextID,
          from: { hostID: self.hostID, serviceID: self.serviceID, sessionID: target.local_session },
          to: {
            hostID: target.peer_host ?? self.hostID,
            serviceID: target.peer_service,
            ...(target.peer_session === null ? {} : { sessionID: target.peer_session }),
          },
        },
        (item as Extract<Item, { attestation: SessionAttestation }>).attestation,
        {
          kind: "cancel",
          payload: { targetItemID: target.id, targetKind: target.kind as "task" | "start" | "message", reason },
        },
        at,
        expires,
      )
      if (built === undefined || built.type !== "frozen") return undefined
      const written = yield* db
        .insert(Out)
        .values(
          InterlinkPeerRecords.outValues({
            frozen: built.frozen,
            task: target.id,
            key,
            context: target.context,
            epoch: target.epoch,
            peer: { service: target.peer_service, host: target.peer_host, session: target.peer_session },
            local: target.local_session,
            attestation: target.attestation,
            expires,
            at,
          }),
        )
        .onConflictDoNothing()
        .returning({ id: Out.id })
        .get()
        .pipe(Effect.orDie)
      // One per (T, key): a repeated disposition finds the first and changes nothing.
      if (written === undefined) return undefined
      if (isView(target)) yield* setOut(target.id, { cancel: { state: "requested", at, reason, item: written.id } })
      return written.id
    })

    /**
     * K 3.1 step 7: one outbox row per tool call, in one transaction under N's snapshot. It reads the fence (an ended
     * relationship refuses; a held one writes `owed`), inserts the scope on first contact, stamps the scope's epoch on
     * new reach and the relationship's on a citation, counts a citing caller's follow-up, and, for new reach only,
     * passes the A-side link cut after its last suspending read (V6-H1). The owner is not checked here (decision 6).
     */
    const enqueue = Effect.fnUntraced(function* (intent: Intent) {
      const self = own()
      const validity = peer.validity
      if (self === undefined || validity === undefined || peer.items === undefined)
        return { type: "refused", why: "no-port" } satisfies Enqueued as Enqueued
      const newReach = InterlinkPeerItems.newReach(intent.body)
      const at = yield* now
      const id = SessionMessage.ID.create()
      const expires = at + settings.ordinaryPeriodMs
      // K 7.2 point 4: the next item on a pair a user reset carries the reset, once it has committed.
      const reset =
        intent.session === undefined
          ? undefined
          : InterlinkPeerScope.carry(
              peer,
              intent.caller,
              InterlinkPeerScope.remoteParty(intent.service, intent.session),
            )
      const built = frozen(
        {
          id,
          context: intent.context,
          from: { hostID: self.hostID, serviceID: self.serviceID, sessionID: intent.caller },
          to: {
            hostID: intent.host,
            serviceID: intent.service,
            ...(intent.session === undefined ? {} : { sessionID: intent.session }),
          },
        },
        intent.attestation,
        intent.body,
        at,
        expires,
        intent.resources,
        reset?.at,
      )
      if (built === undefined) return { type: "refused", why: "no-port" } satisfies Enqueued as Enqueued
      if (built.type !== "frozen") return { type: "refused", why: "too-large" } satisfies Enqueued as Enqueued
      // ACF: CP-ocp-113 (slice 8): an agent's own send; contention for N's shared guard is waited out briefly.
      const result = yield* InterlinkPeerScope.peerTxPatient(
        atomically,
        validity(intent.service, intent.context),
        (snapshot) =>
          Effect.gen(function* () {
            const earlier = yield* db
              .select()
              .from(Out)
              .where(
                and(
                  eq(Out.local_session, intent.caller),
                  eq(Out.local_message, intent.call.message),
                  eq(Out.local_call, intent.call.call),
                ),
              )
              .get()
              .pipe(Effect.orDie)
            if (earlier !== undefined) return { type: "existing", row: earlier } satisfies Enqueued as Enqueued
            if (snapshot.value.type === "ended") return { type: "refused", why: "ended" } satisfies Enqueued as Enqueued
            let scope = yield* InterlinkPeerScope.scopeOf(db, intent.service, intent.context)
            if (scope === undefined && snapshot.value.type === "valid") {
              yield* InterlinkPeerRecords.firstScope(
                db,
                intent.service,
                intent.context,
                snapshot.value,
                self.serviceID,
                at,
              )
              scope = yield* InterlinkPeerScope.scopeOf(db, intent.service, intent.context)
            }
            if (scope === undefined || scope.state === "ended")
              return { type: "refused", why: "ended" } satisfies Enqueued as Enqueued
            // RK2: a settlement is checked against its relationship's epoch, not only the scope's state.
            if (intent.cites !== undefined && intent.cites.epoch !== scope.epoch)
              return { type: "refused", why: "older-lifetime" } satisfies Enqueued as Enqueued
            // V6-H1, the A-side cut for explicit new reach, after the last suspending read.
            if (newReach && !linked()) return { type: "refused", why: "links-off" } satisfies Enqueued as Enqueued
            const row = yield* db
              .insert(Out)
              .values({
                ...InterlinkPeerRecords.outValues({
                  frozen: built.frozen,
                  task: intent.cites?.id ?? null,
                  context: intent.context,
                  epoch: scope.epoch,
                  peer: { service: intent.service, host: intent.host, session: intent.session ?? null },
                  local: intent.caller,
                  call: intent.call,
                  attestation: intent.identity,
                  resources: newReach ? [...intent.resources] : [],
                  expires,
                  at,
                }),
                delivery_mode:
                  "delivery" in intent.body.payload ? (intent.body.payload.delivery as "queue" | "steer") : null,
                admission: "unknown",
                ...(intent.kind === "message" ? {} : { task_state: "open" as const, followups: 0 }),
              })
              .returning()
              .get()
              .pipe(Effect.orDie)
            // A caller's citation of its open task is a follow-up, counted once with the row (as il/send.ts:87-95).
            if (intent.cites !== undefined && (intent.cites.task_state ?? "open") === "open")
              yield* setOut(intent.cites.id, { followups: sql`coalesce(${Out.followups}, 0) + 1` })
            return { type: "written", row } satisfies Enqueued as Enqueued
          }),
        peer,
      )
      if ("type" in result && result.type === "busy") return { type: "refused", why: "busy" } satisfies Enqueued
      const enqueued = result as Enqueued
      if (enqueued.type === "written") reset?.done()
      return enqueued
    })

    // ---- The claim (K 2.5's predicate) --------------------------------------------------------------------------

    type Claimed = OutRow & { readonly in_flight: number; readonly in_flight_binding: Binding }

    /**
     * K 2.8.4 at the claim: an owned item whose owner session is gone. Owed with no claim: withdrawn, nothing sent.
     * A task or start possibly exposed: one cancel item (`cancel:owner-gone`), T withdrawn, its view `cancelling`. An
     * uncertain message is left alone (no recall, L6) and still sent. No local notice: the owner is gone.
     */
    const ownerGone = Effect.fnUntraced(function* (row: OutRow, at: number) {
      const exposed = row.delivery !== "owed"
      if (exposed) {
        if (!isView(row)) return "keep" as const
        yield* cancelItem(row, "cancel:owner-gone", "caller deleted", at)
      }
      const view = isView(row) ? merged(row, { kind: "withdrawal", exposed, at: stamp(at) }, at).set : {}
      yield* setOut(row.id, { delivery: "withdrawn", ...view }, isNull(Out.in_flight))
      return "disposed" as const
    })

    /**
     * K 5.2's causal hold for a caller's citation of T: sent once T's admission is `accepted`; ended when T can no
     * longer have been admitted (refused, tombstoned, closed before its first input, or never possibly exposed);
     * held otherwise. A cancel is never held.
     */
    const dependency = Effect.fnUntraced(function* (row: OutRow) {
      if (row.kind !== "message" || row.task === null) return "go" as const
      const body = (row.payload as unknown as Extract<Item, { kind: "message" }>).payload
      if (body.type !== "caller-citation") return "go" as const
      const target = yield* outRow(row.task)
      if (target === undefined) return "end" as const
      if (target.admission === "accepted") return "go" as const
      if (
        target.admission === "refused" ||
        target.admission === "tombstoned" ||
        target.admission === "closed-before-input" ||
        target.admission === "closed-input-unconfirmed" ||
        target.task_local === "not-delivered" ||
        target.task_local === "before-it-was-sent" ||
        target.task_local === "relationship-ended"
      )
        return "end" as const
      return "hold" as const
    })

    /**
     * One claim transaction for a peer's items in a context, under N's snapshot (K 2.5): the link cut inside it
     * (V5-H2), a `valid` scope whose stored pair equals the snapshot's (the claim's binding), each row within its
     * envelope or its restart grace, its owner present for owned kinds, and its causal hold released. `only` narrows
     * the batch to named rows (the inline attempt); otherwise rows whose next attempt is due.
     */
    const claimOrBusy = Effect.fnUntraced(function* (service: string, context: string, only?: readonly string[]) {
      const validity = peer.validity
      if (validity === undefined || peer.deliver === undefined || !linked()) return [] as Claimed[]
      const told: Notified[] = []
      const result = yield* InterlinkPeerScope.peerTx(
        atomically,
        validity(service as ServiceID, context as ContextID),
        (snapshot) =>
          Effect.gen(function* () {
            if (!linked()) return [] as Claimed[]
            const key = InterlinkPeerScope.scopeKey(service, context)
            const scope = yield* InterlinkPeerScope.scopeOf(db, service, context)
            if (scope === undefined || scope.state !== "valid" || snapshot.value.type !== "valid")
              return [] as Claimed[]
            if (snapshot.value.admission !== scope.admission || snapshot.value.ownAdmission !== scope.own_admission) {
              // The admission changed: the end handler re-decides the lifetime (slice 6); nothing is claimed meanwhile.
              peer.samples.delete(key)
              peer.rereads.add(key)
              return [] as Claimed[]
            }
            yield* InterlinkPeerScope.sampled(peer, key, scope.epoch)
            // N's attempt orientation is fixed, whoever dialed: `origin` is this home's own admission, `destination` the
            // peer's (N `Attempt`); B checks the same pair from its side (`receive.ts`, the attempt's binding).
            const binding: Binding = { origin: scope.own_admission, destination: scope.admission }
            const at = yield* now
            const rows = yield* db
              .select()
              .from(Out)
              .where(
                and(
                  eq(Out.peer_service, service),
                  eq(Out.context, context),
                  inArray(Out.delivery, ["owed", "uncertain"]),
                  isNull(Out.in_flight),
                  isNull(Out.withdraw),
                  eq(Out.epoch, scope.epoch),
                  only === undefined
                    ? or(isNull(Out.next_attempt_at), lte(Out.next_attempt_at, at))
                    : inArray(Out.id, only as ID[]),
                ),
              )
              .orderBy(asc(Out.time_created))
              .limit(100)
              .all()
              .pipe(Effect.orDie)
            const claimed: Claimed[] = []
            for (const row of rows) {
              if (past(row, at)) continue
              const grace = at >= row.expires_at
              if (OWNED.has(row.kind) && (yield* base.store.get(row.local_session)) === undefined) {
                if ((yield* ownerGone(row, at)) === "disposed") continue
              }
              const held = yield* dependency(row)
              if (held === "hold") continue
              if (held === "end") {
                yield* setOut(row.id, { delivery: "withdrawn", last_observation: { type: "held", at } })
                const notice = yield* tell(row, InterlinkText.peer.outcome.dependentEnded(row.id, row.task!), false)
                if (notice !== undefined) told.push(notice)
                continue
              }
              const n = row.attempts + 1
              yield* setOut(
                row.id,
                {
                  in_flight: n,
                  in_flight_at: at,
                  in_flight_binding: binding,
                  attempts: n,
                  last_attempt_at: at,
                  first_sent_at: row.first_sent_at ?? at,
                  ...(grace ? { grace_attempt: n } : {}),
                },
                isNull(Out.in_flight),
              )
              claimed.push({ ...row, in_flight: n, in_flight_binding: binding })
            }
            return claimed
          }),
        peer,
      )
      yield* admit(told)
      if (!Array.isArray(result)) {
        // K 2.8.8, a reasoned exception to signalling through the cell: a busy read commits nothing, so there is no
        // cell to mark. The named rows were committed earlier (`enqueue`, `cancelItem`), so this bump cannot run ahead
        // of them, like the bumps after a cancel's commit and owner disposal; the worker claims them in its pass.
        // Callers with `only` run outside any transaction (`sendNow`: the tool's calls and `withdraw` after its commit);
        // inside an outer `atomically` this bump would come before that commit, the stall it exists to prevent.
        if (only !== undefined) peer.latch.bump()
        return BUSY
      }
      if (result.length > 0) yield* InterlinkPeerScope.cut(peer, "k.claim.after-commit")
      return result
    })
    const claim = (service: string, context: string, only?: readonly string[]) =>
      Effect.map(claimOrBusy(service, context, only), (claimed) => (claimed === BUSY ? ([] as Claimed[]) : claimed))

    // ---- The observation (K 2.5's transition table) -------------------------------------------------------------

    const observationText = (observation: TransportObservation) =>
      observation.type === "decided"
        ? observation.decision.type
        : observation.type === "ended"
          ? "ended"
          : observation.observation

    /**
     * Records claim n's observation (K 2.5), in one transaction: only n's own claim is cleared; a stale one changes
     * nothing. The decision, the merge, a saved withdrawal's resolution (withdrawn, or the cancel item) and expiry are
     * the table's rows; the final notice is decided in the same transaction and admitted after the commit.
     */
    const observe = Effect.fnUntraced(function* (id: string, n: number, observation: TransportObservation) {
      const at = yield* now
      const decided = yield* atomically(
        Effect.gen(function* () {
          const row = yield* outRow(id)
          if (row === undefined || row.in_flight !== n) return undefined
          const label = serverOf(row)
          let delivery = row.delivery
          let update: Partial<typeof Out.$inferInsert> = {
            in_flight: null,
            in_flight_at: null,
            in_flight_binding: null,
            last_observation: { type: observation.type, observation: observationText(observation), at },
          }
          let evidence: InterlinkPeerMerge.Evidence | undefined
          let notice: { readonly text: string; readonly passive: boolean } | undefined
          // Slice 8: a delivery already final (acceptance a peer's return proved while this claim was in flight) is
          // never lowered by an attempt that reports only uncertainty.
          const uncertain = FINAL.has(row.delivery) ? row.delivery : "uncertain"
          switch (observation.type) {
            case "unknown":
              delivery = uncertain
              update = { ...update, next_attempt_at: nextAt(row.attempts, at) }
              break
            case "reserved":
              // B holds a pending receipt: possibly admitted, never `owed` again (7-H1).
              delivery = uncertain
              evidence = { kind: "reserved" }
              update = { ...update, next_attempt_at: nextAt(row.attempts, at, observation.retryAfter) }
              break
            case "decided": {
              const decision = observation.decision
              const refused = decision.type === "refused" || decision.type === "tombstone"
              delivery = refused ? "refused" : "accepted"
              update = {
                ...update,
                decided_at: at,
                ...(refused ? { refusal: decision as unknown as Record<string, unknown> } : {}),
                ...("result" in decision ? { result: decision.result as unknown as Record<string, unknown> } : {}),
              }
              if (row.kind === "cancel" && row.task !== null) {
                // A cancel's outcome is merged into T's view as the evidence it reports (K 5.3, RK3).
                const target = yield* outRow(row.task)
                if (decision.type === "accepted" && target !== undefined) {
                  const outcome = decision.result as CancelResult
                  const view = merged(target, { kind: "cancel", outcome }, at)
                  yield* setOut(target.id, {
                    ...view.set,
                    cancel: { ...(target.cancel ?? {}), state: "answered", outcome },
                  })
                  notice = { text: InterlinkText.peer.outcome.cancelled(target.id, label, outcome), passive: false }
                } else notice = { text: InterlinkText.peer.outcome.refused(row, label, decision), passive: false }
              } else {
                const result =
                  "result" in decision
                    ? (decision.result as { readonly sessionID?: string; readonly recipient?: SessionDescriptor })
                    : undefined
                evidence = InterlinkPeerMerge.fromDecision(decision, result?.sessionID)
                // K 3.1 step 4: an accepted answer names its session's descriptor; A's cache keeps it for the boot.
                if (decision.type === "accepted" && result?.recipient !== undefined)
                  peer.sessions.set(
                    InterlinkPeerScope.remoteParty(row.peer_service, result.recipient.sessionID),
                    result.recipient,
                  )
                if (refused || decision.type === "closed-before-input" || decision.type === "closed-input-unconfirmed")
                  notice = { text: InterlinkText.peer.outcome.refused(row, label, decision), passive: false }
                else if (row.attempts > 1 && OWNED.has(row.kind))
                  notice = {
                    text: InterlinkText.peer.outcome.delivered(row.id, label, at, row.time_created),
                    passive: true,
                  }
              }
              break
            }
            default:
              // notSent, deferred, blocked, ended: no receiving decision on this attempt; the state is unchanged.
              update = {
                ...update,
                next_attempt_at: nextAt(
                  row.attempts,
                  at,
                  "retryAfter" in observation ? observation.retryAfter : undefined,
                ),
              }
          }
          // A saved withdrawal, carried out by this claim's row (K 2.5, 3.6).
          let cancelling = false
          let answered = false
          if (row.withdraw === "requested" && delivery !== "refused") {
            if (delivery === "owed") {
              delivery = "withdrawn"
              evidence = { kind: "withdrawal", exposed: false, at: stamp(at) }
              notice = { text: InterlinkText.peer.outcome.beforeSent(row.id), passive: false }
              answered = true
            } else {
              if (delivery === "uncertain") delivery = "withdrawn"
              cancelling = true
              notice = undefined
            }
          } else if (!FINAL.has(delivery) && past(row, at)) {
            // Expiry, applied by the row that resolves the claim: owed was never exposed; uncertain may have been.
            const exposed = delivery === "uncertain"
            delivery = "expired"
            evidence = { kind: "expiry", exposed, at: stamp(at) }
            notice = {
              text: InterlinkText.peer.outcome.expired(row, label, exposed, at, observationText(observation)),
              passive: false,
            }
          }
          update = { ...update, delivery }
          let bound: SessionID | undefined
          if (evidence !== undefined && isView(row)) {
            const view = merged({ ...row, ...update } as OutRow, evidence, at)
            update = { ...update, ...view.set }
            bound = view.result.bound as SessionID | undefined
          }
          if (answered) update = { ...update, cancel: { ...(row.cancel ?? {}), state: "answered" } }
          yield* setOut(row.id, update)
          const after = (yield* outRow(id))!
          // K 2.8.8: the tool's inline attempt runs outside the worker, so this commit wakes it when it leaves the
          // worker work: the item claimable again at its next attempt, or an accepted open view, a relationship for
          // the minute check (K 3.8; with an uncertain one, the worker's `openScopes` test).
          if (
            CLAIMABLE.has(after.delivery) ||
            (isView(after) && after.task_state === "open" && after.delivery === "accepted")
          )
            yield* InterlinkPeerScope.mark
          const cancel = cancelling
            ? yield* cancelItem(after, "cancel", (row.cancel?.["reason"] as string | null) ?? "", at)
            : undefined
          const told = notice === undefined ? undefined : yield* tell(after, notice.text, notice.passive)
          // Slice 8: an end whose sweep this claim kept waiting (K 3.8) resumes once the claim is resolved. The request
          // is recorded in this transaction, which holds the database's only permit, so the worker's reread reads the
          // committed outcome; the cell wakes it on the commit, or on an interruption that may follow the commit
          // (C22), whatever runs after. A rollback leaves only a harmless resumed sweep.
          const scope = yield* InterlinkPeerScope.scopeOf(db, row.peer_service, row.context)
          if (scope?.state === "ended" && scope.swept !== true) {
            peer.rereads.add(InterlinkPeerScope.scopeKey(row.peer_service, row.context))
            yield* InterlinkPeerScope.mark
          }
          return { row: (yield* outRow(id))!, told, cancel, bound }
        }),
      )
      if (decided === undefined) return undefined
      yield* admit([decided.told])
      if (decided.cancel !== undefined) peer.latch.bump()
      if (decided.bound !== undefined) yield* bindPair(decided.row, decided.bound, at)
      return { row: decided.row, observation } satisfies Observed
    })

    /**
     * One attempt for a peer's claimed items (K 3.1 step 8, 4.1): after the claim's commit and before any bytes, a
     * primary-key re-read aborts an item a withdrawal or a final state reached meanwhile (`notSent`); then N's
     * `deliver` within its deadline plus K's margin, else `unknown`; then each item's observation.
     */
    const attemptOrBusy = Effect.fnUntraced(function* (service: string, context: string, only?: readonly string[]) {
      // No transport seam (a home N has not wired): nothing is claimed, so nothing is left in flight.
      if (peer.deliver === undefined) return [] as Observed[]
      const claimed = yield* claimOrBusy(service, context, only)
      if (claimed === BUSY) return BUSY
      const observed: Observed[] = []
      for (const row of claimed) {
        const fresh = yield* outRow(row.id)
        const observation: TransportObservation =
          fresh === undefined || fresh.withdraw !== null || FINAL.has(fresh.delivery)
            ? { type: "notSent", cause: "transport", observation: "withdrawn before it was sent" }
            : yield* InterlinkPeerScope.bounded<TransportObservation>(
                peer.deliver!(
                  context as ContextID,
                  service as ServiceID,
                  { item: fresh.payload as unknown as Item, digest: fresh.digest! } satisfies FrozenItem,
                  row.in_flight_binding,
                  String(row.in_flight),
                ),
                peer.attemptDeadline + DEADLINE_MARGIN_MS,
                { type: "unknown", observation: "the attempt failed here" },
                { type: "unknown", observation: "no answer by the attempt deadline" },
              )
        const result = yield* observe(row.id, row.in_flight, observation)
        if (result !== undefined) observed.push(result)
      }
      return observed
    })
    const attempt = (service: string, context: string, only?: readonly string[]) =>
      Effect.map(attemptOrBusy(service, context, only), (observed) =>
        observed === BUSY ? ([] as Observed[]) : observed,
      )
    /** The worker's attempt for a due group: `"busy"` when its claim's read of N was busy, so nothing was claimed. */
    const attemptDue = (service: string, context: string) => attemptOrBusy(service, context)

    /** The inline first attempt of a row just written (K 3.1 step 8), and its observation. */
    const sendNow = Effect.fnUntraced(function* (row: OutRow) {
      const observed = yield* attempt(row.peer_service, row.context, [row.id])
      return observed.find((item) => item.row.id === row.id)
    })

    // ---- Expiry, recovery and withdrawal ------------------------------------------------------------------------

    /**
     * Expiry of rows with no claim in flight (K 2.5): whichever first finds one past its envelope, by a conditional
     * update. Owed: `expired`, `closed (not delivered)`; uncertain: `expired`, the view open, admission unchanged.
     * Runs in every state from `classified`, with or without a link. The notice names what held the item back: a
     * relationship on hold (RK8), or this service's links being off (K-FI-NH10). Returns how many it expired.
     */
    const expire = Effect.fnUntraced(function* () {
      const at = yield* now
      const rows = yield* db
        .select()
        .from(Out)
        .where(and(inArray(Out.delivery, ["owed", "uncertain"]), isNull(Out.in_flight), lte(Out.expires_at, at)))
        .limit(100)
        .all()
        .pipe(Effect.orDie)
      const told: (Notified | undefined)[] = []
      let expired = 0
      for (const candidate of rows) {
        if (!past(candidate, at)) continue
        told.push(
          yield* atomically(
            Effect.gen(function* () {
              const row = yield* outRow(candidate.id)
              if (row === undefined || row.in_flight !== null || FINAL.has(row.delivery) || !past(row, at))
                return undefined
              expired++
              const exposed = row.delivery === "uncertain"
              const scope = yield* InterlinkPeerScope.scopeOf(db, row.peer_service, row.context)
              const held =
                scope?.state === "held" ? InterlinkText.peer.heldNote(serverOf(row), scope.since ?? at) : undefined
              const off =
                peer.readiness === "links-off"
                  ? InterlinkText.peer.linksOffNote(peer.unavailable?.observation ?? peer.failed?.cause)
                  : undefined
              const view = isView(row) ? merged(row, { kind: "expiry", exposed, at: stamp(at) }, at).set : {}
              yield* setOut(row.id, { delivery: "expired", ...view })
              const text = InterlinkText.peer.outcome.expired(
                row,
                serverOf(row),
                exposed,
                at,
                held ?? off ?? (row.last_observation?.["observation"] as string | undefined) ?? undefined,
                row.expires_at < peer.startedAt ? { startedAt: peer.startedAt } : undefined,
              )
              return yield* tell((yield* outRow(row.id))!, text, false)
            }),
          ),
        )
      }
      yield* admit(told)
      return expired
    })

    /**
     * At restart, before any new attempt (K 2.5, 2.6 step 2): a claim found in flight may have sent its bytes, so its
     * row becomes `uncertain`, and a withdrawal saved during it is carried out in the same transaction (the cancel
     * item, `withdrawn`). Called by the prepass (slice 6).
     */
    const recover = Effect.fnUntraced(function* () {
      const at = yield* now
      const rows = yield* db.select().from(Out).where(isNotNull(Out.in_flight)).all().pipe(Effect.orDie)
      for (const candidate of rows)
        yield* atomically(
          Effect.gen(function* () {
            const row = yield* outRow(candidate.id)
            if (row === undefined || row.in_flight === null) return
            const uncertain = FINAL.has(row.delivery) ? row.delivery : "uncertain"
            const cleared = { in_flight: null, in_flight_at: null, in_flight_binding: null, delivery: uncertain }
            const withdrawn = row.withdraw === "requested" && uncertain === "uncertain"
            if (withdrawn)
              yield* cancelItem({ ...row, ...cleared } as OutRow, "cancel", row.cancel?.["reason"] as string, at)
            yield* setOut(row.id, withdrawn ? { ...cleared, delivery: "withdrawn" } : cleared)
          }),
        )
      return rows.length
    })

    /**
     * `interlink cancel: T` on A's outbox task (K 3.6), one transaction on T's row. Owed with no claim: withdrawn
     * locally, nothing sent. A claim in flight: `withdraw: requested`, resolved by the claim. Possibly admitted (or
     * accepted, or expired while uncertain) with its view open: one cancel item; T is never sent again. Otherwise
     * answered locally from the view.
     */
    const withdraw = Effect.fnUntraced(function* (task: string, reason: string | undefined) {
      const at = yield* now
      const result = yield* atomically(
        Effect.gen(function* () {
          const row = yield* outRow(task)
          if (row === undefined) return { type: "none" } as const
          const view = InterlinkPeerMerge.viewOf(row, stamp)
          if (row.delivery === "owed" && row.in_flight === null) {
            yield* setOut(row.id, {
              delivery: "withdrawn",
              ...merged(row, { kind: "withdrawal", exposed: false, at: stamp(at) }, at).set,
              cancel: { state: "answered", at, reason: reason ?? null },
            })
            return { type: "withdrawn" } as const
          }
          if (row.in_flight !== null && (row.delivery === "owed" || row.delivery === "uncertain")) {
            yield* setOut(row.id, { withdraw: "requested", cancel: { state: "requested", at, reason: reason ?? null } })
            return { type: "cancelling" } as const
          }
          const mayRun =
            view.state === "open" &&
            (view.admission === "accepted" ||
              view.admission === "reserved" ||
              (view.admission === "unknown" && row.delivery !== "owed"))
          if (!mayRun) return { type: "closed", view } as const
          const cancel = yield* cancelItem(row, "cancel", reason ?? "", at)
          if (row.delivery === "uncertain") yield* setOut(row.id, { delivery: "withdrawn" })
          return { type: "requested", cancel } as const
        }),
      )
      if (result.type === "requested" && result.cancel !== undefined) {
        const row = (yield* outRow(result.cancel))!
        const observed = yield* sendNow(row)
        return { ...result, observed }
      }
      return result
    })

    /**
     * K 2.8.4: K's own step when a session is deleted, beside native `deleted` and isolated from it. From
     * `classified`, the session's outbox items are disposed of under N's snapshot, one relationship at a time: owed
     * with no claim, withdrawn locally; a claim in flight, `withdraw: requested` for that claim to carry out; a task or
     * start possibly exposed or accepted and still open, one `cancel:owner-gone` item; an uncertain or accepted
     * message is not recalled. Below `classified` the ID is recorded for the boot branch's handoff; while K is `off`,
     * nothing. A busy store keeps the ID for the worker, so the disposition is made once it reads (V6-M2).
     */
    const deletedOwner = Effect.fnUntraced(function* (sessionID: string) {
      if (peer.readiness === "off") return "off" as const
      if (!InterlinkPeerScope.classified(peer.readiness)) {
        peer.owners.add(sessionID)
        return "recorded" as const
      }
      const live = and(
        eq(Out.local_session, sessionID as SessionID),
        inArray(Out.kind, ["task", "start", "message"]),
        or(
          inArray(Out.delivery, ["owed", "uncertain"]),
          and(
            inArray(Out.kind, ["task", "start"]),
            eq(Out.delivery, "accepted"),
            or(isNull(Out.task_state), eq(Out.task_state, "open")),
          ),
        ),
      )
      const groups = yield* db
        .selectDistinct({ service: Out.peer_service, context: Out.context })
        .from(Out)
        .where(live)
        .all()
        .pipe(Effect.orDie)
      let retained = false
      for (const group of groups) {
        const validity = peer.validity
        if (validity === undefined) {
          retained = true
          continue
        }
        const done = yield* InterlinkPeerScope.peerTx(
          atomically,
          validity(group.service as ServiceID, group.context as ContextID),
          (snapshot) =>
            Effect.gen(function* () {
              // An ended relationship's items are its sweep's (K 3.8), not this step's.
              if (snapshot.value.type === "ended") return "skipped" as const
              const at = yield* now
              const rows = yield* db
                .select()
                .from(Out)
                .where(and(live, eq(Out.peer_service, group.service), eq(Out.context, group.context)))
                .all()
                .pipe(Effect.orDie)
              for (const row of rows) {
                if (row.in_flight !== null) {
                  yield* setOut(row.id, {
                    withdraw: "requested",
                    ...(isView(row) ? { cancel: { state: "requested", at, reason: "caller deleted" } } : {}),
                  })
                  continue
                }
                if (row.delivery === "accepted") {
                  yield* cancelItem(row, "cancel:owner-gone", "caller deleted", at)
                  continue
                }
                yield* ownerGone(row, at)
              }
              return "disposed" as const
            }),
          peer,
        )
        if (typeof done === "object" && done.type === "busy") retained = true
      }
      if (retained) {
        peer.owners.add(sessionID)
        peer.latch.bump()
        return "retained" as const
      }
      peer.owners.delete(sessionID)
      if (groups.length > 0) peer.latch.bump()
      return "disposed" as const
    })

    const scopeRows = (service: string, context: string) =>
      db
        .select()
        .from(Out)
        .where(and(eq(Out.peer_service, service), eq(Out.context, context)))
        .all()
        .pipe(Effect.orDie)
    const liveRow = (row: OutRow) => row.delivery === "owed" || row.delivery === "uncertain"
    /** K 3.8's disposition predicate at A: a row an end disposes, live (owed or uncertain) or an open view. */
    const endable = (row: OutRow) => {
      if (liveRow(row)) return true
      if (!isView(row)) return false
      const where = InterlinkPeerMerge.column(InterlinkPeerMerge.viewOf(row, stamp))
      return where === "open" || where === "returnable-closed"
    }
    /**
     * Whether an ended relationship still holds work its end must settle (slice 8): the sweep's completion test. A row
     * the disposition's own predicate still holds (live, or an open view), and any row whose claim is in flight, which
     * the dispositions skip and whose observation may still make it live; that observation resumes the sweep.
     */
    const remaining = (service: string, context: string) =>
      Effect.map(scopeRows(service, context), (rows) => rows.some((row) => endable(row) || row.in_flight !== null))

    /**
     * K 3.8's sweep at A, for one ended relationship: every outbox item not final ends `ended` (no K decided it), an
     * open task's view closes `closed (relationship ended)` through the merge, and each local party is told, once;
     * for a copy's inheritance, one notice per local session lists its items, and nothing names the peer as decider.
     * Items whose claim is in flight are left to their observation, still owed or uncertain, which keeps the scope
     * unswept. Carrying out a recorded end needs no N read (CP-ocp-113 2.17). Each disposition commits with its
     * notice: one transaction per row, or for a copy one per local session, its rows and the notice listing them
     * (slice 8, F10), so no row closes untold and a resumed sweep, finding the rows final, tells nothing again.
     */
    const endItems = Effect.fnUntraced(function* (
      service: string,
      context: string,
      at: number,
      cause: "peer" | "copy" | "other",
    ) {
      const rows = yield* scopeRows(service, context)
      /** One row's disposition, inside its caller's transaction: the row as it was, or undefined when it is not due. */
      const dispose = Effect.fnUntraced(function* (id: string) {
        const row = yield* outRow(id)
        if (row === undefined || row.in_flight !== null || !endable(row)) return undefined
        const view = isView(row) ? merged(row, { kind: "relationship-end", at: stamp(at) }, at).set : {}
        yield* setOut(row.id, { ...(liveRow(row) ? { delivery: "ended" as const } : {}), ...view })
        return row
      })
      const due = rows.filter((row) => endable(row) && row.in_flight === null)
      const told: (Notified | undefined)[] = []
      if (cause === "copy") {
        const owners = new Map<string, string[]>()
        for (const row of due) owners.set(row.local_session, [...(owners.get(row.local_session) ?? []), row.id])
        for (const ids of owners.values())
          told.push(
            yield* atomically(
              Effect.gen(function* () {
                const closed: string[] = []
                for (const id of ids) if ((yield* dispose(id)) !== undefined) closed.push(id)
                if (closed.length === 0) return undefined
                const first = (yield* outRow(closed[0]!))!
                return yield* tell(first, InterlinkText.peer.outcome.copied(closed), false, true)
              }),
            ),
          )
      } else {
        for (const candidate of due)
          told.push(
            yield* atomically(
              Effect.gen(function* () {
                const row = yield* dispose(candidate.id)
                if (row === undefined) return undefined
                const text = InterlinkText.peer.outcome.ended(row, serverOf(row), at, row.delivery !== "owed", cause)
                return yield* tell((yield* outRow(row.id))!, text, false, true)
              }),
            ),
          )
      }
      yield* admit(told)
    })

    return {
      outRow,
      enqueue,
      claim,
      observe,
      attempt,
      attemptDue,
      sendNow,
      expire,
      recover,
      withdraw,
      deletedOwner,
      endItems,
      remaining,
      graceEligible,
      past,
      // For the reconcile rounds (slice 5): the same pair binding, notice admission and labels.
      bindPair,
      admit,
      serverOf,
      stamp,
    }
  })

export type Part = Effect.Success<ReturnType<typeof make>>
