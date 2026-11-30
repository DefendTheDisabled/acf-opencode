export * as AcfInterlink from "./service.js"

import { Cause, Context, Effect, Exit, Layer, Stream } from "effect"
import { makeGlobalNode, Node } from "@opencode/util/effect/app-node"
import type { LayerNode } from "@opencode/util/effect/layer-node"
import { AcfOrigin } from "@opencode/schema/acf-origin"
import { Agent } from "../../agent.js"
import { Bus } from "../../bus.js"
import { Database } from "../../database/database.js"
import { Instance } from "../../instance/service.js"
import { Job } from "../../job.js"
import { LocationServiceMap } from "../../location-service-map.js"
import { Session } from "../../session.js"
import { Project } from "../../project.js"
import { SessionEvent } from "../../session/event.js"
import { SessionExecution } from "../../session/execution.js"
import { SessionInbox } from "../../session/inbox.js"
import { SessionStore } from "../../session/store.js"
import { SubagentJob } from "../../session/subagent-job.js"
import { InterlinkIdentity } from "./identity.js"
import { InterlinkText } from "./text.js"
import { defaults, Refused, type Settings, type Interface, type KTestControls, type NetworkInput } from "./contract.js"
import { InterlinkBase } from "./base.js"
import { InterlinkContacts } from "./contacts.js"
import { InterlinkRows } from "./rows.js"
import { InterlinkReads } from "./reads.js"
import { InterlinkSend } from "./send.js"
import { InterlinkGates } from "./gates.js"
import { InterlinkLifecycle } from "./lifecycle.js"
import { InterlinkPeerFacts } from "./peer/facts.js"
import { InterlinkPeerQuery } from "./peer/query.js"
import { InterlinkPeerDispatch } from "./peer/dispatch.js"
import { InterlinkPeerTool } from "./peer/tool.js"
import { InterlinkPeerReceive } from "./peer/receive.js"
import { InterlinkPeerBoot } from "./peer/boot.js"
import { InterlinkPeerItems } from "./peer/items.js"
import { InterlinkPeerLife } from "./peer/life.js"
import { InterlinkPeerReconcile } from "./peer/reconcile.js"
import { InterlinkPeerScope } from "./peer/scope.js"
import { InterlinkPeerStatus } from "./peer/status.js"
import { InterlinkPeerWorker } from "./peer/worker.js"
import { InterlinkUserActivity } from "./user-activity.js"
import { InterlinkUserTasks } from "./user-tasks/user-tasks.js"

// Native multi-caller Interlink, the home-global service (CP-ocp-103 §2.1). It owns the `_acf_interlink` rows, their
// monotone transitions and every admission into a recipient. Location hooks (the tools, the catalog hook and the
// permission defaults) live in plugin.ts and hold no state.
//
// The service is composed here from its parts, in dependency order: base.ts (dependencies and shared state), rows.ts
// (rows, admission, notices, measurement), reads.ts (identity, discovery, status data), send.ts (sending, closing and
// first tasks), gates.ts (limits) and lifecycle.ts (reply tool, reconcile, deletion, Stop capture, boot). Types and
// shared constants are in contract.ts; the projectors are in projectors.ts.
//
// Ordering (§2.1): every decision that races a native boundary is taken inside serialization that boundary already
// has. The recipient's inbox gate (`SessionInbox.serialized`) orders admission against promotion, cancellation and
// the revert. SubagentJob's delivery lock orders it against a Stop; slice A4 installs that through `Ordering`. Inside
// a gate only the unlocked primitives run, and nothing in a gate section waits on another session.

export { defaults, Refused } from "./contract.js"
export type {
  ID,
  Settings,
  Ordering,
  SenderRef,
  RemoteParty,
  RemoteSent,
  RemoteTarget,
  RemoteAddress,
  RemoteReach,
  DeliverInput,
  Receipt,
  TaskView,
  Measurement,
  Counted,
  View,
  Identified,
  Catalog,
  StartInput,
  Work,
  NativeCall,
  Interface,
  StopClosure,
  Notified,
  Boot,
  PeerSettings,
  KCut,
  KTestControls,
  NetworkInput,
  PeerState,
} from "./contract.js"

export class Service extends Context.Service<Service, Interface>()("@opencode/acf/Interlink") {}

/** The committed native events the service acts on after they commit (§2.8, §2.10, §2.13). */
const watched = [
  SessionEvent.InboxEnqueued,
  SessionEvent.InboxCancelled,
  // CP-ocp-125 (audit M1): only User Task history reads it.
  SessionEvent.InboxDelivered,
  SessionEvent.Deleted,
  SessionEvent.RevertEvent.Committed,
  SessionEvent.AgentSelected,
  Agent.Event.Updated,
  SessionEvent.Execution.Failed,
] as const

const make = (settings: Settings, peerInput: { readonly network?: NetworkInput; readonly test?: KTestControls }) =>
  Effect.gen(function* () {
    const base = yield* InterlinkBase.make(settings, peerInput)
    const rowPart = yield* InterlinkRows.make(base)
    const readPart = yield* InterlinkReads.make(base, rowPart)
    const sendPart = yield* InterlinkSend.make(base, rowPart)
    const gatePart = yield* InterlinkGates.make(base, readPart)
    // ACF: CP-ocp-113 (K 3.2, 8.2): B's `receive` and `query`, which N calls once peer resume registers them.
    const receivePart = yield* InterlinkPeerReceive.make(base, rowPart, readPart, sendPart, gatePart.limits)
    const factsPart = yield* InterlinkPeerFacts.make(base, readPart)
    const queryPart = yield* InterlinkPeerQuery.make(base, readPart, receivePart, factsPart)
    // ACF: CP-ocp-113 (K 2.5, 3.1, 3.6, 2.8.4): A's outbox dispatch and the tool's remote paths.
    const dispatchPart = yield* InterlinkPeerDispatch.make(base, rowPart, gatePart.limits)
    const toolPart = yield* InterlinkPeerTool.make(base, sendPart, dispatchPart)
    const statusPart = yield* InterlinkPeerStatus.make(base, sendPart.outbox)
    // ACF: CP-ocp-113 (K 2.8, 3.8, 4.4; slice 6): reconciliation, the relationship's lifetime, the worker, and K's
    // half of startup; the item port from this service's own facts (its timestamp form is N-02's).
    const reconcilePart = yield* InterlinkPeerReconcile.make(base, rowPart, dispatchPart)
    const lifetimePart = yield* InterlinkPeerLife.make(
      base,
      rowPart,
      sendPart,
      dispatchPart,
      receivePart,
      reconcilePart,
    )
    const workerPart = yield* InterlinkPeerWorker.make(
      base,
      rowPart,
      dispatchPart,
      sendPart.outbox,
      reconcilePart,
      receivePart,
      lifetimePart,
    )
    const bootPart = yield* InterlinkPeerBoot.make(base, dispatchPart, lifetimePart, workerPart, reconcilePart, {
      receive: receivePart.receive,
      query: queryPart.query,
    })
    base.peer.items = { stamp: InterlinkPeerItems.stamp, attest: factsPart.attest, describe: factsPart.describe }
    const lifePart = yield* InterlinkLifecycle.make(base, rowPart, readPart, sendPart, gatePart, bootPart.classify)
    // CP-ocp-121 C4: after the gates, whose per-turn count a User Task send shares.
    const userTasks = yield* InterlinkUserTasks.make(base, gatePart)
    const userActivity = InterlinkUserActivity.make(base, settings.userActivityHooks)
    const bus = base.bus
    const store = base.store
    const projectService = base.projectService
    const state = base.state
    const now = base.now
    const row = rowPart.row
    const byCall = rowPart.byCall
    const loaded = readPart.loaded
    const readIdentity = readPart.readIdentity
    const identify = readPart.identify
    const reachable = readPart.reachable
    const agentOf = readPart.agentOf
    const on = readPart.on
    const projectOf = readPart.projectOf
    const sender = readPart.sender
    const native = readPart.native
    const work = readPart.work
    const runningSessions = readPart.runningSessions
    const children = readPart.children
    const roots = readPart.roots
    const catalog = readPart.catalog
    const preflight = readPart.preflight
    const open = readPart.open
    const finished = readPart.finished
    const measurements = readPart.measurements
    const text = readPart.text
    const retrying = readPart.retrying
    const failure = readPart.failure
    const parentOpen = readPart.parentOpen
    const waiting = readPart.waiting
    const deliver = sendPart.deliver
    const answer = sendPart.answer
    const cancel = sendPart.cancel
    const start = sendPart.start
    const resume = sendPart.resume
    const limits = gatePart.limits
    const gates = gatePart.gates
    const replyTool = lifePart.replyTool
    const reconcile = lifePart.reconcile
    const deleted = lifePart.deleted
    const withdrawn = lifePart.withdrawn
    const failed = lifePart.failed
    const captureStop = lifePart.captureStop
    const boot = lifePart.boot
    const loadedHolders = lifePart.loadedHolders
    /**
     * ACF: CP-ocp-113 (C12, the co-owner's amendments; K 2.8.2). Interlink's own `afterRecovery` runs native recovery
     * and peer resume concurrently, each under `Effect.exit`, so neither half's end can cut the other short: not a
     * failure, and not an interrupt-only cause either, which peer resume can meet without being interrupted itself
     * (joining K's branch, or a fiber inside N's opening, that a third party interrupted). Peer resume's failure is
     * logged, whatever its cause, and takes the links off for this boot; native's own exit is returned once both have
     * finished, so its caller sees exactly what it saw before. The parent's own interruption still stops both. Peer
     * resume waits for K's branch (rerunning it once), then starts the worker and the link.
     */
    const afterRecovery: Interface["afterRecovery"] = (result) =>
      Effect.gen(function* () {
        const [native, resumed] = yield* Effect.all(
          [
            Effect.exit(lifePart.afterRecovery(result)),
            Effect.exit(Effect.andThen(lifePart.peerReady, bootPart.resume)),
          ],
          { concurrency: 2 },
        )
        if (Exit.isFailure(resumed)) {
          // ACF: CP-ocp-113 (K 2.8.2): peer resume's own failure takes the links off for the rest of this boot, with a
          // safe cause; a restart retries. Only its own exit reaches here: the parent's interruption stops both above.
          const since = yield* now
          InterlinkPeerScope.linkDown(base.peer, {
            cause: "not-active",
            observation: InterlinkText.peer.resumeFailed,
            since,
          })
          yield* Effect.logError("Interlink peer resume failed; native recovery continued").pipe(
            Effect.annotateLogs({ cause: Cause.pretty(resumed.cause) }),
          )
        }
        if (Exit.isFailure(native)) return yield* Effect.failCause(native.cause)
      })
    // ---- The committed-stream subscriber ----------------------------------------------------------------------

    /**
     * CP-ocp-123 4.9: User Task status is read, not written (4.6), so this step only publishes the changed event, for a
     * committed answer (whatever became of the route's fiber, 4.4 step 4), and for a withdrawal or an undo that can
     * reopen a task with nothing written. Inert until the User Task table exists, and isolated: a failure here is logged
     * and the native steps after it still run.
     */
    const userTaskStep = (event: Bus.SubscribePayload<typeof watched>) =>
      Effect.gen(function* () {
        if (!userTasks.ready()) return
        if (event.type === SessionEvent.InboxEnqueued.type) {
          const item = event.data.item
          if (item.type === "user" && AcfOrigin.read(item.payload.metadata)?.answers !== undefined)
            yield* userTasks.announce(event.data.sessionID)
          return
        }
        // CP-ocp-125 (audit M1): a delivered answer moves its task from "answer queued" to answered at the delivery.
        if (event.type === SessionEvent.InboxDelivered.type)
          return yield* userTasks.delivered(event.data.sessionID, event.data.inboxID)
        if (event.type === SessionEvent.InboxCancelled.type || event.type === SessionEvent.RevertEvent.Committed.type)
          yield* userTasks.touched(event.data.sessionID)
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logError("Interlink User Task step failed", { type: event.type }).pipe(
                Effect.annotateLogs({ cause: Cause.pretty(cause) }),
              ),
        ),
      )

    /** Steps taken after a native event commits; each failure is logged and isolated, never stalling the stream. */
    const handle = (event: Bus.SubscribePayload<typeof watched>) =>
      Effect.gen(function* () {
        yield* userTaskStep(event)
        // A delivery is the User Task step's alone (CP-ocp-125, audit M1).
        if (event.type === SessionEvent.InboxDelivered.type) return
        // Inert until the table exists, the first send anywhere: no read and no per-event work (2.1).
        if (!state.ready) return
        if (event.type === SessionEvent.InboxEnqueued.type) {
          // A user-channel input resets that session's pair counts (§2.13); a retried admission publishes nothing.
          const item = event.data.item
          if (item.type !== "user") return
          const origin = AcfOrigin.read(item.payload.metadata)
          if (origin?.kind === "user" && origin.channel === AcfOrigin.channels.tui) {
            const at = yield* now
            limits.reset(event.data.sessionID, at)
            // ACF: CP-ocp-113 (K 7.2 point 4): carried to remote pairs as `pairReset` on their next item.
            if (base.peer.readiness !== "off") base.peer.resets.set(event.data.sessionID, at)
          }
          return
        }
        if (event.type === SessionEvent.InboxCancelled.type) {
          // A withdrawal by another client: the projector closed the task and recorded what it owes the caller;
          // finished here, with the measurements up to the withdrawal itself (2.8, 2.4a).
          return yield* withdrawn(event.data.inboxID)
        }
        if (event.type === SessionEvent.Deleted.type) {
          // ACF: CP-ocp-113 (K 2.8.4): K's own step for the session's outbox items, isolated from native's.
          yield* dispatchPart
            .deletedOwner(event.data.sessionID)
            .pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause)
                  : Effect.logError("Interlink peer deletion step failed").pipe(
                      Effect.annotateLogs({ cause: Cause.pretty(cause) }),
                    ),
              ),
            )
          return yield* deleted(event.data.sessionID)
        }
        if (event.type === SessionEvent.RevertEvent.Committed.type) {
          yield* reconcile(event.data.sessionID)
          return
        }
        if (event.type === SessionEvent.AgentSelected.type) return yield* replyTool(event.data.sessionID)
        if (event.type === SessionEvent.Execution.Failed.type) {
          // A turn ended in failure (ISC 517): its idle marker is this event's row, at this event's sequence.
          return yield* failed(event.data.sessionID, { seq: event.durable.seq, error: event.data.error })
        }
        // Agent definitions or plugins changed in some Location: check holders whose Location is loaded.
        yield* loadedHolders
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logError("Interlink lifecycle step failed", { type: event.type }).pipe(
                Effect.annotateLogs({ cause: Cause.pretty(cause) }),
              ),
        ),
      )

    yield* bus.subscribe(watched).pipe(Stream.runForEach(handle), Effect.forkScoped({ startImmediately: true }))

    // The Stop seam (2.8 item 1; 2.1 ordering point 1): admissions and wake decisions take SubagentJob's delivery lock
    // and read its stop predicate, and a native Stop calls the capture. Registered only here, so a disabled service
    // leaves every SubagentJob path native.
    const subagents = yield* SubagentJob.Service
    state.ordering = { withLock: subagents.withDeliveryLock, stopped: subagents.stopped }
    yield* subagents.extend({
      captureStop: (sessionID) =>
        captureStop(sessionID).pipe(
          Effect.map((closure) =>
            closure === undefined
              ? undefined
              : { commit: closure.commit.pipe(Effect.map((decided) => closure.notify(decided))) },
          ),
        ),
    })
    return Service.of({
      enabled: settings.enabled,
      settings,
      order: (ordering) =>
        Effect.sync(() => {
          state.ordering = ordering
        }),
      session: (sessionID) => store.get(sessionID),
      sender,
      stored: readIdentity,
      work,
      native,
      children,
      running: runningSessions,
      roots,
      project: projectOf,
      projects: () => projectService.list(),
      identify,
      reachable,
      agentOf,
      on,
      catalog,
      preflight,
      start,
      live: loaded,
      resume,
      byCall,
      row,
      deliver,
      answer,
      cancel,
      view: open,
      finished,
      // Until the table exists no reader issues SQL against it (§2.3).
      contacts: (sessionID, options) =>
        state.ready ? InterlinkContacts.list(base.db, sessionID, options?.model) : Effect.succeed([]),
      measurements,
      text,
      retrying,
      failure,
      parentOpen,
      waiting,
      counted: gates,
      replyTool,
      reconcile,
      deleted,
      captureStop,
      boot,
      afterRecovery,
      peerState: Effect.sync(() => {
        const peer = base.peer
        return {
          readiness: peer.readiness,
          ...(peer.unavailable === undefined ? {} : { unavailable: peer.unavailable }),
          ...(peer.failed === undefined ? {} : { failed: { ...peer.failed } }),
        }
      }),
      receive: receivePart.receive,
      query: queryPart.query,
      remoteByCall: toolPart.byCall,
      remoteParty: toolPart.party,
      remoteCite: toolPart.cite,
      remoteAttempt: toolPart.attempt,
      remoteCancel: toolPart.cancel,
      // ACF: CP-ocp-113 (C-1): fixed per boot by whether the enrolment fact is present; never `active` alone.
      remoteSchema: settings.enabled && base.peer.fact.type !== "absent",
      remoteState: Effect.sync(() => InterlinkPeerScope.linkState(base.peer)),
      remoteAddress: toolPart.address,
      remoteLookup: toolPart.lookup,
      remoteReach: toolPart.reach,
      remoteHeldFrom: statusPart.heldFrom,
      remoteOwn: statusPart.own,
      remoteSession: statusPart.session,
      remoteActive: statusPart.active,
      remoteTask: statusPart.task,
      remoteReport: statusPart.report(),
      remotePeers: statusPart.peers(),
      remoteView: statusPart.view,
      userTasks,
      userActivity,
    })
  })

/** ACF: CP-ocp-113: a disabled service's answer to N, which never reaches one: retryable, nothing written. */
const offPeer = {
  type: "deferred",
  observation: InterlinkText.peer.starting,
  decidedBy: { serviceID: "", component: "interlink" },
} as const

/** The disabled service: registers nothing, writes nothing, reads nothing. */
const disabled = Effect.gen(function* () {
  const none = <A>(value: A) => Effect.succeed(value)
  const refuse = Effect.fail(new Refused({ message: InterlinkText.refusal.disabled }))
  return Service.of({
    enabled: false,
    settings: defaults,
    order: () => Effect.void,
    session: () => none(undefined),
    sender: () => refuse,
    stored: (session) => none(InterlinkIdentity.stored(session)),
    work: () => none({ running: [], owed: [] }),
    native: () => none(undefined),
    children: () => none([]),
    running: () => none([]),
    roots: () => none([]),
    project: () => none(undefined),
    projects: () => none([]),
    identify: () => refuse,
    reachable: () => refuse,
    agentOf: () => refuse,
    on: () => none(false),
    catalog: () => refuse,
    preflight: () => none(undefined),
    start: () => refuse,
    live: () => none(false),
    resume: () => Effect.die(new Error("Interlink is disabled")),
    byCall: () => none(undefined),
    row: () => none(undefined),
    deliver: () => refuse,
    answer: () => refuse,
    cancel: () => refuse,
    view: (sessionID) => none({ sessionID, held: { items: [], total: 0 }, sent: { items: [], total: 0 } }),
    finished: () => none([]),
    contacts: () => none([]),
    measurements: () => none([]),
    text: () => none(undefined),
    retrying: () => none(undefined),
    failure: () => none(undefined),
    parentOpen: () => none(false),
    waiting: () => none(undefined),
    counted: (_input, _ask, send) => send(false),
    replyTool: () => Effect.void,
    reconcile: () => none([]),
    deleted: () => Effect.void,
    captureStop: () => none(undefined),
    boot: none({ complete: true, wakes: new Set() }),
    afterRecovery: () => Effect.void,
    peerState: none({ readiness: "off" }),
    // ACF: CP-ocp-113: Interlink off, so no link; N never reaches a disabled service, and nothing is written.
    receive: () => none(offPeer),
    query: () => none(offPeer),
    remoteByCall: () => none(undefined),
    remoteParty: () => none(undefined),
    remoteCite: () => refuse,
    remoteAttempt: () => none(undefined),
    remoteCancel: () => none(undefined),
    remoteSchema: false,
    remoteState: none({ type: "not-joined" }),
    remoteAddress: () => none({ type: "local" }),
    remoteLookup: () => refuse,
    remoteReach: () => refuse,
    remoteHeldFrom: () => none(undefined),
    remoteOwn: () => none([]),
    remoteSession: () => none([]),
    remoteActive: () => none([]),
    remoteTask: () => none(undefined),
    remoteReport: none([]),
    remotePeers: none([]),
    remoteView: () => none([]),
    userTasks: InterlinkUserTasks.disabled,
    userActivity: InterlinkUserActivity.disabled,
  })
})

const deps = [
  Database.node,
  Bus.node,
  SessionStore.node,
  SessionExecution.node,
  SessionInbox.node,
  Instance.node,
  Project.node,
  Job.node,
  Session.node,
  LocationServiceMap.node,
  SubagentJob.node,
] as const

/** The managed service path supplies the enabling settings (§2.1); every other entrypoint gets the disabled node. */
export function configured(input?: Input): LayerNode.Provider<Service, never, typeof Node.tags.values.global> {
  const { peer, network, test, ...rest } = input ?? {}
  // ACF: CP-ocp-113 (2.21): an instrumented server's shortened constants come only through the carrier's `kernel` part.
  const shortened = test?.settings
  const settings: Settings = {
    ...defaults,
    ...rest,
    ...(shortened?.bootStageMs === undefined ? {} : { bootStageMs: shortened.bootStageMs }),
    peer: { ...defaults.peer, ...peer, ...shortened?.peer },
  }
  return makeGlobalNode({
    service: Service,
    layer: Layer.effect(Service, settings.enabled ? make(settings, { network, test }) : disabled),
    deps,
  })
}

/**
 * What `configured` takes: settings, partly overridden (K's constants one by one), and, ACF: CP-ocp-113, N's fixed
 * fact (2.8; CP-ocp-114 2.2 step 7) and the test controls (2.21), which only a programmatic test composition passes.
 */
export type Input = Partial<Omit<Settings, "peer">> & {
  readonly peer?: Partial<Settings["peer"]>
  readonly network?: NetworkInput
  readonly test?: KTestControls
}

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = configured()
