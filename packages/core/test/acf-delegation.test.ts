// ACF delegation governance (CP-ocp-055) through the real host: Core's registered plugin set, the real hook pipeline
// (InputGuard → input repair → upstream normalizer → decode) and upstream's own subagent execution. Only the child's
// model run is faked, as in tool-subagent.test.ts.
import { describe, expect, spyOn } from "bun:test"
import path from "path"
import { Effect, Exit, Fiber, Layer, Schema, Stream } from "effect"
import { ai } from "@opencode/ai/effect"
import { AnthropicMessages, Gemini, OpenAIResponses } from "@opencode/ai/protocols"
import { compileRequest } from "@opencode/ai/testing"
import { Money } from "@opencode/schema/money"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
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
import { SubagentJob } from "@opencode/core/session/subagent-job"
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
        // `running` models the profile check's view (Session.active). As in the real coordinator, a resume that has
        // returned leaves no active execution behind, so CP-ocp-065's sealed run does not wait on it again.
        isActive: () => Effect.succeed(false),
        isStopping: () => Effect.succeed(false),
        closing: () => Effect.succeed(Effect.void),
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
      SubagentJob.node,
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
    asker: {
      mode: "subagent",
      task_budget: 1,
      permissions: [{ action: "subagent", resource: "plain", effect: "ask" }],
    },
  },
  commands: {
    review: { description: "Review", template: "Review $ARGUMENTS", agent: "profiled" },
    elsewhere: {
      description: "Review elsewhere",
      template: "Review $ARGUMENTS",
      agent: "profiled",
      model: "test/parent",
    },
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
const call = (
  registry: Tool.Interface,
  caller: Caller,
  input: Record<string, unknown>,
  id = "call",
  progress?: (update: Tool.Metadata) => Effect.Effect<void>,
) =>
  executeTool(registry, {
    sessionID: caller.sessionID,
    agent: Agent.ID.make(caller.agent),
    messageID: caller.messageID,
    ...(progress === undefined ? {} : { progress }),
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
  for (const enabled of [false, true])
    for (const branch of ["joined-sync", "joined-async", "released"] as const)
      it.live(`launch metadata is ${enabled ? "ON" : "absent OFF"} on the native ${branch} result branch`, () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const setup = yield* project(dir, {
              ...configuration,
              experimental: {
                ...configuration.experimental,
                acf_role_profiles: enabled,
                subagent_attached_return: true,
              },
            })
            const coordinator = yield* SubagentJob.Service
            const jobs = yield* Job.Service
            // Isolate the result branch only. Session creation, governance, selected full ref, progress and producer are real;
            // the original Job/coordinator still runs. Native join/release lifecycle is covered by its own suites.
            if (branch === "released") {
              const block = jobs.block
              const changed = spyOn(jobs, "block").mockImplementation((input) =>
                block(input).pipe(
                  Effect.map((result) =>
                    result === undefined ? undefined : { type: "backgrounded" as const, info: result.info },
                  ),
                ),
              )
              yield* Effect.addFinalizer(() => Effect.sync(() => changed.mockRestore()))
            } else {
              const launch = coordinator.launch
              const changed = spyOn(coordinator, "launch").mockImplementation((input) =>
                launch(input).pipe(
                  Effect.map((accepted) => ({
                    ...accepted,
                    type: "joined" as const,
                    background: branch === "joined-async",
                  })),
                ),
              )
              yield* Effect.addFinalizer(() => Effect.sync(() => changed.mockRestore()))
            }
            const caller = {
              sessionID: setup.root.id,
              agent: "build",
              messageID: SessionMessage.ID.make("msg_metadata_branch"),
            }
            const result = yield* call(setup.registry, caller, { agent: "profiled", model_profile: "two" }, branch)
            expect(result).toMatchObject({ status: "completed", metadata: { status: "running", receipt: branch } })
            if (enabled) expect(result.metadata).toMatchObject({ agent: "profiled", model: ref("test/override#fast") })
            else {
              expect(Object.hasOwn(result.metadata ?? {}, "agent")).toBe(false)
              expect(Object.hasOwn(result.metadata ?? {}, "model")).toBe(false)
            }
          }),
        ),
      )
  it.live(
    "supersession keeps native full-reference custody and emits launch selection in progress and final metadata",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const setup = yield* project(dir, {
            ...configuration,
            experimental: { ...configuration.experimental, acf_role_profiles: true },
            agents: { ...configuration.agents, legacy: { superseded_by: "profiled#two" } },
          })
          const sessions = yield* Session.Service
          const caller = {
            sessionID: setup.root.id,
            agent: "build",
            messageID: SessionMessage.ID.make("msg_supersession"),
          }
          const progress: Tool.Metadata[] = []
          const fresh = yield* call(setup.registry, caller, { agent: "legacy" }, "fresh-alias", (update) =>
            Effect.sync(() => {
              progress.push(update)
            }),
          )
          const freshID = outputSessionID(fresh.metadata)
          expect(yield* sessions.get(freshID)).toMatchObject({ agent: "profiled", model: ref("test/override#fast") })
          expect(fresh.metadata).toMatchObject({
            agent: "profiled",
            model: ref("test/override#fast"),
            status: "completed",
          })
          expect(progress).toContainEqual(
            expect.objectContaining({ agent: "profiled", model: ref("test/override#fast") }),
          )
          expect(yield* DelegationProfile.read(setup.records, freshID)).toMatchObject({
            record: { agent: "profiled", alias: "two" },
          })
          const created = yield* DelegationProfile.read(setup.records, freshID)
          expect(created.type === "record" ? created.record.lastExplicitAt : "missing").toBeUndefined()

          const child = yield* sessions.create({
            parentID: setup.root.id,
            agent: Agent.ID.make("legacy"),
            model: ref("test/override#fast"),
          })
          // Native constructors store the provided input even in a fully loaded alias scope.
          expect(child.agent).toBe(Agent.ID.make("legacy"))
          const original = {
            version: 1 as const,
            alias: "two",
            model: ref("test/override#fast"),
            agent: "legacy",
            parentID: setup.root.id,
            selectedAt: 20,
            lastExplicitAt: 10,
          }
          yield* DelegationProfile.write(setup.records, child.id, original)
          const resumed = yield* call(setup.registry, caller, { agent: "profiled", sessionID: child.id }, "old-record")
          expect(resumed.metadata).toMatchObject({ agent: "profiled", model: ref("test/override#fast") })
          expect(yield* sessions.get(child.id)).toMatchObject({ agent: "profiled", model: ref("test/override#fast") })
          expect(yield* DelegationProfile.read(setup.records, child.id)).toMatchObject({
            record: { version: 1, alias: "two", agent: "profiled", lastExplicitAt: 10 },
          })

          // If primary preparation already changed the session ID, the old record still owns custody. Do not drop it
          // and let P7 silently adopt `one`, even though the model happens to be in that list entry.
          yield* sessions.switchModel({ sessionID: child.id, model: ref("test/child") })
          yield* DelegationProfile.write(setup.records, child.id, {
            ...original,
            alias: "gone",
            model: ref("test/child"),
          })
          expect(
            yield* call(setup.registry, caller, { agent: "legacy", sessionID: child.id }, "retained-record"),
          ).toEqual(refused(DelegationText.refusal.removed("profiled", "gone", ["one", "two"])))
          expect(yield* DelegationProfile.read(setup.records, child.id)).toMatchObject({
            record: { agent: "legacy", alias: "gone", lastExplicitAt: 10 },
          })
          expect(yield* call(setup.registry, caller, { agent: "legacy", model: "test/child" }, "raw-alias")).toEqual(
            refused(DelegationText.refusal.rawModel("profiled", ["one", "two", "far"])),
          )
          const scalar = yield* sessions.create({
            parentID: setup.root.id,
            agent: Agent.ID.make("legacy"),
            model: ref("test/override"),
          })
          expect(
            yield* call(setup.registry, caller, { agent: "legacy", sessionID: scalar.id }, "wrong-effort"),
          ).toEqual(refused(DelegationText.refusal.unrecorded("profiled", ["one", "two", "far"])))
          const background = yield* call(setup.registry, caller, { agent: "legacy", async: true }, "background-alias")
          expect(background.metadata).toMatchObject({
            agent: "profiled",
            model: ref("test/override#fast"),
            status: "running",
          })
        }),
      ),
  )
  it.live("the caller catalog uses each actual context/compaction/generate event model, not the agent default", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const setup = yield* project(dir)
        const agents = yield* Agent.Service.pipe(Effect.provide(setup.scoped))
        yield* agents.transform((editor) => {
          Agent.profiles(editor, { enabled: true })
          editor.update(Agent.defaultID, (agent) => {
            agent.model = ref("test/parent")
            agent.modelPermissions = { "test/override": [{ action: "subagent", resource: "profiled", effect: "deny" }] }
          })
        })
        const hooks = yield* PluginHooks.Service.pipe(Effect.provide(setup.scoped))
        for (const kind of ["context", "compaction", "generate"] as const) {
          for (const [model, visible] of [
            ["test/parent", true],
            ["test/override", false],
          ] as const) {
            const event = yield* hooks.trigger("session", kind, {
              sessionID: setup.root.id,
              agent: Agent.defaultID,
              model: ref(model),
              system: [],
              messages: [],
              options: {},
              tools: { [SubagentTool.name]: { description: "native", input: {} } },
            })
            expect(event.tools[SubagentTool.name]?.description.includes("- profiled:")).toBe(visible)
          }
        }
      }),
    ),
  )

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
        // The lowered definition carries the approved field descriptions (their wording: acf-delegation-text.test.ts).
        const described = (definition?.inputSchema as { properties: Record<string, { description?: string }> })
          .properties
        for (const field of ["agent", "model", "sessionID", "async", "model_profile"] as const)
          expect(described[field]?.description).toBe(DelegationText.field[field])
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
          const prepared = yield* compileRequest(ai.request({ model, prompt: "Delegate.", tools: [definition] }))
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
        // An omitted resume keeps the exact time of the last caller-named selection (Track D's evidence).
        const switched = yield* record(firstID)
        const explicitAt = switched.type === "record" ? switched.record.lastExplicitAt : undefined
        expect(explicitAt).toBeNumber()
        yield* Effect.sleep("5 millis")
        expect(yield* call(setup.registry, caller, { agent: "profiled", sessionID: firstID })).toMatchObject({
          status: "completed",
        })
        const kept = yield* record(firstID)
        expect(kept.type === "record" ? kept.record.lastExplicitAt : undefined).toBe(explicitAt)
        expect(kept.type === "record" ? kept.record.selectedAt : 0).toBeGreaterThan(explicitAt ?? Infinity)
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

  it.live("reports a new child once, after creating it and recording its profile, before prompting it (T-13)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const setup = yield* project(dir)
        const sessions = yield* Session.Service
        const caller = { sessionID: setup.root.id, agent: "build", messageID: SessionMessage.ID.make("msg_t13") }
        const seen: Array<{ exists: boolean; record: string; prompts: number }> = []
        // Read at the moment upstream reports the child: does it exist, is its profile recorded, has a prompt been
        // admitted to it (queued in its inbox or already in its history)?
        const probe = (update: Tool.Metadata) =>
          Effect.gen(function* () {
            if (typeof update.sessionID !== "string") return
            const id = Session.ID.make(update.sessionID)
            const exists = yield* sessions.get(id).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            )
            const stored = yield* DelegationProfile.read(setup.records, id)
            const queued = (yield* sessions.inbox(id).pipe(Effect.orElseSucceed(() => []))).length
            const admitted = (yield* sessions.context(id)).filter((message) => message.type === "user").length
            seen.push({
              exists,
              record: stored.type === "record" ? stored.record.alias : stored.type,
              prompts: queued + admitted,
            })
          }).pipe(Effect.orDie)
        const result = yield* call(setup.registry, caller, { agent: "profiled", model_profile: "two" }, "probe", probe)
        expect(result).toMatchObject({ status: "completed" })
        expect(seen).toEqual([{ exists: true, record: "two", prompts: 0 }])
        const childID = outputSessionID(result.metadata)
        const after =
          (yield* sessions.inbox(childID).pipe(Effect.orElseSucceed(() => []))).length +
          (yield* sessions.context(childID)).filter((message) => message.type === "user").length
        expect(after).toBe(1)
      }),
    ),
  )

  it.live("keeps a recorded child bound to its provider and its profile history (audit 2)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const setup = yield* project(dir)
        const sessions = yield* Session.Service
        const caller = { sessionID: setup.root.id, agent: "build", messageID: SessionMessage.ID.make("msg_a2") }
        // A human moved a child recorded on provider `test` to provider `other`: naming an alias on `other` cannot
        // rebind it, while naming one on its recorded provider repairs it.
        const child = outputSessionID((yield* call(setup.registry, caller, { agent: "profiled" })).metadata)
        yield* sessions.switchModel({ sessionID: child, model: ref("other/remote") })
        expect(
          yield* call(setup.registry, caller, { agent: "profiled", sessionID: child, model_profile: "far" }),
        ).toEqual(refused(DelegationText.refusal.providerNamed("profiled", "far")))
        expect(yield* DelegationProfile.read(setup.records, child)).toMatchObject({ record: { alias: "one" } })
        expect(
          yield* call(setup.registry, caller, { agent: "profiled", sessionID: child, model_profile: "one" }),
        ).toMatchObject({ status: "completed" })
        expect((yield* sessions.get(child)).model).toMatchObject({ providerID: "test", id: "child" })

        // A recorded child whose target no longer lists profiles stays governed: no call reaches upstream, a raw
        // model included. Simulated by recording a profile for a child of the unprofiled `plain` target.
        const plain = outputSessionID((yield* call(setup.registry, caller, { agent: "plain" })).metadata)
        yield* DelegationProfile.write(setup.records, plain, {
          version: 1,
          alias: "one",
          model: ref("test/child"),
          agent: "plain",
          parentID: setup.root.id,
          selectedAt: 1,
        })
        const gone = refused(DelegationText.refusal.removedNoProvider("plain", "one"))
        expect(yield* call(setup.registry, caller, { agent: "plain", sessionID: plain })).toEqual(gone)
        expect(
          yield* call(setup.registry, caller, { agent: "plain", sessionID: plain, model: "test/override#fast" }),
        ).toEqual(gone)
        expect(yield* call(setup.registry, caller, { agent: "plain", sessionID: plain, model_profile: "one" })).toEqual(
          gone,
        )
        expect((yield* sessions.get(plain)).model).toMatchObject({ id: "child" })
        // While it runs, it still takes an omitted-profile prompt on its recorded model (P6, v1 task.ts:494-501);
        // naming a profile or a raw model is refused (confirmation C1).
        running.add(plain)
        expect(yield* call(setup.registry, caller, { agent: "plain", sessionID: plain })).toMatchObject({
          status: "completed",
        })
        expect(
          yield* call(setup.registry, caller, { agent: "plain", sessionID: plain, model: "test/override#fast" }),
        ).toEqual(refused(DelegationText.refusal.rawModel("plain", [])))
        expect(yield* call(setup.registry, caller, { agent: "plain", sessionID: plain, model_profile: "one" })).toEqual(
          refused(DelegationText.refusal.running(plain)),
        )
        yield* sessions.switchModel({ sessionID: plain, model: ref("test/parent") })
        expect(yield* call(setup.registry, caller, { agent: "plain", sessionID: plain })).toEqual(
          refused(DelegationText.refusal.drift("plain", "one")),
        )
        running.delete(plain)
        yield* sessions.switchModel({ sessionID: plain, model: ref("test/child") })
        expect(yield* call(setup.registry, caller, { agent: "plain", sessionID: plain })).toEqual(gone)
        expect(yield* DelegationProfile.read(setup.records, plain)).toMatchObject({ record: { alias: "one" } })
        yield* setup.records.set(DelegationProfile.key(plain), { version: 9 })
        expect(yield* call(setup.registry, caller, { agent: "plain", sessionID: plain })).toEqual(
          refused(DelegationText.refusal.invalidRecord("plain")),
        )
        // Control: an unrecorded child of the same target keeps upstream's raw model.
        const free = outputSessionID((yield* call(setup.registry, caller, { agent: "plain" })).metadata)
        expect(
          yield* call(setup.registry, caller, { agent: "plain", sessionID: free, model: "test/override#fast" }),
        ).toMatchObject({ status: "completed" })
      }),
    ),
  )

  it.live("preflights the selected profile even when the child needs no switch (audit 3)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const setup = yield* project(dir)
        const caller = { sessionID: setup.root.id, agent: "build", messageID: SessionMessage.ID.make("msg_a3") }
        const fast = outputSessionID(
          (yield* call(setup.registry, caller, { agent: "profiled", model_profile: "two" })).metadata,
        )
        const plainVariant = outputSessionID((yield* call(setup.registry, caller, { agent: "profiled" })).metadata)
        // The catalog drops the `fast` variant; the profile and the child's model are unchanged.
        yield* Provider.Service.use((providers) =>
          providers.transform((editor) =>
            editor.models.update(Provider.ID.make("test"), Model.ID.make("override"), (model) => {
              model.variants = []
            }),
          ),
        ).pipe(Effect.provide(setup.scoped))
        const unavailable = refused(DelegationText.refusal.unavailable("profiled", "two"))
        expect(yield* call(setup.registry, caller, { agent: "profiled", sessionID: fast })).toEqual(unavailable)
        running.add(fast)
        expect(yield* call(setup.registry, caller, { agent: "profiled", sessionID: fast })).toEqual(unavailable)
        running.delete(fast)
        expect(yield* call(setup.registry, caller, { agent: "profiled", model_profile: "two" })).toEqual(unavailable)
        // Control: a profile without a variant reads back as "default" and stays available.
        expect(yield* call(setup.registry, caller, { agent: "profiled", sessionID: plainVariant })).toMatchObject({
          status: "completed",
        })
      }),
    ),
  )

  it.live("releases a pending slot when the call is interrupted or declined while upstream asks (audit 1)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const setup = yield* project(dir)
        const sessions = yield* Session.Service
        const permission = yield* Permission.Service.pipe(Effect.provide(setup.scoped))
        const asker = yield* sessions.create({
          parentID: setup.root.id,
          agent: Agent.ID.make("asker"),
          model: ref("test/parent"),
          title: "asker caller",
        })
        const asked = Effect.fn("AcfDelegationTest.asked")(function* () {
          for (const _ of Array.from({ length: 400 })) {
            const pending = yield* permission.forSession(asker.id)
            if (pending[0]) return pending[0]
            yield* Effect.sleep("5 millis")
          }
          return yield* Effect.die("expected a permission request")
        })
        const children = () => sessions.list({ parentID: asker.id }).pipe(Effect.map((list) => list.data.length))

        yield* deliver(asker.id, { type: "user", text: "first" })
        const first = { sessionID: asker.id, agent: "asker", messageID: yield* step(asker.id, "asker") }
        const waiting = yield* call(setup.registry, first, { agent: "plain" }, "ask").pipe(
          Effect.forkScoped({ startImmediately: true }),
        )
        yield* asked()
        // While upstream asks, the pending slot counts against the allowance of one (D-12 residual 1).
        expect(yield* call(setup.registry, first, { agent: "budgeted" }, "during")).toEqual(
          refused(DelegationText.refusal.budgetExhausted(1, 1)),
        )
        yield* Fiber.interrupt(waiting)
        // Interrupted before any child existed: the allowance is whole again.
        expect(yield* call(setup.registry, first, { agent: "budgeted" }, "after")).toMatchObject({
          status: "completed",
        })
        expect(yield* call(setup.registry, first, { agent: "budgeted" }, "over")).toEqual(
          refused(DelegationText.refusal.budgetExhausted(1, 1)),
        )
        expect(yield* children()).toBe(1)

        yield* deliver(asker.id, { type: "user", text: "second" })
        const second = { sessionID: asker.id, agent: "asker", messageID: yield* step(asker.id, "asker") }
        const declined = yield* call(setup.registry, second, { agent: "plain" }, "decline").pipe(
          Effect.forkScoped({ startImmediately: true }),
        )
        const request = yield* asked()
        yield* permission.reply({ requestID: request.id, reply: "reject" })
        // Upstream's decline ends the call (in this direct-execution fixture it surfaces as the permission error
        // itself; the session runner maps it for the model). Either way no child was created.
        const exit = yield* Fiber.await(declined)
        expect(Exit.isFailure(exit)).toBe(true)
        expect(JSON.stringify(exit)).toContain("Permission.DeclinedError")
        expect(yield* call(setup.registry, second, { agent: "budgeted" }, "next")).toMatchObject({
          status: "completed",
        })
        expect(yield* children()).toBe(2)
      }),
    ),
  )

  it.live("derives the allowance turn across message pages and only from the caller's own history (T-10)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const setup = yield* project(dir)
        const sessions = yield* Session.Service
        const nested = yield* sessions.create({
          parentID: setup.root.id,
          agent: Agent.ID.make("budgeted"),
          model: ref("test/parent"),
          title: "long caller",
        })
        yield* deliver(nested.id, { type: "user", text: "start" })
        for (const _ of Array.from({ length: 60 })) yield* deliver(nested.id, { type: "synthetic", source: "other" })
        const turn = { sessionID: nested.id, agent: "budgeted", messageID: yield* step(nested.id, "budgeted") }
        expect(yield* call(setup.registry, turn, { agent: "plain" })).toMatchObject({ status: "completed" })
        // An anchor message from another session is not this caller's turn.
        const foreign = { ...turn, messageID: yield* step(setup.root.id, "build") }
        expect(yield* call(setup.registry, foreign, { agent: "plain" })).toEqual(refused(DelegationText.refusal.turn))
      }),
    ),
  )

  it.live("leaves effective session permission rules with upstream (T-2)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const setup = yield* project(dir)
        const sessions = yield* Session.Service
        const caller = { sessionID: setup.root.id, agent: "build", messageID: SessionMessage.ID.make("msg_t2") }
        // A session rule denying a target the agent allows.
        yield* sessions.setPermissions({
          sessionID: setup.root.id,
          permissions: [{ action: "subagent", resource: "plain", effect: "deny" }],
        })
        expect(yield* call(setup.registry, caller, { agent: "plain" })).toMatchObject({
          status: "error",
          error: { type: "permission.rejected" },
        })
        expect(yield* call(setup.registry, caller, { agent: "profiled" })).toMatchObject({ status: "completed" })
        // A session rule allowing a target the agent denies.
        const picky = yield* sessions.create({
          parentID: setup.root.id,
          agent: Agent.ID.make("picky"),
          model: ref("test/parent"),
          title: "picky caller",
        })
        yield* sessions.setPermissions({
          sessionID: picky.id,
          permissions: [{ action: "subagent", resource: "plain", effect: "allow" }],
        })
        yield* deliver(picky.id, { type: "user", text: "go" })
        const turn = { sessionID: picky.id, agent: "picky", messageID: yield* step(picky.id, "picky") }
        expect(yield* call(setup.registry, turn, { agent: "plain" })).toMatchObject({ status: "completed" })
      }),
    ),
  )

  it.live("adopts a slash-command child of a profiled target on its first tool resume (T-18)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const setup = yield* project(dir)
        const sessions = yield* Session.Service
        const caller = { sessionID: setup.root.id, agent: "build", messageID: SessionMessage.ID.make("msg_t18") }
        const commandChild = Effect.fn("AcfDelegationTest.commandChild")(function* (command: string) {
          const before = new Set((yield* sessions.list({ parentID: setup.root.id })).data.map((item) => item.id))
          yield* sessions.command({ sessionID: setup.root.id, command, text: "changes" })
          const created = (yield* sessions.list({ parentID: setup.root.id })).data.filter(
            (item) => !before.has(item.id),
          )
          expect(created).toHaveLength(1)
          return created[0]!
        })
        // The command runs the target's agent model, which is its first profile: the resume adopts that profile.
        const reviewed = yield* commandChild("review")
        expect(reviewed).toMatchObject({ agent: "profiled", model: { providerID: "test", id: "child" } })
        expect(yield* DelegationProfile.read(setup.records, reviewed.id)).toEqual({ type: "absent" })
        yield* sessions.wait(setup.root.id)
        expect(yield* call(setup.registry, caller, { agent: "profiled", sessionID: reviewed.id })).toMatchObject({
          status: "completed",
        })
        expect(yield* DelegationProfile.read(setup.records, reviewed.id)).toMatchObject({ record: { alias: "one" } })
        // A command that chose a model outside the profiles leaves nothing to adopt.
        const elsewhere = yield* commandChild("elsewhere")
        yield* sessions.wait(setup.root.id)
        expect(yield* call(setup.registry, caller, { agent: "profiled", sessionID: elsewhere.id })).toEqual(
          refused(DelegationText.refusal.unrecorded("profiled", ["one", "two", "far"])),
        )
      }),
    ),
  )

  it.live("exposes the validated record to Track D through current (C-3)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const setup = yield* project(dir)
        const caller = { sessionID: setup.root.id, agent: "build", messageID: SessionMessage.ID.make("msg_c3") }
        const child = outputSessionID((yield* call(setup.registry, caller, { agent: "profiled" })).metadata)
        const session = { id: child, agent: "profiled", parentID: setup.root.id }
        expect(yield* DelegationProfile.current(setup.records, session)).toMatchObject({ alias: "one" })
        expect(yield* DelegationProfile.current(setup.records, { ...session, agent: "plain" })).toBeUndefined()
        expect(yield* DelegationProfile.current(setup.records, { ...session, id: "ses_missing" })).toBeUndefined()
        yield* setup.records.set(DelegationProfile.key(child), { version: 9 })
        expect(yield* DelegationProfile.current(setup.records, session)).toBeUndefined()
      }),
    ),
  )

  it.live("keeps upstream's unset depth default and skips a malformed profile declaration (T-17, T-14)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const setup = yield* project(dir, {
          agents: {
            plain: { mode: "subagent", model: "test/child" },
            broken: { mode: "subagent", model_profiles: [{ alias: "Not An Alias", model: "test/child" }] },
          },
        })
        const sessions = yield* Session.Service
        const caller = { sessionID: setup.root.id, agent: "build", messageID: SessionMessage.ID.make("msg_t17") }
        expect(yield* call(setup.registry, caller, { agent: "plain" })).toMatchObject({ status: "completed" })
        const depth1 = yield* sessions.create({ parentID: setup.root.id, agent: Agent.ID.make("plain"), title: "d1" })
        expect(
          yield* call(
            setup.registry,
            { sessionID: depth1.id, agent: "plain", messageID: SessionMessage.ID.make("msg_d1") },
            { agent: "plain" },
          ),
        ).toEqual(
          refused(
            'Subagent depth limit reached (1). Increase "experimental.subagent_depth" to allow nested subagents.',
          ),
        )
        // The malformed declaration is skipped as upstream skips any malformed agent entry; the rest still loads.
        expect(yield* call(setup.registry, caller, { agent: "broken" })).toEqual(refused("Unknown agent: broken"))
      }),
    ),
  )

  it.live("hands upstream a profile's default variant as no variant (confirmation C2)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const setup = yield* project(dir, {
          agents: {
            dflt: {
              mode: "subagent",
              model_profiles: [
                { alias: "base", model: "test/child#default" },
                { alias: "two", model: "test/override#fast" },
              ],
            },
          },
        })
        const sessions = yield* Session.Service
        const caller = { sessionID: setup.root.id, agent: "build", messageID: SessionMessage.ID.make("msg_c2") }
        // A new child on the `#default` profile: `test/child` has no named variants, so upstream would refuse a suffix.
        const child = outputSessionID((yield* call(setup.registry, caller, { agent: "dflt" })).metadata)
        expect((yield* sessions.get(child)).model).toMatchObject({ providerID: "test", id: "child" })
        // An actual switch back to it from another profile.
        expect(
          yield* call(setup.registry, caller, { agent: "dflt", sessionID: child, model_profile: "two" }),
        ).toMatchObject({ status: "completed" })
        expect(
          yield* call(setup.registry, caller, { agent: "dflt", sessionID: child, model_profile: "base" }),
        ).toMatchObject({ status: "completed" })
        expect((yield* sessions.get(child)).model).toMatchObject({
          providerID: "test",
          id: "child",
          variant: "default",
        })
        expect(yield* DelegationProfile.read(setup.records, child)).toMatchObject({ record: { alias: "base" } })
        // Control: a named variant keeps its suffix.
        expect(DelegationProfile.format(ref("test/override#fast"))).toBe("test/override#fast")
      }),
    ),
  )
})

describe("ACF delegation: explicit child selection marker (CP-ocp-053 C-9, R-27)", () => {
  it.live("marks a child's admitted resume prompt only when its caller chose the model", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const setup = yield* project(dir)
        const sessions = yield* Session.Service
        const caller = { sessionID: setup.root.id, agent: "build", messageID: SessionMessage.ID.make("msg_r27") }
        // The fake runner never promotes, so each admitted prompt stays in the child's inbox, in admission order.
        const marks = (sessionID: Session.ID) =>
          sessions
            .inbox(sessionID)
            .pipe(
              Effect.map((items) =>
                items.flatMap((item) =>
                  item.type === "user" ? [item.payload.metadata?.task_model_selection ?? false] : [],
                ),
              ),
            )
        // A governed default is no caller's choice.
        const first = yield* call(setup.registry, caller, { agent: "profiled" }, "call-1")
        const childID = outputSessionID(first.metadata)
        // Naming the profile the child already runs: upstream receives no `model`, the marker still records the choice.
        yield* call(setup.registry, caller, { agent: "profiled", sessionID: childID, model_profile: "one" }, "call-2")
        // Omitting the profile selects nothing.
        yield* call(setup.registry, caller, { agent: "profiled", sessionID: childID }, "call-3")
        yield* call(setup.registry, caller, { agent: "profiled", sessionID: childID, model_profile: "two" }, "call-4")
        expect(yield* marks(childID)).toEqual([false, true, false, true])

        // An ungoverned target: the caller's own raw `model` is an explicit choice.
        const plain = yield* call(setup.registry, caller, { agent: "plain" }, "call-5")
        const plainID = outputSessionID(plain.metadata)
        yield* call(setup.registry, caller, { agent: "plain", sessionID: plainID, model: "test/child" }, "call-6")
        yield* call(setup.registry, caller, { agent: "plain", sessionID: plainID }, "call-7")
        expect(yield* marks(plainID)).toEqual([false, true, false])
        // The parent's own prompts are never marked.
        expect((yield* marks(setup.root.id)).every((mark) => mark === false)).toBe(true)
      }),
    ),
  )
  // Carrier guards: the record marks only the prompt of the child its call chose for, and only once.
  it.live("marks no other session's prompt and no second prompt under the same call (R-27 carrier guards)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const setup = yield* project(dir)
        const sessions = yield* Session.Service
        const caller = { sessionID: setup.root.id, agent: "build", messageID: SessionMessage.ID.make("msg_r27g") }
        const marks = (sessionID: Session.ID) =>
          sessions
            .inbox(sessionID)
            .pipe(
              Effect.map((items) =>
                items.flatMap((item) =>
                  item.type === "user" ? [item.payload.metadata?.task_model_selection ?? false] : [],
                ),
              ),
            )
        const childID = outputSessionID((yield* call(setup.registry, caller, { agent: "profiled" }, "g-1")).metadata)
        const other = yield* sessions.create({ parentID: setup.root.id, agent: Agent.ID.make("plain"), title: "other" })
        let injected = false
        // Runs inside the call, after the wrapper recorded the child and before upstream admits its prompt.
        const progress = (update: Tool.Metadata) =>
          Effect.gen(function* () {
            if (injected || update.sessionID !== childID) return
            injected = true
            yield* sessions.prompt({ sessionID: other.id, text: "another session", resume: false }).pipe(Effect.orDie)
            yield* sessions
              .prompt({ sessionID: childID, text: "first under the record", resume: false })
              .pipe(Effect.orDie)
          })
        yield* call(
          setup.registry,
          caller,
          { agent: "profiled", sessionID: childID, model_profile: "one" },
          "g-2",
          progress,
        )
        expect(injected).toBe(true)
        expect(yield* marks(other.id)).toEqual([false])
        // The first prompt for the child under the record is marked; upstream's own prompt after it is not.
        expect(yield* marks(childID)).toEqual([false, true, false])
      }),
    ),
  )

  // R-27 two-Location cases: plugin instances are per Location, so the child's prompt hook may run in a different
  // instance from the caller's wrapper. The record travels with the call's fiber, not with an instance.
  for (const moved of ["child", "parent"] as const)
    it.live(`marks the resume prompt when only the ${moved} was moved to another Location`, () =>
      withDir((first) =>
        withDir((second) =>
          Effect.gen(function* () {
            const home = yield* project(first)
            const away = yield* project(second)
            const sessions = yield* Session.Service
            const bus = yield* Bus.Service
            const marks = (sessionID: Session.ID) =>
              sessions
                .inbox(sessionID)
                .pipe(
                  Effect.map((items) =>
                    items.flatMap((item) =>
                      item.type === "user" ? [item.payload.metadata?.task_model_selection ?? false] : [],
                    ),
                  ),
                )
            const caller = { sessionID: home.root.id, agent: "build", messageID: SessionMessage.ID.make("msg_r27l") }
            const childID = outputSessionID((yield* call(home.registry, caller, { agent: "profiled" }, "l-1")).metadata)
            const target = moved === "child" ? childID : home.root.id
            yield* bus.publish(SessionEvent.Moved, {
              sessionID: target,
              location: away.root.location,
              projectID: away.root.projectID,
            })
            expect((yield* sessions.get(target)).location.directory).toBe(away.root.location.directory)
            expect((yield* sessions.get(moved === "child" ? home.root.id : childID)).location.directory).toBe(
              home.root.location.directory,
            )
            // The caller runs in its own Location's registry.
            const registry = moved === "child" ? home.registry : away.registry
            yield* call(registry, caller, { agent: "profiled", sessionID: childID, model_profile: "one" }, "l-2")
            yield* call(registry, caller, { agent: "profiled", sessionID: childID }, "l-3")

            expect(yield* marks(childID)).toEqual([false, true, false])
          }),
        ),
      ),
    )
})
