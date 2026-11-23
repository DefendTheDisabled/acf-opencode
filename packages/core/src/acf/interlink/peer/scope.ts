export * as InterlinkPeerScope from "./scope.js"

import { and, eq } from "drizzle-orm"
import { Cause, Context, Deferred, Duration, Effect, Exit, Fiber, Option, Scope } from "effect"
import type { Database } from "../../../database/database.js"
import type { InterlinkSql } from "../tables.js"
import type {
  Busy,
  ContextID,
  EnrollmentFact,
  HostID,
  LocalPeerEvent,
  PeerSetupFailure,
  RegisteredContact,
  ServiceID,
  SessionDescriptor,
  ValidatedSnapshot,
} from "../network/contract.js"
import type { ActiveNetwork, KCut, KTestControls, NetworkInput } from "../contract.js"
import type { Port } from "./items.js"
import { InterlinkPeerTables } from "./tables.js"

// ACF: CP-ocp-113 (K 2.8.0, 2.8.3, 2.8.5, 2.8.7, 2.8.8; slice 1). K's per-service readiness and its transition table,
// the post-commit signal native `atomically` uses, the scope record, `peerTx`, and the two guards' decisions as pure
// functions: `peerAdmission` and the owed-report predicates.

type DB = Database.Interface["db"]

/** K's readiness, in memory per boot; nothing about it is stored (K 2.8.0). */
export type Readiness = "off" | "storing" | "stored" | "classified" | "publishing" | "linked" | "links-off" | "retired"

/** From `stored` on, the peer columns exist and native peer branches apply K's marker term (K 2.8.3). */
export const stored = (readiness: Readiness) => readiness !== "off" && readiness !== "storing"

/** From `classified` on, private repair is done and the guards decide from the scope (K 2.8.0). */
export const classified = (readiness: Readiness) => stored(readiness) && readiness !== "stored"

/**
 * The transitions K 2.8.0's table allows. `links-off` and `retired` are final for the boot: no path leads back to
 * `linked` before a restart.
 */
const transitions: Record<Readiness, readonly Readiness[]> = {
  off: ["storing"],
  storing: ["stored"],
  stored: ["classified"],
  classified: ["publishing", "links-off", "retired"],
  publishing: ["linked", "links-off"],
  linked: ["links-off"],
  "links-off": [],
  retired: [],
}

export class Transition extends Error {}

/** Moves K to `to`, or dies: an illegal transition is a defect in K, never a runtime outcome. */
export const advance = (peer: Peer, to: Readiness) =>
  Effect.suspend(() => {
    if (!transitions[peer.readiness].includes(to))
      return Effect.die(new Transition(`Interlink peer readiness cannot move from ${peer.readiness} to ${to}`))
    peer.readiness = to
    peer.since = Date.now()
    return Effect.void
  })

/**
 * Why K cannot act on cross-service work now, for a tool call that meets it while K is below `stored`: K's state, in
 * the words a refusal names (the co-owner's C1 amendment). Undefined from `stored` on.
 * - `starting`: K's branch is running, so its links may still start this boot;
 * - `failed`: a step of K's setup failed (detection or storage), and only a restart retries it;
 * - `links-off`: N's fact is `unavailable` with no footprint, so K stays `off` this boot;
 * - `not-joined`: no proof this home is enrolled, and no K setup ran.
 */
export type Unready =
  | { readonly type: "starting"; readonly since: number }
  | { readonly type: "failed"; readonly cause: string }
  | { readonly type: "links-off"; readonly cause: string; readonly since: number }
  | { readonly type: "not-joined" }

export const unready = (peer: Peer): Unready | undefined => {
  if (stored(peer.readiness)) return undefined
  if (peer.failed !== undefined) return { type: "failed", cause: peer.failed.cause.split("\n")[0] ?? "" }
  if (peer.readiness === "storing") return { type: "starting", since: peer.since }
  if (peer.unavailable !== undefined)
    return { type: "links-off", cause: peer.unavailable.observation, since: peer.unavailable.since }
  return { type: "not-joined" }
}

/** `Unready`, and a retired home (its time is the retired fact's `revokedAt`). */
export type LinkState = Unready | { readonly type: "retired"; readonly at: number }

/**
 * Why a call carrying remote intent cannot go now (CP 2.15 and 8.10, C-1): undefined only while K is `linked`. A home
 * whose fact is present is never "not joined": below `classified` and while publishing its links are starting.
 */
export const linkState = (peer: Peer): LinkState | undefined => {
  if (peer.readiness === "linked") return undefined
  if (peer.readiness === "retired")
    return { type: "retired", at: peer.fact.type === "retired" ? peer.fact.revokedAt : peer.since }
  if (peer.readiness === "links-off")
    return {
      type: "links-off",
      cause: peer.unavailable?.observation ?? "",
      since: peer.unavailable?.since ?? peer.since,
    }
  if (peer.failed !== undefined) return { type: "failed", cause: peer.failed.cause.split("\n")[0] ?? "" }
  const below = unready(peer)
  if (below !== undefined && (below.type !== "not-joined" || peer.fact.type === "absent")) return below
  return { type: "starting", since: peer.since }
}

/**
 * The reason K's own fence paths store on a task they cancel because its relationship ended (K 3.8). Native paths
 * never write it, so a cancel with this reason is a relationship end, never a cancel the peer requested (K 2.8.3).
 */
export const RELATIONSHIP_ENDED = "relationship ended"

/** Native's reason for a user's withdrawal of a task's input, written only by its projector (`projectors.ts:81`). */
export const WITHDRAWN_BY_USER = "withdrawn by user"

/**
 * K's latch: a generation the worker samples, and a signal it registers before rechecking (K 2.8.8). `bump` moves the
 * generation and wakes every registered waiter.
 */
export const latch = () => {
  let generation = 0
  let signal = Deferred.makeUnsafe<void>()
  return {
    generation: () => generation,
    /** The next bump's signal. Register it, then recheck the generation, then await it. */
    register: () => signal,
    bump: () => {
      generation++
      const done = signal
      signal = Deferred.makeUnsafe<void>()
      Deferred.doneUnsafe(done, Exit.void)
    },
  }
}
export type Latch = ReturnType<typeof latch>

const absent: EnrollmentFact = { type: "absent" }

/** K's mutable per-service holder; one per Interlink service, created with it. */
export const make = (input?: { readonly network?: NetworkInput; readonly test?: KTestControls }) => ({
  readiness: "off" as Readiness,
  /** When K entered its current readiness, on the wall clock (a refusal's "since"). */
  since: Date.now(),
  latch: latch(),
  /** This boot's enrolment fact, fixed at construction (CP-ocp-114 2.2 step 7). */
  fact: input?.network?.fact ?? absent,
  test: input?.test,
  /**
   * Why K's links are off this boot: N's cause when its fact is `unavailable` (K stays `off` with no footprint), or
   * the first failure that took the links down (`linkDown`). For the own view and the links-off wordings.
   */
  unavailable: undefined as PeerSetupFailure | undefined,
  /** The branch step that failed, if one did: K stays at the state it reached. */
  failed: undefined as { step: string; cause: string; since: number } | undefined,
  /** K's boot branch, while it runs: peer resume waits for it (slice 6). */
  branch: undefined as Fiber.Fiber<void> | undefined,
  /**
   * N's validity read and label snapshot (revision 8.2): present exactly when the fact is `active` (contract.ts
   * `NetworkInput`). A retired, unavailable or absent home has neither, and the paths that read them say so.
   */
  validity: input?.network?.validity,
  labels: input?.network?.labels,
  /**
   * A's peer-session cache (K 3.1 step 4), by remote pair (`remoteParty`): the descriptors B's lookups and accepted
   * answers named, in memory for the boot. A send whose target is cached can be authorized while its service is away.
   */
  sessions: new Map<string, SessionDescriptor>(),
  /**
   * Per scope (`scopeKey`), its last successful validity read: the lifetime it was of and when, on the monotonic
   * clock (K 2.8.0, V6-M1). A scope with no entry is unverified this boot. The prepass, the reread, the minute
   * check and a decision's own snapshot write it (slice 6); a busy read removes it.
   */
  samples: new Map<string, Sample>(),
  /** Scopes a guard found without a fresh sample: the worker rereads and re-drives them (K 2.8.0; slice 5). */
  rereads: new Set<string>(),
  /** What K's item writers need from N's codec and slice 4 (`items.ts` `Port`); unset, they leave duties in place. */
  items: undefined as Port | undefined,
  /** N's attempt and query: present exactly when the fact is `active` (contract.ts `NetworkInput`). */
  deliver: input?.network?.deliver,
  query: input?.network?.query,
  attemptDeadline: input?.network?.attemptDeadline ?? 10_000,
  /**
   * When this process started, on the wall clock, and the scheduler gaps the worker detected: an item whose period
   * ended in either gets the restart grace's one attempt (K 2.5, 4.1). Tests set them.
   */
  startedAt: Date.now(),
  gaps: [] as { readonly from: number; readonly to: number }[],
  /** K's notice rows whose admission failed after their commit, by row ID: the worker retries them (K 2.8.8). */
  noticeRetry: new Map<string, string>(),
  /**
   * Owner sessions whose deletion K has still to dispose of (K 2.8.4): recorded below `classified` for the handoff
   * (slice 6 drains them), and kept when a disposition met a busy store (V6-M2), for the worker.
   */
  owners: new Set<string>(),
  /**
   * K 7.2 point 4: the last user-channel reset of each local session, and the last one carried to each remote pair,
   * so the next item on that pair carries `pairReset` once.
   */
  resets: new Map<string, number>(),
  carried: new Map<string, number>(),
  /** N's local surface as handed over (slice 6): peer resume opens dispatch through it and subscribes to its events. */
  network: input?.network,
  /** N's local events not yet handled, in arrival order: the worker drains them (K 2.8.2; slice 6). */
  events: [] as LocalPeerEvent[],
  /**
   * A fatal listener loss N reported after a successful open (`dispatch-off`), latched for the boot: the completion
   * cut never publishes `linked` once it is set (V5-H2).
   */
  fatal: undefined as PeerSetupFailure | undefined,
  /** Per scope, the registered endpoint and incarnation its last read saw (R1-M1): a change asks for reconciliation. */
  contacts: new Map<string, RegisteredContact>(),
  /**
   * Per scope, since when its reads have failed verification, on the wall clock, with N's last safe observation
   * (local revision 8.4): set by a busy read that carries a `failure`, kept across reads, cleared by the next read that
   * is not busy. Plain contention, a busy read with no `failure`, neither sets nor clears it. N keeps no clock for it.
   */
  unverified: new Map<string, { readonly since: number; readonly observation: string }>(),
})
export type Peer = ReturnType<typeof make>

/**
 * Whether the peer's registered contact changed between two reads (K 3.8, R1-M1): only a value present in both that
 * differs counts, its incarnation, its address version or a non-empty endpoint list. A value appearing (a first
 * publication) or disappearing (an ended peer reads with no contact) is not a proven restart and asks for nothing.
 */
export const contactChanged = (before: RegisteredContact, after: RegisteredContact) =>
  (before.bootID !== null && after.bootID !== null && before.bootID !== after.bootID) ||
  (before.addressVersion !== null && after.addressVersion !== null && before.addressVersion !== after.addressVersion) ||
  (before.endpoints.length > 0 &&
    after.endpoints.length > 0 &&
    JSON.stringify(before.endpoints) !== JSON.stringify(after.endpoints))

/**
 * The links go down for the rest of this boot (K 2.8.0, V5-H2): `links-off` from `classified`, `publishing` or
 * `linked`, the first cause kept. Synchronous, so N's event handler can call it at once; the worker follows up.
 */
export const linkDown = (peer: Peer, failure: PeerSetupFailure) => {
  if (peer.unavailable === undefined) peer.unavailable = failure
  if (peer.readiness === "classified" || peer.readiness === "publishing" || peer.readiness === "linked") {
    peer.readiness = "links-off"
    peer.since = Date.now()
  }
  peer.latch.bump()
}

export interface Sample {
  /** The scope's epoch the read was of. */
  readonly epoch: number
  /** Monotonic milliseconds (`monotonic`). */
  readonly at: number
}

/** A scope's key in K's in-memory maps. */
export const scopeKey = (peerService: string, context: string) => `${peerService}\u0000${context}`

/** The monotonic clock samples are kept on (K 2.8.0, V6-M1): never the wall clock, which can step. */
export const monotonic = Effect.sync(() => performance.now())

/** Records a successful validity read of a scope's current lifetime (K 2.8.0). */
export const sampled = (peer: Peer, key: string, epoch: number) =>
  Effect.map(monotonic, (at) => {
    peer.samples.set(key, { epoch, at })
  })

/** Asks the worker to reread a scope and re-drive what waits on it, and signals it (K 2.8.0, V6-M1). */
export const reread = (peer: Peer, key: string) =>
  Effect.sync(() => {
    peer.rereads.add(key)
    peer.latch.bump()
  })

/** A remote pair's key in the pair map: the peer reference, `<service>/<session>` (K 7.2 point 1). */
export const remoteParty = (service: string, session: string) => `${service}/${session}`

/** This home's own party when its fact is `active` (and, with `retired`, a retired home's too); else undefined. */
export const own = (peer: Peer, retired = false) =>
  peer.fact.type === "active" || (retired && peer.fact.type === "retired") ? peer.fact.own : undefined

/** N's whole surface with this boot's `active` fact (E2 S3); undefined with any other fact or no input. */
export const surface = (peer: Peer) => (peer.network !== undefined && isActive(peer.network) ? peer.network : undefined)
const isActive = (network: NetworkInput): network is ActiveNetwork => network.fact.type === "active"

/** The link cut (V5-H2, V6-G2): K is `linked`. */
export const linked = (peer: Peer) => peer.readiness === "linked"

/** A peer's server label in N's view (revision 8.2), else its service ID. */
export const serverLabel = (peer: Peer, host: string | null, service: string, context: string) =>
  (host === null
    ? undefined
    : peer.labels?.(host as HostID, service as ServiceID, context as ContextID).server.value) ?? service

/** A retry schedule's wait (K 2.8.8, 4.1): the step after `tries` failed tries, then every `every`. */
export const step = (steps: readonly number[], every: number, tries: number) => steps[tries - 1] ?? every

/** The next try: `wait` after `at`, never before a peer's `retryAfter` (K 4.1). */
export const retryAt = (at: number, wait: number, retryAfter?: string) => {
  const after = retryAfter === undefined ? Number.NaN : Date.parse(retryAfter)
  return Number.isNaN(after) ? at + wait : Math.max(at + wait, after)
}

/**
 * One call to N with a deadline (K 2.5, 4.4): its answer; `failed` when it fails here, `late` when no answer comes by
 * the deadline. An interruption passes through.
 */
export const bounded = <A>(call: Effect.Effect<A>, deadline: number, failed: A, late: A) =>
  call.pipe(
    Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(failed))),
    Effect.timeoutOption(deadline),
    Effect.map((answer) => Option.getOrElse(answer, () => late)),
  )

/**
 * K 7.2 point 4: the reset time the next item from `local` to `remote` carries: the local session's last user-channel
 * reset when it is later than the last one carried on that pair; undefined otherwise. `done`, called once the item's
 * write has committed, marks it carried, so a write that rolled back leaves it for the next item.
 */
export const carry = (peer: Peer, local: string, remote: string) => {
  const at = peer.resets.get(local)
  if (at === undefined) return undefined
  const pair = `${local} ${remote}`
  if ((peer.carried.get(pair) ?? -1) >= at) return undefined
  return {
    at,
    done: () => {
      if ((peer.carried.get(pair) ?? -1) < at) peer.carried.set(pair, at)
    },
  }
}

/** A named cut (CP-ocp-113 2.21): a call into the test's controls when present, nothing otherwise. */
export const cut = (peer: Peer, name: KCut) => peer.test?.cut?.(name) ?? Effect.void

/** A transaction's signal cell: marked by a producer inside the transaction, read on its exit (K 2.8.8). */
export interface Cell {
  marked: boolean
}

/** The outermost `atomically` call's cell, or none. A nested call joins the outer cell. */
export const SignalCell = Context.Reference<Cell | undefined>("@opencode/AcfInterlink/SignalCell", {
  defaultValue: () => undefined,
})

/** Marks the current transaction's cell, if it has one: an in-memory write, no read, await or lock. */
export const mark = Effect.gen(function* () {
  const cell = yield* SignalCell
  if (cell !== undefined) cell.marked = true
})

// ---- The scope record (K 2.4a) ------------------------------------------------------------------------------------

export type Scope = typeof InterlinkPeerTables.ScopeTable.$inferSelect

/** One primary-key read of a relationship's committed fence row; undefined when there is none. */
export const scopeOf = (db: DB, peerService: string, context: string) =>
  db
    .select()
    .from(InterlinkPeerTables.ScopeTable)
    .where(
      and(
        eq(InterlinkPeerTables.ScopeTable.peer_service, peerService),
        eq(InterlinkPeerTables.ScopeTable.context, context),
      ),
    )
    .get()
    .pipe(Effect.orDie)

// ---- peerTx: the one acquirer of N's guard (K 2.8.7, C20) ------------------------------------------------------

/**
 * ACF: CP-ocp-113 (slice 8): the busy reads `peerTx` itself returned, by identity, so a caller tells N's busy read
 * from a body's result of the same shape (a body that ran and committed is never taken for one, nor tried again).
 */
const readsBusy = new WeakSet<object>()

/** Whether a `peerTx` result is its own busy read of N's validity: nothing ran and nothing committed. */
export const busyRead = (result: unknown): result is Busy =>
  typeof result === "object" && result !== null && readsBusy.has(result)

const InPeerTx = Context.Reference<boolean>("@opencode/AcfInterlink/PeerTx", { defaultValue: () => false })

export class Nested extends Error {}

/**
 * One top-level K transaction holding N's validated snapshot through its commit (K 2.8.7). The database's permit is
 * taken, then N's guard inside the transaction, once; the guard is released only after the whole transaction has
 * exited (committed, rolled back or interrupted), never at the callback's return. Lock order is permit, then N's
 * guard, never the reverse. A busy read runs nothing and returns `Busy`: no receipt, claim or preparation. It refuses
 * to nest inside another transaction; inner helpers take the snapshot as an argument.
 *
 * Taking the guard and registering its release are one uninterruptible step, and only the body runs interruptible:
 * an interruption between the two would strand a real N guard (C20). The release is registered as soon as a read
 * is not busy, before anything else runs, so nothing that fails after the take can strand it either. The mask waits
 * for nothing, because `validity` never waits inside `peerTx` (a busy read is `Busy`). `peer` carries three test
 * cuts, inert in production: `k.tx.after-take`, in the mask's own gap, where an external interruption is deferred to
 * the body's start and every cause of the cut itself is dropped; `k.tx.after-snapshot`, after the registration,
 * where a failing cut exits with the release already owed; and `k.tx.before-commit`, after the body, where the
 * transaction is still open and the guard held.
 */
export const peerTx = <A>(
  atomically: <X>(effect: Effect.Effect<X>) => Effect.Effect<X>,
  validity: Effect.Effect<ValidatedSnapshot | Busy>,
  body: (snapshot: ValidatedSnapshot) => Effect.Effect<A>,
  peer?: Peer,
): Effect.Effect<A | Busy> =>
  Effect.gen(function* () {
    if ((yield* InPeerTx) || (yield* SignalCell) !== undefined)
      return yield* Effect.die(new Nested("peerTx runs only as a top-level transaction"))
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const release = yield* Scope.Scope
        return yield* atomically(
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const taken = yield* validity
              if ("type" in taken) {
                readsBusy.add(taken)
                return taken
              }
              // The mask's own gap. An external interruption landing here is deferred by the mask, so any cause this
              // cut exits with is the cut's own (a failure, its own interruption, a join on an interrupted fiber);
              // each is dropped, because nothing may exit before the release is owed.
              if (peer !== undefined) yield* Effect.exit(cut(peer, "k.tx.after-take"))
              yield* Scope.addFinalizer(
                release,
                Effect.sync(() => taken.release()),
              )
              if (peer !== undefined) yield* cut(peer, "k.tx.after-snapshot")
              const value = yield* restore(body(taken))
              // After the body, inside the open transaction with N's guard held, before `COMMIT` (K-FI-H2a, NH7,
              // BARRIER): a failure or an interruption here rolls back, and the guard is released on exit. In
              // production every caller passes K's own `peer` and the cut is `Effect.void`: one inert interruptible
              // point (`restore(Effect.void)`), observably equivalent. An interruption deferred during the mask lands
              // here instead of at the mask's exit, and is a rollback either way.
              if (peer !== undefined) yield* restore(cut(peer, "k.tx.before-commit"))
              return value
            }),
          ).pipe(Effect.provideService(InPeerTx, true)),
        )
      }),
    )
  })

/**
 * ACF: CP-ocp-113 (slice 8, the guard-fitness standard): the waits before an agent's own call is refused because N's
 * guard read busy, about 0.8 s in all. In 1a every home on this computer shares N's registry guard, and its one try
 * reads busy while another home's ordinary peer work holds it for milliseconds: no failure an agent should see.
 */
export const AGENT_GUARD_WAITS_MS: readonly number[] = [25, 50, 100, 200, 400]

/** `peerTx`'s own busy read that names no failure: contention for N's guard (N's `Busy.failure` is absent for it). */
const contended = (result: unknown) => busyRead(result) && result.failure === undefined

/**
 * `peerTx` for an agent's own call (a send, a holder's return or citation). A busy read with no failure is tried
 * again after each of `waits` before the agent sees a refusal. Each try is one top-level `peerTx`, whose busy read ran
 * nothing and committed nothing, and each wait is between tries: no transaction is open and neither the database's
 * permit nor N's guard is held (`peerTx` refuses to nest, so this cannot run inside a transaction). A busy read that
 * names a failure is returned at once; the last busy read is returned as before, and logged.
 */
export const peerTxPatient = <A>(
  atomically: <X>(effect: Effect.Effect<X>) => Effect.Effect<X>,
  validity: Effect.Effect<ValidatedSnapshot | Busy>,
  body: (snapshot: ValidatedSnapshot) => Effect.Effect<A>,
  peer?: Peer,
  waits: readonly number[] = AGENT_GUARD_WAITS_MS,
): Effect.Effect<A | Busy> =>
  Effect.gen(function* () {
    let result = yield* peerTx(atomically, validity, body, peer)
    let tries = 1
    for (const wait of waits) {
      if (!contended(result)) break
      yield* Effect.sleep(Duration.millis(wait))
      result = yield* peerTx(atomically, validity, body, peer)
      tries++
    }
    if (busyRead(result))
      yield* Effect.logWarning("interlink: an agent's call refused, N's registry read busy", {
        tries,
        failure: result.failure?.cause ?? "none (the guard was held)",
      })
    return result
  })

// ---- The admission guard's decision (K 2.8.5, CP-ocp-113 2.19) ------------------------------------------------

export type Admission = "admit" | "withdraw" | "wait"

/** A NULL-sender task or message is a peer input; returns and notices are never guarded (K 2.8.1). */
export const peerInput = (row: { readonly kind: string; readonly sender_session: string | null }) =>
  row.sender_session === null && (row.kind === "task" || row.kind === "message")

/**
 * `peerAdmission`, a pure function of K's readiness, the row and its scope, read in the recipient's gate (K 2.8.5).
 * - `wait` below `classified`, with no committed scope, with N's fact not `active` (no scope is verified), with the
 *   scope unverified or busy, for a `held` scope while K is not `linked`, or without a sample of the row's lifetime
 *   at most `sampleAgeMs` old at this instant (V6-M1: the caller then asks for the out-of-gate reread);
 * - `withdraw` for a message of an ended scope or an older lifetime (a copy's inheritance included); a task there
 *   waits for the sweep's shared cancel entry, so the guard never nests a gate;
 * - `admit` otherwise: a `valid` scope in the row's lifetime, whatever the link's state, or a `held` one once linked.
 */
export const peerAdmission = (input: {
  readonly readiness: Readiness
  readonly fact: EnrollmentFact
  readonly kind: "task" | "message"
  /** The row's `peer_epoch`. */
  readonly epoch: number | null
  readonly scope: Pick<Scope, "state" | "epoch"> | undefined
  /** In memory: the scope is locally verified this boot and not busy. */
  readonly verified: boolean
  /** In memory: the scope's last successful validity read, on the monotonic clock. */
  readonly sampled: { readonly epoch: number; readonly at: number } | undefined
  readonly now: number
  readonly sampleAgeMs: number
}): Admission => {
  if (!classified(input.readiness) || input.scope === undefined || input.epoch === null) return "wait"
  if (input.scope.state === "ended" || input.epoch < input.scope.epoch)
    return input.kind === "message" ? "withdraw" : "wait"
  if (input.fact.type !== "active" || !input.verified) return "wait"
  if (input.scope.state === "held" && input.readiness !== "linked") return "wait"
  const sample = input.sampled
  if (sample === undefined || sample.epoch !== input.scope.epoch || input.now - sample.at > input.sampleAgeMs)
    return "wait"
  return "admit"
}

// ---- The owed report: duty and eligibility (K 2.8.3, CP-ocp-113 2.17) -----------------------------------------

export type ReceiptDecision = typeof InterlinkPeerTables.ReceiptTable.$inferSelect.decision

/** The durable facts of a peer row the report table reads. */
export interface ReportFacts {
  readonly kind: string
  readonly sender_session: string | null
  readonly peer_service: string | null
  readonly peer_epoch: number | null
  readonly created: boolean
  readonly state: InterlinkSql.TaskState | null
  readonly reason: string | null
  readonly admitted: InterlinkSql.Admitted
  readonly owed: InterlinkSql.Owed | null
  /** A created start's receipt decision; undefined when none is stored. */
  readonly receipt?: ReceiptDecision
}

export type ReportScope = Pick<Scope, "state" | "epoch" | "end_cause">

/** K 2.8.3's three columns: a current lifetime, an `other` end, or nothing to record. */
const column = (row: ReportFacts, scope: ReportScope | undefined) => {
  if (scope === undefined) return "current"
  if (row.peer_epoch !== null && row.peer_epoch < scope.epoch) return "none"
  if (scope.state !== "ended") return "current"
  return scope.end_cause === "peer" || scope.end_cause === "copy" ? "none" : "other"
}

const unsettledStart = (row: ReportFacts) => row.created && (row.receipt === undefined || row.receipt === "pending")

/**
 * `reportDue`, the duty: K 2.8.3's table over durable facts, with no outbox row under `(row.id, "close")` yet
 * (`recorded`). `swept`, revival and the rollback proof count it, blocked and parked rows included.
 */
export const reportDue = (row: ReportFacts, scope: ReportScope | undefined, recorded: boolean) => {
  if (!peerInput(row) || row.peer_service === null || recorded) return false
  const where = column(row, scope)
  if (where === "none") return false
  if (row.kind === "message") return row.admitted === "undeliverable" && where === "current"
  if (row.state === null || row.state === "open" || row.state === "returned") return false
  // A created start whose receipt is unsettled is undetermined and counted as due (V5-H4); one settled other than
  // `accepted` owes nothing: its decision is its outcome.
  if (row.created && row.receipt !== "accepted") return unsettledStart(row)
  if (row.state === "stopped" || row.state === "closed") return true
  if (row.reason === WITHDRAWN_BY_USER) return true
  if (row.reason === RELATIONSHIP_ENDED) return where === "other"
  return false
}

/**
 * `reportWritable`, the eligibility: the duty holds, native debt (`withdrawal`, `cancel`) is discharged, a start's
 * receipt is settled, and the scope is ended or locally verified (`verified`).
 */
export const reportWritable = (
  row: ReportFacts,
  scope: ReportScope | undefined,
  recorded: boolean,
  verified: boolean,
) =>
  reportDue(row, scope, recorded) &&
  row.owed?.type !== "withdrawal" &&
  row.owed?.type !== "cancel" &&
  !unsettledStart(row) &&
  (scope?.state === "ended" || verified)

/**
 * The one classification the writer, the sweep and the backstop take (K 2.8.3): write it, leave it `blocked` (native
 * debt or an unsettled receipt) or `parked` (an unverified scope), clear a marker the facts no longer ask for, or
 * nothing. Only a `report` marker is ever cleared, never native debt.
 */
export const classify = (
  row: ReportFacts,
  scope: ReportScope | undefined,
  recorded: boolean,
  verified: boolean,
): "write" | "blocked" | "parked" | "clear" | "none" => {
  if (!reportDue(row, scope, recorded)) return row.owed?.type === "report" ? "clear" : "none"
  if (reportWritable(row, scope, recorded, verified)) return "write"
  if (row.owed?.type === "withdrawal" || row.owed?.type === "cancel" || unsettledStart(row)) return "blocked"
  return "parked"
}
