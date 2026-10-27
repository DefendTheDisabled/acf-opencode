// CP-ocp-075 T-17: actual builtin callbacks, checked before final barrier cleanup.
// Manual census: product 3ec2b137c2 / base ede71dcb74: pre has 16 plugins / 17 context callbacks; post has none.
// Every upstream rebase must re-census PluginInternal.list, provider groups and tool plugins against this roster.
// Not supervisor attribution, runner storage/reconstruction, tool execution or real-provider acceptance.
import { describe, expect } from "bun:test"
import path from "path"
import { Message, SystemPart } from "@opencode/ai"
import type { Context as PluginContext } from "@opencode/plugin/effect/plugin"
import type { SessionContext } from "@opencode/plugin/effect/session"
import { Document, Info as ConfigInfo } from "@opencode/schema/config"
import { Money } from "@opencode/schema/money"
import { Global } from "@opencode/util/global"
import { FSUtil } from "@opencode/util/fs-util"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { FileMutation } from "@opencode/core/file-mutation"
import { Form } from "@opencode/core/form"
import { Formatter } from "@opencode/core/formatter"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { Provider } from "@opencode/core/provider"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { IdentityPlugin } from "@opencode/core/plugin/identity"
import { OptimizePlugin } from "@opencode/core/plugin/optimize"
import { PlanPlugin } from "@opencode/core/plugin/plan"
import { OpenAIPlugin } from "@opencode/core/plugin/provider/openai"
import { VerbosityPlugin } from "@opencode/core/plugin/verbosity"
import { WarmingPlugin } from "@opencode/core/plugin/warming"
import { AcfDelegation } from "@opencode/core/acf/delegation/plugin"
import { DelegationText } from "@opencode/core/acf/delegation/text"
import { Session } from "@opencode/core/session"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRefusal } from "@opencode/core/session/refusal"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { MAX_STEPS_PROMPT } from "@opencode/core/session/runner/max-steps"
import { Shell } from "@opencode/core/shell"
import { ShellSelect } from "@opencode/core/shell/select"
import { OpenCodeTools } from "@opencode/core/tool/plugin/opencode"
import { PatchTool } from "@opencode/core/tool/plugin/patch"
import { ShellTool } from "@opencode/core/tool/plugin/shell"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { WebSearchTool } from "@opencode/core/tool/plugin/websearch"
import { WebSearch } from "@opencode/core/websearch"
import { DateTime, Effect, FileSystem, Layer, Stream, Types } from "effect"
import { tempGlobalLayer } from "./fixture/global"
import { testEffect } from "./lib/effect"
import { agentHost, host, modelHost } from "./plugin/host"

type Slot = readonly [id: string, ordinal: number, provider: string | null]
const ROSTER = [
  ["opencode.plan", 1, null],
  ["opencode.provider.openai", 1, "openai"],
  ["opencode.tool.patch", 1, null],
  ["opencode.prompt.openai", 1, null],
  ["opencode.prompt.anthropic", 1, null],
  ["opencode.prompt.kimi", 1, null],
  ["opencode.prompt.arcee", 1, null],
  ["opencode.prompt.meta", 1, null],
  ["opencode.prompt.verbosity", 1, null],
  ["opencode.prompt.identity", 1, null],
  ["opencode.tools", 1, null],
  ["opencode.tool.shell", 1, null],
  ["opencode.tool.subagent", 1, null],
  ["acf.delegation", 1, null],
  ["acf.delegation", 2, null],
  ["opencode.tool.websearch", 1, null],
  ["opencode.warming", 1, null],
] as const satisfies ReadonlyArray<Slot>

const plugins = [
  PlanPlugin.Plugin,
  OpenAIPlugin,
  PatchTool.Plugin,
  ...OptimizePlugin.Plugins,
  VerbosityPlugin.Plugin,
  IdentityPlugin.Plugin,
  OpenCodeTools.Plugin,
  ShellTool.Plugin,
  SubagentTool.Plugin,
  AcfDelegation.Plugin,
  WebSearchTool.Plugin,
  WarmingPlugin.Plugin,
] as const
const cases = [
  { provider: "openai", id: "gpt-6.1-sol", prompt: "opencode.prompt.openai", patch: true },
  { provider: "anthropic", id: "claude-opus-5-5", prompt: "opencode.prompt.anthropic", patch: false },
  { provider: "moonshotai", id: "kimi-k2", prompt: "opencode.prompt.kimi", patch: false },
  { provider: "arcee", id: "trinity", prompt: "opencode.prompt.arcee", patch: false },
  { provider: "meta", id: "muse-spark", prompt: "opencode.prompt.meta", patch: false },
] as const
type Case = (typeof cases)[number]
type Policy = "allow" | "refuse"
const configured = (attached: boolean) => [
  new Document({
    type: "document",
    info: new ConfigInfo({ experimental: { subagent_attached_return: attached } }),
  }),
]
const privateGlobal = Layer.effect(
  Global.Service,
  Effect.gen(function* () {
    const global = yield* Global.Service
    return Global.Service.of({ ...global, home: path.dirname(global.data) })
  }),
).pipe(Layer.provide(tempGlobalLayer))
// Initializers acquire these execution services, but context callbacks never execute their operations.
// Unexpected mock operations fail; no native tool execution graph is acquired.
const memory = Environment.makeMemoryDriver()
const it = testEffect(
  Layer.mergeAll(
    privateGlobal,
    Config.testLayer(),
    LayerNode.compile(PluginHooks.node),
    Layer.succeed(Location.Service, host().location),
    Layer.mock(Bus.Service, { subscribe: () => Stream.empty }),
    Layer.mock(Environment.Service, { files: Environment.makeFiles(memory), spawner: memory.spawner }),
    Layer.mock(FileAccess.Service, {}),
    Layer.mock(FileMutation.Service, { withLock: () => unexpected() }),
    Layer.mock(Form.Service, {}),
    Layer.mock(Formatter.Service, {}),
    Layer.mock(FSUtil.Service, { ...FileSystem.makeNoop({}), globMatch: () => unexpected() }),
    Layer.mock(Job.Service, { version: () => 0, liveVersion: () => 0 }),
    Layer.mock(Permission.Service, {}),
    Layer.mock(Session.Service, {
      revert: { stage: () => unexpected(), clear: () => unexpected(), commit: () => unexpected() },
    }),
    Layer.mock(Shell.Service, {}),
  ),
)
const sessionID = Session.ID.make("ses_t17_builtin_context")
const snapshot =
  "[Snapshot] Capture is failing — T-17 capture error. Capture failure prevents /undo from reverting file changes made during this turn."
const registration = { dispose: Effect.void }
const unexpected = (): never => {
  throw new Error("Unexpected non-context fixture operation")
}
const required = <A>(value: A | undefined): A => {
  if (value === undefined) throw new Error("Missing fixture catalog entry")
  return value
}
const texts = (messages: ReadonlyArray<Message>) =>
  messages.map((message) => message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""))
interface Seen {
  readonly slot: Slot
  readonly event: SessionContext
  readonly messages: Message[]
  readonly before: string | undefined
  readonly after: string | undefined
  readonly subagent: string | undefined
}
const fixture = Effect.fnUntraced(function* () {
  const hooks = yield* PluginHooks.Service
  const bus = yield* Bus.Service
  const config = yield* Config.Test
  const global = yield* Global.Service
  yield* config.setEntries(configured(true))
  const base = host()
  const registered: Slot[] = []
  const initialized: string[] = []
  const seen: Seen[] = []
  const methods: string[] = []
  const writes: Array<Parameters<PluginContext["session"]["synthetic"]>[0]> = []
  const ordinals = new Map<string, number>()
  const state = { due: true, disabled: false, parent: true, zero: 0, shell: 0, search: 0, gets: 0 }
  const catalog = cases.map(
    (item) =>
      ({
        ...Model.Info.default(Provider.ID.make(item.provider), Model.ID.make(item.id)),
        package: item.provider === "openai" ? "@opencode/ai/providers/openai/responses" : undefined,
      }) as Model.MutableInfo,
  )
  const lookup = (provider: Provider.ID, id: Model.ID) =>
    catalog.find((model) => model.providerID === provider && model.id === id)
  const agents = ["plan", "build", "worker", "hidden-worker", "blocked-worker"].map(
    (id) =>
      ({
        ...Agent.Info.default(Agent.ID.make(id)),
        description: `T17 ${id}`,
        mode: id === "plan" || id === "build" ? "primary" : "subagent",
        hidden: id === "hidden-worker",
        permissions: [
          ...Agent.Info.default(Agent.ID.make(id)).permissions,
          { action: "subagent", resource: "blocked-worker", effect: "deny" },
        ],
      }) as Types.DeepMutable<Agent.Info>,
  )
  required(agents.find((agent) => agent.id === "worker")).modelProfiles = [
    {
      alias: "safe",
      model: Model.Ref.make({ providerID: Provider.ID.make("openai"), id: Model.ID.make("gpt-6.1-sol") }),
    },
  ]
  const captured = Layer.mergeAll(
    Layer.mock(Agent.Service, {
      get: (id) => Effect.succeed(agents.find((agent) => agent.id === id)),
      resolve: (id) => Effect.succeed(agents.find((agent) => agent.id === id)),
      list: () => Effect.succeed(agents),
      transform: (callback) =>
        Effect.sync(() => {
          callback({
            list: () => agents,
            get: (id) => agents.find((agent) => agent.id === id),
            default: unexpected,
            update: (id, update) => update(required(agents.find((agent) => agent.id === id))),
            remove: unexpected,
          })
          return registration
        }),
    }),
    Layer.mock(Model.Service, {
      get: (provider, id) => Effect.succeed(lookup(provider, id)),
      available: () => Effect.succeed(catalog),
      transform: (callback) =>
        Effect.sync(() => {
          callback({
            list: (provider) => catalog.filter((model) => provider === undefined || model.providerID === provider),
            get: lookup,
            update: (provider, id, update) => update(required(lookup(provider, id))),
            remove: unexpected,
            default: { get: () => undefined, set: unexpected },
            provider: { list: () => [], get: () => undefined },
          })
          return registration
        }),
    }),
    Layer.mock(Provider.Service, { get: () => Effect.undefined }),
    Layer.mock(SubagentJob.Service, {
      zero: (id) =>
        Effect.sync(() => {
          expect(id).toBe(sessionID)
          state.zero++
          return state.due
        }),
    }),
    Layer.mock(ShellSelect.Service, {
      resolve: (input) =>
        Effect.sync(() => {
          expect(input.priority).toBe("compat")
          state.shell++
          return "pwsh"
        }),
    }),
    Layer.mock(WebSearch.Service, {
      default: () =>
        Effect.suspend(() => {
          state.search++
          return state.disabled ? Effect.fail(new WebSearch.DisabledError()) : Effect.succeed(undefined)
        }),
    }),
  )
  const sourceAgent = yield* Agent.Service.pipe(Effect.provide(captured))
  const sourceModel = yield* Model.Service.pipe(Effect.provide(captured))
  for (const plugin of plugins) {
    const owner = { id: plugin.id, builtin: true }
    const context = host({
      agent: agentHost(sourceAgent),
      model: modelHost(sourceModel),
      provider: {
        ...base.provider,
        transform: (callback) =>
          Effect.sync(() => {
            callback({
              list: () => [],
              get: () => undefined,
              add: unexpected,
              update: unexpected,
              remove: unexpected,
              models: { set: unexpected, update: unexpected, remove: unexpected },
            })
            return registration
          }),
      },
      integration: {
        ...base.integration,
        transform: (callback) =>
          Effect.sync(() => {
            callback({
              list: () => [],
              get: () => undefined,
              update: unexpected,
              remove: unexpected,
              method: {
                list: () => [],
                update: (input) => {
                  if (input.method.type !== "oauth") return unexpected()
                  methods.push(input.method.id)
                },
                remove: unexpected,
              },
              action: { list: () => [], update: unexpected, remove: unexpected },
            })
            return registration
          }),
        connection: { ...base.integration.connection, active: () => Effect.undefined },
      },
      tool: {
        ...base.tool,
        transform: () => Effect.succeed(registration),
        hook: (name, callback) => hooks.register("tool", name, callback),
      },
      session: {
        hook: (name, callback, options) => {
          if (name !== "context") return hooks.register("session", name, callback, options, owner)
          const ordinal = (ordinals.get(plugin.id) ?? 0) + 1
          ordinals.set(plugin.id, ordinal)
          const slot: Slot = [plugin.id, ordinal, options?.providerID ?? null]
          registered.push(slot)
          // The generic API correlates event and name; narrowing name does not narrow callback in TS.
          const run = callback as unknown as (event: SessionContext) => Effect.Effect<void>
          return hooks.register(
            "session",
            "context",
            (event) =>
              Effect.gen(function* () {
                const before = event.system[0]?.text
                yield* run(event)
                seen.push({
                  slot,
                  event,
                  messages: event.messages,
                  before,
                  after: event.system[0]?.text,
                  subagent: event.tools.subagent?.description,
                })
              }),
            options,
            owner,
          )
        },
        get: (input) =>
          Effect.sync(() => {
            expect(input.sessionID).toBe(sessionID)
            state.gets++
            return Session.Info.make({
              id: sessionID,
              projectID: base.location.project.id,
              ...(state.parent ? { parentID: Session.ID.make("ses_t17_parent") } : {}),
              cost: Money.USD.zero,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
              location: Location.Ref.make({ directory: base.location.directory }),
            })
          }),
        synthetic: (input) =>
          Effect.sync(() => {
            const item = SessionInbox.Synthetic.make({
              id: SessionMessage.ID.make(`msg_t17_plan_${writes.length + 1}`),
              sessionID: input.sessionID,
              time: { created: DateTime.makeUnsafe(0) },
              type: "synthetic",
              payload: { text: input.text },
              delivery: "steer",
            })
            writes.push(input)
            return item
          }),
      },
    })
    type Services<T> = T extends Effect.Effect<unknown, unknown, infer R> ? R : never
    const initialize: Effect.Effect<
      void,
      never,
      Services<ReturnType<(typeof plugins)[number]["effect"]>>
    > = plugin.effect(context)
    yield* initialize.pipe(Effect.provide(captured))
    initialized.push(plugin.id)
  }
  expect(initialized).toHaveLength(16)
  expect(initialized).toEqual([...new Set(ROSTER.map((slot) => slot[0]))])
  expect(registered).toHaveLength(17)
  expect(registered).toEqual([...ROSTER])
  expect(methods).toEqual(["chatgpt-browser", "chatgpt-headless"])
  const notice = (key: string, text: string) =>
    Message.make({
      id: `msg_t17_${key}`,
      role: "user",
      content: text,
      metadata: { stored_notice: { producer: "opencode", key, kind: "event" } },
    })
  const request = (item: Case, policy: Policy): SessionContext => ({
    sessionID,
    agent: Agent.ID.make("plan"),
    model: Model.Ref.make({ providerID: Provider.ID.make(item.provider), id: Model.ID.make(item.id) }),
    assistantMessageID: SessionMessage.ID.make("msg_t17_next"),
    apiModelID: item.id,
    compaction: { auto: false },
    notices: { requestOnly: policy, source: "user" },
    declare: () => {},
    system: [SystemPart.make("T17 base")],
    messages: [
      Message.make({ id: "msg_t17_question", role: "user", content: "Earlier question" }),
      Message.make({ id: "msg_t17_answer", role: "assistant", content: "Earlier answer" }),
      Message.make({ id: "msg_t17_prompt", role: "user", content: "Continue planning" }),
      // Runner storage is tested elsewhere; this fixture starts after its refuse-only stored notices.
      ...(policy === "refuse"
        ? [
            notice("snapshot:t17", snapshot),
            notice("max-steps:t17", MAX_STEPS_PROMPT),
            notice("attached-zero:t17", DelegationText.STATUS),
          ]
        : [Message.make({ role: "user", content: MAX_STEPS_PROMPT, requestOnly: true })]),
    ],
    tail: policy === "refuse" ? [] : [Message.make({ role: "user", content: snapshot, requestOnly: true })],
    tools: Object.fromEntries(
      ["edit", "write", "patch", "shell", "subagent", "websearch", "read", "grep", "glob"].map((name) => [
        name,
        { description: `T17 ${name}`, input: { type: "object" as const } },
      ]),
    ),
    options: { maxTokens: 512 },
  })
  const run = Effect.fnUntraced(function* (event: SessionContext) {
    seen.length = 0
    Object.assign(state, { zero: 0, shell: 0, search: 0, gets: 0 })
    const guard =
      event.notices?.requestOnly === "refuse"
        ? SessionRefusal.guard(
            event,
            event.messages.map((message) => message.id),
            bus,
          )
        : undefined
    if (guard) yield* hooks.triggerGuarded("session", "context", event, guard.run)
    if (!guard) yield* hooks.trigger("session", "context", event)
    // NEVER finish: final cleanup would hide a regressed builtin tail push.
    expect(seen.map((entry) => entry.slot)).toEqual(
      ROSTER.filter((slot) => slot[2] === null || slot[2] === event.model.providerID),
    )
    expect(seen.every((entry) => entry.event === event)).toBe(true)
    return event
  })
  return { request, run, state, writes, seen, config, catalog, home: global.home }
})

describe("CP-ocp-075 T-17 pinned production builtin context callbacks", () => {
  for (const item of cases)
    for (const policy of ["refuse", "allow"] as const)
      it.effect(`${item.provider}/${item.id}: ${policy}, real callbacks and converse carriers`, () =>
        Effect.gen(function* () {
          const f = yield* fixture()
          const event = f.request(item, policy)
          const original = event.messages
          const before = JSON.stringify(original)
          const length = original.length
          yield* f.run(event)
          expect(f.writes).toHaveLength(1)
          expect(f.writes[0]?.sessionID).toBe(sessionID)
          expect(f.writes[0]?.resume).toBe(false)
          expect(f.writes[0]?.text).toContain("You are in Plan mode")
          expect(f.writes[0]?.text).toContain(path.join(f.home, ".opencode", "plan"))
          expect(f.state.shell).toBe(1)
          expect(f.state.search).toBe(1)
          expect(f.state.gets).toBe(1)
          const optimizers = new Set<string>(OptimizePlugin.Plugins.map((plugin) => plugin.id))
          expect(
            f.seen
              .filter((entry) => optimizers.has(entry.slot[0]) && entry.before !== entry.after)
              .map((entry) => entry.slot[0]),
          ).toEqual([item.prompt])
          const model = required(f.catalog.find((model) => model.providerID === item.provider && model.id === item.id))
          expect(event.system[1]?.text).toBe(IdentityPlugin.identity({ name: model.name, ref: event.model }))
          expect(event.system.some((part) => part.text.startsWith("When you create a worktree"))).toBe(true)
          expect(event.options.maxTokens).toBe(item.provider === "openai" ? undefined : 512)
          expect(event.options.textVerbosity).toBe(item.provider === "openai" ? "low" : undefined)
          expect("patch" in event.tools).toBe(item.patch)
          expect("edit" in event.tools).toBe(!item.patch)
          expect("write" in event.tools).toBe(!item.patch)
          expect(event.tools.shell?.description).toContain("using pwsh")
          expect(f.seen.find((entry) => entry.slot[0] === "opencode.tool.subagent")?.subagent).toContain(
            "Available subagents:",
          )
          expect(event.tools.subagent?.description).toContain("- worker: T17 worker")
          expect(event.tools.subagent?.description).toContain("model_profile aliases:")
          expect(event.tools.subagent?.description).not.toContain("- hidden-worker:")
          expect(event.tools.subagent?.description).not.toContain("- blocked-worker:")
          expect(event.tools.websearch).toBeDefined()
          if (policy === "refuse") {
            expect(event.messages).toBe(original)
            expect(f.seen.every((entry) => entry.messages === original)).toBe(true)
            expect(JSON.stringify(event.messages)).toBe(before)
            expect(event.messages.some((message) => message.requestOnly === true)).toBe(false)
            expect(texts(event.messages).slice(-3)).toEqual([snapshot, MAX_STEPS_PROMPT, DelegationText.STATUS])
            expect(event.tail).toEqual([])
            expect(f.state.zero).toBe(0)
            return
          }
          expect(f.state.zero).toBe(1)
          expect(event.messages).toHaveLength(length + 1)
          expect(JSON.stringify([...event.messages.slice(0, -2), event.messages.at(-1)])).toBe(before)
          expect(texts(event.messages).at(-2)).toBe(f.writes[0]?.text)
          expect(event.messages.at(-1)).toMatchObject({ role: "user", requestOnly: true })
          expect(texts(event.tail ?? [])).toEqual([snapshot, DelegationText.STATUS])
          expect(event.tail?.[0]?.requestOnly).toBe(true)
        }),
      )

  for (const policy of ["refuse", "allow"] as const)
    it.effect(`${policy}: Plan live, stale, settled and quoted-reminder controls`, () =>
      Effect.gen(function* () {
        const f = yield* fixture()
        yield* f.run(f.request(cases[1], policy))
        const enter = required(f.writes[0]).text
        const live = f.request(cases[1], policy)
        live.messages.unshift(Message.user(enter))
        yield* f.run(live)
        expect(f.writes).toHaveLength(1)
        const stale = f.request(cases[1], policy)
        const switched: SessionContext = { ...stale, agent: Agent.ID.make("build") }
        switched.messages.unshift(Message.user(enter))
        const before = JSON.stringify(switched.messages)
        const length = switched.messages.length
        yield* f.run(switched)
        expect(f.writes).toHaveLength(2)
        const leave = required(f.writes[1]).text
        expect(leave).toContain("NO LONGER in Plan mode")
        expect(f.writes[1]?.resume).toBe(false)
        expect(switched.messages).toHaveLength(length + (policy === "allow" ? 1 : 0))
        if (policy === "refuse") expect(JSON.stringify(switched.messages)).toBe(before)
        if (policy === "allow") expect(texts(switched.messages).slice(-2)).toEqual([leave, MAX_STEPS_PROMPT])
        const settled: SessionContext = { ...f.request(cases[1], policy), agent: Agent.ID.make("build") }
        settled.messages.unshift(Message.user(enter), Message.user(leave))
        yield* f.run(settled)
        expect(f.writes).toHaveLength(2)
        const quoted = f.request(cases[1], policy)
        quoted.messages.unshift(Message.user(`<quoted-reminder>${enter}</quoted-reminder>`))
        yield* f.run(quoted)
        expect(f.writes).toHaveLength(3)
        expect(f.writes[2]?.text).toBe(enter)
      }),
    )
  it.effect("allow: Plan splice remains before a final user message", () =>
    Effect.gen(function* () {
      const f = yield* fixture()
      const event = f.request(cases[1], "allow")
      event.messages.pop()
      yield* f.run(event)
      expect(f.writes).toHaveLength(1)
      expect(texts(event.messages).at(-2)).toBe(f.writes[0]?.text)
      expect(event.messages.at(-1)?.id).toBe("msg_t17_prompt")
    }),
  )
  it.effect("allow: zero=false, disabled attached returns and absent tail are distinct controls", () =>
    Effect.gen(function* () {
      const f = yield* fixture()
      f.state.due = false
      const outstanding = yield* f.run(f.request(cases[1], "allow"))
      expect(f.state.zero).toBe(1)
      expect(texts(outstanding.tail ?? [])).toEqual([snapshot])
      f.state.due = true
      yield* f.config.setEntries(configured(false))
      const disabled = yield* f.run(f.request(cases[1], "allow"))
      expect(f.state.zero).toBe(0)
      expect(texts(disabled.tail ?? [])).toEqual([snapshot])
      yield* f.config.setEntries(configured(true))
      const absent = f.request(cases[1], "allow")
      delete absent.tail
      yield* f.run(absent)
      expect(f.state.zero).toBe(0)
      expect(absent.tail).toBeUndefined()
    }),
  )
  it.effect("refuse: disabled websearch, root warming unset and an explicit option still conform", () =>
    Effect.gen(function* () {
      const f = yield* fixture()
      f.state.disabled = true
      f.state.parent = false
      const event = f.request(cases[0], "refuse")
      event.options.textVerbosity = "high"
      const before = JSON.stringify(event.messages)
      yield* f.run(event)
      expect(f.state.search).toBe(1)
      expect(f.state.gets).toBe(1)
      expect(event.tools.websearch).toBeUndefined()
      expect(event.options.textVerbosity).toBe("high")
      expect(JSON.stringify(event.messages)).toBe(before)
      expect(event.tail).toEqual([])
      expect(f.state.zero).toBe(0)
    }),
  )
})
