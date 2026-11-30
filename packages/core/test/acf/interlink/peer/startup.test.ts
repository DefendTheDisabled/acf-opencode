// ACF: CP-ocp-113 slice 6 (b) (K 2.8.1-2.8.2a, 3.8, C12). K's half of startup on K's typed fake gate: the branch's
// repair up to `classified` (the prepass with the copy rule and a retired home's own ends, the sweep, the owner
// repair), peer resume (the worker, N's dispatch with K's `publish`, `linked` only at the completion cut), N's events,
// the open-relationship check, and Interlink's `afterRecovery` composing native recovery and peer resume. One
// discriminating pair per condition, with mutants where it is subtle (the lead's test discipline). Synthetic IDs only.
import { expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Deferred, Effect, Exit, Fiber } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import type { NetworkInput, PeerHandlers } from "@opencode/core/acf/interlink/contract"
import type {
  DispatchOpenResult,
  EndEvidence,
  LocalPeerEvent,
  PeerSetupFailure,
  Validity,
} from "@opencode/core/acf/interlink/network/contract"
import { Instance } from "@opencode/core/instance/service"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionStore } from "@opencode/core/session/store"
import { testEffect } from "../../../lib/effect"
import { call, execution, location, nodeList, party, replacements, withDir } from "../harness"
import {
  CONTEXT,
  HOST,
  InterlinkPeerScope,
  InterlinkPeerTables,
  OWN,
  PEER,
  id,
  outbox,
  partial,
  parts,
  peerRow,
  receipt,
  routes,
  rowOf,
  scope,
  session,
  valid,
  validityDouble,
} from "./harness"

const Scopes = InterlinkPeerTables.ScopeTable
const Out = InterlinkPeerTables.OutboxTable
const KEY = InterlinkPeerScope.scopeKey(PEER, CONTEXT)
type Made = Effect.Success<ReturnType<typeof parts>>

const own = {
  serviceID: OWN.serviceID,
  hostID: OWN.hostID,
  homeGrantID: "grant-fixture",
  context: CONTEXT,
  admission: "admission-own-fixture",
  profile: "local-1a-v1",
} as const
const active = { type: "active", own } as NetworkInput["fact"]
const retired = {
  type: "retired",
  own,
  endRecordID: "record-fixture-retire",
  revokedAt: 0,
} as unknown as NetworkInput["fact"]
const failure = (cause: PeerSetupFailure["cause"]): PeerSetupFailure => ({
  cause,
  observation: `${cause} failed (fixture)`,
  since: 1,
})
const ended = (admissions: readonly string[]): Validity =>
  ({
    type: "ended",
    stable: true,
    evidence: {
      contextID: CONTEXT,
      affectedAdmissionIDs: admissions,
      endRecordIDs: ["record-fixture-end"],
      decidedBy: { hostID: HOST, keyRole: "enroll", operation: "revoke" },
      peerDecided: false,
      observedAt: new Date(0).toISOString(),
    } as unknown as EndEvidence,
  }) as Validity

const scopeRow = (made: Made, service = PEER) => InterlinkPeerScope.scopeOf(made.base.db, service, CONTEXT)
/** Clears K's tables and native's peer rows, so one test can run both sides of a pair on one database. */
const reset = (made: Made) =>
  Effect.gen(function* () {
    for (const table of [Scopes, InterlinkPeerTables.ReceiptTable, Out, InterlinkPeerTables.PeerInterlinkTable])
      yield* made.base.db.delete(table).run().pipe(Effect.orDie)
  })
const setScope = (made: Made, values: Partial<typeof Scopes.$inferInsert>, service = PEER) =>
  made.base.db.update(Scopes).set(values).where(eq(Scopes.peer_service, service)).run().pipe(Effect.orDie)

/**
 * K's typed fake gate (CP-ocp-113 9, slice 6): N's local surface as a test drives it. `open` names what N's opening
 * does: call K's `publish` and answer `open`, answer `off` before or after it, or let a test act at the cut.
 */
const gate = (open: "open" | "off-before" | "off-after", state: () => "open" | "closed" = () => "open") => {
  const log = { registered: 0, unregistered: 0, handlers: undefined as PeerHandlers | undefined }
  let handler: ((event: LocalPeerEvent) => void) | undefined
  const surface = {
    ownServiceID: () => OWN.serviceID,
    registerHandlers: (handlers: PeerHandlers) => {
      log.registered++
      log.handlers = handlers
      return () => {
        log.unregistered++
      }
    },
    subscribe: (next: (event: LocalPeerEvent) => void) => {
      handler = next
      return () => {
        handler = undefined
      }
    },
    openDispatch: (publish: () => Effect.Effect<void>) =>
      Effect.gen(function* () {
        if (open === "off-before") return { type: "off", failure: failure("listener") } satisfies DispatchOpenResult
        yield* publish()
        if (open === "off-after") return { type: "off", failure: failure("publication") } satisfies DispatchOpenResult
        return { type: "open" } satisfies DispatchOpenResult as DispatchOpenResult
      }),
    dispatchState: () => ({ type: state() }) as const,
  } satisfies Pick<NetworkInput, "ownServiceID" | "registerHandlers" | "openDispatch" | "dispatchState" | "subscribe">
  return { log, surface, emit: (event: LocalPeerEvent) => handler?.(event) }
}

routes.live(
  "K-FI-NH1 (d) pair: the branch's repair reaches `classified` with every scope unverified; a held step leaves K short of it",
  () =>
    Effect.gen(function* () {
      const reads = validityDouble(() => valid)
      const made = yield* parts("stored", { validity: reads.read })
      yield* scope(made.base)
      yield* made.boot.classify
      expect(made.base.peer.readiness).toBe("classified")
      // The prepass reads nothing from N on an active home: the worker's reread samples each scope at `classified`.
      expect(made.base.peer.rereads.has(KEY)).toBe(true)
      expect(reads.calls.reads).toBe(0)

      // Held at the prepass's cut: K stays `stored`, so no guard admits or prepares anything on the peer's behalf.
      const held = yield* Deferred.make<void>()
      const stopped = yield* parts("stored", {
        validity: reads.read,
        cut: (name) =>
          name === "k.branch.after-prepass"
            ? Deferred.succeed(held, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void,
      })
      const fiber = yield* stopped.boot.classify.pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(held)
      expect(stopped.base.peer.readiness).toBe("stored")
      yield* Fiber.interrupt(fiber)
    }),
)

routes.live(
  "K 3.8 copy rule pair: a scope begun under another ServiceID ends `copy` with nothing sent; the same ServiceID, or N's null, ends nothing",
  () =>
    Effect.gen(function* () {
      const holder = yield* session
      const run = (self: string | null, began: string) =>
        Effect.gen(function* () {
          const made = yield* parts("stored", {
            validity: validityDouble(() => valid).read,
            surface: { ownServiceID: () => self as never },
          })
          yield* reset(made)
          yield* scope(made.base)
          yield* setScope(made, { own_service: began })
          yield* peerRow(made.base, { id: `msg_fixture_copy_${self}_${began}`, kind: "task", recipient: holder })
          yield* made.boot.classify
          const fence = (yield* scopeRow(made))!
          return {
            state: fence.state,
            cause: fence.end_cause,
            swept: fence.swept,
            sent: (yield* outbox(made.base)).filter((row) => row.delivery !== "ended").length,
          }
        })
      // The copy: N gives it a new ServiceID; what it inherited ends, swept, and nothing is sent from it.
      expect(yield* run("service-fixture-a-copy", OWN.serviceID)).toEqual({
        state: "ended",
        cause: "copy",
        swept: true,
        sent: 0,
      })
      // The original, and a home whose ServiceID N cannot say: nothing ends.
      expect((yield* run(OWN.serviceID, OWN.serviceID)).state).toBe("valid")
      expect((yield* run(null, OWN.serviceID)).state).toBe("valid")
    }),
)

routes.live(
  "K-FI-NH1 (h2) pair: on a retired home the scope under the revoked admission ends from the fact; one under another stays, never read through N",
  () =>
    Effect.gen(function* () {
      const reads = validityDouble(() => valid)
      const made = yield* parts("stored", { validity: reads.read, fact: retired })
      yield* scope(made.base)
      const OTHER = "service-fixture-c"
      yield* made.base.db
        .insert(Scopes)
        .values({
          peer_service: OTHER,
          context: CONTEXT,
          admission: "admission-peer-fixture-c",
          own_admission: "admission-own-restored",
          epoch: 1,
          state: "valid",
          since: 5,
        })
        .run()
        .pipe(Effect.orDie)
      yield* made.boot.classify
      const matched = (yield* scopeRow(made))!
      expect([matched.state, matched.end_cause, (matched.reason as { endRecordID?: string }).endRecordID]).toEqual([
        "ended",
        "other",
        "record-fixture-retire",
      ])
      const unmatched = (yield* scopeRow(made, OTHER))!
      expect(unmatched.state).toBe("valid")
      // Parked, unverified: no N read and no reread requested (K 2.8.2).
      expect(reads.calls.reads).toBe(0)
      expect(made.base.peer.rereads.size).toBe(0)
    }),
)

routes.live(
  "K 2.8.2, the sweep and the owner repair: an earlier boot's unswept end is swept; an owner gone while K was down joins the handoff",
  () =>
    Effect.gen(function* () {
      const made = yield* parts("stored", { validity: validityDouble(() => valid).read })
      yield* scope(made.base, { state: "ended", end_cause: "other" })
      yield* setScope(made, { swept: false })
      const caller = yield* session
      // Owed items to another peer, whose relationship is valid: one owner is gone, one is here.
      const owed = (id: string, local: string) =>
        made.base.db
          .insert(Out)
          .values({
            id: id as never,
            schema_version: 1,
            kind: "task",
            context: CONTEXT,
            epoch: 1,
            peer_service: "service-fixture-c",
            peer_host: HOST,
            local_session: local as never,
            payload: {} as never,
            digest: "digest-fixture",
            resources: [],
            delivery: "owed",
            attempts: 0,
            expires_at: Date.now() + 60_000,
            time_created: 1,
          } as never)
          .run()
          .pipe(Effect.orDie)
      yield* owed("msg_fixture_owner_gone", "ses_fixture_gone_owner")
      yield* owed("msg_fixture_owner_here", caller)
      yield* made.boot.classify
      expect((yield* scopeRow(made))?.swept).toBe(true)
      expect([...made.base.peer.owners]).toEqual(["ses_fixture_gone_owner"])
    }),
)

routes.live(
  "K 2.8.0 pair (the lead's prepass decision): accepted work on an unverified scope waits through native's entry until the worker's first check, then runs",
  () =>
    Effect.gen(function* () {
      const holder = yield* session
      const reads = validityDouble(() => valid)
      const made = yield* parts("stored", { validity: reads.read })
      yield* scope(made.base)
      // An input B accepted in an earlier boot whose admission never began.
      const input = "msg_fixture_unverified_input"
      yield* peerRow(made.base, { id: input, kind: "message", recipient: holder, admitted: "pending" })
      yield* receipt(made.base, { id: input, kind: "message", decision: "accepted", sessionID: holder })
      yield* made.boot.classify
      expect(made.base.peer.readiness).toBe("classified")
      // Native's admission entry, as the stage or any wake calls it: the guard has no sample, so the input waits.
      yield* made.rowPart.admitUnder(holder, id(input))
      expect((yield* rowOf(made.base, input))?.admitted).toBe("pending")
      expect(reads.calls.reads).toBe(0)
      // The worker's first check reads N, samples the scope, and re-drives the input through the same entry.
      yield* made.worker.pass
      expect(reads.calls.reads).toBe(1)
      expect((yield* rowOf(made.base, input))?.admitted).toBe("admitted")
    }),
)

/** Classify, then peer resume, on the fake gate. */
const resumed = (
  fact: NetworkInput["fact"],
  driven: ReturnType<typeof gate>,
  cut?: (name: string) => Effect.Effect<void>,
  before?: (made: Effect.Success<ReturnType<typeof parts>>) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const made = yield* parts("stored", {
      validity: validityDouble(() => valid).read,
      fact,
      surface: driven.surface,
      ...(cut === undefined ? {} : { cut }),
    })
    if (before !== undefined) yield* before(made)
    yield* made.boot.classify
    yield* made.boot.resume
    return made
  })

routes.live(
  "K-FI-NH11 (a), (b), (b2) pair: `linked` only when N opens after K's publish; `off` before or after the publish leaves the links off with N's cause",
  () =>
    Effect.gen(function* () {
      const opened = gate("open")
      const linked = yield* resumed(active, opened)
      expect(linked.base.peer.readiness).toBe("linked")
      expect(opened.log.registered).toBe(1)
      expect(opened.log.handlers?.receive).toBe(linked.receivePart.receive)

      const before = yield* resumed(active, gate("off-before"))
      expect([before.base.peer.readiness, before.base.peer.unavailable?.cause]).toEqual(["links-off", "listener"])
      // (b2): N calls K's publish, then answers `off`: K leaves `publishing` for `links-off`, never `linked`.
      const after = yield* resumed(active, gate("off-after"))
      expect([after.base.peer.readiness, after.base.peer.unavailable?.cause]).toEqual(["links-off", "publication"])
    }),
)

routes.live(
  "K-T-SEAMS' resume cut (K-FI-NH8; slice 8): `k.resume.before-gate` comes after K's handlers and the resume rounds and before N's dispatch gate is asked; a failure there asks nothing",
  () =>
    Effect.gen(function* () {
      const counting = () => {
        const driven = gate("open")
        const calls = { asked: 0 }
        const openDispatch: typeof driven.surface.openDispatch = (publish) =>
          Effect.suspend(() => {
            calls.asked++
            return driven.surface.openDispatch(publish)
          })
        return { ...driven, calls, surface: { ...driven.surface, openDispatch } }
      }
      // A valid scope, then a reconciliation candidate in it (a task accepted there, open in this view): the resume
      // rounds mark the scope due, so `reconcile_due` read at the cut shows whether the cut comes after them. The
      // resumes below share this test's database: the control runs first, on the scope alone.
      const Out = InterlinkPeerTables.OutboxTable
      let db: Effect.Success<ReturnType<typeof parts>>["base"]["db"] | undefined
      const due = () =>
        db!
          .select({ due: InterlinkPeerTables.ScopeTable.reconcile_due })
          .from(InterlinkPeerTables.ScopeTable)
          .get()
          .pipe(
            Effect.orDie,
            Effect.map((row) => row?.due ?? null),
          )
      const plain = counting()
      const unmarked: boolean[] = []
      yield* resumed(
        active,
        plain,
        (name) =>
          name === "k.resume.before-gate"
            ? due().pipe(Effect.map((at) => void unmarked.push(at !== null)))
            : Effect.void,
        (bare) =>
          Effect.gen(function* () {
            db = bare.base.db
            yield* scope(bare.base)
          }),
      )
      expect(unmarked).toEqual([false])
      const held = counting()
      const seen: (readonly [number, number, boolean])[] = []
      const made = yield* resumed(
        active,
        held,
        (name) =>
          name === "k.resume.before-gate"
            ? due().pipe(Effect.map((at) => void seen.push([held.log.registered, held.calls.asked, at !== null])))
            : Effect.void,
        (next) =>
          next.base.db
            .insert(Out)
            .values({
              id: "msg_000000000000FixtureRec01" as never,
              schema_version: 1,
              kind: "task",
              context: CONTEXT,
              epoch: 1,
              peer_service: PEER,
              local_session: "ses_fixture_reconcile_caller" as never,
              delivery: "accepted",
              admission: "accepted",
              task_state: "open",
              attempts: 1,
              expires_at: Number.MAX_SAFE_INTEGER,
              time_created: 1,
            })
            .run()
            .pipe(Effect.orDie, Effect.asVoid),
      )
      expect(seen).toEqual([[1, 0, true]])
      expect([made.base.peer.readiness, held.calls.asked]).toEqual(["linked", 1])
      // A failing cut there: N's gate is never asked, so nothing opens.
      const failing = counting()
      const exit = yield* resumed(active, failing, (name) =>
        name === "k.resume.before-gate" ? Effect.die(new Error("the cut failed (fixture)")) : Effect.void,
      ).pipe(Effect.exit)
      expect(exit._tag).toBe("Failure")
      expect([failing.log.registered, failing.calls.asked]).toEqual([1, 0])
    }),
)

routes.live(
  "K-FI-NH11 (h), (h2) pair: a fatal event at the cut, or N's dispatch no longer open there, never publishes `linked`",
  () =>
    Effect.gen(function* () {
      const fatal = gate("open")
      const made = yield* resumed(active, fatal, (name) =>
        name === "k.open.before-cut"
          ? Effect.sync(() => fatal.emit({ type: "dispatch-off", failure: failure("listener") }))
          : Effect.void,
      )
      expect([made.base.peer.readiness, made.base.peer.fatal?.cause]).toEqual(["links-off", "listener"])

      const closed = yield* resumed(
        active,
        gate("open", () => "closed"),
      )
      expect(closed.base.peer.readiness).toBe("links-off")
      // A dispatch-off after `linked` takes the links down at once, in N's handler, before any worker pass.
      const live = gate("open")
      const up = yield* resumed(active, live)
      expect(up.base.peer.readiness).toBe("linked")
      live.emit({ type: "dispatch-off", failure: failure("listener") })
      expect(up.base.peer.readiness).toBe("links-off")
    }),
)

routes.live(
  "K-FI-NH12 (the unavailable side) pair: a retired home is `retired`; one with no current enrolment, or N's `unavailable`, goes `links-off` with no dispatch",
  () =>
    Effect.gen(function* () {
      const retiredGate = gate("open")
      expect((yield* resumed(retired, retiredGate)).base.peer.readiness).toBe("retired")
      expect(retiredGate.log.registered).toBe(0)

      const absentGate = gate("open")
      const absent = yield* resumed({ type: "absent" }, absentGate)
      expect([absent.base.peer.readiness, absent.base.peer.unavailable?.cause]).toEqual(["links-off", "not-active"])
      expect(absentGate.log.registered).toBe(0)

      const missing = gate("open")
      const unavailable = yield* resumed({ type: "unavailable", failure: failure("vault") }, missing)
      expect(unavailable.base.peer.readiness).toBe("links-off")
      expect(missing.log.registered).toBe(0)
    }),
)

routes.live(
  "K 2.8.2, N's events: a membership change goes through the fence; a contact writes the contact time; a 1b-own event changes nothing",
  () =>
    Effect.gen(function* () {
      const made = yield* parts("linked", { validity: validityDouble(() => valid).read })
      yield* scope(made.base)
      made.base.peer.events.push({
        type: "reachable",
        serviceID: PEER as never,
        context: CONTEXT as never,
        bootID: "boot-1",
      })
      made.base.peer.events.push({
        type: "membership-changed",
        serviceID: PEER as never,
        context: CONTEXT as never,
        value: ended(["admission-peer-fixture"]),
      })
      yield* made.worker.pass
      const fence = (yield* scopeRow(made))!
      expect(fence.state).toBe("ended")
      expect(fence.last_contact).not.toBeNull()
      expect(made.base.peer.events.length).toBe(0)
    }),
)

routes.live(
  "K 3.8, the open-relationship check pair: with an open task the scope is read once a minute; with none, no read and no timer",
  () =>
    Effect.gen(function* () {
      const holder = yield* session
      const run = (open: boolean) =>
        Effect.gen(function* () {
          const reads = validityDouble(() => valid)
          const made = yield* parts("classified", { validity: reads.read })
          yield* reset(made)
          yield* scope(made.base)
          if (open) yield* peerRow(made.base, { id: "msg_fixture_open_check", kind: "task", recipient: holder })
          const first = yield* made.worker.pass
          const once = reads.calls.reads
          yield* made.worker.pass
          return { first: once, second: reads.calls.reads, deadline: first.deadline !== undefined }
        })
      // Open: read at the first pass, not again within the minute, and the check stays scheduled.
      expect(yield* run(true)).toEqual({ first: 1, second: 1, deadline: true })
      // None open: no read, no timer.
      expect(yield* run(false)).toEqual({ first: 0, second: 0, deadline: false })
    }),
)

const composed = (network: NetworkInput) =>
  testEffect(
    AppNodeBuilder.build(LayerNode.group([...nodeList, SessionStore.node, SessionInbox.node, Instance.node]), [
      ...replacements({ enabled: true, network }),
    ]),
  )
const linkedHome = composed(
  partial({ fact: active, validity: validityDouble(() => valid).read, ...gate("open").surface }),
)
const failingHome = composed(
  partial({
    fact: active,
    validity: validityDouble(() => valid).read,
    ...gate("open").surface,
    openDispatch: () => Effect.die(new Error("the peer half failed (fixture)")),
  }),
)

linkedHome.live(
  "C12 pair (positive): Interlink's `afterRecovery` runs native recovery and peer resume; peer resume links an enrolled home",
  () =>
    Effect.gen(function* () {
      const service = yield* AcfInterlink.Service
      const result = yield* service.boot
      yield* service.afterRecovery(result)
      expect((yield* service.peerState).readiness).toBe("linked")
    }),
)

/** N's opening joins a fiber a third party interrupted: peer resume ends with an interrupt-only cause of its own. */
const interruptedHome = composed(
  partial({
    fact: active,
    validity: validityDouble(() => valid).read,
    ...gate("open").surface,
    openDispatch: () =>
      Effect.gen(function* () {
        const inner = yield* Effect.never.pipe(Effect.forkChild({ startImmediately: true }))
        yield* Fiber.interrupt(inner)
        return yield* Fiber.join(inner)
      }),
  }),
)

interruptedHome.live(
  "C12 amendment: a peer resume ending with an interrupt-only cause from a joined fiber never cuts native recovery; its wakes run and its exit is returned",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        // Native's table, so native's after-step has work: the wake of a recipient this boot admitted.
        yield* call(a, "interlink", { kind: "message", sessionID: b.session.id, prompt: "make the table" })
        const service = yield* AcfInterlink.Service
        const result = yield* service.boot
        execution.wakes.length = 0
        const exit = yield* service
          .afterRecovery({ complete: result.complete, wakes: new Set([...result.wakes, b.session.id]) })
          .pipe(Effect.exit)
        expect(Exit.isSuccess(exit)).toBe(true)
        expect(execution.wakes.filter((id) => id === b.session.id)).toHaveLength(1)
        // K 2.8.2: the contained failure takes the links off for this boot, with the safe cause.
        const state = yield* service.peerState
        expect([state.readiness, state.unavailable?.observation]).toEqual([
          "links-off",
          InterlinkText.peer.resumeFailed,
        ])
      }),
    ),
)

failingHome.live(
  "C12 pair (negative): a peer resume that fails is contained, logged, and native recovery still completes",
  () =>
    Effect.gen(function* () {
      const service = yield* AcfInterlink.Service
      const result = yield* service.boot
      yield* service.afterRecovery(result)
      // Peer resume died inside N's opening: K never published `linked`, and afterRecovery itself succeeded. K 2.8.2:
      // the links are off for this boot, with the safe cause.
      const state = yield* service.peerState
      expect([state.readiness, state.unavailable?.observation]).toEqual(["links-off", InterlinkText.peer.resumeFailed])
    }),
)
