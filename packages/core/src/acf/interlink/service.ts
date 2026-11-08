export * as AcfInterlink from "./service.js"

import { Cause, Context, Effect, Layer, Stream } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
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
import { InterlinkIdentity } from "./identity.js"
import { InterlinkText } from "./text.js"
import { defaults, Refused, type Settings, type Interface } from "./contract.js"
import { InterlinkBase } from "./base.js"
import { InterlinkRows } from "./rows.js"
import { InterlinkReads } from "./reads.js"
import { InterlinkSend } from "./send.js"
import { InterlinkGates } from "./gates.js"
import { InterlinkLifecycle } from "./lifecycle.js"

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
} from "./contract.js"

export class Service extends Context.Service<Service, Interface>()("@opencode/acf/Interlink") {}

/** The committed native events the service acts on after they commit (§2.8, §2.10, §2.13). */
const watched = [
  SessionEvent.InboxEnqueued,
  SessionEvent.InboxCancelled,
  SessionEvent.Deleted,
  SessionEvent.RevertEvent.Committed,
  SessionEvent.AgentSelected,
  Agent.Event.Updated,
] as const

const make = (settings: Settings) =>
  Effect.gen(function* () {
    const base = yield* InterlinkBase.make(settings)
    const rowPart = yield* InterlinkRows.make(base)
    const readPart = yield* InterlinkReads.make(base, rowPart)
    const sendPart = yield* InterlinkSend.make(base, rowPart)
    const gatePart = yield* InterlinkGates.make(base, readPart)
    const lifePart = yield* InterlinkLifecycle.make(base, rowPart, readPart, sendPart, gatePart)
    const bus = base.bus
    const store = base.store
    const projectService = base.projectService
    const state = base.state
    const now = base.now
    const row = rowPart.row
    const byCall = rowPart.byCall
    const record = rowPart.record
    const tellOnce = rowPart.tellOnce
    const admitAll = rowPart.admitAll
    const loaded = readPart.loaded
    const readIdentity = readPart.readIdentity
    const identify = readPart.identify
    const reachable = readPart.reachable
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
    const captureStop = lifePart.captureStop
    const boot = lifePart.boot
    const loadedHolders = lifePart.loadedHolders
    const afterRecovery = lifePart.afterRecovery
    // ---- The committed-stream subscriber ----------------------------------------------------------------------

    /** Steps taken after a native event commits; each failure is logged and isolated, never stalling the stream. */
    const handle = (event: Bus.SubscribePayload<typeof watched>) =>
      Effect.gen(function* () {
        if (event.type === SessionEvent.InboxEnqueued.type) {
          // A user-channel input resets that session's pair counts (§2.13); a retried admission publishes nothing.
          const item = event.data.item
          if (item.type !== "user") return
          const origin = AcfOrigin.read(item.payload.metadata)
          if (origin?.kind === "user" && origin.channel === AcfOrigin.channels.tui)
            limits.reset(event.data.sessionID, yield* now)
          return
        }
        if (event.type === SessionEvent.InboxCancelled.type) {
          // A withdrawal by another client: the projector closed the task; its caller is told here, once (§2.8).
          if (!state.ready) return
          const current = yield* row(event.data.inboxID)
          if (
            current === undefined ||
            current.kind !== "task" ||
            current.state !== "cancelled" ||
            current.reason !== "withdrawn by user" ||
            current.sender_session === null
          )
            return
          // Its measurements, up to the withdrawal itself: the projector writes no measurement (one UPDATE, no reads).
          if (current.ends === null) yield* record(current.recipient_session, [current], event.durable.seq)
          const told = yield* tellOnce({
            kind: "closed",
            recipient: current.sender_session,
            task: current.id,
            text: InterlinkText.notice.withdrawn(current.id),
            passive: false,
          })
          yield* admitAll([told])
          return
        }
        if (event.type === SessionEvent.Deleted.type) return yield* deleted(event.data.sessionID)
        if (event.type === SessionEvent.RevertEvent.Committed.type) {
          yield* reconcile(event.data.sessionID)
          return
        }
        if (event.type === SessionEvent.AgentSelected.type) return yield* replyTool(event.data.sessionID)
        // Agent definitions changed in some Location: check holders whose Location is loaded.
        if (state.ready) yield* loadedHolders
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
      measurements,
      text,
      counted: gates,
      replyTool,
      reconcile,
      deleted,
      captureStop,
      boot,
      afterRecovery,
    })
  })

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
    measurements: () => none([]),
    text: () => none(undefined),
    counted: (_input, _ask, send) => send(false),
    replyTool: () => Effect.void,
    reconcile: () => none([]),
    deleted: () => Effect.void,
    captureStop: () => none(undefined),
    boot: none({ complete: true, wakes: new Set() }),
    afterRecovery: () => Effect.void,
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
] as const

/** The managed service path supplies the enabling settings (§2.1); every other entrypoint gets the disabled node. */
export function configured(input?: Partial<Settings>) {
  const settings = { ...defaults, ...input }
  return makeGlobalNode({
    service: Service,
    layer: Layer.effect(Service, settings.enabled ? make(settings) : disabled),
    deps,
  })
}

export const node = configured()
