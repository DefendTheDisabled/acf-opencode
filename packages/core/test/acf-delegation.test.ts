// ACF delegation governance (CP-ocp-055) through the real host: Core's registered plugin set, the real hook pipeline
// (InputGuard → input repair → upstream normalizer → decode) and upstream's own subagent execution. Only the child's
// model run is faked, as in tool-subagent.test.ts.
import { describe, expect } from "bun:test"
import path from "path"
import { Effect, Fiber, Layer, Schema, Stream } from "effect"
import { LLM } from "@opencode/ai"
import { AnthropicMessages, Gemini, OpenAIResponses } from "@opencode/ai/protocols"
import { compileRequest } from "@opencode/ai/route/client"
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
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStore } from "@opencode/core/session/store"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { storage } from "@opencode/core/plugin/host"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { Tool } from "@opencode/core/tool"
import { DelegationProfile } from "@opencode/core/acf/delegation/profile"
import { DelegationText } from "@opencode/core/acf/delegation/text"
import { tmpdir } from "./fixture/tmpdir"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { testEffect } from "./lib/effect"
import { executeTool, toolDefinitions } from "./lib/tool"

const childText = "child final response"
const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
const ref = (input: string) => Model.Ref.parse(input)
const outputSessionID = (value: unknown) =>
  Schema.decodeUnknownSync(Schema.Struct({ sessionID: Session.ID }))(value).sessionID

// Sessions the fake runner reports as executing; a test adds a child to make it "running".
const running = new Set<string>()

const executionNode = makeGlobalNode({
  service: SessionExecution.Service,
  layer: Layer.effect(
    SessionExecution.Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      const completed = new Set<Session.ID>()
      const complete = Effect.fn("AcfDelegationTest.complete")(function* (sessionID: Session.ID) {
        if (completed.has(sessionID) || running.has(sessionID)) return
        const session = yield* store.get(sessionID)
        if (session?.title?.includes("fail")) {
          yield* new SessionRunnerModel.ModelNotSelectedError({ sessionID })
          return
        }
        completed.add(sessionID)
        const assistantMessageID = SessionMessage.ID.create()
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID,
          assistantMessageID,
          agent: session?.agent ?? Agent.ID.make("plain"),
          model: session?.model ?? ref("test/child"),
          started: 0,
        })
        yield* bus.publish(SessionEvent.Text.Started, { sessionID, assistantMessageID, ordinal: 0 })
        yield* bus.publish(SessionEvent.Text.Ended, { sessionID, assistantMessageID, ordinal: 0, text: childText })
        yield* bus.publish(SessionEvent.Step.Ended, {
          sessionID,
          assistantMessageID,
          finish: "stop",
          cost: Money.USD.zero,
          tokens,
        })
      })
      return SessionExecution.Service.of({
        active: Effect.sync(() => new Set([...running].map((id) => Session.ID.make(id)))),
        isActive: (sessionID) => Effect.succeed(running.has(sessionID)),
        resume: (sessionID) => Effect.sync(() => completed.delete(sessionID)).pipe(Effect.andThen(complete(sessionID))),
        wake: () => Effect.void,
        interrupt: () => Effect.succeed(false),
        awaitIdle: (sessionID) => complete(sessionID).pipe(Effect.exit, Effect.asVoid),
      })
    }),
  ),
  deps: [Bus.node, SessionStore.node],
})

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      Job.node,
      KV.node,
      Session.node,
      SessionExecution.node,
      LocationServiceMap.node,
    ]),
    [SessionExecution.node.replace(executionNode), Global.node.replace(tempGlobalLayer), offlineModels],
  ),
)

const profiles = [
  { alias: "one", model: "test/child" },
  { alias: "two", model: "test/override#fast" },
  { alias: "far", model: "other/remote" },
]

const configuration = {
  experimental: { subagent_depth: 3 },
  agents: {
    profiled: { mode: "subagent", description: "Has profiles", model_profiles: profiles },
    plain: { mode: "subagent", model: "test/child" },
    budgeted: { mode: "subagent", task_budget: 2 },
    zero: { mode: "subagent", task_budget: 0 },
    picky: {
      mode: "subagent",
      task_budget: 2,
      permissions: [{ action: "subagent", resource: "plain", effect: "deny" }],
    },
    hidden: { mode: "subagent", hidden: true },
  },
}

/** A location with the configuration above, the models it names, and a root session owned by agent `build`. */
const project = Effect.fn("AcfDelegationTest.project")(function* (dir: string, config: unknown = configuration) {
  yield* Effect.promise(() => Bun.write(path.join(dir, "opencode.json"), JSON.stringify(config)))
  const location = Location.Ref.make({ directory: AbsolutePath.make(dir) })
  const sessions = yield* Session.Service
  const root = yield* sessions.create({ location, model: ref("test/parent") })
  const locations = yield* LocationServiceMap.Service
  const scoped = locations.get(root.location)
  yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(scoped))
  yield* Provider.Service.use((providers) =>
    providers.transform((editor) => {
      for (const id of ["child", "parent"]) editor.models.update(Provider.ID.make("test"), Model.ID.make(id), () => {})
      editor.models.update(Provider.ID.make("test"), Model.ID.make("override"), (model) => {
        model.variants = [{ id: Model.VariantID.make("fast") }]
      })
      editor.models.update(Provider.ID.make("other"), Model.ID.make("remote"), () => {})
    }),
  ).pipe(Effect.provide(scoped))
  const registry = yield* Tool.Service.pipe(Effect.provide(scoped))
  const kv = yield* KV.Service
  return { root, scoped, registry, records: storage(kv, DelegationProfile.pluginID) }
})

type Caller = { readonly sessionID: Session.ID; readonly agent: string; readonly messageID: SessionMessage.ID }
const call = (registry: Tool.Interface, caller: Caller, input: Record<string, unknown>, id = "call") =>
  executeTool(registry, {
    sessionID: caller.sessionID,
    agent: Agent.ID.make(caller.agent),
    messageID: caller.messageID,
    call: {
      type: "tool-call",
      id,
      name: SubagentTool.name,
      input: typeof input.raw === "string" ? input.raw : { description: "work", prompt: "do it", ...input },
    },
  })
const refused = (message: string) => ({ status: "error" as const, error: { type: "tool.execution", message } })

// Durable caller history: a delivered user prompt or synthetic input, and an assistant step whose tool calls follow.
const deliver = Effect.fn("AcfDelegationTest.deliver")(function* (
  sessionID: Session.ID,
  item: { type: "user"; text: string } | { type: "synthetic"; source: string },
) {
  const bus = yield* Bus.Service
  const inboxID = SessionMessage.ID.create()
  yield* bus.publish(SessionEvent.InboxEnqueued, {
    sessionID,
    inboxID,
    item:
      item.type === "user"
        ? { type: "user", payload: { text: item.text }, delivery: "steer" }
        : { type: "synthetic", payload: { text: "result", metadata: { source: item.source } }, delivery: "steer" },
  })
  yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID })
  return inboxID
})
const step = Effect.fn("AcfDelegationTest.step")(function* (sessionID: Session.ID, agent: string) {
  const bus = yield* Bus.Service
  const assistantMessageID = SessionMessage.ID.create()
  yield* bus.publish(SessionEvent.Step.Started, {
    sessionID,
    assistantMessageID,
    agent: Agent.ID.make(agent),
    model: ref("test/parent"),
    started: 0,
  })
  return assistantMessageID
})

const withDir = <A, E, R>(body: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireRelease(
    Effect.promise(() => tmpdir()),
    (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
  ).pipe(Effect.flatMap((dir) => body(dir.path)))

describe("ACF delegation governance", () => {
  it.live("adapts the subagent tool: schema, description and per-request catalog (T-12, T-15)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const setup = yield* project(dir)
        const definition = (yield* toolDefinitions(setup.registry)).find((tool) => tool.name === SubagentTool.name)
        expect(definition?.description).toBe(DelegationText.description)
        const properties = Object.keys((definition?.inputSchema as { properties: object }).properties)
        expect(properties.toSorted()).toEqual(
          ["agent", "async", "description", "model", "model_profile", "prompt", "sessionID"].toSorted(),
        )
        const tool = (yield* setup.registry.list()).find((item) => item.id === SubagentTool.name)
        expect(tool?.options).toEqual({ codemode: false })

        const hooks = yield* PluginHooks.Service.pipe(Effect.provide(setup.scoped))
        const event = yield* hooks.trigger("session", "context", {
          sessionID: setup.root.id,
          agent: Agent.ID.make("build"),
          model: ref("test/parent"),
          system: [],
          messages: [],
          options: {},
          tools: { [SubagentTool.name]: { description: definition?.description ?? "", input: {} } },
        })
        const text = event.tools[SubagentTool.name]?.description ?? ""
        expect(text.startsWith(DelegationText.description)).toBe(true)
        expect(text.split("Available agent types").length).toBe(2)
        expect(text).not.toContain("Available subagents:")
        expect(text).toContain(
          "- profiled: Has profiles\n  model_profile aliases: one (default) → child, two → override, far → remote",
        )
        expect(text).toContain(`- plain: ${DelegationText.fallbackDescription}\n  model: child`)
        expect(text).toContain(`- budgeted: ${DelegationText.fallbackDescription}\n  model: the caller's model`)
        expect(text).not.toContain("- hidden:")
        // Deterministic: the same agents give the same text.
        const again = yield* hooks.trigger("session", "context", {
          ...event,
          tools: { [SubagentTool.name]: { description: definition?.description ?? "", input: {} } },
        })
        expect(again.tools[SubagentTool.name]?.description).toBe(text)
      }),
    ),
  )

  it.live("each fleet protocol's request keeps the adapted fields and text (T-16)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const setup = yield* project(dir)
        const definition = (yield* toolDefinitions(setup.registry)).find((tool) => tool.name === SubagentTool.name)
        if (!definition) return yield* Effect.die("expected the subagent definition")
        for (const model of [
          AnthropicMessages.route.model({ id: "claude-test" }),
          OpenAIResponses.route.model({ id: "gpt-test" }),
          Gemini.route.model({ id: "gemini-test" }),
        ]) {
          const prepared = yield* compileRequest(LLM.request({ model, prompt: "Delegate.", tools: [definition] }))
          const body = JSON.stringify(prepared.body)
          for (const field of [
            '"model_profile"',
            '"async"',
            '"sessionID"',
            "Optional target-owned model profile alias",
          ])
            expect(body).toContain(field)
          expect(body).not.toContain('"background"')
          expect(body).toContain("When NOT to use the subagent tool")
        }
      }),
    ),
  )

  it.live("refuses the obsolete background key before input repair, in any root form (T-11)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const setup = yield* project(dir)
        const sessions = yield* Session.Service
        const caller = { sessionID: setup.root.id, agent: "build", messageID: SessionMessage.ID.make("msg_t11") }
        for (const background of [true, false])
          expect(yield* call(setup.registry, caller, { agent: "plain", background })).toEqual(
            refused(DelegationText.refusal.background),
          )
        const raw = JSON.stringify({ agent: "plain", description: "work", prompt: "do it", background: true })
        expect(yield* call(setup.registry, caller, { raw })).toEqual(refused(DelegationText.refusal.background))
        expect((yield* sessions.list({ parentID: setup.root.id })).data).toEqual([])

        // `async` maps to upstream background mode; absent or false runs in the foreground.
        const background = yield* call(setup.registry, caller, { agent: "plain", async: true })
        expect(background).toMatchObject({ status: "completed", metadata: { status: "running" } })
        for (const value of [{ async: false }, {}])
          expect(yield* call(setup.registry, caller, { agent: "plain", ...value })).toMatchObject({
            status: "completed",
            metadata: { status: "completed" },
          })
        // Upstream repair still drops other undeclared keys and still parses a stringified root.
        expect(yield* call(setup.registry, caller, { agent: "plain", extra: 1 })).toMatchObject({ status: "completed" })
        const plain = JSON.stringify({ agent: "plain", description: "work", prompt: "do it" })
        expect(yield* call(setup.registry, caller, { raw: plain })).toMatchObject({ status: "completed" })
      }),
    ),
  )

  it.live("selects, records and resumes target-owned profiles (T-9, T-13)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const setup = yield* project(dir)
        const sessions = yield* Session.Service
        const caller = { sessionID: setup.root.id, agent: "build", messageID: SessionMessage.ID.make("msg_t9") }
        const record = (sessionID: string) => DelegationProfile.read(setup.records, sessionID)

        // P1: the first listed profile by default; a named one; an unlisted one and a raw model are refused.
        const first = yield* call(setup.registry, caller, { agent: "profiled" })
        const firstID = outputSessionID(first.metadata)
        expect((yield* sessions.get(firstID)).model).toMatchObject({ providerID: "test", id: "child" })
        expect(yield* record(firstID)).toMatchObject({
          type: "record",
          record: { version: 1, alias: "one", agent: "profiled", parentID: setup.root.id },
        })
        const stored = yield* record(firstID)
        expect(stored.type === "record" ? stored.record.lastExplicitAt : "missing").toBeUndefined()
        const named = yield* call(setup.registry, caller, { agent: "profiled", model_profile: "two" })
        const namedID = outputSessionID(named.metadata)
        expect((yield* sessions.get(namedID)).model).toEqual(ref("test/override#fast"))
        const namedRecord = yield* record(namedID)
        expect(namedRecord.type === "record" ? namedRecord.record.lastExplicitAt : undefined).toBeNumber()
        expect(yield* call(setup.registry, caller, { agent: "profiled", model_profile: "One" })).toEqual(
          refused(DelegationText.refusal.invalidAlias("One", "profiled", ["one", "two", "far"])),
        )
        expect(yield* call(setup.registry, caller, { agent: "profiled", model: "test/child" })).toEqual(
          refused(DelegationText.refusal.rawModel("profiled", ["one", "two", "far"])),
        )
        // P2: unprofiled targets keep upstream's raw model and refuse an alias.
        expect(yield* call(setup.registry, caller, { agent: "plain", model: "test/override#fast" })).toMatchObject({
          status: "completed",
        })
        expect(yield* call(setup.registry, caller, { agent: "plain", model_profile: "one" })).toEqual(
          refused(DelegationText.refusal.unprofiled("plain")),
        )

        // P3: omitted resume keeps the profile; a named same-provider alias switches and records the choice.
        expect(yield* call(setup.registry, caller, { agent: "profiled", sessionID: firstID })).toMatchObject({
          status: "completed",
        })
        expect((yield* sessions.get(firstID)).model).toMatchObject({ id: "child" })
        expect(
          yield* call(setup.registry, caller, { agent: "profiled", sessionID: firstID, model_profile: "two" }),
        ).toMatchObject({ status: "completed" })
        expect((yield* sessions.get(firstID)).model).toEqual(ref("test/override#fast"))
        expect(yield* record(firstID)).toMatchObject({ record: { alias: "two" } })
        // A different provider needs a new subagent.
        expect(
          yield* call(setup.registry, caller, { agent: "profiled", sessionID: firstID, model_profile: "far" }),
        ).toEqual(refused(DelegationText.refusal.providerNamed("profiled", "far")))

        // P6: a running child keeps its model; naming a profile is refused.
        running.add(firstID)
        expect(
          yield* call(setup.registry, caller, { agent: "profiled", sessionID: firstID, model_profile: "one" }),
        ).toEqual(refused(DelegationText.refusal.running(firstID)))
        running.delete(firstID)

        // Drift: a model switched under the record is refused until a profile is named again.
        yield* sessions.switchModel({ sessionID: firstID, model: ref("test/child") })
        expect(yield* call(setup.registry, caller, { agent: "profiled", sessionID: firstID })).toEqual(
          refused(DelegationText.refusal.drift("profiled", "two")),
        )
        expect(
          yield* call(setup.registry, caller, { agent: "profiled", sessionID: firstID, model_profile: "one" }),
        ).toMatchObject({ status: "completed" })
        expect(yield* record(firstID)).toMatchObject({ record: { alias: "one" } })

        // P8: a governed child keeps its target agent.
        expect(yield* call(setup.registry, caller, { agent: "plain", sessionID: firstID })).toEqual(
          refused(DelegationText.refusal.target(firstID, "plain")),
        )

        // P7: a child created outside the tool is adopted when its model matches exactly one profile.
        const outside = yield* sessions.create({
          parentID: setup.root.id,
          agent: Agent.ID.make("profiled"),
          model: ref("test/override#fast"),
          title: "outside",
        })
        expect(yield* call(setup.registry, caller, { agent: "profiled", sessionID: outside.id })).toMatchObject({
          status: "completed",
        })
        expect(yield* record(outside.id)).toMatchObject({ record: { alias: "two" } })
        const stray = yield* sessions.create({
          parentID: setup.root.id,
          agent: Agent.ID.make("profiled"),
          model: ref("test/parent"),
          title: "stray",
        })
        expect(yield* call(setup.registry, caller, { agent: "profiled", sessionID: stray.id })).toEqual(
          refused(DelegationText.refusal.unrecorded("profiled", ["one", "two", "far"])),
        )

        // P7a: an undecodable record is refused.
        yield* setup.records.set(DelegationProfile.key(namedID), { version: 9 })
        expect(yield* call(setup.registry, caller, { agent: "profiled", sessionID: namedID })).toEqual(
          refused(DelegationText.refusal.invalidRecord("profiled")),
        )

        // Ownership stays upstream's: another session's child is refused before any profile is disclosed.
        const foreign = yield* sessions.create({ location: setup.root.location, model: ref("test/parent") })
        const other = { sessionID: foreign.id, agent: "build", messageID: SessionMessage.ID.make("msg_foreign") }
        expect(yield* call(setup.registry, other, { agent: "profiled", sessionID: firstID })).toEqual(
          refused(`Session ${firstID} is not a child of the current session`),
        )
      }),
    ),
  )

  it.live("result delivery and background completion select no model (T-8, P9)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const setup = yield* project(dir)
        const sessions = yield* Session.Service
        const bus = yield* Bus.Service
        const caller = { sessionID: setup.root.id, agent: "build", messageID: SessionMessage.ID.make("msg_t8") }
        const admitted = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
          Stream.filter((event) => event.data.sessionID === setup.root.id && event.data.item.type === "synthetic"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        )
        const result = yield* call(setup.registry, caller, { agent: "profiled", model_profile: "two", async: true })
        const childID = outputSessionID(result.metadata)
        yield* Fiber.join(admitted)
        const database = yield* Database.Service
        yield* SessionInbox.promote(database.db, bus, setup.root.id, "steer")
        expect((yield* sessions.context(setup.root.id)).filter((message) => message.type === "synthetic")).toHaveLength(
          1,
        )
        expect((yield* sessions.get(childID)).model).toEqual(ref("test/override#fast"))
        expect((yield* sessions.get(setup.root.id)).model).toMatchObject({ providerID: "test", id: "parent" })
        expect(yield* DelegationProfile.read(setup.records, childID)).toMatchObject({ record: { alias: "two" } })
      }),
    ),
  )

  it.live("caps fresh delegations per caller turn for subagent callers (T-10)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const setup = yield* project(dir)
        const sessions = yield* Session.Service
        const children = (sessionID: Session.ID) =>
          sessions.list({ parentID: sessionID }).pipe(Effect.map((list) => list.data.length))
        const nested = yield* sessions.create({
          parentID: setup.root.id,
          agent: Agent.ID.make("budgeted"),
          model: ref("test/parent"),
          title: "budgeted caller",
        })
        yield* deliver(nested.id, { type: "user", text: "first turn" })
        const turn = { sessionID: nested.id, agent: "budgeted", messageID: yield* step(nested.id, "budgeted") }

        const first = yield* call(setup.registry, turn, { agent: "plain" })
        expect(first).toMatchObject({ status: "completed" })
        // A resume is never counted.
        expect(
          yield* call(setup.registry, turn, { agent: "plain", sessionID: outputSessionID(first.metadata) }),
        ).toMatchObject({ status: "completed" })
        // A profile refusal takes no slot; a failed child run still consumed its slot.
        expect(yield* call(setup.registry, turn, { agent: "profiled", model_profile: "nope" })).toMatchObject({
          status: "error",
        })
        expect(yield* call(setup.registry, turn, { agent: "plain", description: "fail" })).toMatchObject({
          status: "error",
          error: { message: expect.stringContaining("Subagent failed") },
        })
        expect(yield* call(setup.registry, turn, { agent: "plain" })).toEqual(
          refused(DelegationText.refusal.budgetExhausted(2, 2)),
        )
        expect(yield* children(nested.id)).toBe(2)

        // A later assistant step in the same turn stays capped; another synthetic input does not reset it.
        yield* deliver(nested.id, { type: "synthetic", source: "other" })
        const later = { ...turn, messageID: yield* step(nested.id, "budgeted") }
        expect(yield* call(setup.registry, later, { agent: "plain" })).toEqual(
          refused(DelegationText.refusal.budgetExhausted(2, 2)),
        )
        // A subagent result delivery begins a new turn, as does a user prompt.
        yield* deliver(nested.id, { type: "synthetic", source: "subagent" })
        const delivered = { ...turn, messageID: yield* step(nested.id, "budgeted") }
        expect(yield* call(setup.registry, delivered, { agent: "plain" })).toMatchObject({ status: "completed" })
        yield* deliver(nested.id, { type: "user", text: "next turn" })
        const next = { ...turn, messageID: yield* step(nested.id, "budgeted") }

        // Two concurrent fresh calls with one slot left produce exactly one child.
        expect(yield* call(setup.registry, next, { agent: "plain" })).toMatchObject({ status: "completed" })
        const before = yield* children(nested.id)
        const racing = yield* Effect.all(
          [call(setup.registry, next, { agent: "plain" }, "a"), call(setup.registry, next, { agent: "plain" }, "b")],
          { concurrency: "unbounded" },
        )
        expect(racing.filter((item) => item.status === "completed")).toHaveLength(1)
        expect(yield* children(nested.id)).toBe(before + 1)

        // A call not linked to a turn in the caller session fails closed.
        const unlinked = { ...turn, messageID: SessionMessage.ID.make("msg_unlinked") }
        expect(yield* call(setup.registry, unlinked, { agent: "plain" })).toEqual(refused(DelegationText.refusal.turn))
      }),
    ),
  )

  it.live("releases the slot when upstream refuses before creating a child (T-10, D-12)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const setup = yield* project(dir)
        const sessions = yield* Session.Service
        const picky = yield* sessions.create({
          parentID: setup.root.id,
          agent: Agent.ID.make("picky"),
          model: ref("test/parent"),
          title: "picky caller",
        })
        yield* deliver(picky.id, { type: "user", text: "go" })
        const turn = { sessionID: picky.id, agent: "picky", messageID: yield* step(picky.id, "picky") }
        for (const _ of [1, 2, 3])
          expect(yield* call(setup.registry, turn, { agent: "plain" })).toMatchObject({
            status: "error",
            error: { type: "permission.rejected" },
          })
        expect((yield* sessions.list({ parentID: picky.id })).data).toEqual([])
        // Three denials consumed nothing: the full allowance of two remains.
        expect(yield* call(setup.registry, turn, { agent: "budgeted" })).toMatchObject({ status: "completed" })
        expect(yield* call(setup.registry, turn, { agent: "budgeted" })).toMatchObject({ status: "completed" })
        expect(yield* call(setup.registry, turn, { agent: "budgeted" })).toEqual(
          refused(DelegationText.refusal.budgetExhausted(2, 2)),
        )

        const zero = yield* sessions.create({
          parentID: setup.root.id,
          agent: Agent.ID.make("zero"),
          model: ref("test/parent"),
          title: "zero caller",
        })
        yield* deliver(zero.id, { type: "user", text: "go" })
        const blocked = { sessionID: zero.id, agent: "zero", messageID: yield* step(zero.id, "zero") }
        expect(yield* call(setup.registry, blocked, { agent: "plain" })).toEqual(
          refused(DelegationText.refusal.budgetZero("zero")),
        )
        expect((yield* sessions.list({ parentID: zero.id })).data).toEqual([])
      }),
    ),
  )

  it.live("keeps upstream depth limits, unprofiled targets and agent switching (T-1, T-2, T-17)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const setup = yield* project(dir)
        const sessions = yield* Session.Service
        const caller = { sessionID: setup.root.id, agent: "build", messageID: SessionMessage.ID.make("msg_t1") }
        const plain = yield* call(setup.registry, caller, { agent: "plain" })
        const plainID = outputSessionID(plain.metadata)
        // Upstream switches an unprofiled child to another unprofiled agent.
        expect(yield* call(setup.registry, caller, { agent: "budgeted", sessionID: plainID })).toMatchObject({
          status: "completed",
        })
        expect((yield* sessions.get(plainID)).agent).toBe(Agent.ID.make("budgeted"))
        // Upstream refusals pass through unchanged.
        expect(yield* call(setup.registry, caller, { agent: "nobody" })).toEqual(refused("Unknown agent: nobody"))
        expect(yield* call(setup.registry, caller, { agent: "build" })).toEqual(
          refused("Agent build cannot run as a subagent"),
        )

        // Depth 3: root (0) → 1 → 2 may delegate; depth 3 may not.
        const depth1 = yield* sessions.create({ parentID: setup.root.id, agent: Agent.ID.make("plain"), title: "d1" })
        const depth2 = yield* sessions.create({ parentID: depth1.id, agent: Agent.ID.make("plain"), title: "d2" })
        const depth3 = yield* sessions.create({ parentID: depth2.id, agent: Agent.ID.make("plain"), title: "d3" })
        const at = (session: Session.Info) => ({
          sessionID: session.id,
          agent: "plain",
          messageID: SessionMessage.ID.make("msg_d"),
        })
        expect(yield* call(setup.registry, at(depth2), { agent: "plain" })).toMatchObject({ status: "completed" })
        expect(yield* call(setup.registry, at(depth3), { agent: "plain" })).toEqual(
          refused(
            'Subagent depth limit reached (3). Increase "experimental.subagent_depth" to allow nested subagents.',
          ),
        )
      }),
    ),
  )
})
