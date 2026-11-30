// CP-ocp-075 T-17: actual builtin callbacks, checked before final barrier cleanup.
// M0 760f + 9bbb census: 19 plugins / 21 callbacks; Claude's native gate closes to 18 / 19. CP-ocp-103 adds
// acf.interlink (in the roster whether its Location switch is on or off): 20 / 22, gated 19 / 20.
// ACF: v2.4.3 re-census: 17 plugins / 19 callbacks, gated 16 / 17. Upstream #64515 (007afb1b0c) moved the patch/edit
// swap and the websearch gate out of the opencode.tool.patch and opencode.tool.websearch callbacks into
// tool/model-policy.ts, which session/context.ts applies to the tool snapshot before any hook runs; #66538 removed the
// Kimi prompt optimizer (the Kimi converse row stays and expects no optimizer); #66278 added a codemode-agents callback
// that registers only with the codemode_agents flag (off in ACF). The patch/edit and websearch assertions below check
// that policy, not a callback. The once-per-selection websearch read is pinned on the real SessionContext at the end of
// this file, since this fixture could only count its own call.
// acf.speed is post-external. session-refusal-census.test.ts independently pins source sites and list order.
// Claude Agent's separate native-contract test is NOT refusing source-row/declaration parity (known limit).
// Every upstream rebase must re-census PluginInternal.list, provider groups and tool plugins against this roster.
// Not supervisor attribution, runner storage/reconstruction, tool execution or real-provider acceptance.
import { describe, expect } from "bun:test"
import path from "path"
import { Message, SystemPart } from "@opencode/ai"
import { LanguageModel, ToolResultPart } from "@opencode/ai/effect"
import { AnthropicMessages } from "@opencode/ai/protocols"
import { Instructions } from "@opencode/core/instructions/index"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Goal } from "@opencode/schema/goal"
import { Workspace } from "@opencode/schema/workspace"
import type { Context as PluginContext } from "@opencode/plugin/effect/plugin"
import type { SessionContext, SessionRequestMessage } from "@opencode/plugin/effect/session"
import { Document, Info as ConfigInfo } from "@opencode/schema/config"
import { Money } from "@opencode/schema/money"
import { Global } from "@opencode/util/global"
import { FSUtil } from "@opencode/util/fs-util"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Credential } from "@opencode/core/credential"
import { Environment } from "@opencode/core/environment/index"
import { EnvironmentUnavailable } from "@opencode/core/environment/unavailable"
import { FileAccess } from "@opencode/core/file-access"
import { FileMutation } from "@opencode/core/file-mutation"
import { Flag } from "@opencode/core/flag"
import { Form } from "@opencode/core/form"
import { Formatter } from "@opencode/core/formatter"
import { Git } from "@opencode/core/git"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ModelsDev } from "@opencode/core/models-dev"
import { Provider } from "@opencode/core/provider"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { IdentityPlugin } from "@opencode/core/plugin/identity"
import { OptimizePlugin } from "@opencode/core/plugin/optimize"
import { PlanPlugin } from "@opencode/core/plugin/plan"
import { GoalPlugin } from "@opencode/core/plugin/goal"
import { make as makeClaudeAgent } from "@opencode/core/plugin/provider/claude-agent/index"
import type { ClaudeIO } from "@opencode/core/plugin/provider/claude-agent/claude/io"
import { OpenAIPlugin } from "@opencode/core/plugin/provider/openai"
import { VerbosityPlugin } from "@opencode/core/plugin/verbosity"
import { WarmingPlugin } from "@opencode/core/plugin/warming"
import { AcfDelegation } from "@opencode/core/acf/delegation/plugin"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { AcfInterlinkPlugin } from "@opencode/core/acf/interlink/plugin"
import { AcfSpeed } from "@opencode/core/acf/speed/plugin"
import { DelegationText } from "@opencode/core/acf/delegation/text"
import { Session } from "@opencode/core/session"
import { SessionContext as SessionContextService } from "@opencode/core/session/context"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRefusal } from "@opencode/core/session/refusal"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { MAX_STEPS_PROMPT } from "@opencode/core/session/runner/max-steps"
import { Shell } from "@opencode/core/shell"
import { ShellSelect } from "@opencode/core/shell/select"
import { Tool } from "@opencode/core/tool"
import { modelTools } from "@opencode/core/tool/model-policy"
import { OpenCodeTools } from "@opencode/core/tool/plugin/opencode"
import { PatchTool } from "@opencode/core/tool/plugin/patch"
import { ShellTool } from "@opencode/core/tool/plugin/shell"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { WebSearchTool } from "@opencode/core/tool/plugin/websearch"
import { WebSearch } from "@opencode/core/websearch"
import { DateTime, Duration, Effect, FileSystem, Layer, Schema, Stream, Types } from "effect"
import { readFileSync, realpathSync, writeFileSync } from "node:fs"
import os from "node:os"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { TestClock } from "effect/testing"
import { InterlinkUserActivity } from "@opencode/core/acf/interlink/user-activity"
import { InterlinkUserTasks } from "@opencode/core/acf/interlink/user-tasks/user-tasks"
import { tempGlobalLayer } from "./fixture/global"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { nativeContext } from "./fixture/context-gate"
import { makePluginRunnerTestLayer } from "./plugin/fixture"
import { agentHost, host, modelHost } from "./plugin/host"

type Slot = readonly [id: string, ordinal: number, provider: string | null]
const ROSTER = [
  ["opencode.plan", 1, null],
  ["opencode.goal", 1, null],
  ["opencode.provider.openai", 1, "openai"],
  ["opencode.provider.claude-agent", 1, "claude-agent"],
  ["opencode.provider.claude-agent", 2, "claude-agent"],
  // ACF: no opencode.tool.patch (#64515) and no opencode.prompt.kimi (#66538); see the census note above.
  ["opencode.prompt.openai", 1, null],
  ["opencode.prompt.anthropic", 1, null],
  ["opencode.prompt.arcee", 1, null],
  ["opencode.prompt.meta", 1, null],
  ["opencode.prompt.verbosity", 1, null],
  ["opencode.prompt.identity", 1, null],
  ["opencode.tools", 1, null],
  ["opencode.tool.shell", 1, null],
  ["opencode.tool.subagent", 1, null],
  ["acf.delegation", 1, null],
  ["acf.delegation", 2, null],
  ["acf.interlink", 1, null],
  // ACF: no opencode.tool.websearch (#64515).
  ["opencode.warming", 1, null],
  ["acf.speed", 1, "openai"],
] as const satisfies ReadonlyArray<Slot>

// No local executable lookup, spawn, file/session IO or SDK probe is permitted by this initializer fixture.
const claudeIO: ClaudeIO.Interface = {
  which: () => unexpected(),
  env: () => unexpected(),
  spawn: () => unexpected(),
  sessionExists: async () => unexpected(),
  fork: async () => unexpected(),
  remove: async () => unexpected(),
}
const plugins = [
  PlanPlugin.Plugin,
  GoalPlugin.Plugin,
  OpenAIPlugin,
  makeClaudeAgent(claudeIO),
  // ACF: since #64515 (007afb1b0c) the patch and websearch plugins register no context callback; they stay here so the
  // roster comparison below fails if one comes back.
  PatchTool.Plugin,
  ...OptimizePlugin.Plugins,
  VerbosityPlugin.Plugin,
  IdentityPlugin.Plugin,
  OpenCodeTools.Plugin,
  ShellTool.Plugin,
  SubagentTool.Plugin,
  AcfDelegation.Plugin,
  AcfInterlinkPlugin.Plugin,
  WebSearchTool.Plugin,
  WarmingPlugin.Plugin,
  AcfSpeed.Plugin,
] as const
const cases = [
  { provider: "openai", id: "gpt-6.1-sol", prompt: "opencode.prompt.openai", patch: true },
  { provider: "anthropic", id: "claude-opus-5-5", prompt: "opencode.prompt.anthropic", patch: false },
  // ACF: upstream #66538 (6c26549955) removed the Kimi prompt optimizer, not the model: a Kimi model now gets the default
  // prompt, so no optimizer changes its system text (`prompt: null`). Every other check of the row still applies.
  { provider: "moonshotai", id: "kimi-k2", prompt: null, patch: false },
  { provider: "arcee", id: "trinity", prompt: "opencode.prompt.arcee", patch: false },
  { provider: "meta", id: "muse-spark", prompt: "opencode.prompt.meta", patch: false },
] as const
type Case = (typeof cases)[number]
const claude = { provider: "claude-agent", id: "claude-opus-5-5" } as const
type Gate = "open" | "workspace" | "spawner"
type Policy = "allow" | "refuse"
const configured = (interlink = true) => [
  new Document({
    type: "document",
    // CP-ocp-103: native Interlink's Location switch. Off, its builtin still initializes (it observes the switch, as
    // upstream's Schedule plugin does) but adds no tools, no permission defaults and nothing to a request.
    info: new ConfigInfo({ interlink: { enabled: interlink } }),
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
// No config entries: the flags as a release build resolves them with nothing set.
const staticFlags = Flag.resolve({ entries: [], channel: "release" })
const it = testEffect(
  Layer.mergeAll(
    nativeContext,
    privateGlobal,
    Config.testLayer(),
    LayerNode.compile(PluginHooks.node),
    Layer.succeed(Location.Service, host().location),
    Layer.mock(Bus.Service, { subscribe: () => Stream.empty }),
    // The Environment now also names its id, path rules and whether it is local or available; the memory driver keeps
    // its files and spawner, so nothing runs. `local` is what opens the Claude Agent gate (see the gates below).
    Layer.succeed(Environment.Service, Environment.make(Environment.localID, memory, { local: true })),
    // The OpenAI plugin initializer acquires the credential store (upstream v2.4 sign-in); no operation of it runs here.
    Layer.mock(Credential.Service, {}),
    // Upstream v2.4's OpenAI initializer also reads the models.dev subscription lists once and watches the flags for
    // changes. This fixture serves it an empty catalog (callers then use their own rules) and static flags, so the
    // initializer does no catalog or flag IO.
    Layer.mock(ModelsDev.Service, { get: () => Effect.succeed([]) }),
    Layer.mock(FileAccess.Service, {}),
    Layer.mock(Flag.Service, { current: () => staticFlags, changes: () => Stream.empty }),
    Layer.mock(FileMutation.Service, { withLock: () => unexpected() }),
    Layer.mock(Form.Service, {}),
    Layer.mock(Formatter.Service, {}),
    Layer.mock(FSUtil.Service, { ...FileSystem.makeNoop({}), globMatch: () => unexpected() }),
    // ACF: OpenCodeTools acquires Git for session_move; constructing it runs nothing.
    LayerNode.compile(Git.node),
    Layer.mock(Job.Service, { version: () => 0, liveVersion: () => 0, liveNow: () => [] }),
    permissionLayer(),
    Layer.mock(Session.Service, {
      revert: { stage: () => unexpected(), clear: () => unexpected(), commit: () => unexpected() },
    }),
    Layer.mock(Shell.Service, { handoffPrepared: () => false }),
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
/** CP-ocp-103: "absent" builds the roster without the Interlink builtin; "off" keeps it with its Location switch off. */
type Interlink = "on" | "off" | "absent"
const fixture = Effect.fnUntraced(function* (gate: Gate = "open", external = false, interlink: Interlink = "on") {
  const hooks = yield* PluginHooks.Service
  const bus = yield* Bus.Service
  const config = yield* Config.Test
  const global = yield* Global.Service
  yield* config.setEntries(configured(interlink === "on"))
  const base = host()
  const registered: Slot[] = []
  const initialized: string[] = []
  const seen: Seen[] = []
  const methods: string[] = []
  const writes: Array<Parameters<PluginContext["session"]["synthetic"]>[0]> = []
  const ordinals = new Map<string, number>()
  const order: string[] = []
  const externalTiers: unknown[] = []
  const state = {
    due: true,
    disabled: false,
    parent: true,
    zero: 0,
    shell: 0,
    gets: 0,
    fast: false,
    warms: 0,
    speedGets: 0,
    goal: undefined as Goal.State | undefined,
  }
  const catalog = [...cases, claude].map(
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
      revision: () => 0,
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
    // CP-ocp-103: the plugin registers only when the service is enabled; its hook never reads the service (CP-ocp-111's
    // subagent check reads the session through the host, counted in `gets`).
    // ACF: CP-ocp-113 (C-1): a never-joined home, whose tools keep today's schemas.
    Layer.mock(AcfInterlink.Service, {
      enabled: true,
      settings: AcfInterlink.defaults,
      remoteSchema: false,
      userTasks: InterlinkUserTasks.disabled,
      userActivity: InterlinkUserActivity.disabled,
    }),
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
    // ACF: SessionContext reads `available()` for the model policy (#64515); the callbacks used to read `default()`.
    // This mock only answers for the fixture's `hidden`. It counts nothing: a count taken here would measure the
    // fixture's own call, and the once-per-selection read is pinned on the real SessionContext at the end of the file.
    Layer.mock(WebSearch.Service, { available: () => Effect.sync(() => !state.disabled) }),
  )
  const sourceAgent = yield* Agent.Service.pipe(Effect.provide(captured))
  const sourceModel = yield* Model.Service.pipe(Effect.provide(captured))
  const sourceSearch = yield* WebSearch.Service.pipe(Effect.provide(captured))
  // ACF: upstream #64515 (007afb1b0c) moved the patch/edit swap and the websearch gate out of the plugin callbacks into
  // modelTools, which SessionContext.select (session/context.ts) applies to the tool snapshot before any hook runs.
  // This is that policy for a request: the tools it hides from the model (full_codemode is off, as in ACF).
  const hidden = (event: SessionContext) =>
    sourceSearch.available().pipe(
      Effect.map(
        (websearch) =>
          modelTools({
            model: lookup(event.model.providerID, event.model.id),
            websearch,
            fullCodeMode: staticFlags.full_codemode.enabled,
          }).hidden,
      ),
    )
  for (const plugin of plugins.filter((item) => interlink !== "absent" || item.id !== AcfInterlinkPlugin.Plugin.id)) {
    // Production places externals between internal.pre and internal.post, not after all builtins.
    if (external && plugin.id === AcfSpeed.Plugin.id)
      yield* hooks.register("session", "context", (event) =>
        Effect.sync(() => {
          order.push("external")
          externalTiers.push(event.options.serviceTier)
        }),
      )
    const owner = { id: plugin.id, builtin: true }
    const context = host({
      agent: agentHost(sourceAgent),
      model: modelHost(sourceModel),
      rpc: Object.assign(base.rpc, {
        register: () => Effect.succeed({ ...registration, events: { emit: () => Effect.void } }),
      }),
      command: { ...base.command, transform: () => Effect.succeed(registration) },
      // CP-ocp-103: native Interlink registers its two permission defaults at activation.
      permission: { ...base.permission, defaults: () => Effect.succeed(registration) },
      aisdk: { ...base.aisdk, hook: () => Effect.succeed(registration) },
      storage: {
        get: (key) =>
          Effect.sync(() =>
            plugin.id === GoalPlugin.Plugin.id && key === `session:${sessionID}` ? state.goal : undefined,
          ),
        set: () => unexpected(),
        remove: () => unexpected(),
        scan: () => Effect.succeed({ entries: [], next: undefined }),
      },
      provider: {
        ...base.provider,
        transform: (callback) =>
          Effect.sync(() => {
            callback({
              list: () => [],
              get: () => undefined,
              add: (input) => {
                expect(input.info.id).toBe(Provider.ID.make("claude-agent"))
              },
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
              update: (id) => {
                expect(id).toBe(Provider.ID.make("claude-agent"))
              },
              remove: unexpected,
              method: {
                list: () => [],
                update: (input) => {
                  if (input.method.type !== "oauth" && input.method.type !== "external") return unexpected()
                  if (input.method.type === "external")
                    expect(input.method).toMatchObject({ id: "claude-login", type: "external" })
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
      // Claude Agent also registers a web search provider (upstream v2.4); nothing is connected here, so no search runs.
      websearch: { ...base.websearch, transform: () => Effect.succeed(registration) },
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
                const messages = event.messages
                const bytes = JSON.stringify(event.messages)
                const tail = JSON.stringify(event.tail)
                yield* run(event)
                if (slot[0] === "acf.speed") {
                  expect(event.messages).toBe(messages)
                  expect(JSON.stringify(event.messages)).toBe(bytes)
                  expect(JSON.stringify(event.tail)).toBe(tail)
                }
                order.push(`${slot[0]}:${slot[1]}`)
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
            const parent = Session.ID.make("ses_t17_parent")
            if (plugin.id === AcfSpeed.Plugin.id) {
              expect([sessionID, parent]).toContain(input.sessionID)
              state.speedGets++
            } else {
              expect(input.sessionID).toBe(sessionID)
              state.gets++
            }
            return Session.Info.make({
              id: input.sessionID,
              projectID: base.location.project.id,
              ...(state.parent && input.sessionID === sessionID ? { parentID: parent } : {}),
              metadata: state.fast ? { acf_speed: "fast" } : {},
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
        generate: () =>
          Effect.sync(() => {
            state.warms++
            return unexpected()
          }),
      },
    })
    type Services<T> = T extends Effect.Effect<unknown, unknown, infer R> ? R : never
    const initialize: Effect.Effect<
      void,
      never,
      Services<ReturnType<(typeof plugins)[number]["effect"]>>
    > = plugin.effect(context)
    const environment = yield* Environment.Service
    const location = yield* Location.Service
    // Upstream v2.4's Claude Agent gate reads whether the Environment is local (it replaced the workspace-Location and
    // unavailable-spawner checks). A workspace Location's Environment and an unavailable one are both non-local, so each
    // closed-gate variant also sets that field, as production's `Environment.workspace` and `Environment.bare` do.
    yield* initialize.pipe(
      Effect.provide(captured),
      Effect.provideService(
        Environment.Service,
        gate === "spawner"
          ? { ...environment, local: false, available: false, spawner: EnvironmentUnavailable.spawner }
          : gate === "workspace"
            ? { ...environment, local: false }
            : environment,
      ),
      Effect.provideService(
        Location.Service,
        gate === "workspace" ? new Location.Info({ ...location, workspaceID: Workspace.ID.make("wrk_t17") }) : location,
      ),
    )
    if (ordinals.has(plugin.id)) initialized.push(plugin.id)
  }
  // An off Location still initializes Interlink's plugin, which observes its switch as upstream's Schedule plugin does
  // (CP-ocp-103 LC-M01); only the build without the plugin lacks it. Request bytes are compared below.
  const roster = (
    gate === "open" ? ROSTER : ROSTER.filter((slot) => slot[0] !== "opencode.provider.claude-agent")
  ).filter((slot) => interlink !== "absent" || slot[0] !== "acf.interlink")
  const without = interlink === "absent" ? 1 : 0
  expect(initialized).toHaveLength((gate === "open" ? 17 : 16) - without)
  expect(initialized).toEqual([...new Set(roster.map((slot) => slot[0]))])
  expect(registered).toHaveLength((gate === "open" ? 19 : 17) - without)
  expect(registered).toEqual([...roster])
  expect(methods).toEqual(["chatgpt-browser", "chatgpt-headless", ...(gate === "open" ? ["claude-login"] : [])])
  // Hooks read a stored notice's `metadata` on the request message built from it; `Message.make` does not take one
  // (`withMetadata` in model-request.ts attaches it by spreading the message the same way).
  const notice = (key: string, text: string): SessionRequestMessage => ({
    ...Message.make({ id: `msg_t17_${key}`, role: "user", content: text }),
    metadata: { stored_notice: { producer: "opencode", key, kind: "event" } },
  })
  const request = (item: Pick<Case, "provider" | "id"> | typeof claude, policy: Policy): SessionContext => ({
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
      [
        "edit",
        "write",
        "patch",
        "shell",
        "subagent",
        "websearch",
        "read",
        "grep",
        "glob",
        "interlink",
        "interlink_parent",
        // ACF: upstream v2.4's worktree hint names the move tool and is added only when the request carries it.
        "opencode_session_move",
      ].map((name) => [name, { description: `T17 ${name}`, input: { type: "object" as const } }]),
    ),
    options: { maxTokens: 512 },
  })
  const run = Effect.fnUntraced(function* (event: SessionContext) {
    seen.length = 0
    order.length = 0
    externalTiers.length = 0
    Object.assign(state, { zero: 0, shell: 0, gets: 0 })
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
      roster.filter((slot) => slot[2] === null || slot[2] === event.model.providerID),
    )
    expect(seen.every((entry) => entry.event === event)).toBe(true)
    const slots = roster.filter((slot) => slot[2] === null || slot[2] === event.model.providerID)
    expect(order).toEqual([
      ...slots.filter((slot) => slot[0] !== "acf.speed").map((slot) => `${slot[0]}:${slot[1]}`),
      ...(external ? ["external"] : []),
      ...slots.filter((slot) => slot[0] === "acf.speed").map((slot) => `${slot[0]}:${slot[1]}`),
    ])
    return event
  })
  return {
    request,
    run,
    state,
    writes,
    seen,
    config,
    catalog,
    agents,
    hooks,
    registered,
    initialized,
    externalTiers,
    hidden,
    home: global.home,
  }
})

describe("CP-ocp-075 T-17 pinned production builtin context callbacks", () => {
  for (const gate of ["open", "workspace", "spawner"] as const)
    it.effect(`T-17 actual Claude initializer gate ${gate}: roster and provider-filter opposites`, () =>
      Effect.gen(function* () {
        const f = yield* fixture(gate)
        yield* f.run(f.request(claude, "allow"))
        expect(f.seen.filter((entry) => entry.slot[0] === "opencode.provider.claude-agent")).toHaveLength(
          gate === "open" ? 2 : 0,
        )
        yield* f.run(f.request(cases[1], "refuse"))
        expect(f.seen.some((entry) => entry.slot[0] === "opencode.provider.claude-agent")).toBe(false)
        expect(f.seen.some((entry) => entry.slot[0] === "acf.speed")).toBe(false)
      }),
    )

  for (const policy of ["allow", "refuse"] as const)
    it.effect(`T-17 Claude Agent ${policy}: native callback contract only, NOT refusing source-group parity`, () =>
      Effect.gen(function* () {
        const f = yield* fixture()
        required(f.agents.find((agent) => agent.id === "build")).system = "T17 Claude agent role"
        const event: SessionContext = { ...f.request(claude, policy), agent: Agent.ID.make("build") }
        const keyed = [
          { key: Instructions.Key.make("core/date"), text: "T17 native date" },
          { key: Instructions.Key.make("project/rules"), text: "T17 keyed rules" },
          { key: Instructions.Key.make("core/environment"), text: "T17 native environment" },
        ]
        // Use the real carrier builder: a fixture that invents the metadata cannot catch B1's silent loss.
        const transcript = SessionModelRequest.baseTranscript({
          agent: required(f.agents.find((agent) => agent.id === "build")),
          model: SessionRunnerModel.resolved(
            LanguageModel.make({ id: claude.id, provider: claude.provider, route: AnthropicMessages.route }),
            {
              capabilities: { tools: true, input: ["text"], output: ["text"] },
              cost: [],
              limit: { context: 200_000, output: 8_000 },
            },
          ),
          tools: { definitions: [], execute: () => Effect.die("T17 carrier must not execute tools") },
          initial: keyed,
          messages: [],
        })
        expect(transcript.system[1]?.metadata).toEqual({ experimental: { instructions: keyed } })
        event.system = [...transcript.system, SystemPart.make("T17 unkeyed rules")]
        const results = [
          ToolResultPart.make({
            id: "aborted",
            name: "read",
            result: { type: "error", value: { error: { type: "aborted" } } },
          }),
          ToolResultPart.make({
            id: "failed",
            name: "read",
            result: { type: "error", value: "ordinary error" },
            providerMetadata: { "claude-agent": { retained: "yes" }, other: { retained: true } },
          }),
          ToolResultPart.make({ id: "ok", name: "read", result: "ordinary result" }),
        ]
        event.messages.splice(2, 0, Message.make({ role: "tool", content: results }))
        // ACF: CP-ocp-097 control. A tool message holding only a success keeps its identity. The message above holds
        // errors, so `role === "tool"` alone cannot tell "replace only a message with an errored result" from "replace
        // every tool message"; this one can.
        const clean = [ToolResultPart.make({ id: "clean", name: "read", result: "clean result" })]
        event.messages.splice(3, 0, Message.make({ role: "tool", content: clean }))
        const original = event.messages
        const before = JSON.stringify(original)
        yield* f.run(event)
        const expected = results.map((part, index) =>
          index === 2
            ? part
            : {
                ...part,
                providerMetadata: {
                  ...part.providerMetadata,
                  "claude-agent": {
                    ...part.providerMetadata?.["claude-agent"],
                    toolError: true,
                    toolAborted: index === 0,
                  },
                },
              },
        )
        // Each tool message back to the content it held before the hook, which undoes only the error flags.
        const projected = event.messages.map((message, index) => {
          const source = original[index]
          return message.role === "tool" && source?.role === "tool" ? { ...message, content: source.content } : message
        })
        expect(event.messages).not.toBe(original)
        // ACF: CP-ocp-097. A message is replaced exactly when it holds an errored tool result; every other message,
        // including a success-only tool message, stays the same object, so a context owner's labels and sources still
        // find it (B rebuilt every message).
        const errored = (message: (typeof original)[number]) =>
          (message.role === "tool" || message.role === "assistant") &&
          message.content.some((part) => part.type === "tool-result" && part.result.type === "error")
        expect(event.messages.map((message, index) => message !== original[index])).toEqual(original.map(errored))
        expect(event.messages[3]).toBe(original[3])
        expect(event.messages.map((message) => [message.id, message.role])).toEqual(
          original.map((message) => [message.id, message.role]),
        )
        expect(event.messages.find((message) => message.role === "tool")?.content).toEqual(expected)
        expect(JSON.stringify(projected)).toBe(before)
        expect(event.options.maxTokens).toBeUndefined()
        expect(event.options.claudeCodeAgent).toBe("T17 Claude agent role")
        expect(event.options.claudeCodeInstructions).toBe("T17 keyed rules\n\nT17 unkeyed rules")
        expect(event.options.claudeCodeInstructions).not.toContain("T17 native date")
        expect(event.options.claudeCodeInstructions).not.toContain("T17 native environment")
        expect(event.options.claudeCodeInstructions).not.toContain("# Your Model")
        expect(event.options.claudeCodeInstructions).not.toContain("When you create a worktree")
        expect(event.system.some((part) => part.text.startsWith("When you create a worktree"))).toBe(true)
        if (policy === "refuse") {
          expect(event.tail).toEqual([])
          expect(event.messages.some((message) => message.requestOnly)).toBe(false)
        }
        // No finish() and no external declaration edit here. Reassignment still loses ID-less source membership
        // on a refusing claude-agent route. The used anthropic route's identity/group assertions are unchanged.
      }),
    )

  for (const policy of ["allow", "refuse"] as const)
    for (const status of ["active", "paused", "none"] as const)
      for (const visible of [false, true])
        for (const last of ["user", "assistant"] as const)
          it.effect(
            `T-17 Goal ${policy}/${status}/${visible ? "visible" : "absent"}/${last}: actual chain before finish`,
            () =>
              Effect.gen(function* () {
                const f = yield* fixture()
                f.state.goal =
                  status === "none"
                    ? undefined
                    : {
                        id: "t17-goal",
                        objective: "T17 objective",
                        status,
                        rounds: 2,
                        maxRounds: 50,
                        boot: "t17",
                        updatedAt: 0,
                      }
                const event: SessionContext = { ...f.request(cases[1], policy), agent: Agent.ID.make("build") }
                event.messages = [
                  ...(visible ? [Message.user("<untrusted_objective>\nT17 objective\n</untrusted_objective>")] : []),
                  Message.make({ id: "msg_t17_last_user", role: "user", content: "Continue" }),
                  ...(last === "assistant" ? [Message.assistant("Checking")] : []),
                ]
                const original = event.messages
                const before = JSON.stringify(original)
                const length = original.length
                const inject = policy === "allow" && status === "active" && !visible
                // CP-ocp-108: under refuse the same reminder is stored as a notice, keyed by this preparation.
                const store = policy === "refuse" && status === "active" && !visible
                yield* f.run(event)
                expect(event.messages).toBe(original)
                expect(event.messages).toHaveLength(length + Number(inject))
                expect(f.writes).toHaveLength(Number(store))
                if (store) {
                  expect(f.writes[0]).toMatchObject({
                    sessionID,
                    metadata: {
                      stored_notice: {
                        producer: "opencode.goal",
                        key: "reminder:t17-goal:msg_t17_next",
                        kind: "event",
                      },
                    },
                  })
                  expect(f.writes[0]?.text).toContain("<untrusted_objective>\nT17 objective\n</untrusted_objective>")
                  expect(f.writes[0]).not.toHaveProperty("description")
                  expect(f.writes[0]?.metadata).not.toHaveProperty("goalID")
                }
                if (policy === "refuse") expect(event.tail).toEqual([])
                if (policy === "allow") expect(texts(event.tail ?? [])).toEqual([snapshot, DelegationText.STATUS])
                if (!inject) {
                  expect(JSON.stringify(event.messages)).toBe(before)
                  return
                }
                // ACF: upstream #65788 places the allow-path reminder right after the first message (the compaction summary), not
                // before the last user message as B did; goal.ts carries the reason and goal.test.ts pins the same index.
                const index = Math.min(1, length)
                expect(texts(event.messages)[index]).toContain(
                  "<untrusted_objective>\nT17 objective\n</untrusted_objective>",
                )
                expect(event.messages[index]?.requestOnly).not.toBe(true)
                expect(JSON.stringify(event.messages.toSpliced(index, 1))).toBe(before)
              }),
          )

  for (const fast of [false, true])
    for (const provider of ["openai", "anthropic"] as const)
      it.effect(
        `T-17 speed ${provider}/${fast ? "fast" : "standard"}: post-external, provider-filtered, history unchanged`,
        () =>
          Effect.gen(function* () {
            const f = yield* fixture("open", true)
            f.state.fast = fast
            const event = f.request(provider === "openai" ? cases[0] : cases[1], "refuse")
            const original = event.messages
            const before = JSON.stringify(original)
            yield* f.run(event)
            expect(f.externalTiers).toEqual([undefined])
            expect(event.options.serviceTier).toBe(provider === "openai" && fast ? "priority" : undefined)
            expect(f.state.speedGets).toBe(provider === "openai" ? 3 : 0)
            expect(event.messages.every((message, index) => message === original[index])).toBe(true)
            expect(JSON.stringify(event.messages)).toBe(before)
            expect(event.tail).toEqual([])
          }),
      )

  it.effect("T-17 speed fast root with an ineligible OpenAI model leaves serviceTier unset", () =>
    Effect.gen(function* () {
      const f = yield* fixture("open", true)
      f.state.fast = true
      const event: SessionContext = {
        ...f.request(cases[0], "refuse"),
        model: Model.Ref.make({ providerID: Provider.ID.make("openai"), id: Model.ID.make("ordinary-model") }),
        apiModelID: "ordinary-model",
      }
      const before = JSON.stringify(event.messages)
      yield* f.run(event)
      expect(f.seen.filter((entry) => entry.slot[0] === "acf.speed")).toHaveLength(1)
      expect(f.state.speedGets).toBe(0)
      expect(event.options.serviceTier).toBeUndefined()
      expect(JSON.stringify(event.messages)).toBe(before)
      expect(event.tail).toEqual([])
    }),
  )

  for (const kind of ["context", "generate"] as const)
    it.effect(`T-17 warming ${kind}: requesting wrapper suppresses only the in-flight primary`, () =>
      Effect.gen(function* () {
        const f = yield* fixture()
        f.state.parent = false
        yield* f.config.setEntries([
          new Document({
            type: "document",
            info: new ConfigInfo({
              warming: { prompt: "T17 warming", interval: Duration.seconds(1), duration: Duration.seconds(5) },
            }),
          }),
        ])
        const event: SessionContext = { ...f.request(cases[1], "refuse"), agent: Agent.ID.make("build") }
        const original = event.messages
        const before = JSON.stringify(original)
        if (kind === "context") yield* f.run(event)
        if (kind === "generate") yield* f.hooks.trigger("session", "generate", event)
        yield* TestClock.adjust(1_000)
        expect(f.state.warms).toBe(kind === "context" ? 0 : 1)
        expect(event.messages).toBe(original)
        expect(JSON.stringify(event.messages)).toBe(before)
        expect(event.tail).toEqual([])
      }),
    )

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
          // ACF: the tools the model sees are the request's tools minus what modelTools hides (#64515). The once-per-request
          // websearch read that the callback made now happens in SessionContext.select and is pinned there (end of file).
          const hidden = yield* f.hidden(event)
          const visible = Object.keys(event.tools).filter((name) => !hidden.has(name))
          // One read is CP-ocp-111's: the request carries interlink_parent.
          expect(f.state.gets).toBe(2)
          const optimizers = new Set<string>(OptimizePlugin.Plugins.map((plugin) => plugin.id))
          // ACF: a row with `prompt: null` (Kimi, #66538) expects that no optimizer changes the system text.
          expect(
            f.seen
              .filter((entry) => optimizers.has(entry.slot[0]) && entry.before !== entry.after)
              .map((entry) => entry.slot[0]),
          ).toEqual(item.prompt === null ? [] : [item.prompt])
          const model = required(f.catalog.find((model) => model.providerID === item.provider && model.id === item.id))
          expect(event.system[1]?.text).toBe(IdentityPlugin.identity({ name: model.name, ref: event.model }))
          expect(event.system.some((part) => part.text.startsWith("When you create a worktree"))).toBe(true)
          expect(event.options.maxTokens).toBe(item.provider === "openai" ? undefined : 512)
          expect(event.options.textVerbosity).toBe(item.provider === "openai" ? "low" : undefined)
          expect(visible.includes("patch")).toBe(item.patch)
          expect(visible.includes("edit")).toBe(!item.patch)
          expect(visible.includes("write")).toBe(!item.patch)
          expect(event.tools.shell?.description).toContain("using pwsh")
          expect(f.seen.find((entry) => entry.slot[0] === "opencode.tool.subagent")?.subagent).toContain(
            "Available subagents:",
          )
          expect(event.tools.subagent?.description).toContain("- worker: T17 worker")
          expect(event.tools.subagent?.description).toContain("model_profile aliases:")
          expect(event.tools.subagent?.description).not.toContain("- hidden-worker:")
          expect(event.tools.subagent?.description).not.toContain("- blocked-worker:")
          expect(visible).toContain("websearch")
          // CP-ocp-103: the catalog hook rewrites only its own tool's description, never messages.
          expect(event.tools.interlink?.description).toContain("- worker (profiles: safe): T17 worker")
          expect(event.tools.interlink?.description).not.toContain("- hidden-worker")
          // CP-ocp-111: the fixture's session is a subagent session, so the same hook keeps interlink_parent, under both
          // policies, and touches nothing else.
          expect(event.tools.interlink_parent?.description).toBe("T17 interlink_parent")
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
  // CP-ocp-117: the attached-return switch is gone, so its disabled case is too.
  it.effect("allow: zero=false and an absent tail are distinct controls", () =>
    Effect.gen(function* () {
      const f = yield* fixture()
      f.state.due = false
      const outstanding = yield* f.run(f.request(cases[1], "allow"))
      expect(f.state.zero).toBe(1)
      expect(texts(outstanding.tail ?? [])).toEqual([snapshot])
      f.state.due = true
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
      // ACF: the websearch gate is modelTools' `websearch` input now (#64515); its single read is pinned in
      // SessionContext.select (end of file).
      const hidden = yield* f.hidden(event)
      // One read is CP-ocp-111's; a top-level session's request does not keep interlink_parent.
      expect(f.state.gets).toBe(2)
      expect(event.tools.interlink_parent).toBeUndefined()
      expect(Object.keys(event.tools).filter((name) => !hidden.has(name))).not.toContain("websearch")
      expect(event.options.textVerbosity).toBe("high")
      expect(JSON.stringify(event.messages)).toBe(before)
      expect(event.tail).toEqual([])
      expect(f.state.zero).toBe(0)
    }),
  )
})

// ACF: T-17's exact-once websearch check, on the production path. B's WebSearchTool callback read the provider once per
// request. Since upstream #64515 (007afb1b0c) the one read is SessionContext.select's, which hands it to modelTools. The
// fixture above cannot count that read (its `hidden` helper makes the call itself), so this selects through the real
// SessionContext on the plugin runner layer, with the real WebSearch service wrapped only to count `available()`. A
// double read, or none, in select fails it; so does a select that ignores the answer it read.
const websearchReads = { count: 0 }
const selecting = testEffect(
  makePluginRunnerTestLayer([
    WebSearch.node.replace(
      WebSearch.node.mapLayer((base) =>
        Layer.effect(
          WebSearch.Service,
          Effect.map(WebSearch.Service, (search) => ({
            ...search,
            available: () =>
              Effect.suspend(() => {
                websearchReads.count++
                return search.available()
              }),
          })),
        ).pipe(Layer.provide(base)),
      ),
    ),
    // select fails as upstream's own runner tests have it: the policy model is then the session's own ref.
    SessionRunnerModel.node.replace(
      Layer.mock(SessionRunnerModel.Service, {
        select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
      }),
    ),
  ]),
)

describe("CP-ocp-075 T-17 websearch availability on the real SessionContext.select path", () => {
  for (const configured of [true, false])
    selecting.effect(
      `${configured ? "a configured provider" : "no provider"}: select reads availability once and applies it`,
      () =>
        Effect.gen(function* () {
          const agents = yield* Agent.Service
          const registry = yield* Tool.Service
          const search = yield* WebSearch.Service
          const sessions = yield* Session.Service
          const where = yield* Location.Service
          yield* agents.transform((editor) =>
            editor.update(Agent.defaultID, (agent) => {
              agent.mode = "primary"
            }),
          )
          yield* registry.transform((editor) => {
            editor.add({
              name: "websearch",
              description: "Direct websearch",
              input: Schema.Struct({}),
              output: Schema.String,
              options: { codemode: false },
              execute: () => Effect.succeed({ output: "websearch" }),
            })
          })
          if (configured)
            yield* search.transform((editor) =>
              editor.add({ id: WebSearch.ID.make("exa"), name: "Exa", execute: () => Effect.succeed([]) }),
            )
          const session = yield* sessions.create({
            model: Model.Ref.make({ providerID: Provider.ID.make("openai"), id: Model.ID.make("gpt-6.1-sol") }),
            location: Location.Ref.make({ directory: where.directory, workspaceID: where.workspaceID }),
          })

          websearchReads.count = 0
          const selected = yield* (yield* SessionContextService.Service).select(session.id)

          // Once per selection: not twice, and not skipped.
          expect(websearchReads.count).toBe(1)
          // And that one read decides what the model is offered.
          const offered = selected.tools.definitions.map((tool) => tool.name)
          expect(offered.includes("websearch")).toBe(configured)
        }),
    )
})

// CP-ocp-103 (ISC 308): a Location with Interlink off sends exactly what a build without the Interlink builtin sends,
// although the builtin is in the roster. Bun runs a file's tests in order: the first two record, the third compares.
const requestBytes = new Map<Interlink, string[]>()
const recordRequests = (interlink: Interlink) =>
  Effect.gen(function* () {
    const f = yield* fixture("open", false, interlink)
    const bytes: string[] = []
    for (const item of [cases[0], cases[1]])
      for (const policy of ["allow", "refuse"] as const) {
        const event = yield* f.run(f.request(item, policy))
        // Each test has its own temporary directory, which the base prompt names; that name is not a difference.
        bytes.push(
          JSON.stringify({
            system: event.system,
            messages: event.messages,
            tail: event.tail,
            tools: event.tools,
            options: event.options,
          }).replace(/opencode-core-test-[A-Za-z0-9]+/g, "opencode-core-test-*"),
        )
      }
    requestBytes.set(interlink, bytes)
    return bytes
  })

describe("CP-ocp-103 T-17: a Location with Interlink off sends the request a build without it sends", () => {
  it.effect("records the requests of a build without the Interlink builtin", () =>
    recordRequests("absent").pipe(Effect.asVoid),
  )
  it.effect("records the requests with Interlink on (confusable control)", () =>
    recordRequests("on").pipe(Effect.asVoid),
  )
  it.effect("Interlink off: byte-equal to the build without it; on differs", () =>
    Effect.gen(function* () {
      const off = yield* recordRequests("off")
      const absent = requestBytes.get("absent")
      const on = requestBytes.get("on")
      expect(absent).toBeDefined()
      expect(on).toBeDefined()
      expect(off).toEqual(absent!)
      expect(on).not.toEqual(absent!)
    }),
  )
})

// ACF: CP-ocp-113 K-T-T17 (a), (b): a never-joined Location (Interlink on, no enrolment fact) and an off one send the
// request bytes this file captured at the base, the line K merges into without K (first acf-main-v2 7881876820;
// re-captured at 498f09363a, whose CP-ocp-123 changed the interlink tool's description, and at the v2.4.3 merge line
// b418ce8acc), committed beside it as
// `session-refusal-builtins.t17-base.json`. The capture ran this file there with only this block selected
// (`-t "K-T-T17"`) and ACF_CAPTURE_T17_REQUESTS=<absolute file>. The machine's temporary root is masked (it names
// the user's folder and differs between machines); the bytes are the capturing platform's (a tool's description
// names the platform, and the plan folder's separators are its own), so each platform compares with its own base:
// Windows' file above, and Linux's `session-refusal-builtins.t17-base.linux.json`, captured the same way on Linux.
// A platform with no base skips. The assembled stage still re-checks it on the real composition (CP-ocp-113 15.1).
const t17Capture = process.env.ACF_CAPTURE_T17_REQUESTS
const t17Files: Record<string, string> = {
  win32: "session-refusal-builtins.t17-base.json",
  linux: "session-refusal-builtins.t17-base.linux.json",
}
const t17File: string | undefined = t17Files[process.platform]
const t17Root = realpathSync(os.tmpdir())
const t17Mask = (bytes: string) =>
  [JSON.stringify(t17Root).slice(1, -1), t17Root, t17Root.replaceAll("\\", "/")].reduce(
    (text, root) => text.split(root).join("<tmp>"),
    bytes,
  )
const decodeT17 = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      base: Schema.String,
      platform: Schema.String,
      on: Schema.Array(Schema.String),
      off: Schema.Array(Schema.String),
    }),
  ),
)
const t17Base =
  t17Capture === undefined && t17File !== undefined
    ? decodeT17(readFileSync(path.join(import.meta.dir, t17File), "utf8"))
    : undefined
describe.skipIf(t17Capture === undefined && t17Base === undefined)(
  "CP-ocp-113 K-T-T17: a never-joined and an off Location send the base's request bytes",
  () => {
    it.effect("K-T-T17 (a), (b): byte-equal to the base's; the linked paragraph in one request is a difference", () =>
      Effect.gen(function* () {
        const on = (yield* recordRequests("on")).map(t17Mask)
        const off = (yield* recordRequests("off")).map(t17Mask)
        if (t17Capture !== undefined) {
          const captured = { base: "b418ce8acc", platform: process.platform, on, off }
          writeFileSync(t17Capture, JSON.stringify(captured, null, 2) + "\n", "utf8")
          return
        }
        const base = t17Base!
        expect(base.platform).toBe(process.platform)
        expect(on).toEqual([...base.on])
        expect(off).toEqual([...base.off])
        // The comparison covers the interlink tool's own description, and sees the linked paragraph added to it.
        const plain = JSON.stringify(InterlinkText.description).slice(1, -1)
        const at = on.findIndex((bytes) => bytes.includes(plain))
        expect(at).toBeGreaterThanOrEqual(0)
        const joined = JSON.stringify([InterlinkText.description, "", InterlinkText.remoteParagraph].join("\n"))
        const changed = on.map((bytes, index) => (index === at ? bytes.replace(plain, joined.slice(1, -1)) : bytes))
        expect(changed).not.toEqual([...base.on])
      }),
    )
  },
)
