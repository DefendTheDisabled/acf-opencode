// Track E probes (subagent lifecycle and result fidelity): shared harness. Investigation only; no product code is changed.
// Author: Assistant-Sonnet 2026-10-22T11:20-05:00 for Partner-Opus (v1->v2 migration).
// Edited by: Associate-GPT 2026-10-26T18:05-05:00 — CP-ocp-083 opt-in shell/hook registration and event-driven hold witness.
// Edited by: Associate-Opus 2026-10-30T21:38:14-05:00 — M0 v2.2.5: Job records are `job` table rows; row seeding and
// job-write SQL interception replace the old KV fixtures and hooks.
//
// Model: each probe builds a full, credential-free app graph (real Session/Job/Bus/SessionExecution/SessionRunner/
// SessionRestart/KV; the stock `subagent` tool plugin plus a latch tool `probe_wait`) over a scripted LLM
// (`TestLLM.serve`). Scripted replies are per session and per request index; the session is identified from the first
// user message, which carries a marker `[[R]]`, `[[C]]`, `[[G]]` or `[[P]]`. Latches replace sleeps. Every probe records an
// ordered trace (bus events, LLM requests, tool receipts, job snapshots) and writes it as JSON to $TRACK_E_OUT.
import fs from "fs/promises"
import os from "os"
import path from "path"
import { Context, Deferred, Effect, Exit, Layer, Schema, Scope, Stream } from "effect"
import { LanguageModel } from "@opencode/ai"
import type { LLMRequest } from "@opencode/ai"
import { OpenAIChat } from "@opencode/ai/protocols"
import { TestLLM } from "@opencode/ai/testing"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { makeGlobalNode, makeLocationNode } from "@opencode/util/effect/app-node"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Agent } from "@opencode/core/agent"
import { Job } from "@opencode/core/job"
import { JobTable } from "@opencode/core/job/sql"
import { KV } from "@opencode/core/kv"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStore } from "@opencode/core/session/store"
import { SessionTable } from "@opencode/core/session/sql"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Permission } from "@opencode/core/permission"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { Tool } from "@opencode/core/tool"
import { ShellTool } from "@opencode/core/tool/plugin/shell"
import { Shell } from "@opencode/core/shell"
import { ShellSelect } from "@opencode/core/shell/select"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { FSUtil } from "@opencode/util/fs-util"
import { AcfDelegation } from "@opencode/core/acf/delegation/plugin"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { AbsolutePath } from "@opencode/core/schema"
import { Location } from "@opencode/core/location"
import { Instance } from "@opencode/core/instance"
import { tmpdirScoped } from "./fixture/tmpdir"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { executeTool, registerToolPlugin } from "./lib/tool"

export const parentModel = Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") })

// ---------------------------------------------------------------------------------------------------------------------
// Trace
// ---------------------------------------------------------------------------------------------------------------------
export const clip = (value: unknown, max = 240) => {
  const text = typeof value === "string" ? value : JSON.stringify(value)
  if (text === undefined) return "undefined"
  return text.length <= max ? text : `${text.slice(0, max)}…(+${text.length - max})`
}

const DROP = new Set(["tokens", "cost", "snapshot", "files", "started", "time", "usage", "rawFinish", "native", "version"])

export interface Trace {
  readonly name: string
  readonly entries: Array<Record<string, unknown>>
  readonly notes: Record<string, unknown>
  add: (kind: string, data?: Record<string, unknown>) => void
  note: (key: string, value: unknown) => void
  label: (id: string, name: string) => void
  idOf: (name: string) => string | undefined
  labelled: () => Array<[string, string]>
  lab: (id: unknown) => unknown
  compact: (value: unknown, depth?: number) => unknown
}

export const makeTrace = (name: string): Trace => {
  const entries: Array<Record<string, unknown>> = []
  const notes: Record<string, unknown> = {}
  const labels = new Map<string, string>()
  const reverse = new Map<string, string>()
  const t0 = Date.now()
  let index = 0
  const lab = (id: unknown): unknown => (typeof id === "string" && labels.has(id) ? `${labels.get(id)}` : id)
  const compact = (value: unknown, depth = 0): unknown => {
    if (typeof value === "string") {
      if (/^ses_[A-Za-z0-9]+$/.test(value)) return labels.get(value) ?? value
      return clip(value, 160)
    }
    if (value === null || typeof value !== "object") return value
    if (depth > 9) return "…"
    if (Array.isArray(value)) return value.slice(0, 8).map((item) => compact(item, depth + 1))
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => !DROP.has(key))
        // Keys starting with "full" carry evidence verbatim (never clipped).
        .map(([key, item]) => [key, key.startsWith("full") ? item : compact(item, depth + 1)]),
    )
  }
  return {
    name,
    entries,
    notes,
    add: (kind, data = {}) => {
      entries.push({ i: index++, ms: Date.now() - t0, kind, ...(compact(data) as Record<string, unknown>) })
    },
    note: (key, value) => {
      notes[key] = compact(value)
    },
    label: (id, label) => {
      labels.set(id, label)
      reverse.set(label, id)
    },
    idOf: (label) => reverse.get(label),
    labelled: () => [...labels.entries()],
    lab,
    compact,
  }
}

const INTERESTING = new Set([
  "session.created",
  "session.inbox.enqueued",
  "session.inbox.delivered",
  "session.inbox.cancelled",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.synthetic",
  "session.step.started",
  "session.step.ended",
  "session.step.failed",
  "session.tool.called",
  "session.tool.progress",
  "session.tool.success",
  "session.tool.failed",
  "session.text.ended",
  "permission.asked",
  "permission.replied",
])

// ---------------------------------------------------------------------------------------------------------------------
// Latches (replace sleeps) and stream helpers
// ---------------------------------------------------------------------------------------------------------------------
interface Latch {
  readonly started: Deferred.Deferred<void>
  readonly release: Deferred.Deferred<void>
  startedFlag: boolean
  releasedFlag: boolean
}

export class Controls {
  private readonly latches = new Map<string, Latch>()
  latch(name: string): Latch {
    const existing = this.latches.get(name)
    if (existing) return existing
    const created: Latch = {
      started: Deferred.makeUnsafe<void>(),
      release: Deferred.makeUnsafe<void>(),
      startedFlag: false,
      releasedFlag: false,
    }
    this.latches.set(name, created)
    return created
  }
  /** The scripted side reports it reached this point. */
  signal(name: string) {
    const latch = this.latch(name)
    latch.startedFlag = true
    return Deferred.succeed(latch.started, undefined)
  }
  /** The test side waits for the scripted side to reach the point. */
  reached(name: string) {
    return Deferred.await(this.latch(name).started)
  }
  hasReached(name: string) {
    return this.latch(name).startedFlag
  }
  /** The scripted side blocks until the test releases it. */
  hold(name: string) {
    return Deferred.await(this.latch(name).release)
  }
  release(name: string) {
    const latch = this.latch(name)
    latch.releasedFlag = true
    return Deferred.succeed(latch.release, undefined)
  }
}

let counter = 0
const unique = (prefix: string) => `${prefix}-${counter++}`

/** A complete text answer (stop). */
export const say = (text: string): TestLLM.Response => TestLLM.text(text, unique("text"))

/** A response whose only content is one tool call (finish: tool-calls). */
export const callTool = (name: string, input: unknown): TestLLM.Response =>
  TestLLM.toolCall(unique("call"), name, input)

/** Signals `name`, blocks until released, then answers `text`. */
export const gatedSay = (controls: Controls, name: string, text: string): TestLLM.Response =>
  Stream.unwrap(
    Effect.gen(function* () {
      yield* controls.signal(name)
      yield* controls.hold(name)
      return Stream.fromIterable(TestLLM.text(text, unique("text")))
    }),
  )

/** Streams the start of a text answer, runs `hook` while it streams, then finishes it normally. */
export const sayWithHook = (text: string, hook: Effect.Effect<void>): TestLLM.Response => {
  const all = TestLLM.text(text, unique("text"))
  // all = [stepStart, textStart, textDelta, textEnd, stepFinish, finish]
  return Stream.concat(
    Stream.fromIterable(all.slice(0, 3)),
    Stream.unwrap(Effect.gen(function* () {
      yield* hook
      return Stream.fromIterable(all.slice(3))
    })),
  )
}

/** Streams partial text, runs `hook`, then never finishes (a turn that is mid-stream when the process dies). */
export const partialThenHang = (text: string, hook: Effect.Effect<void>): TestLLM.Response => {
  const all = TestLLM.text(text, unique("text"))
  return Stream.concat(
    Stream.fromIterable(all.slice(0, 3)),
    Stream.unwrap(Effect.gen(function* () {
      yield* hook
      return Stream.never
    })),
  )
}

/** Blocks (no output at all) until released; if never released the request simply hangs. */
export const hangUntil = (controls: Controls, name: string, then?: TestLLM.Response): TestLLM.Response =>
  Stream.unwrap(
    Effect.gen(function* () {
      yield* controls.signal(name)
      yield* controls.hold(name)
      return then === undefined ? Stream.never : Stream.isStream(then) ? then : Stream.fromIterable(then as any)
    }),
  )

// ---------------------------------------------------------------------------------------------------------------------
// Scripted LLM: per-session replies keyed by the marker in the first user message
// ---------------------------------------------------------------------------------------------------------------------
const MARKER = /\[\[([A-Z])\]\]/

export const keyOf = (request: LLMRequest) => {
  for (const message of request.messages) {
    if (message.role !== "user") continue
    for (const part of message.content) {
      if (part.type !== "text") continue
      const match = MARKER.exec(part.text)
      if (match) return match[1]
    }
  }
  return "?"
}

const renderPart = (part: any): string => {
  switch (part.type) {
    case "text":
      return `text:${clip(part.text, 700)}`
    case "tool-call":
      return `tool-call:${part.name}(${clip(part.input, 300)})#${part.id}`
    case "tool-result":
      return `tool-result:${part.name}#${part.id}=${clip(part.result, 900)}`
    default:
      return String(part.type)
  }
}

export const renderMessages = (request: LLMRequest) =>
  request.messages.map((message) => `${message.role}: ${message.content.map(renderPart).join(" | ")}`)

export type Responder = (input: { key: string; n: number; request: LLMRequest }) => TestLLM.Response

export class Script {
  readonly counts = new Map<string, number>()
  readonly requests: Array<{ key: string; n: number; rendered: string[]; tools: string[] }> = []
  constructor(
    readonly steps: Record<string, readonly Responder[]>,
    readonly trace: Trace,
    readonly runtime = "rt",
  ) {}
  count(key: string) {
    return this.counts.get(key) ?? 0
  }
  readonly responder = (request: LLMRequest): TestLLM.Response => {
    const key = keyOf(request)
    const n = this.counts.get(key) ?? 0
    this.counts.set(key, n + 1)
    const rendered = renderMessages(request)
    const tools = request.tools.map((tool: any) => String(tool.name))
    this.requests.push({ key, n, rendered, tools })
    this.trace.add("llm-request", { rt: this.runtime, key, n, messages: rendered.length, last: rendered.at(-1), tools })
    const step = this.steps[key]?.[n]
    return step ? step({ key, n, request }) : say(`default reply for ${key}#${n}`)
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Test tool: probe_wait blocks until its latch is released (a genuine "tool-call step in flight")
// ---------------------------------------------------------------------------------------------------------------------
const probeWait = (controls: Controls) => ({
  id: "track-e.probe-wait",
  effect: (ctx: any): Effect.Effect<void> =>
    ctx.tool
      .transform((editor: any) =>
        editor.add({
          name: "probe_wait",
          options: { codemode: false },
          description: "Test tool: blocks until the test releases it.",
          input: Schema.Struct({ label: Schema.String }),
          output: Schema.Struct({ ok: Schema.Boolean }),
          execute: (input: { label: string }) =>
            Effect.gen(function* () {
              yield* controls.signal(input.label)
              yield* controls.hold(input.label)
              return { output: { ok: true }, content: `probe_wait finished:${input.label}` }
            }).pipe(
              // A label ending in "!" holds its interruption cleanup at the latch "<label>-cleanup" (CP-ocp-065 T-2e).
              Effect.onInterrupt(() =>
                input.label.endsWith("!")
                  ? controls.signal(`${input.label}-cleanup`).pipe(Effect.andThen(controls.hold(`${input.label}-cleanup`)))
                  : Effect.void,
              ),
            ),
        }),
      )
      .pipe(Effect.orDie),
})

// ---------------------------------------------------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------------------------------------------------
export const defaultConfig = {
  experimental: { subagent_depth: 4 },
}

export const globalAt = (root: string) =>
  Global.layerWith({
    data: path.join(root, "data"),
    cache: path.join(root, "cache"),
    config: path.join(root, "config"),
    state: path.join(root, "state"),
    tmp: path.join(root, "tmp"),
    systemTmp: path.join(root, "system-temp"),
    bin: path.join(root, "cache", "bin"),
    log: path.join(root, "data", "log"),
    repos: path.join(root, "data", "repos"),
  })

export interface Runtime {
  readonly name: string
  readonly scope: Scope.Closeable
  readonly llm: TestLLM.TestInterface
  readonly script: Script
  readonly controls: Controls
  readonly trace: Trace
  readonly sessions: Session.Interface
  readonly jobs: Job.Interface
  readonly bus: Bus.Interface
  readonly kv: KV.Interface
  readonly restart: SessionRestart.Interface
  readonly execution: SessionExecution.Interface
  readonly locations: LocationServiceMap.Interface
  readonly database: Database.Interface
  readonly store: SessionStore.Interface
  readonly subagents: SubagentJob.Interface
  /** CP-ocp-111: the enabled Interlink service, when the runtime was built with `interlink`. */
  readonly interlink?: AcfInterlink.Interface
  readonly close: Effect.Effect<void>
}

const modelLayer = Layer.succeed(SessionRunnerModel.Service, {
  select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
  resolve: () =>
    Effect.succeed(
      SessionRunnerModel.resolved(LanguageModel.make({ id: "child", provider: "test", route: OpenAIChat.route }), {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        cost: [],
        limit: { context: 200_000, output: 32_000 },
      }),
    ),
})

export const buildRuntime = Effect.fn("TrackE.buildRuntime")(function* (input: {
  readonly name: string
  readonly trace: Trace
  readonly controls: Controls
  readonly steps: Record<string, readonly Responder[]>
  readonly global: Layer.Layer<Global.Service>
  readonly db?: string
  /** CP-083: opt-in real shell and delegation hooks; historical probes retain their default tool registration. */
  readonly shell?: boolean
  readonly retry?: ReadonlyArray<number>
  /** CP-ocp-111: opt-in enabled Interlink service in the graph (its plugin is not registered), with optional settings. */
  readonly interlink?: boolean | Partial<AcfInterlink.Settings>
}) {
  const scope = yield* Scope.make()
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
  const supervisor = makeLocationNode({
    name: `track-e/plugins/${input.name}`,
    layer: Layer.effectDiscard(
      Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        const register = (name: any, callback: any) => hooks.register("tool", name, callback)
        yield* registerToolPlugin(SubagentTool.Plugin, {}, register)
        yield* registerToolPlugin(probeWait(input.controls), {}, register)
        if (input.shell) {
          const overrides: Parameters<typeof registerToolPlugin>[1] = {
            session: { hook: (name, callback) => hooks.register("session", name, callback) },
          }
          yield* registerToolPlugin(ShellTool.Plugin, overrides, register)
          yield* registerToolPlugin(AcfDelegation.Plugin, { ...overrides, storage: {
            get: () => Effect.succeed(undefined), set: () => Effect.void, remove: () => Effect.void,
            scan: () => Effect.succeed({ entries: [] }),
          } }, register)
        }
      }),
    ),
    deps: [
      Agent.node,
      Config.node,
      Model.node,
      Permission.node,
      Session.node,
      Job.node,
      SubagentJob.node,
      Tool.node,
      PluginHooks.node,
      // The optional registration's Effect requirements remain static in this shared node.
      Shell.node, ShellSelect.node, Environment.node, FileAccess.node, FSUtil.node, Global.node, Location.node,
      // The shell tool registration also reads the flags and publishes to the bus (upstream v2.4).
      Flag.node, Bus.node,
    ],
  })
  const llmLayer = TestLLM.testLayer({})
  const group = LayerNode.group([
    Database.node,
    Bus.node,
    SessionStore.node,
    SessionInbox.node,
    Job.node,
    KV.node,
    Session.node,
    SessionExecution.node,
    LocationServiceMap.node,
    SessionRestart.node,
    SubagentJob.node,
    ...(input.interlink ? [AcfInterlink.node] : []),
  ])
  const replacements: LayerNode.Replacements = [
    ...(input.interlink ? [AcfInterlink.node.replace(AcfInterlink.configured({ enabled: true, ...(input.interlink === true ? {} : input.interlink) }))] : []),
    ...(input.db === undefined ? [] : [Database.node.replace(Database.configured({ path: input.db }))]),
    Global.node.replace(input.global),
    offlineModels,
    PluginSupervisor.node.replace(supervisor),
    ...(input.shell ? [Job.node.replace(makeGlobalNode({
      service: Job.Service,
      layer: Layer.effect(Job.Service, Job.make.pipe(Effect.map((jobs) => ({
        ...jobs,
        changed: (since: number) => input.controls.hasReached("expect-hold")
          ? input.controls.signal("coordinator-held").pipe(Effect.andThen(jobs.changed(since)))
          : jobs.changed(since),
      })))),
      deps: [Database.node],
    }))] : []),
    LayerNodePlatform.llmClient.replace(llmLayer),
    SessionRunnerModel.node.replace(modelLayer),
    ...(input.retry === undefined ? [] : [SubagentJob.node.replace(makeGlobalNode({
      service: SubagentJob.Service,
      layer: SubagentJob.layer({ retry: input.retry }),
      deps: [Session.node, Job.node, SessionExecution.node, SessionStore.node, Database.node, Bus.node, Instance.node],
    }))]),
  ]
  const context = yield* Layer.buildWithScope(Layer.merge(llmLayer, AppNodeBuilder.build(group, replacements)), scope)
  const llm = Context.get(context, TestLLM.Test)
  const script = new Script(input.steps, input.trace, input.name)
  yield* llm.serve(script.responder)
  const bus = Context.get(context, Bus.Service)
  // One ordered trace of every interesting bus event in this runtime.
  yield* bus.subscribe().pipe(
    Stream.runForEach((event: any) =>
      Effect.sync(() => {
        if (!INTERESTING.has(event.type)) return
        const data = event.data ?? {}
        if (event.type === "session.inbox.enqueued" && data.item?.type === "user") {
          const match = MARKER.exec(String(data.item.payload?.text ?? ""))
          if (match && typeof data.sessionID === "string") input.trace.label(data.sessionID, match[1])
        }
        const fullText =
          event.type === "session.inbox.enqueued"
            ? data.item?.payload?.text
            : event.type === "session.synthetic" || event.type === "session.text.ended"
              ? data.text
              : undefined
        input.trace.add(`${input.name}:${event.type}`, { data, ...(fullText === undefined ? {} : { fullText }) })
      }),
    ),
    Effect.forkIn(scope, { startImmediately: true }),
  )
  // Job registry transitions, sampled every few milliseconds for every labelled session (a short-lived state can be missed).
  const jobs = Context.get(context, Job.Service)
  const lastJob = new Map<string, string>()
  if (!input.shell) yield* Effect.gen(function* () {
    while (true) {
      for (const [id, label] of input.trace.labelled()) {
        const info = yield* jobs.get(id)
        const state = info === undefined ? "absent" : `${info.status}${info.notificationID === undefined ? "" : "+notification"}`
        if (lastJob.get(id) === state) continue
        if (lastJob.get(id) === undefined && state === "absent") continue
        lastJob.set(id, state)
        input.trace.add("job", { rt: input.name, session: label, state })
      }
      yield* Effect.promise(() => Bun.sleep(3))
    }
  }).pipe(Effect.forkIn(scope, { startImmediately: true }))
  const runtime: Runtime = {
    name: input.name,
    scope,
    llm,
    script,
    controls: input.controls,
    trace: input.trace,
    sessions: Context.get(context, Session.Service),
    jobs: Context.get(context, Job.Service),
    bus,
    kv: Context.get(context, KV.Service),
    restart: Context.get(context, SessionRestart.Service),
    execution: Context.get(context, SessionExecution.Service),
    locations: Context.get(context, LocationServiceMap.Service),
    database: Context.get(context, Database.Service),
    store: Context.get(context, SessionStore.Service),
    subagents: Context.get(context, SubagentJob.Service),
    ...(input.interlink ? { interlink: Context.get(context as unknown as Context.Context<AcfInterlink.Service>, AcfInterlink.Service) } : {}),
    close: Scope.close(scope, Exit.void),
  }
  return runtime
})

// ---------------------------------------------------------------------------------------------------------------------
// Durable Job records (M0): since v2.2.5 the registry's records are rows of the `job` table, not KV entries
// ---------------------------------------------------------------------------------------------------------------------
/** Writes a public Job record as the registry stores it (delivery marks in `recovery._acf`), for restart fixtures. */
export const seedJob = (database: Database.Interface, record: Job.Background) =>
  Effect.gen(function* () {
    const recovery = record.recovery
    const acf = Object.fromEntries(Object.entries(Job.recordMarks(record)).filter(([, value]) => value !== undefined))
    const now = Date.now()
    yield* database.db
      .insert(JobTable)
      .values({
        notification_id: record.notificationID,
        id: record.id,
        session_id: recovery.kind === "subagent" ? recovery.parentSessionID : recovery.sessionID,
        child_session_id: recovery.kind === "subagent" ? recovery.childSessionID : null,
        kind: recovery.kind,
        // Mirrors `recoveryTitle` in job.ts for every kind a fixture can seed.
        title:
          recovery.kind === "shell"
            ? recovery.command
            : recovery.kind === "subagent"
              ? recovery.description
              : recovery.kind === "codemode"
                ? "Code Mode script"
                : recovery.path,
        status: record.status,
        output: record.output ?? null,
        error: record.error ?? null,
        recovery: Object.keys(acf).length === 0 ? recovery : { ...recovery, _acf: acf },
        time_created: now,
        time_updated: now,
      })
      .run()
      .pipe(Effect.orDie)
    return record
  })

export type JobWrite = { readonly sql: string; readonly params: ReadonlyArray<unknown> }

/**
 * Test seam: the registry's durable writes are SQL statements on the database client. A statement that writes the
 * `job` table and satisfies `select` runs as `around(statement)`; all other SQL passes through untouched. `seen` lists
 * the statements taken; `restore` (also run when the scope closes) reinstates the client.
 */
export const interceptJobWrites = (
  database: Database.Interface,
  select: (write: JobWrite) => boolean,
  around: (statement: Effect.Effect<unknown, unknown>, write: JobWrite) => Effect.Effect<unknown, unknown>,
) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const client = database.db.$client as any
      const unsafe = client.unsafe
      const seen: JobWrite[] = []
      client.unsafe = (text: string, params?: ReadonlyArray<unknown>) => {
        const statement = unsafe.call(client, text, params)
        const write = { sql: text, params: params ?? [] }
        if (!/^(insert into|update|delete from) "job"[ (]/i.test(text) || !select(write)) return statement
        seen.push(write)
        // The drizzle session runs exactly one of these per statement.
        return {
          get withoutTransform() {
            return around(statement.withoutTransform, write)
          },
          get values() {
            return around(statement.values, write)
          },
        }
      }
      return { seen, restore: Effect.sync(() => void (client.unsafe = unsafe)) }
    }),
    (handle) => handle.restore,
  )

// ---------------------------------------------------------------------------------------------------------------------
// Worlds: a location with config, a root session R, and the registered subagent tool
// ---------------------------------------------------------------------------------------------------------------------
export const callSubagent = (
  registry: Tool.Interface,
  sessionID: string,
  input: Record<string, unknown>,
  id: string,
  agent = "build",
) =>
  executeTool(registry, {
    sessionID: sessionID as never,
    agent: Agent.ID.make(agent),
    messageID: SessionMessage.ID.make(`msg_trackE_${id.replace(/[^A-Za-z0-9_]/g, "_")}`),
    call: { type: "tool-call", id, name: SubagentTool.name, input },
  })

export const locationOf = (dir: string) => Location.Ref.make({ directory: AbsolutePath.make(dir) })

const ALLOW = { action: "*", resource: "*", effect: "allow" } as const

/**
 * Agents registered in memory at a location (the harness replaces the plugin supervisor, so config `agents` are not
 * loaded; this mirrors `withSubagent` in tool-subagent.test.ts). `permissions` are appended after the allow-all rule so a
 * later `ask` or `deny` rule wins (`Permission.evaluate` uses findLast).
 */
export interface AgentSpec {
  readonly id: string
  readonly mode: "primary" | "subagent"
  readonly permissions?: ReadonlyArray<{ action: string; resource: string; effect: "allow" | "ask" | "deny" }>
}

export const defaultAgents: ReadonlyArray<AgentSpec> = [
  { id: "build", mode: "primary" },
  { id: "reviewer", mode: "subagent" },
]

/** Waits for plugin activation at a location, registers the agents, and returns the location's tool registry. */
export const ready = (rt: Runtime, location: Location.Ref, agents: ReadonlyArray<AgentSpec> = defaultAgents) =>
  Effect.gen(function* () {
    const scoped = rt.locations.get(location)
    yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(scoped))
    yield* Agent.Service.use((service) =>
      service.transform((editor) => {
        for (const spec of agents)
          editor.update(Agent.ID.make(spec.id), (agent) => {
            agent.mode = spec.mode
            agent.permissions.push(ALLOW, ...(spec.permissions ?? []))
          })
      }),
    ).pipe(Effect.provide(scoped))
    return yield* Tool.Service.pipe(Effect.provide(scoped))
  })

export const writeConfig = (dir: string, config: unknown = defaultConfig) =>
  Effect.promise(() => fs.writeFile(path.join(dir, "opencode.json"), JSON.stringify(config)))

export const newDir = (prefix = "te-") => tmpdirScoped(prefix)

/** A world: one runtime, a configured location, a root session R (title set, so no title generation) and a registry. */
export const newWorld = Effect.fn("TrackE.world")(function* (input: {
  readonly trace: Trace
  readonly steps: Record<string, readonly Responder[]>
  readonly controls?: Controls
  readonly config?: unknown
  /** Text of R's first user message (carries the marker `[[R]]`); admitted without waking R unless `wake` is true. */
  readonly rootPrompt?: string
  readonly wake?: boolean
  readonly db?: string
  readonly global?: Layer.Layer<Global.Service>
  readonly dir?: string
  readonly name?: string
  readonly agents?: ReadonlyArray<AgentSpec>
  readonly shell?: boolean
  readonly retry?: ReadonlyArray<number>
  readonly interlink?: boolean | Partial<AcfInterlink.Settings>
}) {
  const dir = input.dir ?? (yield* newDir()).path
  yield* writeConfig(dir, input.config)
  const controls = input.controls ?? new Controls()
  const rt = yield* buildRuntime({
    name: input.name ?? "rt",
    trace: input.trace,
    controls,
    steps: input.steps,
    global: input.global ?? tempGlobalLayer,
    db: input.db,
    shell: input.shell,
    retry: input.retry,
    interlink: input.interlink,
  })
  const location = locationOf(dir)
  const root = yield* rt.sessions.create({ location, agent: Agent.ID.make("build"), model: parentModel, title: "R" })
  input.trace.label(root.id, "R")
  // Agents must be registered before any turn can start, so activation precedes the first prompt.
  const registry = yield* ready(rt, location, input.agents)
  if (input.rootPrompt !== undefined)
    yield* rt.sessions.prompt({ sessionID: root.id, text: input.rootPrompt, resume: input.wake === true })
  return {
    rt,
    dir,
    controls,
    location,
    root,
    registry,
    call: (toolInput: Record<string, unknown>, id: string, caller: string = root.id) =>
      callSubagent(registry, caller, toolInput, id),
  }
})
export type WorldType = Effect.Success<ReturnType<typeof newWorld>>

// ---------------------------------------------------------------------------------------------------------------------
// Waiting, snapshots, DB
// ---------------------------------------------------------------------------------------------------------------------
export const sleep = (ms: number) => Effect.promise(() => Bun.sleep(ms))

export const until = <A>(label: string, check: () => Effect.Effect<A | undefined | false>, timeoutMs = 15_000) =>
  Effect.gen(function* () {
    const start = Date.now()
    while (true) {
      const value = yield* check()
      if (value !== undefined && value !== false) return value as A
      if (Date.now() - start > timeoutMs) return yield* Effect.die(new Error(`timed out waiting for: ${label}`))
      yield* sleep(10)
    }
  })

/**
 * No session execution is active (labels in `except` may stay active, e.g. a session held at a latch), and the trace has
 * been quiet for four consecutive polls.
 */
export const quiesce = (rt: Runtime, timeoutMs = 15_000, except: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    const start = Date.now()
    let stable = 0
    let last = -1
    while (stable < 4) {
      const active = [...(yield* rt.sessions.active)].filter((id) => !except.includes(String(rt.trace.lab(id))))
      const length = rt.trace.entries.length
      stable = active.length === 0 && length === last ? stable + 1 : 0
      last = length
      if (Date.now() - start > timeoutMs) {
        return yield* Effect.die(
          new Error(`quiesce timed out; active=${JSON.stringify(active.map((id) => rt.trace.lab(id)))}`),
        )
      }
      yield* sleep(25)
    }
  })

export const jobSnapshot = (rt: Runtime, id: string) =>
  rt.jobs.get(id).pipe(
    Effect.map((info) =>
      info === undefined
        ? "(not in registry)"
        : { status: info.status, type: info.type, notificationID: info.notificationID === undefined ? undefined : "set" },
    ),
  )

export const claims = (rt: Runtime) =>
  rt.database.db
    .select({
      id: SessionTable.id,
      claimed: SessionTable.time_suspended,
      parent: SessionTable.parent_id,
      attempts: SessionTable.resume_attempts,
    })
    .from(SessionTable)
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) =>
        Object.fromEntries(
          rows.map((row) => [
            String(rt.trace.lab(row.id)),
            { claimed: row.claimed !== null, parent: row.parent === null ? null : rt.trace.lab(row.parent), attempts: row.attempts },
          ]),
        ),
      ),
    )

export const vacuumInto = (rt: Runtime, file: string) => rt.database.db.run(`VACUUM INTO '${file.replaceAll("\\", "/")}'`).pipe(Effect.orDie)

/** Pending permission requests in the location's in-memory Permission service (never persisted). */
export const pendingPermissions = (rt: Runtime, location: Location.Ref) =>
  Permission.Service.pipe(
    Effect.flatMap((service) => service.list()),
    Effect.map((requests) =>
      requests.map((request) => ({
        session: rt.trace.lab(request.sessionID),
        action: request.action,
        resources: request.resources,
      })),
    ),
    Effect.provide(rt.locations.get(location)),
    Effect.exit,
    Effect.map((exit) => (Exit.isSuccess(exit) ? exit.value : `unavailable: ${clip(String(exit.cause), 300)}`)),
  )

/** Histogram of the event types in a session's durable log (aggregate). */
export const durableTypes = (rt: Runtime, id: string) =>
  rt.bus.log({ aggregateID: id }).pipe(
    Stream.runCollect,
    Effect.map((items) => {
      const counts: Record<string, number> = {}
      for (const item of Array.from(items) as any[]) counts[String(item.type)] = (counts[String(item.type)] ?? 0) + 1
      return counts
    }),
    Effect.exit,
    Effect.map((exit) => (Exit.isSuccess(exit) ? exit.value : `unavailable: ${clip(String(exit.cause), 300)}`)),
  )

/** Every session with its parent, agent and title, labelled. */
export const treeOf = (rt: Runtime) =>
  rt.sessions.list({}).pipe(
    Effect.orDie,
    Effect.map((page) =>
      page.data.map((session: any) => ({
        id: rt.trace.lab(session.id),
        parent: session.parentID === undefined ? null : rt.trace.lab(session.parentID),
        agent: session.agent,
        title: session.title,
      })),
    ),
  )

// Trace queries -------------------------------------------------------------------------------------------------------
export const ev = (t: Trace, type: string, rt = "rt") => t.entries.filter((entry) => entry.kind === `${rt}:${type}`)
export const dataOf = (entry: Record<string, unknown>) => (entry.data ?? {}) as any
export const starts = (t: Trace, label: string, rt = "rt") =>
  ev(t, "session.execution.started", rt).filter((entry) => dataOf(entry).sessionID === label).length
export const terminals = (t: Trace, label: string, rt = "rt") =>
  ["succeeded", "failed", "interrupted"].flatMap((kind) =>
    ev(t, `session.execution.${kind}`, rt)
      .filter((entry) => dataOf(entry).sessionID === label)
      .map((entry) => ({ kind, reason: dataOf(entry).reason, i: entry.i })),
  )
export const syntheticsInto = (t: Trace, label: string, rt = "rt") =>
  ev(t, "session.inbox.enqueued", rt).filter(
    (entry) => dataOf(entry).sessionID === label && dataOf(entry).item?.type === "synthetic",
  )
export const textsOf = (t: Trace, label: string, rt = "rt") =>
  ev(t, "session.text.ended", rt)
    .filter((entry) => dataOf(entry).sessionID === label)
    .map((entry) => String(entry.fullText))

/** A labelled snapshot of process-local and durable lifecycle state. */
export const snap = (rt: Runtime, what: string, extra: Record<string, unknown> = {}) =>
  Effect.gen(function* () {
    const t = rt.trace
    t.add("mark", {
      what,
      active: [...(yield* rt.sessions.active)].map((id) => t.lab(id)),
      runningBackground: (yield* rt.jobs.runningBackground).map((recovery: any) => ({
        kind: recovery.kind,
        child: t.lab(recovery.childSessionID),
        parent: t.lab(recovery.parentSessionID),
      })),
      pendingBackground: (yield* rt.jobs.pendingBackground).map((record: any) => ({
        status: record.status,
        child: t.lab(record.recovery.childSessionID),
        parent: t.lab(record.recovery.parentSessionID),
      })),
      claims: yield* claims(rt),
      ...extra,
    })
  })

export const summarizeMessage = (message: any) => {
  const base: Record<string, unknown> = { type: message.type }
  const text = message.text ?? message.payload?.text
  if (typeof text === "string") base.text = clip(text, 400)
  if (message.description !== undefined) base.description = message.description
  if (message.metadata !== undefined) base.metadata = message.metadata
  if (message.type === "assistant") {
    base.finish = message.finish
    base.error = message.error
    base.completed = message.time?.completed !== undefined
    base.content = (message.content ?? []).map((part: any) =>
      part.type === "text"
        ? { text: clip(part.text, 300) }
        : part.type === "tool"
          ? {
              tool: part.name,
              id: part.id,
              state: part.state?.status,
              error: part.state?.error,
              metadata: part.state?.metadata,
              output: part.state?.output === undefined ? undefined : clip(part.state.output, 300),
            }
          : { type: part.type },
    )
  }
  return base
}

export const contextOf = (rt: Runtime, id: string) =>
  rt.sessions.context(id as never).pipe(Effect.map((messages) => messages.map(summarizeMessage)), Effect.orDie)

export const inboxOf = (rt: Runtime, id: string) =>
  rt.sessions.inbox(id as never).pipe(
    Effect.map((items) =>
      items.map((item: any) => ({
        type: item.type,
        delivery: item.delivery,
        text: clip(item.payload?.text, 200),
        metadata: item.payload?.metadata,
      })),
    ),
    Effect.orDie,
  )

/** Persists contexts, inboxes, request renderings, counts and claims for the labelled sessions (keys prefixed by opts.prefix). */
export const wrapUp = (
  rt: Runtime,
  labels: ReadonlyArray<string>,
  opts: { settle?: boolean; except?: ReadonlyArray<string>; prefix?: string } = {},
) =>
  Effect.gen(function* () {
    const t = rt.trace
    const p = opts.prefix === undefined ? "" : `${opts.prefix}:`
    if (opts.settle !== false) yield* quiesce(rt, 15_000, opts.except ?? [])
    for (const label of labels) {
      const id = t.idOf(label)
      if (id === undefined) continue
      t.note(`${p}${label}-context`, yield* contextOf(rt, id))
      t.note(`${p}${label}-inbox`, yield* inboxOf(rt, id))
    }
    t.note(`${p}llm-request-counts`, Object.fromEntries(rt.script.counts))
    const grouped: Record<string, unknown[]> = {}
    for (const request of rt.script.requests) (grouped[request.key] ??= []).push({ n: request.n, rendered: request.rendered })
    t.note(`${p}llm-requests`, grouped)
    t.note(`${p}claims-final`, yield* claims(rt))
    t.note(`${p}jobs-final`, {
      pendingBackground: (yield* rt.jobs.pendingBackground).map((record: any) => ({
        status: record.status,
        child: t.lab(record.recovery.childSessionID),
      })),
      runningBackground: (yield* rt.jobs.runningBackground).map((recovery: any) => ({ child: t.lab(recovery.childSessionID) })),
    })
  })
export const receipt = (result: any) => ({
  status: result.status,
  metadata: result.metadata,
  content: result.content?.map((part: any) => clip(part.text, 700)),
  error: result.error,
})

export const childOf = (result: any): Session.ID => {
  const id = result?.metadata?.sessionID
  if (typeof id !== "string") throw new Error(`no sessionID in tool result: ${JSON.stringify(result)}`)
  return id as Session.ID
}

// ---------------------------------------------------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------------------------------------------------
const OUT = process.env.TRACK_E_OUT ?? path.join(os.tmpdir(), "track-e-out")

export const record = async (name: string, payload: unknown) => {
  await fs.mkdir(OUT, { recursive: true })
  await fs.writeFile(path.join(OUT, `${name}.json`), JSON.stringify(payload, null, 2))
}

/** Runs a probe body with a fresh trace and always persists the trace (also on failure). */
// Bodies need only the test Scope; some infer an unknown requirement through untyped trace helpers, so it is narrowed here.
export const probe = <A, E, R>(name: string, body: (trace: Trace) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const trace = makeTrace(name)
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
    const exit = yield* Effect.exit(body(trace) as unknown as Effect.Effect<A, E, Scope.Scope>)
    yield* Effect.promise(() =>
      record(name, {
        probe: name,
        outcome: Exit.isSuccess(exit) ? "completed" : "harness-failure",
        failure: Exit.isFailure(exit) ? String(exit.cause) : undefined,
        notes: trace.notes,
        trace: trace.entries,
      }),
    )
    console.log(`TRACK-E ${name} outcome=${Exit.isSuccess(exit) ? "completed" : "HARNESS-FAILURE"} entries=${trace.entries.length}`)
    return yield* exit
  })
