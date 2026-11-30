// Native Interlink (CP-ocp-103) through the real host: the real AppNodeBuilder graph with the AcfInterlink global node,
// every Location's real plugin host, permission service, tool registry and session/inbox machinery. The plugin is the
// builtin one from the internal list (late seams), registered as production registers it; the SDK channel remains only
// for tests that add their own plugins. Only execution is faked, to observe wakes.
import path from "path"
import { Deferred, Effect, Layer, Schema } from "effect"
import { Money } from "@opencode/schema/money"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Job } from "@opencode/core/job"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { Project } from "@opencode/core/project"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionStore } from "@opencode/core/session/store"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { Tool } from "@opencode/core/tool"
import { tmpdir } from "../../fixture/tmpdir"
import { tempGlobalLayer } from "../../fixture/global"
import { offlineModels } from "../../fixture/models"
import { testEffect } from "../../lib/effect"
import { executeTool } from "../../lib/tool"

export const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
export const ref = (input: string) => Model.Ref.parse(input)

/**
 * Sessions the fake executor reports as running, every wake and interrupt it received, in order, and an optional latch
 * an interrupt waits on (the Stop seam's held-interrupt cases).
 */
export const execution = {
  running: new Set<string>(),
  /** Sessions the fake executor reports as stopping (an interrupt under way); CP-ocp-111's wake rule reads it. */
  stopping: new Set<string>(),
  wakes: [] as string[],
  interrupts: [] as { readonly sessionID: string; readonly resume: boolean }[],
  hold: undefined as Deferred.Deferred<void> | undefined,
  /** ACF CP-ocp-122: sessions whose interrupt reports that it stopped a run; any other interrupt stopped nothing. */
  accepts: new Set<string>(),
}

const executionNode = makeGlobalNode({
  service: SessionExecution.Service,
  layer: Layer.succeed(
    SessionExecution.Service,
    SessionExecution.Service.of({
      active: Effect.sync(() => new Set([...execution.running].map((id) => Session.ID.make(id)))),
      isActive: (sessionID) => Effect.sync(() => execution.running.has(sessionID)),
      isStopping: (sessionID) => Effect.sync(() => execution.stopping.has(sessionID)),
      closing: () => Effect.succeed(Effect.void),
      resume: () => Effect.void,
      wake: (sessionID) =>
        Effect.sync(() => {
          execution.wakes.push(sessionID)
        }),
      interrupt: (sessionID, options) =>
        Effect.gen(function* () {
          execution.interrupts.push({ sessionID, resume: options?.resume === true })
          if (execution.hold !== undefined) yield* Deferred.await(execution.hold)
          return execution.accepts.has(sessionID)
        }),
      awaitIdle: () => Effect.void,
    }),
  ),
  deps: [],
})

/**
 * The graph. Interlink's plugin comes from the internal list as a builtin, as in production; `SdkPlugins` stays for
 * tests that contribute their own plugins.
 */
const nodes = LayerNode.group([
  Database.node,
  Bus.node,
  Job.node,
  KV.node,
  Session.node,
  SessionExecution.node,
  LocationServiceMap.node,
  SdkPlugins.node,
  Project.node,
  SubagentJob.node,
  AcfInterlink.node,
])
/** The same graph's nodes, for a test that adds services to it (CP-ocp-113's peer tests). */
export const nodeList = [
  Database.node,
  Bus.node,
  Job.node,
  KV.node,
  Session.node,
  SessionExecution.node,
  LocationServiceMap.node,
  SdkPlugins.node,
  Project.node,
  SubagentJob.node,
  AcfInterlink.node,
] as const

export const replacements = (settings: NonNullable<Parameters<typeof AcfInterlink.configured>[0]>) =>
  [
    SessionExecution.node.replace(executionNode),
    Global.node.replace(tempGlobalLayer),
    offlineModels,
    AcfInterlink.node.replace(AcfInterlink.configured(settings)),
  ] satisfies LayerNode.Replacements

export const enabled = testEffect(AppNodeBuilder.build(nodes, replacements({ enabled: true })))
export const disabled = testEffect(AppNodeBuilder.build(nodes, replacements({})))
/** An enabled graph with other limits, for the §2.13 and §2.14 tests. */
export const withSettings = (settings: Partial<AcfInterlink.Settings>) =>
  testEffect(AppNodeBuilder.build(nodes, replacements({ enabled: true, ...settings })))

/**
 * The enabled graph over a database file instead of memory (CP-ocp-121 test 1): providing it twice over one file is a
 * restart, a rebuilt service over the same rows.
 */
export const graphAt = (file: string, settings: Partial<AcfInterlink.Settings> = {}) =>
  AppNodeBuilder.build(nodes, [
    ...replacements({ enabled: true, ...settings }),
    Database.node.replace(Database.configured({ path: file })),
  ])

/** Rows the native session list returned to its callers, by call: the native row budget, not only what is shown. */
export const listed: { readonly input: SessionStore.ListInput | undefined; readonly rows: number }[] = []
/** Every primary-key session read, by session (CP-ocp-111 P7's read counts). */
export const gotten: string[] = []
const spiedStore = SessionStore.node.mapLayer((layer) =>
  Layer.effect(
    SessionStore.Service,
    Effect.gen(function* () {
      const real = yield* SessionStore.Service
      return SessionStore.Service.of({
        ...real,
        get: (sessionID) => real.get(sessionID).pipe(Effect.tap(() => Effect.sync(() => gotten.push(sessionID)))),
        list: (input) =>
          real.list(input).pipe(Effect.tap((rows) => Effect.sync(() => listed.push({ input, rows: rows.length })))),
      })
    }),
  ).pipe(Layer.provide(layer)),
)
/** An enabled graph whose native session list records what it returns (S01/SH-04). */
export const spied = testEffect(
  AppNodeBuilder.build(nodes, [...replacements({ enabled: true }), SessionStore.node.replace(spiedStore)]),
)
export const allow = [{ action: "interlink", resource: "*", effect: "allow" }]

/** A project directory with Principal-style agents: `principal` may use Interlink; `plain` and `worker` may not. */
export const configuration = {
  agents: {
    principal: { mode: "primary", model: "test/parent", permissions: allow },
    plain: { mode: "primary", model: "test/parent" },
    worker: { mode: "subagent", model: "test/parent", permissions: allow },
    secret: { mode: "primary", hidden: true, model: "test/parent", permissions: allow },
  },
}

export const withDir = <A, E, R>(body: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireRelease(
    Effect.promise(() => tmpdir()),
    (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
  ).pipe(Effect.flatMap((dir) => body(dir.path)))

/**
 * Interlink on in a Location's configuration (2.1), unless the test's configuration sets `interlink` (or its
 * deprecated alias `experimental.interlink`, CP-ocp-117) itself. The marker follows `enabled` unless set.
 */
export const switched = (config: unknown) => {
  const value = config as { readonly interlink?: unknown; readonly experimental?: Record<string, unknown> }
  if (value.interlink !== undefined || value.experimental?.interlink !== undefined) return config
  return { ...value, interlink: { enabled: true } }
}

/** A loaded Location with `configuration` (Interlink on, unless it says otherwise) and its plugins activated. */
export const location = Effect.fn("InterlinkTest.location")(function* (dir: string, config: unknown = configuration) {
  yield* Effect.promise(() => Bun.write(path.join(dir, "opencode.json"), JSON.stringify(switched(config))))
  return Location.Ref.make({ directory: AbsolutePath.make(dir) })
})

export const scope = Effect.fn("InterlinkTest.scope")(function* (session: Session.Info) {
  const locations = yield* LocationServiceMap.Service
  const scoped = locations.get(session.location)
  yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(scoped))
  return scoped
})

/** A top-level session with a recorded issuing response, as a running turn would have. */
export const party = Effect.fn("InterlinkTest.party")(function* (where: Location.Ref, agent: string) {
  const sessions = yield* Session.Service
  const session = yield* sessions.create({ location: where, agent: Agent.ID.make(agent), model: ref("test/parent") })
  const scoped = yield* scope(session)
  const registry = yield* Tool.Service.pipe(Effect.provide(scoped))
  return { session, scoped, registry, agent }
})

export type Party = Effect.Success<ReturnType<typeof party>>

/** An assistant step in the session: the issuing response a tool call belongs to. */
export const step = Effect.fn("InterlinkTest.step")(function* (
  sessionID: Session.ID,
  agent: string,
  model = "test/parent",
) {
  const bus = yield* Bus.Service
  const assistantMessageID = SessionMessage.ID.create()
  yield* bus.publish(SessionEvent.Step.Started, {
    sessionID,
    assistantMessageID,
    agent: Agent.ID.make(agent),
    model: ref(model),
    started: 0,
  })
  // Native order: a response's tools run only after it has streamed (CP-102 `forCall` requires `time.streamed`).
  yield* bus.publish(SessionEvent.Step.Streamed, { sessionID, assistantMessageID })
  return assistantMessageID
})

export const endStep = Effect.fn("InterlinkTest.endStep")(function* (
  sessionID: Session.ID,
  assistantMessageID: SessionMessage.ID,
) {
  const bus = yield* Bus.Service
  yield* bus.publish(SessionEvent.Step.Ended, {
    sessionID,
    assistantMessageID,
    finish: "stop",
    cost: Money.USD.zero,
    tokens,
  })
})

let calls = 0

/** Calls an Interlink tool as the party's agent, from a fresh issuing response unless one is given. */
export const call = Effect.fn("InterlinkTest.call")(function* (
  from: Party,
  name: "interlink" | "session_status" | "interlink_parent",
  input: Record<string, unknown>,
  options: { readonly messageID?: SessionMessage.ID; readonly id?: string } = {},
) {
  const messageID = options.messageID ?? (yield* step(from.session.id, from.agent))
  return yield* executeTool(from.registry, {
    sessionID: from.session.id,
    agent: Agent.ID.make(from.agent),
    messageID,
    call: { type: "tool-call", id: options.id ?? `call_${++calls}`, name, input },
  })
})

export const text = (result: { readonly output?: unknown; readonly error?: { readonly message?: string } }) =>
  typeof result.output === "string" ? result.output : (result.error?.message ?? "")

export const metadata = (result: { readonly metadata?: Record<string, unknown> }) =>
  Schema.decodeUnknownSync(
    Schema.Struct({
      id: Schema.String,
      recipient: Schema.String,
      acf_interlink: Schema.Struct({ sessions: Schema.Array(Schema.String) }),
    }),
  )(result.metadata)

/** The session ends a native turn: an idle marker, as a finished execution writes one. */
export const idle = Effect.fn("InterlinkTest.idle")(function* (sessionID: Session.ID) {
  const bus = yield* Bus.Service
  yield* bus.publish(SessionEvent.Execution.Started, { sessionID })
  yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID })
})

/** Waits for the session Location's pending permission request, as a user would see it. */
export const asked = (scoped: Party["scoped"], action?: string) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 400; attempt++) {
      const pending = yield* Permission.Service.use((permission) => permission.list()).pipe(Effect.provide(scoped))
      const found = pending.find((item) => action === undefined || item.action === action)
      if (found !== undefined) return found
      yield* Effect.sleep("5 millis")
    }
    return yield* Effect.die(new Error("no permission request was raised"))
  })

export const pendingAsks = (scoped: Party["scoped"]) =>
  Permission.Service.use((permission) => permission.list()).pipe(Effect.provide(scoped))

export const reply = (scoped: Party["scoped"], requestID: Permission.ID, decision: Permission.Reply) =>
  Permission.Service.use((permission) => permission.reply({ requestID, reply: decision })).pipe(Effect.provide(scoped))

/** Waits until a condition holds, for effects the service's committed-stream subscriber takes after a commit. */
export const eventually = <E, R>(check: Effect.Effect<boolean, E, R>) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 400; attempt++) {
      if (yield* check) return
      yield* Effect.sleep("5 millis")
    }
    return yield* Effect.die(new Error("condition did not hold"))
  })
