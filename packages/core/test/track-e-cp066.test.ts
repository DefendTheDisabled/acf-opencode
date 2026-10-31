// CP-ocp-066 C-1 through the real host (Core's registered plugin set and hook pipeline): the assembled subagent tool
// description with and without experimental.subagent_attached_return, the running receipts by kind, and the
// `[attached async subagents: 0]` status line's predicate on primary requests only (T-1).
// Author: Partner-Opus 2026-10-22T19:34-05:00.
import { describe, expect } from "bun:test"
import path from "path"
import { Effect, Layer } from "effect"
import { Money } from "@opencode/schema/money"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Agent } from "@opencode/core/agent"
import { Job } from "@opencode/core/job"
import { KV } from "@opencode/core/kv"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionStore } from "@opencode/core/session/store"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { Tool } from "@opencode/core/tool"
import { DelegationText } from "@opencode/core/acf/delegation/text"
import { tmpdir } from "./fixture/tmpdir"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { testEffect } from "./lib/effect"
import { executeTool, toolDefinitions } from "./lib/tool"
import { seedJob } from "./track-e-harness"

const ref = (input: string) => Model.Ref.parse(input)
const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

// A child run that answers at once; a title containing "hold" never answers.
const executionNode = makeGlobalNode({
  service: SessionExecution.Service,
  layer: Layer.effect(
    SessionExecution.Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      const answer = Effect.fn("Cp066Test.answer")(function* (sessionID: Session.ID) {
        const session = yield* store.get(sessionID)
        if (session?.title?.includes("hold")) return yield* Effect.never
        const assistantMessageID = SessionMessage.ID.create()
        yield* bus.publish(SessionEvent.Step.Started, { sessionID, assistantMessageID, agent: Agent.ID.make("plain"), model: ref("test/child"), started: 0 })
        yield* bus.publish(SessionEvent.Text.Started, { sessionID, assistantMessageID, ordinal: 0 })
        yield* bus.publish(SessionEvent.Text.Ended, { sessionID, assistantMessageID, ordinal: 0, text: "child answer" })
        yield* bus.publish(SessionEvent.Step.Ended, { sessionID, assistantMessageID, finish: "stop", cost: Money.USD.zero, tokens })
      })
      return SessionExecution.Service.of({
        active: Effect.succeed(new Set()),
        isActive: () => Effect.succeed(false),
        isStopping: () => Effect.succeed(false),
        closing: () => Effect.succeed(Effect.void),
        resume: (sessionID) => answer(sessionID),
        wake: () => Effect.void,
        interrupt: () => Effect.succeed(false),
        awaitIdle: () => Effect.void,
      })
    }),
  ),
  deps: [Bus.node, SessionStore.node],
})

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, Job.node, KV.node, Session.node, SessionExecution.node, LocationServiceMap.node]),
    [SessionExecution.node.replace(executionNode), Global.node.replace(tempGlobalLayer), offlineModels],
  ),
)

const config = (attached: boolean) => ({
  experimental: { subagent_depth: 3, ...(attached ? { subagent_attached_return: true } : {}) },
  agents: { plain: { mode: "subagent", model: "test/child" } },
})

const project = Effect.fn("Cp066Test.project")(function* (dir: string, attached: boolean) {
  yield* Effect.promise(() => Bun.write(path.join(dir, "opencode.json"), JSON.stringify(config(attached))))
  const location = Location.Ref.make({ directory: AbsolutePath.make(dir) })
  const sessions = yield* Session.Service
  const root = yield* sessions.create({ location, model: ref("test/parent") })
  const scoped = (yield* LocationServiceMap.Service).get(root.location)
  yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(scoped))
  yield* Provider.Service.use((providers) =>
    providers.transform((editor) => {
      for (const id of ["child", "parent"]) editor.models.update(Provider.ID.make("test"), Model.ID.make(id), () => {})
    }),
  ).pipe(Effect.provide(scoped))
  return { root, scoped, registry: yield* Tool.Service.pipe(Effect.provide(scoped)), hooks: yield* PluginHooks.Service.pipe(Effect.provide(scoped)) }
})
type Setup = Effect.Success<ReturnType<typeof project>>

const withDir = <A, E, R>(body: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireRelease(
    Effect.promise(() => tmpdir()),
    (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
  ).pipe(Effect.flatMap((dir) => body(dir.path)))

const request = (setup: Setup, sessionID: Session.ID, tail: unknown[] | "none" = []) => ({
  sessionID,
  agent: Agent.ID.make("build"),
  model: ref("test/parent"),
  system: [],
  messages: [],
  options: {},
  ...(tail === "none" ? {} : { tail }),
  tools: { [SubagentTool.name]: { description: DelegationText.description, input: {} } },
})
const statusOf = (setup: Setup, sessionID: Session.ID, hook: "context" | "compaction" | "generate" = "context") =>
  setup.hooks.trigger("session", hook, request(setup, sessionID) as never).pipe(
    Effect.map((event: any) => (event.tail ?? []).some((message: any) => JSON.stringify(message).includes(DelegationText.STATUS))),
  )

// Durable transcript rows for a session: a delivered user prompt, or a synthetic notice with metadata.
const deliver = Effect.fn("Cp066Test.deliver")(function* (sessionID: Session.ID, item: { type: "user" } | { type: "synthetic"; metadata: Record<string, unknown> }, id = SessionMessage.ID.create()) {
  const bus = yield* Bus.Service
  yield* bus.publish(SessionEvent.InboxEnqueued, {
    sessionID,
    inboxID: id,
    item:
      item.type === "user"
        ? { type: "user", payload: { text: "task" }, delivery: "steer" }
        : { type: "synthetic", payload: { text: "<subagent>result</subagent>", metadata: item.metadata }, delivery: "steer" },
  })
  yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: id })
  return id
})

// A subagent session C under the root, running a subagent Job that never ends, its run begun by a prompt.
const runningChild = Effect.fn("Cp066Test.runningChild")(function* (setup: Setup) {
  const sessions = yield* Session.Service
  const jobs = yield* Job.Service
  const child = yield* sessions.create({ parentID: setup.root.id, title: "C" })
  yield* deliver(child.id, { type: "user" })
  yield* jobs.start({
    id: child.id,
    type: "subagent",
    title: "C",
    recovery: { kind: "subagent", parentSessionID: setup.root.id, childSessionID: child.id, agent: "plain", description: "C" },
    run: Effect.never,
  })
  return child.id
})
const record = (parent: Session.ID, notificationID: string, extra: Partial<Job.Marks> = {}) =>
  Database.Service.use((database) =>
    seedJob(database, {
      id: `ses_g${notificationID.slice(-6)}`,
      notificationID: SessionMessage.ID.make(notificationID),
      recovery: { kind: "subagent", parentSessionID: parent, childSessionID: Session.ID.make(`ses_g${notificationID.slice(-6)}`), agent: "plain", description: "G" },
      status: "running",
      ...extra,
    }),
  )
const notice = (extra: Record<string, unknown> = {}) => ({ source: "subagent", childID: "ses_g", agent: "plain", state: "completed", ...extra })

describe("CP-ocp-066 C-1 text and receipts", () => {
  it.effect("the protocol, notes 2 and 3 and the receipts appear only with the switch on", () =>
    Effect.sync(() => {
      const on = DelegationText.describe(true)
      expect(DelegationText.describe(false)).toBe(DelegationText.description)
      expect(on).toContain("2. Once you have delegated work to an agent, do not duplicate that work yourself unless otherwise warranted. Continue with non-overlapping tasks, or wait for the result. If the subagent tool returns a running receipt, the result will be automatically delivered when ready.")
      expect(on).toContain("3. When the agent is done, it will return a single message back to you for each answer it completes.")
      expect(on).not.toContain("its final response is returned to you")
      // Note 7 stays; the protocol follows the notes and precedes the catalog.
      const catalog = DelegationText.withCatalog([{ id: "plain", modelID: "child" }], true)
      expect(catalog.indexOf("7. Use async only")).toBeLessThan(catalog.indexOf("**Async Subagent Protocol**"))
      expect(catalog.indexOf("**Async Subagent Protocol**")).toBeLessThan(catalog.indexOf("Available agent types"))
      expect(catalog).toContain(`the system will report to the subagent invocation's agent \`${DelegationText.STATUS}\``)
      expect(DelegationText.protocol).not.toMatch(/\bTask\b|task_id|background/)
    }),
  )

  it.effect("each receipt kind is rewritten into the envelope; other results are unchanged", () =>
    Effect.sync(() => {
      for (const kind of ["started", "released", "joined-async", "joined-sync"] as const) {
        const result = DelegationText.withReceipt({
          output: { sessionID: "ses_c", status: "running", output: "upstream text" },
          content: "upstream text",
          metadata: { sessionID: "ses_c", status: "running", receipt: kind },
        })
        expect(result.content).toBe(`<subagent sessionID="ses_c" state="running">\n${DelegationText.receipt[kind]}\n</subagent>`)
        expect(result.output).toEqual({ sessionID: "ses_c", status: "running", output: DelegationText.receipt[kind] })
        expect(result.metadata).toEqual({ sessionID: "ses_c", status: "running", receipt: kind })
      }
      const completed = { output: { sessionID: "ses_c", status: "completed", output: "done" }, content: "done", metadata: { sessionID: "ses_c", status: "completed" } }
      expect(DelegationText.withReceipt(completed)).toBe(completed)
      expect(DelegationText.receipt["joined-sync"]).not.toContain("Async Subagent Protocol")
    }),
  )

  for (const attached of [true, false])
    it.live(`the assembled description and an async receipt through the wrapped tool (switch ${attached ? "on" : "off"})`, () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const setup = yield* project(dir, attached)
          const definition = (yield* toolDefinitions(setup.registry)).find((tool) => tool.name === SubagentTool.name)
          const event: any = yield* setup.hooks.trigger("session", "context", request(setup, setup.root.id) as never)
          const text: string = event.tools[SubagentTool.name]?.description ?? ""
          expect(text.includes("**Async Subagent Protocol**")).toBe(attached)
          expect(text.startsWith(attached ? DelegationText.describe(true) : DelegationText.description)).toBe(true)
          expect((definition?.inputSchema as any).properties.async.description).toBe(DelegationText.field.async)
          const result: any = yield* executeTool(setup.registry, {
            sessionID: setup.root.id,
            agent: Agent.ID.make("build"),
            messageID: SessionMessage.ID.create(),
            call: { type: "tool-call", id: "call_async", name: SubagentTool.name, input: { agent: "plain", description: "hold me", prompt: "work", async: true } },
          })
          const content = JSON.stringify(result.content)
          expect(result.metadata?.status).toBe("running")
          expect(result.metadata?.receipt).toBe("started")
          expect(content.includes(DelegationText.receipt.started)).toBe(attached)
          expect(content.includes("working in the background")).toBe(!attached)
          expect(content).toContain(String(result.metadata?.sessionID))
        }),
      ),
    )
})

describe("CP-ocp-066 C-1 status line", () => {
  it.live("present once the run's attached results have arrived; absent while one is owed, then again after it", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const setup = yield* project(dir, true)
        const child = yield* runningChild(setup)
        // Nothing attached in this run yet.
        expect(yield* statusOf(setup, child)).toBe(false)
        // A launch is owed: no line.
        yield* record(child, "msg_g00000000000000000000001")
        expect(yield* statusOf(setup, child)).toBe(false)
        // Its result arrives: the line, on primary requests only.
        yield* deliver(child, { type: "synthetic", metadata: notice() }, SessionMessage.ID.make("msg_g00000000000000000000001"))
        expect(yield* statusOf(setup, child)).toBe(true)
        expect(yield* statusOf(setup, child, "compaction")).toBe(false)
        expect(yield* statusOf(setup, child, "generate")).toBe(false)
        // A second wave: owed again, then present again.
        yield* record(child, "msg_g00000000000000000000002")
        expect(yield* statusOf(setup, child)).toBe(false)
        yield* deliver(child, { type: "synthetic", metadata: notice({ state: "error" }) }, SessionMessage.ID.make("msg_g00000000000000000000002"))
        // A child that reported an error truthfully does not suppress it.
        expect(yield* statusOf(setup, child)).toBe(true)
        // A host without the tail array gets nothing, and nothing fails.
        const bare: any = yield* setup.hooks.trigger("session", "context", request(setup, child, "none") as never)
        expect(bare.tail).toBeUndefined()
      }),
    ),
  )

  it.live("absent after an exhausted delivery or a stop's evidence, for a root, and with the switch off", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const on = yield* project(dir, true)
        const exhausted = yield* runningChild(on)
        yield* deliver(exhausted, { type: "synthetic", metadata: notice() })
        expect(yield* statusOf(on, exhausted)).toBe(true)
        yield* record(exhausted, "msg_g00000000000000000000003", { evidence: true, exhausted: true })
        expect(yield* statusOf(on, exhausted)).toBe(false)
        const stopped = yield* runningChild(on)
        yield* deliver(stopped, { type: "synthetic", metadata: notice({ stored_notice: { producer: "subagent", key: "msg_x", kind: "event" } }) })
        expect(yield* statusOf(on, stopped)).toBe(false)
        // A root session is no subagent invocation.
        yield* deliver(on.root.id, { type: "synthetic", metadata: notice() })
        expect(yield* statusOf(on, on.root.id)).toBe(false)
      }),
    ),
  )

  it.live("absent with the switch off", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const off = yield* project(dir, false)
        const child = yield* runningChild(off)
        yield* deliver(child, { type: "synthetic", metadata: notice() })
        expect(yield* statusOf(off, child)).toBe(false)
      }),
    ),
  )
})
