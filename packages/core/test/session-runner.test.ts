import { describe, expect, spyOn, test } from "bun:test"
import path from "node:path"
import { Global } from "@opencode/util/global"
import { KV } from "@opencode/core/kv"
import { SessionContext } from "@opencode/core/session/context"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { InstructionBlobTable } from "@opencode/core/session/sql"
import { tmpdirScoped } from "./fixture/tmpdir"
import { tempGlobalLayer } from "./fixture/global"
import {
  AIError,
  CacheHint,
  CompactionPart,
  CompactionCheckpointResponse,
  ContentPolicyError,
  HttpContext,
  LLMEvent,
  type LLMRequest,
  Message,
  SystemPart,
  LanguageModel,
  ToolFailure,
  TransportError,
  InvalidProviderOutputError,
  InvalidRequestError,
  RateLimitError,
  UnknownProviderError,
  Usage,
  type UserMessage,
} from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols/openai-chat"
import { AnthropicMessages, OpenAIResponses } from "@opencode/ai/protocols"
import { TestLLM, compileRequest } from "@opencode/ai/testing"
import { RequestExecutor } from "@opencode/ai/route"
import type { SessionHooks, SessionRequestMessage } from "@opencode/plugin/effect/session"
import type { PresentedMessage, Reading } from "@opencode/plugin/effect/acf-context"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextLabelMap } from "@opencode/core/acf/context/label-map"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextOwnership } from "@opencode/core/acf/context/ownership"
import { ContextPresentation } from "@opencode/core/acf/context/presentation"
import { ContextHandover } from "@opencode/core/acf/context/handover"
import { ContextStore } from "@opencode/core/acf/context/store"
import { ContextFixture } from "./acf/context/fixture"
import { registerCacheAnchorTests } from "./acf/context/cache-anchor-runner"
import { registerWithdrawTests } from "./acf/notice/withdraw-runner"
import { template as contextTemplate } from "./acf/context/suite"
import { Database } from "@opencode/core/database/database"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { Event } from "@opencode/schema/event"
import { App } from "@opencode/core/app"
import { Permission } from "@opencode/core/permission"
import { EventSequenceTable, EventTable } from "@opencode/core/event/sql"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { Form } from "@opencode/core/form"
import { Job } from "@opencode/core/job"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Snapshot } from "@opencode/core/snapshot"
import { SessionEvent } from "@opencode/core/session/event"
import { StepFailedError } from "@opencode/core/session/error"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionHistory } from "@opencode/core/session/history"
import { InstructionState } from "@opencode/core/session/instruction-state"
import { SessionRetrySettings } from "@opencode/core/session/retry-settings"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionNotice } from "@opencode/core/session/notice"
import { SessionContentFilter } from "@opencode/core/session/content-filter"
import { TuiEvent } from "@opencode/schema/tui-event"
import { SessionRevert } from "@opencode/core/session/revert"
import { SessionSnapshot } from "@opencode/core/session/snapshot-coverage"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionSearch } from "@opencode/core/session/search"
import { SessionSearchIndex } from "@opencode/core/session/search-index"
import { Money } from "@opencode/schema/money"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionRunCoordinator } from "@opencode/core/session/run-coordinator"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionRunnerLLM } from "@opencode/core/session/runner/llm"
import { MAX_STEPS_PROMPT } from "@opencode/core/session/runner/max-steps"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { toLLMMessagesWithSources } from "@opencode/core/session/runner/to-llm-message"
import { SessionUsage } from "@opencode/core/session/usage"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginPromise } from "@opencode/core/plugin/promise"
import { OptimizePlugin } from "@opencode/core/plugin/optimize"
import { IdentityPlugin } from "@opencode/core/plugin/identity"
import { PlanPlugin } from "@opencode/core/plugin/plan"
import { AcfDelegation } from "@opencode/core/acf/delegation/plugin"
import { DelegationText } from "@opencode/core/acf/delegation/text"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { QuestionTool } from "@opencode/core/tool/plugin/question"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { Document, Info } from "@opencode/schema/config"
import { ConfigCompaction } from "@opencode/schema/config/compaction"
import { Tool } from "@opencode/core/tool"
import type { Info as ToolInfo } from "@opencode/schema/tool"
import { InstructionStateTable, SessionInboxTable, SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { InstructionEntry } from "@opencode/core/session/instruction-entry"
import { SessionStore } from "@opencode/core/session/store"
import { SessionTransfer } from "@opencode/core/session/transfer"
import { Instructions } from "@opencode/core/instructions/index"
import { InstructionBuiltIns } from "@opencode/core/instructions/builtins"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { SkillInstructions } from "@opencode/core/skill/instructions"
import { ReferenceInstructions } from "@opencode/core/reference/instructions"
import { McpInstructions } from "@opencode/core/mcp/instructions"
import { SessionSystemPrompt } from "@opencode/core/session/system-prompt"
import { ID, Model } from "@opencode/core/model"
import { Location } from "@opencode/core/location"
import { Provider } from "@opencode/core/provider"
import { Skill } from "@opencode/schema/skill"
import {
  Cause,
  Context,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Queue,
  Schema,
  Scope,
  Stream,
  Tracer,
} from "effect"
import { TestClock } from "effect/testing"
import { and, asc, desc, eq, sql } from "drizzle-orm"
import { testEffect } from "./lib/effect"
import { promptLocationNode } from "./fixture/prompt-location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Expected } from "./lib/session-message"
import { SessionRecentText } from "@opencode/core/session/recent-text"
import { permissionLayer } from "./lib/permission"
import { agentHost, modelHost, host, noProviders } from "./plugin/host"
import { CodeModeInstructions } from "@opencode/core/codemode/instructions"

const emptyCodeMode = `${CodeModeInstructions.render({ total: 0, namespaces: [] })}\n\n`
const INCOMPLETE_STREAM_CONTINUATION =
  "The previous response was interrupted. Continue from where you left off without repeating completed content."
const requestOnly = (message: Message | undefined) =>
  message !== undefined && "requestOnly" in message && message.requestOnly === true
const hookMetadata = (message: SessionRequestMessage) => message.metadata
type ToolBarrier = {
  readonly count: number
  readonly started: Deferred.Deferred<void>
  readonly release: Deferred.Deferred<void>
  active: number
  maxActive: number
}
class LLMRequests extends Context.Service<LLMRequests, LLMRequest[]>()("test/LLMRequests") {}
const testLLM = Layer.unwrap(
  Effect.sync(() => {
    const requests: LLMRequest[] = []
    return TestLLM.testLayer({
      fallback: [],
      transformRequest: (request) => {
        const transformed = {
          ...request,
          system: request.system.map((part) => ({
            ...part,
            text: part.text.replace(emptyCodeMode, ""),
          })),
          tools: request.tools.filter((tool) => tool.name !== "execute"),
        }
        requests.push(transformed)
        return transformed
      },
    }).pipe(Layer.merge(Layer.succeed(LLMRequests, requests)))
  }),
)
type ModelLimit = { readonly context: number; readonly input?: number; readonly output: number }
const defaultModelLimit = { context: 200_000, output: 32_000 }
const modelLimits = new Map<string, ModelLimit>()
const testModel = (id: string, limit: ModelLimit = defaultModelLimit) => {
  modelLimits.set(id, limit)
  return LanguageModel.make({ id, provider: "fake", route: OpenAIChat.route })
}
const model = testModel("fake-model")
const defaultSystem = SessionSystemPrompt.make([])
const identity = (providerID: string, id: string) =>
  ["# Your Model", `- Name: ${id}`, `- Provider ID: ${providerID}`, `- Model ID: ${id}`].join("\n")
const fakeIdentity = identity("fake", "fake-model")
const replacementIdentity = identity("fake", "replacement")
const gptIdentity = identity("openai", "gpt-5")
const replacementModel = testModel("replacement")
const compactModel = testModel("compact", { context: 4_000, output: 50 })
const fullOutputModel = testModel("full-output", { context: 262_144, output: 262_144 })
const unknownContextModel = testModel("unknown-context", { context: 0, output: 32_000 })
const undersizedContextModel = testModel("undersized-context", { context: 1, output: 1_000 })
const recoveryModel = testModel("recovery", { context: 200_000, output: 1_000 })
const fittedOutputModel = testModel("fitted-output", { context: 100_000, output: 64_000 })
const smallWindowModel = testModel("small-window", { context: 64_000, output: 16_000 })
const largeOutputModel = testModel("large-output", { context: 1_000_000, output: 1_000_000 })

test("calculates step cost using the matching context tier", () => {
  expect(
    SessionUsage.calculateCost(
      [
        {
          input: Money.USDPerMillionTokens.make(1),
          output: Money.USDPerMillionTokens.make(2),
          cache: {
            read: Money.USDPerMillionTokens.make(0.1),
            write: Money.USDPerMillionTokens.make(0.5),
          },
        },
        {
          tier: { type: "context", size: 100 },
          input: Money.USDPerMillionTokens.make(3),
          output: Money.USDPerMillionTokens.make(4),
          cache: {
            read: Money.USDPerMillionTokens.make(0.2),
            write: Money.USDPerMillionTokens.make(0.6),
          },
        },
      ],
      { input: 80, output: 10, reasoning: 2, cache: { read: 20, write: 1 } },
    ),
  ).toBeCloseTo(0.0002926)
})

test("ignores malformed model cost fields", () => {
  const costs = [
    {
      input: Money.USDPerMillionTokens.make(3),
      output: Money.USDPerMillionTokens.make(15),
      cache: {
        read: Money.USDPerMillionTokens.make(0.3),
        write: Money.USDPerMillionTokens.make(3.75),
      },
    },
  ]
  Object.assign(costs[0], { input: {} })

  expect(
    SessionUsage.calculateCost(costs, {
      input: 1_000_000,
      output: 100_000,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    }),
  ).toBe(Money.USD.make(1.5))
})

test("does not apply an ineligible tier without base pricing", () => {
  expect(
    SessionUsage.calculateCost(
      [
        {
          tier: { type: "context", size: 100 },
          input: Money.USDPerMillionTokens.make(3),
          output: Money.USDPerMillionTokens.make(4),
          cache: {
            read: Money.USDPerMillionTokens.make(0.2),
            write: Money.USDPerMillionTokens.make(0.6),
          },
        },
      ],
      { input: 80, output: 10, reasoning: 2, cache: { read: 20, write: 0 } },
    ),
  ).toBe(Money.USD.zero)
})

const resolvesModel: Effect.Effect<void, SessionRunnerModel.Error> = Effect.void

const makeRunnerState = (compaction?: SessionRunnerModel.Resolved["compaction"]) => {
  let toolBarrier: ToolBarrier | undefined
  const releaseTools = (barrier: ToolBarrier) =>
    Effect.sync(() => {
      if (toolBarrier === barrier) toolBarrier = undefined
    }).pipe(Effect.andThen(Deferred.succeed(barrier.release, undefined)), Effect.asVoid)
  return {
    currentModel: model,
    snapshotEnabled: false,
    snapshotError: false,
    snapshotCode: "prepare" as NonNullable<Snapshot.Error["code"]>,
    snapshotScope: String(crypto.randomUUID()),
    compaction,
    replacementCompaction: undefined as SessionRunnerModel.Resolved["compaction"],
    isolated: false,
    client: testLLM,
    notices: undefined as SessionRunnerModel.Resolved["notices"],
    replacementNotices: undefined as SessionRunnerModel.Resolved["notices"],
    attachedEnabled: false,
    attachedRunning: false,
    attachedReadFailure: false,
    attachedReads: 0,
    delegationReads: 0,
    noticeFailure: undefined as string | undefined,
    noticeFailures: 0,
    // A second resolvable model with its own route, for fallbacks that `replacement` (OpenAI Chat) cannot stand for.
    fallbackModel: undefined as typeof model | undefined,
    modelResolveHook: resolvesModel,
    systemBaseline: "Initial context",
    systemRemoved: false,
    systemUnavailable: false,
    systemLoadHook: Effect.void,
    activationHook: Effect.void,
    selectionHook: Effect.void,
    skillBaselines: new Map<Agent.ID, string>(),
    authorizations: new Array<Tool.Context>(),
    executions: new Array<string>(),
    closedTransports: new Array<Session.ID>(),
    spans: new Array<Tracer.NativeSpan>(),
    blockTools: (count = 1) =>
      Effect.acquireRelease(
        Effect.all({ started: Deferred.make<void>(), release: Deferred.make<void>() }).pipe(
          Effect.map((deferreds) => {
            const barrier = { count, ...deferreds, active: 0, maxActive: 0 }
            toolBarrier = barrier
            return barrier
          }),
        ),
        releaseTools,
      ).pipe(
        Effect.map((barrier) => ({
          started: Deferred.await(barrier.started),
          release: releaseTools(barrier),
          maxActive: Effect.sync(() => barrier.maxActive),
        })),
      ),
    awaitToolBarrier: Effect.suspend(() => {
      const barrier = toolBarrier
      if (!barrier) return Effect.void
      barrier.active++
      barrier.maxActive = Math.max(barrier.maxActive, barrier.active)
      return (barrier.active === barrier.count ? Deferred.succeed(barrier.started, undefined) : Effect.void).pipe(
        Effect.andThen(Deferred.await(barrier.release)),
        Effect.ensuring(Effect.sync(() => barrier.active--)),
      )
    }),
  }
}

class RunnerState extends Context.Service<RunnerState, ReturnType<typeof makeRunnerState>>()("test/SessionRunner") {}

const permissionFail = {
  name: "permission_fail",
  description: "Reject a permission",
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  execute: () =>
    new ToolFailure({
      message: "Permission denied: edit",
      error: new Permission.BlockedError({
        rules: [],
        permission: "edit",
        resources: ["src/index.ts"],
      }),
    }),
}
const permission = permissionLayer()
const transformTools = (registry: Tool.Interface, tools: Readonly<Record<string, ToolInfo>>, options?: Tool.Options) =>
  registry.transform((editor) =>
    Object.entries(tools).forEach(([name, tool]) => editor.add({ ...tool, name, options: options ?? tool.options })),
  )
const kernel = Layer.unwrap(
  Effect.map(RunnerState, (state) => {
    const modelTransport = Layer.succeed(
      SessionModelTransport.Service,
      SessionModelTransport.Service.of({
        bind: () => ({ execute: () => Effect.die("Unexpected WebSocket execution") }),
        close: (sessionID) => Effect.sync(() => state.closedTransports.push(sessionID)),
        closeAll: Effect.void,
      }),
    )
    const echo = Layer.effectDiscard(
      Tool.Service.use((registry) =>
        transformTools(
          registry,
          {
            echo: {
              name: "echo",
              description: "Echo text",
              input: Schema.Struct({ text: Schema.String }),
              output: Schema.Struct({ text: Schema.String }),
              execute: ({ text }, context) =>
                Effect.gen(function* () {
                  state.authorizations.push(context)
                  state.executions.push(text)
                  yield* state.awaitToolBarrier
                  return { output: { text }, content: text }
                }),
            },
            defect: {
              name: "defect",
              description: "Fail unexpectedly",
              input: Schema.Struct({}),
              output: Schema.Struct({}),
              execute: () => state.awaitToolBarrier.pipe(Effect.andThen(Effect.die("unexpected tool defect"))),
            },
            storefail: {
              name: "storefail",
              description: "Produce output that cannot be persisted",
              input: Schema.Struct({}),
              output: Schema.Struct({}),
              execute: () => Effect.succeed({ output: {} }),
            },
          },
          { codemode: false },
        ),
      ),
    )
    const echoNode = makeLocationNode({ name: "test/session-runner-tools", layer: echo, deps: [Tool.node] })
    const models = Layer.mock(SessionRunnerModel.Service)({
      select: (session) =>
        Effect.sync(() => {
          const selected = session.model?.id === "replacement" ? replacementModel : state.currentModel
          return {
            info: Model.Info.default(Provider.ID.make(selected.provider), Model.ID.make(selected.id)),
            variant: session.model?.variant,
          }
        }),
      resolve: (session) =>
        state.modelResolveHook.pipe(
          Effect.map(() => {
            const fallback =
              state.fallbackModel !== undefined &&
              String(session.model?.providerID) === String(state.fallbackModel.provider) &&
              String(session.model?.id) === String(state.fallbackModel.id)
                ? state.fallbackModel
                : undefined
            const selected = session.model?.id === "replacement" ? replacementModel : (fallback ?? state.currentModel)
            return SessionRunnerModel.resolved(selected, {
              capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
              cost: [],
              limit: modelLimits.get(String(selected.id)) ?? defaultModelLimit,
              variant: session.model?.variant,
              notices:
                selected === replacementModel || selected === fallback ? state.replacementNotices : state.notices,
              compaction:
                selected === replacementModel || selected === fallback
                  ? (state.replacementCompaction ?? state.compaction)
                  : state.compaction,
            })
          }),
        ),
    })
    const systemContextKey = Instructions.Key.make("test/context")
    const systemContext = Layer.mock(InstructionBuiltIns.Service, {
      load: () =>
        Effect.sync(() =>
          Instructions.make({
            key: systemContextKey,
            codec: Schema.toCodecJson(Schema.String),
            read: state.systemLoadHook.pipe(
              Effect.andThen(
                Effect.sync(() =>
                  state.systemUnavailable
                    ? Instructions.unavailable
                    : state.systemRemoved
                      ? Instructions.removed
                      : state.systemBaseline,
                ),
              ),
            ),
            render: {
              initial: String,
              changed: (_previous, current) => current,
              removed: () => "System context source removed: test/context",
            },
          }),
        ).pipe(Effect.tap(() => state.selectionHook)),
    })
    const instructionContext = Layer.mock(InstructionDiscovery.Service, {
      project: true,
      global: true,
      claude: true,
      load: () => Effect.succeed(Instructions.empty),
    })
    const skillInstructions = Layer.mock(SkillInstructions.Service, {
      load: (policy) => {
        // `setup` tags each agent's ruleset with a `skill` rule naming that agent.
        const baseline = Permission.Policy.relevant(policy, "skill")
          .map((rule) => state.skillBaselines.get(Agent.ID.make(rule.resource)))
          .findLast((text) => text !== undefined)
        return Effect.succeed(
          baseline === undefined
            ? Instructions.empty
            : Instructions.make({
                key: Instructions.Key.make("test/skill-guidance"),
                codec: Schema.toCodecJson(Schema.String),
                read: Effect.succeed(baseline),
                render: {
                  initial: String,
                  changed: (_previous, current) => current,
                  removed: () => "Skill guidance removed",
                },
              }),
        )
      },
    })
    const referenceInstructions = Layer.mock(ReferenceInstructions.Service, {
      load: () => Effect.succeed(Instructions.empty),
    })
    const mcpInstructions = Layer.mock(McpInstructions.Service, { load: () => Effect.succeed(Instructions.empty) })
    const documents = [
      new Document({
        type: "document",
        info: new Info({
          compaction: new ConfigCompaction.Info({
            buffer: 3_000,
            keep: new ConfigCompaction.Keep({ tokens: 1_000 }),
          }),
        }),
      }),
    ]
    // ACF: CP-ocp-117. Attached return is always on, so the configuration no longer carries a switch; `attachedEnabled`
    // only selects the fake run below.
    const config = Layer.effect(Config.Service, Config.Service.pipe(Effect.provide(Config.testLayer(documents))))
    // Keep native Job behavior for the upstream background/idle scenarios; only attached-return controls fake a run.
    const jobs = Job.node.mapLayer((layer) =>
      Layer.effect(
        Job.Service,
        Effect.gen(function* () {
          const base = yield* Job.Service
          return Job.Service.of({
            ...base,
            version: () => (state.attachedEnabled ? 0 : base.version()),
            liveVersion: () => (state.attachedEnabled ? 0 : base.liveVersion()),
            get: (id) =>
              Effect.suspend(() => {
                if (!state.attachedEnabled) return base.get(id)
                if (id !== sessionID) return Effect.undefined
                state.attachedReads++
                if (state.attachedReadFailure) return Effect.die(new Error("Injected attached-status read failure"))
                return Effect.succeed(
                  state.attachedRunning
                    ? {
                        id,
                        type: "subagent",
                        status: "running" as const,
                        started_at: 0,
                        generation: 1,
                      }
                    : undefined,
                )
              }),
            live: Effect.suspend((): typeof base.live =>
              !state.attachedEnabled
                ? base.live
                : Effect.succeed(
                    state.attachedRunning
                      ? [
                          {
                            id: sessionID,
                            generation: 1,
                            status: "running" as const,
                            recovery: {
                              kind: "subagent" as const,
                              parentSessionID: otherSessionID,
                              childSessionID: sessionID,
                              agent: "build",
                              description: "fixture run",
                              since: -1,
                            },
                            outcome: Effect.never,
                          },
                        ]
                      : [],
                  ),
            ),
            pendingBackground: Effect.suspend(() =>
              state.attachedEnabled ? Effect.succeed([]) : base.pendingBackground,
            ),
          })
        }),
      ).pipe(Layer.provide(layer)),
    )
    const persistentBus = Bus.configured({ persist: true }).mapLayer((layer) =>
      Layer.effect(
        Bus.Service,
        Effect.gen(function* () {
          const base = yield* Bus.Service
          const publish: Bus.Interface["publish"] = (definition, data, options) => {
            if (state.noticeFailure && definition.type === SessionEvent.Synthetic.type) {
              const payload = Schema.decodeUnknownOption(SessionEvent.Synthetic.data)(data)
              const marker = Option.isSome(payload) ? SessionNotice.marker(payload.value.metadata) : undefined
              if (marker?.producer === "opencode" && marker.key.startsWith(state.noticeFailure)) {
                state.noticeFailures++
                return Effect.die(new Error(`Injected host notice store failure: ${state.noticeFailure}`))
              }
            }
            return base.publish(definition, data, options)
          }
          return Bus.Service.of({ ...base, publish })
        }),
      ).pipe(Layer.provide(layer)),
    )
    const promptModels = Layer.mock(Model.Service, {
      get: () => Effect.undefined,
      all: () => Effect.succeed([]),
      available: () => Effect.succeed([]),
      default: () => Effect.undefined,
      small: () => Effect.undefined,
    })
    const replacements: LayerNode.Replacements = [
      Snapshot.node.replace(
        Layer.effect(
          Snapshot.Service,
          Effect.gen(function* () {
            const noop = yield* Snapshot.Service.pipe(Effect.provide(Snapshot.noopLayer))
            return Snapshot.Service.of({
              ...noop,
              get scopeKey() {
                return state.snapshotScope
              },
              isEnabled: () => state.snapshotEnabled,
              capture: () =>
                !state.snapshotEnabled
                  ? noop.capture()
                  : state.snapshotError
                    ? Effect.fail(
                        new Snapshot.Error({
                          operation: "capture",
                          code: state.snapshotCode,
                          message: "fixture snapshot failure",
                        }),
                      )
                    : Effect.succeed(Snapshot.ID.make("healthy")),
            })
          }),
        ),
      ),
      LayerNodePlatform.llmClient.replace(state.client),
      SessionRunnerModel.node.replace(models),
      InstructionBuiltIns.node.replace(systemContext),
      InstructionDiscovery.node.replace(instructionContext),
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
      SkillInstructions.node.replace(skillInstructions),
      ReferenceInstructions.node.replace(referenceInstructions),
      Permission.node.replace(permission),
      Config.node.replace(config),
      Job.node.replace(jobs),
      Bus.node.replace(persistentBus),
      PluginSupervisor.node.replace(Layer.empty),
      Plugin.node.replace(Layer.mock(Plugin.Service, { awaitActivation: Effect.suspend(() => state.activationHook) })),
      SessionModelTransport.node.replace(modelTransport),
      ...(state.isolated ? [Global.node.replace(tempGlobalLayer)] : []),
    ]
    const runnerLayer = AppNodeBuilder.build(SessionRunnerLLM.node, [
      ...replacements,
      McpInstructions.node.replace(mcpInstructions),
    ])
    const execution = Layer.effect(
      SessionExecution.Service,
      Effect.gen(function* () {
        const sessionRunner = yield* SessionRunner.Service
        function drain(sessionID: Session.ID, at: SessionRunner.Position): Effect.Effect<void, SessionRunner.RunError> {
          return sessionRunner
            .drain({ sessionID, at })
            .pipe(Effect.flatMap((result) => (result._tag === "Complete" ? Effect.void : drain(sessionID, result.at))))
        }
        const coordinator = yield* SessionRunCoordinator.make<Session.ID, SessionRunner.RunError>({
          drain: (sessionID, force) => drain(sessionID, { _tag: "Fresh", forced: force }),
        })
        return SessionExecution.Service.of({
          active: coordinator.active,
          isActive: coordinator.isActive,
          isStopping: coordinator.isStopping,
          closing: coordinator.closing,
          resume: coordinator.run,
          wake: coordinator.wake,
          interrupt: (sessionID) => coordinator.interrupt(sessionID),
          awaitIdle: coordinator.awaitIdle,
        })
      }),
    ).pipe(
      Layer.provide(runnerLayer),
      Layer.provide(
        Layer.succeed(
          Tracer.Tracer,
          Tracer.make({
            span(options) {
              const span = new Tracer.NativeSpan(options)
              state.spans.push(span)
              return span
            },
          }),
        ),
      ),
      Layer.orDie,
    )
    return AppNodeBuilder.build(
      LayerNode.group([
        Database.node,
        Bus.node,
        Form.node,
        SessionProjector.node,
        SessionStore.node,
        SessionInbox.node,
        Agent.node,
        Model.node,
        Tool.node,
        PluginHooks.node,
        Job.node,
        echoNode,
        SessionRunnerModel.node,
        InstructionBuiltIns.node,
        InstructionDiscovery.node,
        InstructionEntry.node,
        SkillInstructions.node,
        ReferenceInstructions.node,
        Config.node,
        Snapshot.node,
        SessionCompaction.node,
        SessionRetrySettings.node,
        SessionContentFilter.node,
        LayerNodePlatform.llmClient,
        SessionRunnerLLM.node,
        SessionExecution.node,
        Session.node,
        SessionTransfer.node,
        SessionContext.node,
        ContextOwners.node,
        ContextStore.node,
        KV.node,
        Global.node,
      ]),
      [
        ...replacements,
        LocationServiceMap.node.replace(promptLocationNode),
        Model.node.replace(promptModels),
        SessionExecution.node.replace(execution),
      ],
    )
  }),
)
const makeLayer = (isolated = false, client = testLLM) =>
  kernel.pipe(
    Layer.provideMerge(Layer.sync(RunnerState, () => Object.assign(makeRunnerState(), { isolated, client }))),
    Layer.provideMerge(client),
  )
const layer = makeLayer()
const it = testEffect(layer)
const sessionID = Session.ID.make("ses_runner_test")
const otherSessionID = Session.ID.make("ses_runner_other")

const insertSession = (id: Session.ID, parentID?: Session.ID) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db
      .insert(SessionTable)
      .values({
        id,
        parent_id: parentID,
        project_id: Project.ID.global,
        slug: id,
        directory: "/project",
        title: "test",
        version: "test",
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
  })

const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  const bus = yield* Bus.Service
  const sessionInbox = yield* SessionInbox.Service
  const agents = yield* Agent.Service
  const models = yield* Model.Service
  const hooks = yield* PluginHooks.Service
  const pluginHost = host({
    agent: agentHost(agents),
    model: modelHost(models),
    provider: noProviders,
    session: { hook: (name, callback) => hooks.register("session", name, callback) },
  })
  yield* Effect.forEach(OptimizePlugin.Plugins, (plugin) => plugin.effect(pluginHost), {
    discard: true,
  })
  yield* IdentityPlugin.Plugin.effect(pluginHost)
  yield* agents.transform((editor) => {
    editor.update(Agent.ID.make("build"), (agent) => {
      agent.mode = "primary"
    })
    // Skill instructions receive only a ruleset, so tag each agent with a rule naming itself for the mock.
    for (const id of ["build", "reviewer"]) {
      editor.update(Agent.ID.make(id), (agent) => {
        agent.permissions.push({ action: "skill", resource: id, effect: "allow" })
      })
    }
  })
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* insertSession(sessionID)
  const state = yield* RunnerState
  const session = yield* Session.Service
  const llm = yield* TestLLM.Test
  const requests = yield* LLMRequests
  const admit = (text: string) => session.prompt({ sessionID, text, resume: false })
  const resume = session.resume(sessionID)
  return Object.assign(state, {
    db,
    bus,
    sessionInbox,
    session,
    llm,
    requests,
    admit,
    resume,
    context: session.context(sessionID),
    messages: session.messages({ sessionID }),
    inbox: session.inbox(sessionID),
    runPrompt: Effect.fnUntraced(function* (text: string) {
      const message = yield* admit(text)
      yield* resume
      return message
    }),
    // Pause coordinated Session.resume at its first model request, not a direct runner drain.
    resumePaused: Effect.gen(function* () {
      const gate = yield* llm.gate()
      const run = yield* resume.pipe(Effect.forkChild)
      yield* gate.started
      return { finish: gate.release.pipe(Effect.andThen(Fiber.join(run))) }
    }),
  })
})

export type Scenario = Effect.Success<typeof setup>

const rebaselineSources = (s: Scenario) =>
  Instructions.make({
    key: Instructions.Key.make("test/context"),
    codec: Schema.toCodecJson(Schema.String),
    read: Effect.sync(() => s.systemBaseline),
    render: { initial: String, changed: (_previous, current) => current, removed: () => "removed" },
  })
const instructionRows = (messages: ReadonlyArray<PresentedMessage>) =>
  messages.filter(
    (message): message is SessionMessage.System =>
      message.type === "system" && message.metadata?.notice === "instructions",
  )
const requestText = (request: LLMRequest) =>
  request.messages
    .flatMap<Message["content"][number]>((message) => message.content)
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n")
const legacyInstructionNotice = (s: Scenario) =>
  Effect.gen(function* () {
    const store = yield* SessionStore.Service
    const seq = (yield* store.lastSeq(sessionID)) + 1
    const id = SessionMessage.ID.create()
    yield* s.db
      .insert(SessionMessageTable)
      .values({
        id,
        session_id: sessionID,
        type: "system",
        seq,
        data: { text: "Legacy tool compatibility", metadata: { notice: "legacy-tool" }, time: { created: 0 } },
      })
      .run()
      .pipe(Effect.orDie)
    yield* Bus.reserveSequence(s.db, sessionID, seq)
    return id
  })
const scenario = (
  name: string,
  body: (s: Scenario) => Effect.gen.Return<void, unknown, Layer.Success<typeof layer> | Scope.Scope>,
  timeout?: number,
) =>
  it.effect(
    name,
    Effect.gen(function* () {
      const s = yield* setup
      return yield* body(s)
    }),
    timeout,
  )
export type RunScenario = typeof scenario

test("S3: pruning the only ran call of a failed row preserves its unselected text and source", () => {
  const created = DateTime.makeUnsafe(0)
  const ref = Model.Ref.make({ providerID: Provider.ID.make("fake"), id: Model.ID.make("fake-model") })
  const message = SessionMessage.Assistant.make({
    id: SessionMessage.ID.make("msg_failed_before_prune"),
    type: "assistant",
    agent: Agent.defaultID,
    model: ref,
    finish: "error",
    error: { type: "provider.invalid-output", message: "Stream ended early" },
    time: { created, completed: created },
    content: [
      { type: "reasoning", text: "Private interrupted thought", native: { witness: "reasoning-state" } },
      { type: "text", text: "Before the call", native: { witness: "text-state" } },
      SessionMessage.AssistantTool.make({
        id: "only-ran-call",
        type: "tool",
        name: "echo",
        time: { created, ran: created, completed: created },
        state: { status: "completed", input: {}, content: [{ type: "text", text: "Pruned tool body" }] },
      }),
      { type: "text", text: "After the call" },
    ],
  })
  const rows = [{ seq: 1, message }]
  const record = {
    id: "prune-completed-call",
    kind: "dropItem" as const,
    target: { messageID: message.id, callID: "only-ran-call" },
  }
  const shown = ContextPresentation.render(
    rows,
    [
      {
        record,
        effective: record,
        owner: "icm",
        authorMessageID: message.id,
        authorSeq: 2,
        createdSeq: 3,
        supersedes: [],
      },
    ],
    { population: { lo: 1, hi: 3 }, lineage: new Map() },
  )
  const before = toLLMMessagesWithSources([message], ref)
  expect(before.messages.map((message) => message.role)).toEqual(["assistant", "tool"])
  const lowered = toLLMMessagesWithSources(
    shown.map((row) => row.message),
    ref,
  )
  expect(lowered.messages.map((message) => message.role)).toEqual(["assistant"])
  expect(lowered.messages[0]?.content).toMatchObject([
    { type: "text", text: "Before the call" },
    { type: "text", text: "After the call" },
  ])
  expect(
    lowered.messages[0]?.content.some((part) => "providerMetadata" in part && part.providerMetadata !== undefined),
  ).toBe(false)
  expect(lowered.sources).toEqual([message.id])
  expect(lowered.identities.get(lowered.messages[0]!)).toEqual({ row: message.id })
})

scenario("S11: search and read exclude model-hidden rows before taking a cursor or snippet", function* (s) {
  const search = yield* SessionSearch.Service.pipe(Effect.provide(SessionSearch.layer))
  const publish = (text: string, metadata?: Record<string, unknown>) =>
    s.bus
      .publish(SessionEvent.Synthetic, { sessionID, text, metadata })
      .pipe(Effect.map((event) => SessionMessage.ID.fromEvent(event.id)))
  const ref = { providerID: Provider.ID.make("fake"), id: Model.ID.make("fake-model") }
  const visible = yield* publish("ordinary synthetic")
  const note = yield* publish("vznotehidden", { acf: { userOnly: true } })
  const string = yield* publish("matched string control", { acf: { userOnly: "true" } })
  const numeric = yield* publish("matched numeric control", { acf: { userOnly: 1 } })
  const misplaced = yield* publish("matched top-level control", { userOnly: true })
  const prompt = yield* s.admit("vzpublicsearch")
  expect(yield* SessionInbox.promote(s.db, s.bus, sessionID, "input")).toBe(1)
  const [answer, ...refused] = yield* Effect.forEach(["accepted", "finish", "typed"] as const, (kind) =>
    Effect.gen(function* () {
      const id = SessionMessage.ID.create()
      yield* s.bus.publish(SessionEvent.Step.Started, {
        sessionID,
        assistantMessageID: id,
        agent: Agent.defaultID,
        model: ref,
        started: 0,
      })
      yield* s.bus.publish(SessionEvent.Text.Started, { sessionID, assistantMessageID: id, ordinal: 0 })
      yield* s.bus.publish(SessionEvent.Text.Ended, {
        sessionID,
        assistantMessageID: id,
        ordinal: 0,
        text: kind === "accepted" ? "Visible answer" : `vzrefusedhidden${kind}`,
      })
      if (kind === "accepted") {
        yield* s.bus.publish(SessionEvent.Step.Ended, {
          sessionID,
          assistantMessageID: id,
          finish: "stop",
          ...SessionUsage.record(Usage.from({ inputTokens: 1, outputTokens: 1 }), []),
        })
        return id
      }
      yield* s.bus.publish(SessionEvent.Step.Failed, {
        sessionID,
        assistantMessageID: id,
        finish: kind === "finish" ? "content-filter" : undefined,
        error: { type: kind === "typed" ? "provider.content-filter" : "unknown", message: "Blocked" },
      })
      return id
    }),
  )
  for (const full of [false, true]) {
    const first = yield* search.read({ sessionID, direction: "after", limit: 2, full })
    expect(first.messages.map((message) => message.messageID)).toEqual([visible, string])
    expect(first.newer).toBe(string)
    const next = yield* search.read({ sessionID, messageID: string, direction: "after", limit: 2, full })
    expect(next.messages.map((message) => message.messageID)).toEqual([numeric, misplaced])
    const latest = yield* search.read({ sessionID, direction: "before", limit: 2, full })
    expect(latest.messages.map((message) => message.messageID)).toEqual([prompt.id, answer])
    for (const direction of ["before", "after", "around"] as const) {
      for (const messageID of [note, ...refused])
        expect(yield* search.read({ sessionID, messageID, direction, full }).pipe(Effect.flip)).toMatchObject({
          _tag: "SessionSearch.MessageNotFoundError",
        })
    }
  }
  // Only the refused-assistant hits exercise the fetched-snippet filter. The index omits every synthetic,
  // so the note's absent search hit is an index control, not a witness for the reader's note predicate.
  yield* SessionSearchIndex.ensure(s.db)
  while (!(yield* SessionSearchIndex.buildChunk(s.db)).done) {}
  expect((yield* search.search({ query: "vzpublicsearch" })).results).toHaveLength(1)
  for (const query of ["vznotehidden", "vzrefusedhiddenfinish", "vzrefusedhiddentyped"])
    expect((yield* search.search({ query })).results).toEqual([])
})

describe("CP-ocp-097 pushed row labels", () => {
  const model = AnthropicMessages.route.model({ id: "claude-sonnet-4-5", provider: "fake" })
  const prompt = "Use the stored context"
  const answer = () => TestLLM.text("Fixture answer", "pushed-label-answer")
  const limit = Effect.gen(function* () {
    const agents = yield* Agent.Service
    yield* agents.transform((editor) =>
      editor.update(Agent.ID.make("build"), (agent) => {
        agent.steps = 1
      }),
    )
  })
  const textParts = (request: LLMRequest, id: SessionMessage.ID) =>
    request.messages.flatMap((message) =>
      message.id === id ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])) : [],
    )

  for (const item of [
    "context",
    "snapshot",
    "max-steps",
    "attached-zero",
    "two in one step",
    "interleaved skill",
  ] as const)
    scenario(`${item}: same label on the pushing step and the next load`, function* (s) {
      s.currentModel = model
      const owners = yield* ContextOwners.Service
      const context = yield* SessionContext.Service
      const registration = yield* owners.register("icm", ContextFixture.registration({ labels: contextTemplate }))
      const selection = yield* context.select(sessionID)
      const serving = yield* context.serving(selection.session)
      let gap: SessionMessage.ID | undefined
      if (item === "context") {
        const original = yield* s.bus.publish(SessionEvent.Synthetic, { sessionID, text: "Original context" })
        const enrolled = yield* owners.enroll({
          sessionID,
          parentID: selection.session.parentID,
          agent: selection.agent.id,
          model: serving.served.ref,
        })
        expect(enrolled?.owner).toBe("icm")
        const commit = yield* ContextCommit.make(() => Effect.void)
        expect(
          yield* commit.commit("icm", sessionID, {
            base: enrolled!.revision,
            author: { kind: "preparation" },
            records: [
              {
                id: "pushed-label-fixture",
                kind: "carrier",
                anchor: SessionMessage.ID.fromEvent(original.id),
                text: "Managed context",
              },
            ],
          }),
        ).toMatchObject({ ok: true })
        yield* registration.dispose()
      }
      if (item === "snapshot") {
        s.snapshotEnabled = true
        s.snapshotError = true
        yield* s.llm.push(answer())
        yield* s.runPrompt("Record an uncovered step")
        s.requests.length = 0
      }
      if (item === "max-steps" || item === "two in one step" || item === "interleaved skill") yield* limit
      if (item === "attached-zero" || item === "two in one step") {
        s.attachedRunning = true
        s.attachedEnabled = true
        const attached = yield* s.bus.publish(SessionEvent.Synthetic, {
          sessionID,
          text: "Attached work returned",
          metadata: { source: "subagent" },
        })
        if (item === "two in one step") {
          // The frozen v1 ordinal is deliberately far from the native count.
          yield* ContextLabelMap.write(s.db, sessionID, [
            { messageID: SessionMessage.ID.fromEvent(attached.id), ordinal: 42 },
          ])
        }
      }
      if (item === "interleaved skill") {
        // Session.skill can publish independently of the runner. Project the actual event after the actual load
        // so it counts on disk, but was not in the loaded transcript or pushed by the runner.
        const load = context.load
        const spy = spyOn(context, "load").mockImplementation((...args) =>
          load(...args).pipe(
            Effect.tap(() =>
              gap
                ? Effect.void
                : s.bus
                    .publish(SessionEvent.Skill.Activated, {
                      sessionID,
                      id: Skill.ID.make("fixture"),
                      name: Skill.Name.make("fixture"),
                      text: "Interleaved skill",
                    })
                    .pipe(
                      Effect.tap((event) =>
                        Effect.sync(() => {
                          gap = SessionMessage.ID.fromEvent(event.id)
                        }),
                      ),
                    ),
            ),
          ),
        )
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            spy.mockRestore()
          }),
        )
      }
      yield* s.llm.push(answer(), answer())
      yield* s.runPrompt(prompt)
      expect(s.requests).toHaveLength(1)
      const next = yield* SessionHistory.loadPresentedEntries(s.db, sessionID, serving.served.ref)
      const notices = next.entries.flatMap((row) =>
        row.message.type === "synthetic" && SessionNotice.is(row.message) ? [{ ...row, message: row.message }] : [],
      )
      const keys = notices.map(({ message }) => {
        const marker = SessionNotice.marker(message.metadata)!
        return marker.kind === "context" ? marker.producer : marker.key.split(":")[0]
      })
      expect(keys).toEqual(
        item === "context"
          ? ["acf.context"]
          : item === "two in one step"
            ? ["max-steps", "attached-zero"]
            : item === "interleaved skill"
              ? ["max-steps"]
              : [item],
      )
      const labels = notices.map(
        ({ message }) => next.presentation?.labels.find((label) => label.messageID === message.id)?.text,
      )
      expect(labels.every((label) => label?.startsWith("\n<icm-id>msg"))).toBe(true)
      if (item === "two in one step") {
        expect(labels).toEqual(["\n<icm-id>msg0044</icm-id>", "\n<icm-id>msg0045</icm-id>"])
      }
      if (item === "interleaved skill") {
        expect(gap).toBeDefined()
        expect(s.requests[0]!.messages.some((message) => message.id === gap)).toBe(false)
        expect(next.entries.find((row) => row.message.id === gap)?.seq).toBeLessThan(notices[0]!.seq)
        expect(next.presentation?.labels.some((label) => label.messageID === gap)).toBe(true)
      }
      yield* s.runPrompt("Load the same notices")
      expect(s.requests).toHaveLength(2)
      for (const [index, { message }] of notices.entries()) {
        const id = SessionMessage.ID.make(message.id)
        expect(textParts(s.requests[1]!, id)).toEqual([message.text, labels[index]!])
        expect(textParts(s.requests[0]!, id)).toEqual([message.text, labels[index]!])
      }
    })

  for (const item of ["disabled", "null template", "unmanaged", "nothing pushed"] as const)
    scenario(`${item}: leaves the request unextended`, function* (s) {
      s.currentModel = model
      const labels =
        item === "disabled" ? { ...contextTemplate, emit: false } : item === "null template" ? null : contextTemplate
      if (item !== "unmanaged") {
        const owners = yield* ContextOwners.Service
        yield* owners.register("icm", ContextFixture.registration({ labels }))
      }
      if (item !== "nothing pushed") yield* limit
      yield* s.llm.push(answer())
      yield* s.runPrompt(prompt)
      expect(s.requests).toHaveLength(1)
      const state = yield* ContextStore.session(s.db, sessionID)
      expect(state?.owner).toBe(item === "unmanaged" ? undefined : "icm")
      if (item !== "unmanaged") expect(state?.template).toEqual(labels)
      const rows = (yield* s.context).filter(SessionNotice.is)
      expect(rows).toHaveLength(item === "nothing pushed" ? 0 : 1)
      if (rows.length)
        expect(textParts(s.requests[0]!, SessionMessage.ID.make(rows[0]!.id))).toEqual([MAX_STEPS_PROMPT])
      expect(requestText(s.requests[0]!).includes("\n<icm-id>msg0000</icm-id>")).toBe(item === "nothing pushed")
    })
})

const loadAttachedStatus = Effect.gen(function* () {
  const hooks = yield* PluginHooks.Service
  const state = yield* RunnerState
  const subagents = yield* SubagentJob.Service.pipe(
    Effect.provide(
      Layer.mock(SubagentJob.Service, {
        zero: () =>
          Effect.sync(() => {
            state.delegationReads++
            return state.attachedRunning
          }),
      }),
    ),
  )
  yield* AcfDelegation.Plugin.effect(
    host({
      tool: { ...host().tool, transform: () => Effect.succeed({ dispose: Effect.void }) },
      session: {
        hook: (name, callback, options) =>
          hooks.register("session", name, callback, options, {
            id: AcfDelegation.Plugin.id,
            builtin: true,
          }),
      },
    }),
  ).pipe(Effect.provideService(SubagentJob.Service, subagents))
})

const t20key = "cp075/t20a/fake-plugin-state"
const T20Saved = Schema.Struct({ producer: Schema.String, stable: Schema.String, volatile: Schema.String })
const T20Fingerprint = Schema.Struct({
  messages: Schema.String,
  body: Schema.String,
  seen: Schema.Array(Schema.String),
})
const T20Result = Schema.Struct({ pid: Schema.Number, guarded: T20Fingerprint, unguarded: T20Fingerprint })
const T20Packet = Schema.toCodecJson(
  Schema.Struct({
    version: Schema.Literal(1),
    data: SessionTransfer.Data,
    response: SessionMessage.ID,
    saved: T20Saved,
    positions: Schema.Array(Schema.Struct({ id: SessionMessage.ID, seq: Schema.Number })),
    blobs: Schema.Array(Schema.Struct({ hash: Instructions.Hash, value: Schema.Json })),
    events: Schema.Array(
      Schema.Struct({
        id: Event.ID,
        type: Schema.String,
        created: Schema.Number,
        seq: Schema.Number,
        aggregateID: Schema.String,
        data: Schema.Record(Schema.String, Schema.Json),
      }),
    ),
  }),
)
const t20data = Schema.toCodecJson(SessionTransfer.Data)
const t20messages = Schema.toCodecJson(Schema.Array(Message))
const t20export = (data: SessionTransfer.Data) => JSON.stringify(Schema.encodeSync(t20data)(data))
const t20positions = (s: Scenario, id = sessionID) =>
  s.db
    .select({ id: SessionMessageTable.id, seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, id))
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
type T20Trace = {
  guarded: boolean
  shared?: SessionHooks["context"]
  seen: string[]
  order: string[]
}
const t20bootstrap = (s: Scenario) =>
  Effect.gen(function* () {
    s.currentModel = AnthropicMessages.route.model({ id: "claude-sonnet-4-5", provider: "anthropic" })
    s.notices = { default: "refuse" }
    s.attachedEnabled = true
    s.attachedRunning = true
    s.snapshotEnabled = false
    const agents = yield* Agent.Service
    yield* agents.transform((editor) =>
      editor.update(Agent.ID.make("build"), (agent) => {
        agent.steps = 1
      }),
    )
  })
const t20hooks = (s: Scenario) =>
  Effect.gen(function* () {
    const hooks = yield* PluginHooks.Service
    const kv = yield* KV.Service
    const trace: T20Trace = { guarded: true, seen: [], order: [] }
    const builtin = { id: "cp075.builtin-witness", builtin: true }
    yield* hooks.register(
      "session",
      "context",
      (event) =>
        Effect.sync(() => {
          trace.shared = event
        }),
      undefined,
      builtin,
    )
    yield* hooks.register(
      "session",
      "context",
      (event) =>
        Effect.gen(function* () {
          const saved = Schema.decodeUnknownSync(T20Saved)(yield* kv.get(t20key))
          const rows = yield* s.session.messages({ sessionID, order: "asc" })
          // Synthetic metadata is not projected onto canonical messages: resolve row IDs from actual stored rows.
          const ids = rows
            .filter((row) => SessionNotice.is(row) && SessionNotice.marker(row.metadata)?.producer === saved.producer)
            .map((row) => row.id)
          trace.order.push("filter")
          trace.seen = event.messages.flatMap((message) =>
            message.id !== undefined && ids.includes(SessionMessage.ID.make(message.id)) ? [message.id] : [],
          )
          expect(trace.seen).toHaveLength(3)
          expect(event === trace.shared).toBe(!trace.guarded)
          event.declare?.(ids)
          event.messages = event.messages.filter(
            (message) => message.id === undefined || !ids.includes(SessionMessage.ID.make(message.id)),
          )
          event.declare?.(["cp075.saved-carrier"])
          event.messages.push(Message.make({ id: "cp075.saved-carrier", role: "user", content: saved.stable }))
        }).pipe(Effect.orDie),
      { providerID: "anthropic" },
      { id: "cp075.declared-filter", builtin: false },
    )
    yield* hooks.register("session", "context", (event) =>
      Effect.gen(function* () {
        const saved = Schema.decodeUnknownSync(T20Saved)(yield* kv.get(t20key))
        trace.order.push("unknown")
        expect(event === trace.shared).toBe(!trace.guarded)
        event.messages.push(Message.user(`${saved.volatile}:${process.pid}`))
        event.tail?.push(Message.user(`${saved.volatile}:tail:${process.pid}`))
      }),
    )
    yield* loadAttachedStatus
    yield* hooks.register(
      "session",
      "context",
      (event) =>
        Effect.sync(() => {
          trace.order.push("builtin")
          expect(trace.shared).toBe(event)
        }),
      undefined,
      builtin,
    )
    return trace
  })
const t20print = (request: LLMRequest, trace: T20Trace) =>
  Effect.gen(function* () {
    expect(trace.order).toEqual(["filter", "unknown", "builtin"])
    expect(request.messages.some(requestOnly)).toBe(false)
    expect(trace.shared?.tail ?? []).toHaveLength(0)
    const compiled = yield* compileRequest(request)
    yield* Schema.decodeUnknownEffect(AnthropicMessages.AnthropicMessagesBody)(compiled.body)
    return {
      messages: JSON.stringify(Schema.encodeSync(t20messages)(request.messages)),
      body: JSON.stringify(compiled.body),
      seen: [...trace.seen],
    }
  })
const t20prepare = (s: Scenario, trace: T20Trace, response: SessionMessage.ID, guarded: boolean) =>
  Effect.gen(function* () {
    trace.guarded = guarded
    trace.order.length = 0
    const context = yield* SessionContext.Service
    const hooks = yield* PluginHooks.Service
    const run = Effect.gen(function* () {
      const loaded = yield* context.load(yield* context.select(sessionID))
      const transcript = SessionModelRequest.baseTranscript({
        agent: loaded.agent.info,
        model: loaded.model,
        tools: loaded.tools,
        initial: loaded.initial,
        messages: loaded.messages,
      })
      const settings = yield* (yield* SessionCompaction.Service).settings
      const prepared = yield* context.request.primary({
        ...transcript,
        session: loaded.session,
        agent: loaded.agent.id,
        model: loaded.model,
        tools: loaded.tools,
        assistantMessageID: response,
        notices: SessionNotice.policy(loaded.model),
        reused: false,
        toolChoice: "none",
        webSocket: "session",
        tail: [],
        inputTokens: SessionCompaction.estimatePrompt(loaded),
        compaction: {
          auto: settings.auto,
          buffer: settings.buffer,
          ceiling: SessionCompaction.ceiling(loaded.model.limit, settings.buffer),
        },
      })
      return yield* t20print(prepared.request, trace)
    })
    if (guarded) return yield* run
    // Local instance only. The PID-escape assertions also prove this is the request's actual hook instance.
    const bypass: PluginHooks.Interface["triggerGuarded"] = (domain, name, event) => hooks.trigger(domain, name, event)
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        const original = hooks.triggerGuarded
        Object.assign(hooks, { triggerGuarded: bypass })
        return original
      }),
      () => run,
      (original) =>
        Effect.sync(() => {
          Object.assign(hooks, { triggerGuarded: original })
        }),
    )
  })
const replayChild = (root: string, payload: unknown, prefix: "CP075_T20A" | "CP075_T5") =>
  Effect.uninterruptible(
    Effect.promise(async () => {
      const input = path.join(root, "input.json")
      await Bun.write(
        path.join(root, "test-root-owner.json"),
        JSON.stringify({
          purpose:
            prefix === "CP075_T20A" ? "CP-ocp-075 T-20a fake-transport replay" : "CP-ocp-075 T-5 actual runner replay",
          parentPID: process.pid,
          owner: "Partner-GPT ses_0a1b2c3d4ffeExampleOwner01",
          entry: import.meta.path,
          credentials: "none copied or used; child environment allowlisted",
          retention: "owned disposable fixture",
        }),
      )
      await Bun.write(input, JSON.stringify(payload))
      const env: Record<string, string> = {}
      for (const key of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT"]) {
        const value = process.env[key]
        if (value !== undefined) env[key] = value
      }
      Object.assign(env, {
        HOME: root,
        USERPROFILE: root,
        OPENCODE_TEST_HOME: root,
        TEMP: root,
        TMP: root,
        TMPDIR: root,
        OPENCODE_TEST_TMPDIR: root,
        XDG_DATA_HOME: path.join(root, "data"),
        XDG_CONFIG_HOME: path.join(root, "config"),
        XDG_STATE_HOME: path.join(root, "state"),
        XDG_CACHE_HOME: path.join(root, "cache"),
        OPENCODE_CONFIG_DIR: path.join(root, "config"),
        OPENCODE_DB: path.join(root, "child-opencode.db"),
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
        [`${prefix}_INPUT`]: input,
        [`${prefix}_ROOT`]: root,
      })
      const child = Bun.spawn({
        cmd: [process.execPath, "test", "--no-env-file", import.meta.path, "--test-name-pattern", `^${prefix}_CHILD$`],
        cwd: path.dirname(import.meta.dir),
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      })
      const result = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect(result[0], result.slice(1).join("\n")).toBe(0)
      const output: unknown = await Bun.file(`${input}.out`).json()
      return output
    }),
  )
const t20child = (root: string, payload: unknown) =>
  replayChild(root, payload, "CP075_T20A").pipe(Effect.map(Schema.decodeUnknownSync(T20Result)))
// T-20a compares encoded bytes across processes, so its client records requests without the default client's rewrites.
const t20LLM = Layer.unwrap(
  Effect.sync(() => {
    const requests: LLMRequest[] = []
    return TestLLM.testLayer({
      fallback: [],
      transformRequest: (request) => {
        requests.push(request)
        return request
      },
    }).pipe(Layer.merge(Layer.succeed(LLMRequests, requests)))
  }),
)
const t20it = testEffect(makeLayer(true, t20LLM))
const t20input = process.env.CP075_T20A_INPUT
if (t20input)
  t20it.effect(
    "CP075_T20A_CHILD",
    Effect.gen(function* () {
      expect(process.env.CP075_T20A_ROOT).toBe(path.dirname(t20input))
      expect(path.basename(t20input)).toBe("input.json")
      const packet = Schema.decodeUnknownSync(T20Packet)(yield* Effect.promise(() => Bun.file(t20input).json()))
      const s = yield* setup
      yield* t20bootstrap(s)
      yield* KV.Service.use((kv) => kv.set(t20key, packet.saved))
      if (packet.blobs.length > 0)
        yield* s.db
          .insert(InstructionBlobTable)
          .values([...packet.blobs])
          .run()
          .pipe(Effect.orDie)
      yield* Effect.forEach(packet.events, (event) => s.bus.replay(event), { discard: true })
      yield* s.db
        .update(SessionTable)
        .set({
          time_created: DateTime.toEpochMillis(packet.data.info.time.created),
          time_updated: DateTime.toEpochMillis(packet.data.info.time.updated),
        })
        .where(eq(SessionTable.id, sessionID))
        .run()
        .pipe(Effect.orDie)
      const transfer = yield* SessionTransfer.Service
      expect(t20export(yield* transfer.export({ sessionID }))).toBe(t20export(packet.data))
      expect(yield* t20positions(s)).toEqual([...packet.positions])
      const trace = yield* t20hooks(s)
      const result = {
        pid: process.pid,
        guarded: yield* t20prepare(s, trace, packet.response, true),
        unguarded: yield* t20prepare(s, trace, packet.response, false),
      }
      expect(t20export(yield* transfer.export({ sessionID }))).toBe(t20export(packet.data))
      yield* Effect.promise(() => Bun.write(`${t20input}.out`, JSON.stringify(result)))
    }),
    90_000,
  )
if (!t20input)
  t20it.effect(
    "T-20a first dispatch and fresh-process reconstruction agree; bypass discriminates",
    Effect.gen(function* () {
      const s = yield* setup
      yield* t20bootstrap(s)
      const kv = yield* KV.Service
      yield* kv.set(t20key, { producer: "opencode", stable: "T20 saved filter state", volatile: "T20 per-request pid" })
      const trace = yield* t20hooks(s)
      const previous = SessionMessage.ID.make("msg_t20a_previous")
      const coverage = { status: "uncovered" as const }
      const presentation = {
        scope: s.snapshotScope,
        episode: "t20a",
        fingerprint: "t20a",
        condition: "fixture capture failure",
      }
      yield* s.bus.publishAll([
        [
          SessionEvent.Step.Started,
          {
            sessionID,
            assistantMessageID: previous,
            agent: Agent.ID.make("build"),
            model: Model.Ref.make({
              providerID: Provider.ID.make("anthropic"),
              id: Model.ID.make("claude-sonnet-4-5"),
            }),
            started: 0,
            snapshotCoverage: coverage,
            snapshotNotice: presentation,
          },
        ],
        [
          SessionEvent.Step.Ended,
          {
            sessionID,
            assistantMessageID: previous,
            finish: "stop",
            cost: Money.USD.zero,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            snapshotCoverage: coverage,
            snapshotNotice: presentation,
          },
        ],
        [SessionEvent.Synthetic, { sessionID, text: "Delivered async attachment", metadata: { source: "subagent" } }],
      ])
      yield* s.admit("Freeze the first all-notices dispatch")
      yield* s.llm.push(TestLLM.text("Finish after the freeze", "t20a-finish"))
      const paused = yield* s.resumePaused
      expect(s.requests).toHaveLength(1)
      const first = yield* t20print(s.requests[0]!, trace)
      const transfer = yield* SessionTransfer.Service
      const data = yield* transfer.export({ sessionID })
      const notices = data.messages.filter(
        (row) => SessionNotice.is(row) && SessionNotice.marker(row.metadata)?.producer === "opencode",
      )
      expect(notices.map((row) => SessionNotice.marker(row.metadata)!.key.split(":")[0])).toEqual([
        "snapshot",
        "max-steps",
        "attached-zero",
      ])
      expect(first.seen).toEqual(notices.map((row) => row.id))
      const response = trace.shared?.assistantMessageID
      if (!response) return yield* Effect.die("Missing original preparation identity")
      const recorded = yield* s.db
        .select()
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, sessionID))
        .orderBy(asc(EventTable.seq))
        .all()
        .pipe(Effect.orDie)
      const packet = {
        version: 1 as const,
        data,
        response,
        saved: Schema.decodeUnknownSync(T20Saved)(yield* kv.get(t20key)),
        positions: yield* t20positions(s),
        blobs: yield* s.db.select().from(InstructionBlobTable).all().pipe(Effect.orDie),
        events: recorded.map((event) => ({
          id: event.id,
          type: event.type,
          created: event.created,
          seq: event.seq,
          aggregateID: event.aggregate_id,
          data: Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(event.data),
        })),
      }
      const unguarded = yield* t20prepare(s, trace, response, false)
      const root = yield* tmpdirScoped("cp075-t20a-")
      const child = yield* t20child(root.path, Schema.encodeSync(T20Packet)(packet))
      expect(child.pid).not.toBe(process.pid)
      expect(child.guarded.messages).toBe(first.messages)
      expect(child.guarded.body).toBe(first.body)
      expect(child.guarded.seen).toEqual(first.seen)
      expect(first.messages).toContain(packet.saved.stable)
      expect(first.messages).not.toContain(packet.saved.volatile)
      expect(first.body).not.toContain(packet.saved.volatile)
      expect(unguarded.messages).toContain(`${packet.saved.volatile}:${process.pid}`)
      expect(child.unguarded.messages).toContain(`${packet.saved.volatile}:${child.pid}`)
      expect(child.unguarded.messages).not.toBe(unguarded.messages)
      expect(child.unguarded.body).not.toBe(unguarded.body)
      expect(s.delegationReads).toBe(0)
      expect(t20export(yield* transfer.export({ sessionID }))).toBe(t20export(packet.data))
      expect(yield* t20positions(s)).toEqual(packet.positions)
      yield* paused.finish
    }),
    180_000,
  )

const snapshotWarnings = (rows: ReadonlyArray<SessionMessage.Info>) =>
  rows.filter(
    (row): row is SessionMessage.Synthetic =>
      row.type === "synthetic" &&
      SessionNotice.marker(row.metadata)?.producer === "opencode" &&
      SessionNotice.marker(row.metadata)!.key.startsWith("snapshot:"),
  )
type T5Kind = "cadence" | "recovery"
const T5Packet = Schema.toCodecJson(
  Schema.Struct({
    kind: Schema.Literals(["cadence", "recovery"]),
    scope: Schema.String,
    histories: Schema.Array(
      Schema.Struct({
        data: SessionTransfer.Data,
        positions: Schema.Array(Schema.Struct({ id: SessionMessage.ID, seq: Schema.Number })),
        events: Schema.Array(
          Schema.Struct({
            id: Event.ID,
            type: Schema.String,
            created: Schema.Number,
            seq: Schema.Number,
            aggregateID: Schema.String,
            data: Schema.Record(Schema.String, Schema.Json),
          }),
        ),
      }),
    ),
    blobs: Schema.Array(Schema.Struct({ hash: Instructions.Hash, value: Schema.Json })),
  }),
)
const T5Result = Schema.Struct({
  pid: Schema.Number,
  scope: Schema.String,
  requests: Schema.Array(Schema.String),
  warnings: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      text: Schema.String,
      seq: Schema.Number,
      sourceID: SessionMessage.ID,
      sourceSeq: Schema.Number,
    }),
  ),
})
const t5rows = (s: Scenario, id = sessionID) => s.session.messages({ sessionID: id, order: "asc" })
const t5turn = (s: Scenario, id: Session.ID, name: string, failed = true) =>
  Effect.gen(function* () {
    s.snapshotEnabled = true
    s.snapshotError = failed
    const before = s.requests.length
    yield* s.llm.push(TestLLM.text(`${name} answer`, name))
    yield* s.session.prompt({ sessionID: id, text: `${name} question`, resume: false })
    yield* s.session.resume(id)
    expect(s.requests.length).toBe(before + 1)
    const row = (yield* t5rows(s, id)).findLast((item) => item.type === "assistant")
    expect(row).toBeDefined()
    if (!row) return yield* Effect.die("Runner produced no assistant row")
    expect(row.snapshotCoverage?.status).toBe(failed ? "uncovered" : "covered")
    if (failed) expect(row.snapshotNotice?.scope).toBe(s.snapshotScope)
    return row
  })
const t5finish = (s: Scenario, kind: T5Kind) =>
  Effect.gen(function* () {
    const before = s.requests.length
    const old = snapshotWarnings(yield* t5rows(s))
    if (kind === "recovery") {
      // B consumed the scope's resumed flag before freeze. A must establish its OWN covered row.
      const recovered = yield* t5turn(s, sessionID, "A3", false)
      expect(recovered.snapshotNotice?.resumed).not.toBe(true)
      expect(snapshotWarnings(yield* t5rows(s))).toHaveLength(old.length)
      const failed = yield* t5turn(s, sessionID, "A4")
      expect(snapshotWarnings(yield* t5rows(s))).toHaveLength(old.length)
      expect(SessionSnapshot.due(yield* t5rows(s))?.key).toBe(`snapshot:${failed.id}`)
      yield* t5turn(s, sessionID, "A5")
    }
    if (kind === "cadence") {
      yield* t5turn(s, sessionID, "A8")
      expect(snapshotWarnings(yield* t5rows(s))).toHaveLength(old.length + 1)
      // The child has minted a different process-local failure episode at A8, not a recovery.
      yield* t5turn(s, sessionID, "A9")
    }
    const rows = yield* t5rows(s)
    const warnings = snapshotWarnings(rows)
    expect(warnings).toHaveLength(old.length + 1)
    const positions = new Map((yield* t20positions(s)).map((row) => [row.id, row.seq]))
    return {
      pid: process.pid,
      scope: (yield* Snapshot.Service).scopeKey,
      requests: s.requests.slice(before).map(requestText),
      warnings: warnings.map((row) => {
        const key = SessionNotice.marker(row.metadata)!.key
        const source = rows.find((item) => key === `snapshot:${item.id}`)
        expect(source?.type).toBe("assistant")
        if (!source) throw new Error("Stored warning does not name its actual affected row")
        return {
          key,
          text: row.text,
          seq: positions.get(row.id)!,
          sourceID: source.id,
          sourceSeq: positions.get(source.id)!,
        }
      }),
    }
  })
const t5freeze = (s: Scenario, kind: T5Kind) =>
  Effect.gen(function* () {
    const transfer = yield* SessionTransfer.Service
    return {
      kind,
      scope: (yield* Snapshot.Service).scopeKey,
      histories: yield* Effect.forEach([sessionID, otherSessionID], (id) =>
        Effect.gen(function* () {
          const events = yield* s.db
            .select()
            .from(EventTable)
            .where(eq(EventTable.aggregate_id, id))
            .orderBy(asc(EventTable.seq))
            .all()
            .pipe(Effect.orDie)
          return {
            data: yield* transfer.export({ sessionID: id }),
            positions: yield* t20positions(s, id),
            events: events.map((event) => ({
              id: event.id,
              type: event.type,
              created: event.created,
              seq: event.seq,
              aggregateID: event.aggregate_id,
              data: Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(event.data),
            })),
          }
        }),
      ),
      blobs: yield* s.db.select().from(InstructionBlobTable).all().pipe(Effect.orDie),
    }
  })
const t5it = testEffect(makeLayer(true))
const t5input = process.env.CP075_T5_INPUT
if (t5input)
  t5it.effect(
    "CP075_T5_CHILD",
    Effect.gen(function* () {
      expect(process.env.CP075_T5_ROOT).toBe(path.dirname(t5input))
      expect(path.basename(t5input)).toBe("input.json")
      const packet = Schema.decodeUnknownSync(T5Packet)(yield* Effect.promise(() => Bun.file(t5input).json()))
      const s = yield* setup
      s.snapshotScope = packet.scope
      s.notices = { default: "refuse" }
      expect((yield* Snapshot.Service).scopeKey).toBe(packet.scope)
      if (packet.blobs.length)
        yield* s.db
          .insert(InstructionBlobTable)
          .values([...packet.blobs])
          .run()
          .pipe(Effect.orDie)
      const transfer = yield* SessionTransfer.Service
      for (const history of packet.histories) {
        const id = history.data.info.id
        yield* insertSession(id)
        // Raw events, NOT diagnostic transfer data: transfer sanitizes covered -> uncovered.
        yield* Effect.forEach(history.events, (event) => s.bus.replay(event), { discard: true })
        yield* s.db
          .update(SessionTable)
          .set({
            time_created: DateTime.toEpochMillis(history.data.info.time.created),
            time_updated: DateTime.toEpochMillis(history.data.info.time.updated),
          })
          .where(eq(SessionTable.id, id))
          .run()
          .pipe(Effect.orDie)
        expect(t20export(yield* transfer.export({ sessionID: id }))).toBe(t20export(history.data))
        expect(yield* t20positions(s, id)).toEqual([...history.positions])
        expect(
          (yield* t5rows(s, id))
            .filter((row) => row.type === "assistant" && row.snapshotNotice)
            .every((row) => row.type === "assistant" && row.snapshotNotice?.scope === packet.scope),
        ).toBe(true)
      }
      if (packet.kind === "recovery") {
        const other = (yield* t5rows(s, otherSessionID)).findLast((row) => row.type === "assistant")
        expect(other).toMatchObject({ snapshotCoverage: { status: "covered" }, snapshotNotice: { resumed: true } })
      }
      const result = yield* t5finish(s, packet.kind)
      yield* Effect.promise(() => Bun.write(`${t5input}.out`, JSON.stringify(result)))
    }),
    90_000,
  )
if (!t5input)
  for (const kind of ["cadence", "recovery"] as const)
    t5it.effect(
      `T-5 real shared-scope ${kind} survives a fresh process running new turns`,
      Effect.gen(function* () {
        const s = yield* setup
        s.notices = { default: "refuse" }
        yield* insertSession(otherSessionID)
        const a = yield* s.session.get(sessionID)
        const b = yield* s.session.get(otherSessionID)
        expect(a.projectID).toBe(b.projectID)
        expect(a.location.directory).toBe(b.location.directory)
        expect((yield* Snapshot.Service).scopeKey).toBe(s.snapshotScope)
        const first = yield* t5turn(s, sessionID, "A1")
        expect(snapshotWarnings(yield* t5rows(s))).toHaveLength(0)
        yield* t5turn(s, sessionID, "A2")
        expect(snapshotWarnings(yield* t5rows(s)).map((row) => SessionNotice.marker(row.metadata)?.key)).toEqual([
          `snapshot:${first.id}`,
        ])
        if (kind === "cadence") {
          for (let index = 1; index <= 8; index++) yield* t5turn(s, otherSessionID, `B${index}`)
          for (let index = 3; index <= 7; index++) {
            yield* t5turn(s, sessionID, `A${index}`)
            expect(snapshotWarnings(yield* t5rows(s))).toHaveLength(1)
          }
          expect(SessionSnapshot.due(yield* t5rows(s))).toBeDefined()
        }
        if (kind === "recovery") {
          const other = yield* t5turn(s, otherSessionID, "B1", false)
          expect(other.snapshotNotice).toMatchObject({ scope: s.snapshotScope, resumed: true })
          // A has no own recovery yet: B's success alone cannot end A's episode.
          expect(SessionSnapshot.due(yield* t5rows(s))).toBeUndefined()
        }
        const packet = yield* t5freeze(s, kind)
        const oracle = yield* t5finish(s, kind)
        const root = yield* tmpdirScoped("cp075-t5-")
        const child = Schema.decodeUnknownSync(T5Result)(
          yield* replayChild(root.path, Schema.encodeSync(T5Packet)(packet), "CP075_T5"),
        )
        expect(child.pid).not.toBe(process.pid)
        expect(child.scope).toBe(packet.scope)
        // New turns mint new row IDs. Retain/check raw keys, but compare their source positions, not invented equal UUIDs.
        expect(child.warnings.map((row) => [row.text, row.seq, row.sourceSeq])).toEqual(
          oracle.warnings.map((row) => [row.text, row.seq, row.sourceSeq]),
        )
        for (const row of child.warnings) expect(row.key).toBe(`snapshot:${row.sourceID}`)
        expect(child.warnings[0]?.key).toBe(oracle.warnings[0]?.key)
        if (kind === "cadence") {
          expect(child.warnings.map((row) => row.key)).toEqual(oracle.warnings.map((row) => row.key))
          expect(child.requests).toEqual(oracle.requests)
        }
        // Recovery is warning-selection parity only: CP-069's process-local recovered MODEL line is not this contract.
      }),
      180_000,
    )

scenario("T-5 refusing attempts reuse the loaded snapshot window without a second history read", function* (s) {
  s.notices = { default: "refuse" }
  const failed = yield* t5turn(s, sessionID, "read-count-first")
  const store = yield* SessionStore.Service
  const reads: SessionStore.MessagesInput[] = []
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const original = store.messages
      Object.assign(store, {
        messages: (input: SessionStore.MessagesInput) => {
          reads.push(input)
          return original(input)
        },
      })
      return original
    }),
    (original) => Effect.sync(() => Object.assign(store, { messages: original })),
  )
  // The same instance must observe a real full-history read before its absence can mean anything.
  expect((yield* store.messages({ sessionID, order: "asc" })).length).toBeGreaterThan(0)
  expect(reads).toEqual([{ sessionID, order: "asc" }])
  reads.length = 0
  yield* s.llm.push(
    TestLLM.text("Second answer", "read-count-second"),
    TestLLM.text("Third answer", "read-count-third"),
  )
  yield* s.runPrompt("Second question")
  yield* s.runPrompt("Third question")
  expect(s.requests).toHaveLength(3)
  expect(reads).toEqual([])
  expect(snapshotWarnings(yield* t5rows(s)).map((row) => SessionNotice.marker(row.metadata)?.key)).toEqual([
    `snapshot:${failed.id}`,
  ])
  expect(requestText(s.requests[1]!)).toContain("[Snapshot] Capture is failing")
})

scenario("T-5 a completed compaction starts snapshot cadence from the model's loaded window", function* (s) {
  s.notices = { default: "refuse" }
  yield* t5turn(s, sessionID, "before-compaction-1")
  yield* t5turn(s, sessionID, "before-compaction-2")
  const previous = snapshotWarnings(yield* t5rows(s))
  expect(previous).toHaveLength(1)
  yield* s.bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual" })
  yield* s.bus.publish(SessionEvent.Compaction.Ended, { sessionID, reason: "manual", text: "Compacted history" })
  const failed = yield* t5turn(s, sessionID, "after-compaction-1")
  // The old warning would suppress this same-condition failure if cadence still scanned the whole session.
  expect(SessionSnapshot.due(yield* t5rows(s))).toBeUndefined()
  expect(snapshotWarnings(yield* t5rows(s))).toHaveLength(1)
  yield* t5turn(s, sessionID, "after-compaction-2")
  expect(snapshotWarnings(yield* t5rows(s)).map((row) => SessionNotice.marker(row.metadata)?.key)).toEqual([
    SessionNotice.marker(previous[0]!.metadata)!.key,
    `snapshot:${failed.id}`,
  ])
  expect(requestText(s.requests.at(-1)!)).toContain("[Snapshot] Capture is failing")
})

scenario("T-5 another session's success does not reset A before a new same-condition failure", function* (s) {
  s.notices = { default: "refuse" }
  yield* insertSession(otherSessionID)
  const first = yield* t5turn(s, sessionID, "A1")
  yield* t5turn(s, sessionID, "A2")
  const original = snapshotWarnings(yield* t5rows(s))
  expect(original).toHaveLength(1)
  const keys = original.map((row) => SessionNotice.marker(row.metadata)?.key)
  const other = yield* t5turn(s, otherSessionID, "B1", false)
  expect(other.snapshotNotice).toMatchObject({ scope: s.snapshotScope, resumed: true })
  // The rivals diverge only after A fails again: B ended the scope episode, but A never recovered.
  const failed = yield* t5turn(s, sessionID, "A3")
  expect(failed.snapshotNotice?.fingerprint).toBe(first.snapshotNotice?.fingerprint)
  expect(failed.snapshotNotice?.episode).not.toBe(first.snapshotNotice?.episode)
  const rows = yield* t5rows(s)
  expect(
    rows.some(
      (row) =>
        row.type === "assistant" &&
        (row.snapshotNotice?.resumed === true || row.snapshotCoverage?.status === "covered"),
    ),
  ).toBe(false)
  expect(SessionSnapshot.due(rows)).toBeUndefined()
  yield* t5turn(s, sessionID, "A4")
  expect(snapshotWarnings(yield* t5rows(s)).map((row) => SessionNotice.marker(row.metadata)?.key)).toEqual(keys)
})

scenario(
  "T-5 real fork keeps opaque parent warning keys; same failure suppresses and changed failure warns",
  function* (s) {
    s.notices = { default: "refuse" }
    yield* t5turn(s, sessionID, "parent-1")
    yield* t5turn(s, sessionID, "parent-2")
    const parent = yield* t5rows(s)
    const key = SessionNotice.marker(snapshotWarnings(parent)[0]!.metadata)!.key
    const fork = yield* s.session.fork({ sessionID })
    const copied = yield* t5rows(s, fork.id)
    expect(copied.every((row) => !parent.some((original) => original.id === row.id))).toBe(true)
    expect(snapshotWarnings(copied).map((row) => SessionNotice.marker(row.metadata)?.key)).toEqual([key])
    expect(copied.some((row) => key === `snapshot:${row.id}`)).toBe(false)
    yield* t5turn(s, fork.id, "fork-same")
    expect(snapshotWarnings(yield* t5rows(s, fork.id))).toHaveLength(1)
    s.snapshotCode = "refresh"
    const changed = yield* t5turn(s, fork.id, "fork-change")
    expect(snapshotWarnings(yield* t5rows(s, fork.id))).toHaveLength(1)
    yield* t5turn(s, fork.id, "fork-changed-next")
    expect(snapshotWarnings(yield* t5rows(s, fork.id)).map((row) => SessionNotice.marker(row.metadata)?.key)).toEqual([
      key,
      `snapshot:${changed.id}`,
    ])
  },
)

describe("refusing primary requests (CP-ocp-075)", () => {
  for (const policy of ["refuse", "allow"] as const)
    scenario(`T-8 actual Plan ${policy}: in-step retry waits for ordinary stored-copy promotion`, function* (s) {
      s.notices = policy === "allow" ? { requestOnly: "allow" } : { default: "refuse" }
      yield* s.db
        .update(SessionTable)
        .set({ agent: Agent.ID.make("plan") })
        .where(eq(SessionTable.id, sessionID))
        .run()
        .pipe(Effect.orDie)
      const hooks = yield* PluginHooks.Service
      yield* PlanPlugin.Plugin.effect(
        host({
          agent: agentHost(yield* Agent.Service),
          tool: { ...host().tool, hook: () => Effect.succeed({ dispose: Effect.void }) },
          session: {
            synthetic: s.session.synthetic,
            hook: (name, callback, options) =>
              hooks.register("session", name, callback, options, { id: PlanPlugin.Plugin.id, builtin: true }),
          },
        }),
      )
      const seen: Array<{
        response?: SessionMessage.ID
        pending: SessionInbox.Synthetic[]
        stored: SessionMessage.ID[]
      }> = []
      yield* hooks.register(
        "session",
        "context",
        (event) =>
          Effect.gen(function* () {
            seen.push({
              response: event.assistantMessageID,
              pending: (yield* s.inbox).filter((row): row is SessionInbox.Synthetic => row.type === "synthetic"),
              stored: (yield* s.session.messages({ sessionID, order: "asc" })).map((row) => row.id),
            })
          }).pipe(Effect.orDie),
        undefined,
        { id: "cp075.plan-observer", builtin: true },
      )
      yield* hooks.register("session", "retry", (event) =>
        Effect.sync(() => {
          event.decision = { retry: true, delay: 0 }
        }),
      )
      yield* s.llm.push(
        TestLLM.failAfter(incompleteStream(), LLMEvent.stepStart({ index: 0 })),
        TestLLM.text("Retry response", "plan-retry"),
        TestLLM.text("Promoted response", "plan-promoted"),
      )
      yield* s.runPrompt("Reconcile a missing Plan reminder")
      expect(seen[0]!.pending.length).toBeGreaterThan(0)
      const reminder = seen[0]!.pending[0]!.payload.text
      expect(reminder).toContain("You are in Plan mode")
      expect(userTexts(s.requests[0]!).includes(reminder)).toBe(policy === "allow")
      expect(userTexts(s.requests[1]!).includes(reminder)).toBe(policy === "allow")
      expect(s.requests).toHaveLength(3)
      expect(seen).toHaveLength(3)
      expect(seen[1]!.response).toBe(seen[0]!.response)
      expect(seen[2]!.response).not.toBe(seen[1]!.response)
      const waiting = seen[1]!.pending
      expect(waiting.length).toBeGreaterThan(0)
      for (const row of waiting) {
        expect(row.payload.metadata?.stored_notice).toBeUndefined()
        expect(seen[1]!.stored).not.toContain(row.id)
        expect(s.requests[1]!.messages.some((message) => message.id === row.id)).toBe(false)
      }
      const stored = (yield* s.session.messages({ sessionID, order: "asc" })).filter(
        (row): row is SessionMessage.Synthetic => row.type === "synthetic" && row.text === reminder,
      )
      expect(stored.map((row) => row.id)).toEqual(waiting.map((row) => row.id))
      expect(
        s.requests[2]!.messages.filter((message) => waiting.some((row) => row.id === message.id)).map(
          (message) => message.id,
        ),
      ).toEqual(waiting.map((row) => row.id))
      expect(seen[2]!.pending).toHaveLength(0)
      expect(yield* s.inbox).toHaveLength(0)
      const events = yield* recordedEventTypes(sessionID)
      expect(events).not.toContain("session.created.1")
      expect(events).not.toContain("session.agent.selected.1")
    })
  scenario(
    "T-23 iv automatic compaction refreshes serving and remints a reused response before writing",
    function* (s) {
      s.notices = { default: "refuse" }
      yield* s.llm.push(TestLLM.textWithUsage("Earlier answer", "t23-warm", 3_950))
      yield* s.runPrompt("Earlier question ".repeat(180))
      s.requests.length = 0
      let resolutions = 0
      s.modelResolveHook = Effect.sync(() => {
        resolutions++
      })
      const hooks = yield* PluginHooks.Service
      const seen: Array<SessionMessage.ID | undefined> = []
      yield* hooks.register("session", "retry", (event) =>
        Effect.sync(() => {
          event.decision = { retry: true, delay: 0 }
        }),
      )
      yield* hooks.register("session", "context", (event) =>
        Effect.gen(function* () {
          seen.push(event.assistantMessageID)
          if (seen.length !== 1) return
          // The next attempt reuses this row but now exceeds its freshly resolved model's auto threshold.
          s.currentModel = compactModel
          s.systemBaseline = "Changed before automatic compaction"
          yield* s.session.synthetic({
            sessionID,
            text: "Waiting through automatic compaction",
            metadata: { stored_notice: { producer: "fixture", key: "t23-auto", kind: "event" } },
          })
        }).pipe(Effect.orDie),
      )
      yield* s.llm.push(
        TestLLM.failAfter(incompleteStream(), LLMEvent.stepStart({ index: 0 })),
        TestLLM.text("## Objective\n- Preserve the task", "t23-summary"),
        TestLLM.text("Continued after automatic compaction", "t23-after"),
      )
      yield* s.runPrompt("Recent exact request ".repeat(180))
      expect(seen).toHaveLength(2)
      expect(seen[0]).toBeDefined()
      expect(seen[1]).toBeDefined()
      expect(seen[1]).not.toBe(seen[0])
      // One initial preparation, one reused-row preparation that compacts, then a new-row preparation.
      expect(resolutions).toBe(3)
      expect(s.requests).toHaveLength(3)
      expect((yield* s.messages).filter((row) => row.type === "compaction")).toMatchObject([
        { status: "completed", reason: "auto" },
      ])
      expect(requestText(s.requests[1]!)).not.toContain("Waiting through automatic compaction")
      expect(requestText(s.requests[2]!)).toContain("Waiting through automatic compaction")
      expect(requestText(s.requests[2]!)).toContain("Changed before automatic compaction")
      expect((yield* s.inbox).some((item) => item.type === "synthetic")).toBe(false)
    },
  )

  // CP-ocp-108: with no user setting the serving model refuses, whether or not a plugin recommends "allow". The context
  // event carries the policy explicitly (SAMS reads an absent policy as allow), and nothing request-only is sent.
  for (const plugin of [undefined, "allow"] as const)
    scenario(`CP-ocp-108 default refuse, plugin default ${plugin ?? "absent"}`, function* (s) {
      s.notices = plugin === undefined ? undefined : { default: plugin }
      const policies: unknown[] = []
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "context", (event) =>
        Effect.sync(() => {
          policies.push(event.notices)
          event.tail?.push(Message.user("CP108 volatile tail"))
        }),
      )
      yield* s.llm.push(TestLLM.text("Stored by default", "cp108-default"))
      yield* s.runPrompt("Use the default policy")
      expect(policies.length).toBeGreaterThan(0)
      for (const policy of policies) expect(policy).toEqual({ requestOnly: "refuse", source: "default" })
      expect(s.requests).toHaveLength(1)
      expect(s.requests[0]!.messages.some(requestOnly)).toBe(false)
      expect(requestText(s.requests[0]!)).not.toContain("CP108 volatile tail")
    })

  for (const policy of ["refuse", "allow"] as const)
    scenario(`T-6 ${policy}: attached-zero status uses its policy carrier and attachment epoch`, function* (s) {
      s.notices = policy === "allow" ? { requestOnly: "allow" } : { default: "refuse" }
      s.attachedEnabled = true
      s.attachedRunning = true
      const seen: number[] = []
      const hooks = yield* PluginHooks.Service
      const observe = () =>
        hooks.register("session", "context", (event) =>
          Effect.sync(() => {
            seen.push(
              event.messages.filter((message) =>
                message.content.some((part) => part.type === "text" && part.text === DelegationText.STATUS),
              ).length,
            )
          }),
        )
      yield* observe()
      yield* loadAttachedStatus
      yield* observe()
      yield* s.bus.publish(SessionEvent.Synthetic, {
        sessionID,
        text: "First async attachment returned",
        metadata: { source: "subagent" },
      })
      yield* s.llm.push(
        TestLLM.text("First answer", "attached-first"),
        TestLLM.text("Second answer", "attached-second"),
      )
      yield* s.runPrompt("First attachment epoch")
      yield* s.runPrompt("Same attachment epoch")
      const statuses = (yield* s.messages).filter(
        (row): row is SessionMessage.Synthetic =>
          row.type === "synthetic" && SessionNotice.is(row) && row.text === DelegationText.STATUS,
      )
      expect(statuses).toHaveLength(policy === "refuse" ? 1 : 0)
      expect(s.attachedReads).toBe(policy === "refuse" ? 2 : 0)
      expect(s.delegationReads).toBe(policy === "refuse" ? 0 : 2)
      expect(seen).toEqual(policy === "refuse" ? [1, 1, 1, 1] : [0, 0, 0, 0])
      for (const request of s.requests) {
        expect(requestText(request).split(DelegationText.STATUS)).toHaveLength(2)
        expect(requestOnly(request.messages.at(-1))).toBe(policy === "allow")
      }
      yield* s.bus.publish(SessionEvent.Synthetic, {
        sessionID,
        text: "New async attachment returned",
        metadata: { source: "subagent" },
      })
      yield* s.llm.push(TestLLM.text("New epoch answer", "attached-new"))
      yield* s.runPrompt("New attachment epoch")
      const stored = (yield* s.messages).filter(
        (row): row is SessionMessage.Synthetic =>
          row.type === "synthetic" && SessionNotice.is(row) && row.text === DelegationText.STATUS,
      )
      expect(stored).toHaveLength(policy === "refuse" ? 2 : 0)
      expect(new Set(stored.map((row) => SessionNotice.marker(row.metadata)?.key)).size).toBe(stored.length)
      expect(seen.slice(-2)).toEqual(policy === "refuse" ? [2, 2] : [0, 0])
    })

  for (const producer of ["snapshot:", "max-steps:", "attached-zero:"] as const)
    scenario(`T-7 ${producer} store failure is a typed step failure before dispatch`, function* (s) {
      s.notices = { default: "refuse" }
      if (producer === "snapshot:") {
        s.snapshotEnabled = true
        s.snapshotError = true
        yield* s.llm.push(TestLLM.text("An uncovered response", "uncovered"))
        yield* s.runPrompt("Establish a durable snapshot failure")
        s.requests.length = 0
      }
      if (producer === "max-steps:") {
        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(Agent.ID.make("build"), (agent) => {
            agent.steps = 1
          }),
        )
      }
      if (producer === "attached-zero:") {
        s.attachedEnabled = true
        s.attachedRunning = true
        yield* s.bus.publish(SessionEvent.Synthetic, {
          sessionID,
          text: "Async attachment returned",
          metadata: { source: "subagent" },
        })
      }
      s.noticeFailure = producer
      yield* s.admit("A required host notice cannot be stored")
      const runner = yield* SessionRunner.Service
      const error = yield* runner.drain({ sessionID }).pipe(Effect.flip)
      expect(Schema.is(StepFailedError)(error)).toBe(true)
      if (error._tag !== "Session.StepFailedError") return yield* Effect.die("Expected typed host-store failure")
      expect(error.error.message).toContain("Injected host notice store failure")
      expect(s.noticeFailures).toBe(1)
      expect(s.requests).toHaveLength(0)
    })

  scenario("T-7 advisory attached read failure sends; a subsequent known-due store failure does not", function* (s) {
    s.notices = { default: "refuse" }
    s.attachedEnabled = true
    s.attachedRunning = true
    s.attachedReadFailure = true
    s.noticeFailure = "attached-zero:"
    yield* s.bus.publish(SessionEvent.Synthetic, {
      sessionID,
      text: "Async attachment returned",
      metadata: { source: "subagent" },
    })
    yield* s.llm.push(TestLLM.text("Sent despite advisory read failure", "advisory"))
    yield* s.runPrompt("The condition cannot be read")
    expect(s.requests).toHaveLength(1)
    expect(s.attachedReads).toBe(1)
    expect(s.noticeFailures).toBe(0)
    expect(requestText(s.requests[0]!)).not.toContain(DelegationText.STATUS)
    s.attachedReadFailure = false
    yield* s.admit("The status is now known due")
    const runner = yield* SessionRunner.Service
    const error = yield* runner.drain({ sessionID }).pipe(Effect.flip)
    expect(Schema.is(StepFailedError)(error)).toBe(true)
    expect(s.noticeFailures).toBe(1)
    expect(s.requests).toHaveLength(1)
  })

  for (const change of ["before", "after"] as const)
    scenario(`T-23 i–iii policy changes ${change} serving bind once per reused-row preparation`, function* (s) {
      s.notices = { requestOnly: "allow" }
      let resolutions = 0
      let calls = 0
      const policies: Array<string | undefined> = []
      // This fixture has neither a fallback nor title/compaction generation: each serving computation resolves once.
      s.modelResolveHook = Effect.sync(() => {
        resolutions++
        if (change === "before" && resolutions === 2) s.notices = { default: "refuse" }
      })
      // Instruction observation is after serving and before load on the writing (allow) retry path.
      s.systemLoadHook = Effect.sync(() => {
        if (change === "after" && resolutions === 2) s.notices = { default: "refuse" }
      })
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "retry", (event) =>
        Effect.sync(() => {
          event.decision = { retry: true, delay: 0 }
        }),
      )
      yield* hooks.register("session", "context", (event) =>
        Effect.gen(function* () {
          policies.push(event.notices?.requestOnly)
          event.tail?.push(Message.user("policy-bound volatile tail"))
          calls++
          if (calls === 1) s.systemBaseline = "Changed between attempts"
          if (calls > 2) return
          yield* s.session.synthetic({
            sessionID,
            text: `Waiting policy notice ${calls}`,
            metadata: { stored_notice: { producer: "fixture", key: `binding:${calls}`, kind: "event" } },
          })
        }).pipe(Effect.orDie),
      )
      yield* s.admit("Bind the serving result")
      yield* s.llm.push(
        TestLLM.failAfter(incompleteStream(), LLMEvent.stepStart({ index: 0 })),
        TestLLM.failAfter(incompleteStream(), LLMEvent.stepStart({ index: 0 })),
        TestLLM.text("Bound retry response", "bound-retry"),
      )
      yield* s.resume
      expect(s.requests).toHaveLength(3)
      expect(resolutions).toBe(3)
      expect(policies).toEqual(["allow", change === "before" ? "refuse" : "allow", "refuse"])
      expect(requestText(s.requests[0]!)).not.toContain("Waiting policy notice")
      for (const request of s.requests.slice(1)) {
        expect(requestText(request).includes("Waiting policy notice 1")).toBe(change === "after")
        expect(requestText(request).includes("Changed between attempts")).toBe(change === "after")
        expect(requestText(request)).not.toContain("Waiting policy notice 2")
      }
      expect(s.requests.map((request) => request.messages.some(requestOnly))).toEqual([true, change === "after", false])
      yield* s.llm.push(TestLLM.text("Next writing preparation", "bound-next"))
      yield* s.runPrompt("Deliver the deferred notice")
      expect(requestText(s.requests[3]!)).toContain("Waiting policy notice 1")
      expect(requestText(s.requests[3]!)).toContain("Waiting policy notice 2")
      expect(requestText(s.requests[3]!)).toContain("Changed between attempts")
      expect(resolutions).toBe(4)
    })

  for (const finish of ["length", "incomplete"] as const)
    scenario(`T-4 max-step notice keeps the first assistant key across ${finish} continuation`, function* (s) {
      s.notices = { default: "refuse" }
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "retry", (event) =>
        Effect.sync(() => {
          event.decision = { retry: true, delay: 0 }
        }),
      )
      const agents = yield* Agent.Service
      yield* agents.transform((editor) =>
        editor.update(Agent.ID.make("build"), (agent) => {
          agent.steps = 1
        }),
      )
      yield* s.llm.push(
        finish === "length"
          ? TestLLM.complete(
              { reason: { normalized: "length" } },
              LLMEvent.textStart({ id: "limited" }),
              LLMEvent.textDelta({ id: "limited", text: "partial" }),
              LLMEvent.textEnd({ id: "limited" }),
            )
          : TestLLM.failAfter(
              incompleteStream(),
              LLMEvent.stepStart({ index: 0 }),
              LLMEvent.textStart({ id: "limited" }),
              LLMEvent.textDelta({ id: "limited", text: "partial" }),
              LLMEvent.textEnd({ id: "limited" }),
            ),
        TestLLM.text("finished", "finished"),
      )
      yield* s.runPrompt("Continue at the step limit")
      expect(s.requests).toHaveLength(2)
      const history = yield* s.session.messages({ sessionID, order: "asc" })
      const first = history.find((message) => message.type === "assistant")!
      const notices = history.filter(SessionNotice.is)
      expect(notices).toHaveLength(1)
      expect(notices[0]!.metadata?.stored_notice).toMatchObject({ producer: "opencode", key: `max-steps:${first.id}` })
      for (const request of s.requests) {
        const notice = request.messages.find((message) => message.id === notices[0]!.id)
        expect(notice?.role).toBe("user")
        expect(request.messages.some(requestOnly)).toBe(false)
        expect(request.toolChoice).toMatchObject({ type: "none" })
      }
      expect(s.requests[0]!.messages.at(-1)!.id).toBe(notices[0]!.id)
      expect(s.requests[1]!.messages.findIndex((message) => message.id === notices[0]!.id)).toBeLessThan(
        s.requests[1]!.messages.findIndex((message) => message.id === first.id),
      )
    })

  for (const existing of [false, true])
    for (const policy of ["refuse", "allow"] as const)
      scenario(`T-20b RecoverFull ${policy}, response row ${existing ? "exists" : "does not exist"}`, function* (s) {
        s.notices = policy === "allow" ? { requestOnly: "allow" } : { default: "refuse" }
        const hooks = yield* PluginHooks.Service
        const seen: Array<SessionMessage.ID | undefined> = []
        yield* hooks.register("session", "context", (event) =>
          Effect.gen(function* () {
            seen.push(event.assistantMessageID)
            if (seen.length !== 1) return
            s.systemBaseline = "Instruction changed before RecoverFull"
            yield* s.session.synthetic({
              sessionID,
              text: "Plugin notice waiting for RecoverFull",
              metadata: { stored_notice: { producer: "fixture", key: "recover-full", kind: "event" } },
            })
          }).pipe(Effect.orDie),
        )
        yield* s.llm.push(
          existing
            ? TestLLM.failAfter(continuationRejected("retry-full"), LLMEvent.stepStart({ index: 0 }))
            : Stream.fail(continuationRejected("retry-full")),
          TestLLM.text("RecoverFull response", "full-response"),
          TestLLM.text("Later response", "full-later"),
        )
        yield* s.runPrompt("Recover transport without an invented new response")
        expect(seen).toHaveLength(2)
        expect(seen[0]).toBeDefined()
        expect(seen[1]).toBe(seen[0])
        const deferred = existing && policy === "refuse"
        expect(requestText(s.requests[1]!).includes("Plugin notice waiting for RecoverFull")).toBe(!deferred)
        expect(requestText(s.requests[1]!).includes("Instruction changed before RecoverFull")).toBe(!deferred)
        expect(yield* recordedEventTypes(sessionID)).not.toContain("session.retry.scheduled.1")
        yield* s.runPrompt("Next writing preparation")
        const later = s.requests[2]!
        const response = later.messages.findIndex((message) => message.id === seen[0])
        const notice = later.messages.findIndex((message) =>
          message.content.some(
            (part) => part.type === "text" && part.text.includes("Plugin notice waiting for RecoverFull"),
          ),
        )
        expect(response).toBeGreaterThanOrEqual(0)
        expect(notice).toBeGreaterThanOrEqual(0)
        expect(notice > response).toBe(existing)
        expect(requestText(later)).toContain("Instruction changed before RecoverFull")
      })

  scenario(
    "T-20b/T-23 an existing-row retry defers a plugin notice, changed instructions and snapshot warning",
    function* (s) {
      s.notices = { default: "refuse" }
      s.snapshotEnabled = true
      s.snapshotError = true
      const hooks = yield* PluginHooks.Service
      let calls = 0
      yield* hooks.register("session", "context", () =>
        Effect.gen(function* () {
          if (++calls !== 1) return
          // If a reused attempt wrongly tries to publish its due warning, the armed trap fails the step.
          s.noticeFailure = "snapshot:"
          s.systemBaseline = "Changed during the failed attempt"
          yield* s.session.synthetic({
            sessionID,
            text: "Deferred plugin notice",
            metadata: { stored_notice: { producer: "fixture", key: "retry", kind: "event" } },
          })
        }).pipe(Effect.orDie),
      )
      yield* s.admit("Try a refusal-safe retry")
      yield* s.llm.push(
        TestLLM.failAfter(incompleteStream(), LLMEvent.stepStart({ index: 0 })),
        TestLLM.text("Recovered response", "recovered"),
      )
      const scheduled = yield* subscribeRetries(s)
      const run = yield* s.resume.pipe(Effect.forkChild)
      yield* Queue.take(scheduled)
      yield* TestClock.adjust("2400 millis")
      yield* Fiber.join(run)
      expect(s.requests).toHaveLength(2)
      for (const request of s.requests) {
        expect(requestText(request)).not.toContain("Deferred plugin notice")
        expect(requestText(request)).not.toContain("Changed during the failed attempt")
        expect(requestText(request)).not.toContain("[Snapshot] Capture is failing")
      }
      expect((yield* s.inbox).some((item) => item.type === "synthetic")).toBe(true)
      expect(s.noticeFailures).toBe(0)
      s.noticeFailure = undefined
      yield* s.llm.push(TestLLM.text("Next response", "next"))
      yield* s.runPrompt("Next writing preparation")
      const request = s.requests[2]!
      expect(requestText(request)).toContain("Deferred plugin notice")
      expect(requestText(request)).toContain("Changed during the failed attempt")
      expect(requestText(request)).toContain("[Snapshot] Capture is failing")
      const response = request.messages.findIndex((message) =>
        message.content.some((part) => part.type === "text" && part.text === "Recovered response"),
      )
      for (const match of [
        "Deferred plugin notice",
        "Changed during the failed attempt",
        "[Snapshot] Capture is failing",
      ])
        expect(
          request.messages.findIndex((message) =>
            message.content.some((part) => part.type === "text" && part.text.includes(match)),
          ),
        ).toBeGreaterThan(response)
      expect(request.messages.some(requestOnly)).toBe(false)
    },
  )
})

scenario("S7 completed text enters later requests consistently without its old proof", function* (s) {
  const hooks = yield* PluginHooks.Service
  yield* hooks.register("session", "text.completed", (event) =>
    Effect.sync(() => {
      event.text = event.text.replace(" [marker]", "")
    }),
  )
  yield* s.llm.push(TestLLM.text("first [marker]", "a"), TestLLM.text("second", "b"))
  yield* s.runPrompt("First")
  yield* s.runPrompt("Second")
  expect(requestText(s.requests[1])).toContain("first")
  expect(requestText(s.requests[1])).not.toContain("[marker]")
})

// Nominal retry gaps: exponential from 2s capped at 10s, for 10 retries.
const RETRY_GAPS = [2_000, 4_000, 8_000, ...Array<number>(7).fill(10_000)]
// Longest possible gap per retry (+20% jitter); advancing the clock by these always fires the retry.
const RETRY_GAPS_MAX = RETRY_GAPS.map((gap) => gap * 1.2)
const RETRY_ATTEMPTS = RETRY_GAPS.map((_, index) => index + 2)

// Subscribe before resuming; model requests can arrive before retry backoff is scheduled.
const subscribeRetries = (s: Scenario) =>
  Effect.gen(function* () {
    const scheduled = yield* Queue.unbounded<SessionMessage.ID>()
    yield* s.bus.subscribe(SessionEvent.RetryScheduled).pipe(
      Stream.filter((event) => event.data.sessionID === sessionID),
      Stream.runForEach((event) => Queue.offer(scheduled, event.data.assistantMessageID)),
      Effect.forkScoped({ startImmediately: true }),
    )
    return scheduled
  })

const providerUnavailable = () =>
  new AIError({
    reason: new TransportError({
      message: "Provider unavailable",
      transport: "http",
      operation: "request",
    }),
  })

const streamDisconnected = () =>
  new AIError({
    reason: new TransportError({
      message: "The socket connection was closed unexpectedly",
      transport: "http",
      operation: "read",
    }),
  })

const continuationRejected = (recovery: "retry-full" | "rotate-and-retry-full") =>
  new AIError({
    reason: new TransportError({
      message: "Continuation rejected",
      transport: "websocket",
      operation: "read",
      phase: "receive",
      delivery: "rejected",
      recovery,
    }),
  })

const websocketDisconnected = () =>
  new AIError({
    reason: new TransportError({
      message: "WebSocket closed with code 1006",
      transport: "websocket",
      operation: "read",
      phase: "close",
      code: "1006",
      delivery: "accepted",
    }),
  })

const incompleteStream = () =>
  new AIError({
    reason: new InvalidProviderOutputError({
      classification: "incomplete-stream",
      message: "The provider response ended unexpectedly.",
    }),
  })

const providerRejected = (input: { readonly message: string; readonly classification?: "context-overflow" }) =>
  new AIError({ reason: new InvalidRequestError(input) })

const invalidRequest = () =>
  new AIError({
    reason: new InvalidRequestError({ message: "Invalid request" }),
  })

const payloadTooLarge = () =>
  new AIError({
    reason: new InvalidRequestError({ message: "Too large", classification: "payload-too-large" }),
  })

const rateLimited = (retryAfterMs?: number) =>
  new AIError({
    reason: new RateLimitError({ message: "Rate limited", retryAfterMs }),
  })

const setupOverflowRecovery = Effect.fnUntraced(function* (s: Scenario) {
  yield* s.llm.push(TestLLM.text("Earlier answer", "text-earlier"))
  yield* s.runPrompt("Earlier question ".repeat(700))
  s.currentModel = recoveryModel
  s.requests.length = 0
})

const messageTexts = (request: LLMRequest, role: "user" | "system") =>
  request.messages.flatMap((message) =>
    message.role === role ? message.content.flatMap((content) => (content.type === "text" ? [content.text] : [])) : [],
  )
const userTexts = (request: LLMRequest) => messageTexts(request, "user")
const systemTexts = (request: LLMRequest) => messageTexts(request, "system")
const messageRoles = (request: LLMRequest | undefined) => request?.messages.map((message) => message.role)

const recordedEventTypes = (id: Session.ID) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    return yield* db
      .select({ type: EventTable.type })
      .from(EventTable)
      .where(eq(EventTable.aggregate_id, id))
      .orderBy(asc(EventTable.seq))
      .all()
      .pipe(
        Effect.orDie,
        Effect.map((rows) => rows.map((row) => row.type)),
      )
  })

const recordedStepSettlementEvents = (id: Session.ID, assistantMessageID: SessionMessage.ID) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const settlementTypes = new Set([
      "session.step.started.1",
      "session.tool.called.1",
      "session.tool.success.2",
      "session.tool.failed.2",
      "session.step.ended.1",
      "session.step.failed.1",
    ])
    return (yield* db
      .select({ type: EventTable.type, data: EventTable.data })
      .from(EventTable)
      .where(eq(EventTable.aggregate_id, id))
      .orderBy(asc(EventTable.seq))
      .all()
      .pipe(Effect.orDie)).filter(
      (event) => settlementTypes.has(event.type) && event.data.assistantMessageID === assistantMessageID,
    )
  })

const recordedStepSettlementTypes = (id: Session.ID, assistantMessageID: SessionMessage.ID) =>
  recordedStepSettlementEvents(id, assistantMessageID).pipe(Effect.map((events) => events.map((event) => event.type)))

const hostedCall = (id: string, query: string) =>
  LLMEvent.toolCall({ id, name: "web_search", input: { query }, providerExecuted: true })

const requireAssistant = (messages: readonly SessionMessage.Info[]) => {
  const assistant = messages.find((message) => message.type === "assistant")
  if (!assistant) throw new Error("Assistant message missing")
  return assistant
}

const replaySessionProjection = (id: Session.ID) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const bus = yield* Bus.Service
    const recorded = yield* db
      .select()
      .from(EventTable)
      .where(eq(EventTable.aggregate_id, id))
      .orderBy(asc(EventTable.seq))
      .all()
      .pipe(Effect.orDie)

    // This fixture deliberately keeps the session while rebuilding projections; production cleanup refuses live rows.
    yield* db.delete(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, id)).run().pipe(Effect.orDie)
    yield* db.delete(EventTable).where(eq(EventTable.aggregate_id, id)).run().pipe(Effect.orDie)
    yield* db.delete(InstructionStateTable).where(eq(InstructionStateTable.session_id, id)).run().pipe(Effect.orDie)
    yield* db.delete(SessionInboxTable).where(eq(SessionInboxTable.session_id, id)).run().pipe(Effect.orDie)
    yield* db.delete(SessionMessageTable).where(eq(SessionMessageTable.session_id, id)).run().pipe(Effect.orDie)
    yield* Effect.forEach(
      recorded.map((event) => ({
        id: event.id,
        created: event.created,
        aggregateID: event.aggregate_id,
        seq: event.seq,
        type: event.type,
        data: event.data,
      })),
      (event) => bus.replay(event),
      { discard: true },
    )
  })

type FragmentKind = "text" | "reasoning" | "tool input"

type FragmentFixture = {
  readonly delta?: Event.Definition
  readonly completeEvents: LLMEvent[]
  readonly partialEvents: LLMEvent[]
  readonly expectedAssistant: unknown
  readonly expectedContent: unknown
}

const fragmentKinds: readonly FragmentKind[] = ["text", "reasoning", "tool input"]

const fragmentID = (kind: FragmentKind, suffix: string) => `${kind === "tool input" ? "call" : kind}-${suffix}`

const fragmentFixture = (kind: FragmentKind, id: string, chunks: readonly string[]): FragmentFixture => {
  const text = chunks.join("")
  switch (kind) {
    case "text": {
      const partialEvents = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id }),
        ...chunks.map((text) => LLMEvent.textDelta({ id, text })),
      ]
      const expectedContent = { type: "text", text }
      return {
        delta: SessionEvent.Text.Delta,
        partialEvents,
        completeEvents: [
          ...partialEvents,
          LLMEvent.textEnd({ id }),
          LLMEvent.stepFinish({ index: 0, reason: { normalized: "stop" } }),
          LLMEvent.finish({ reason: { normalized: "stop" } }),
        ],
        expectedAssistant: { type: "assistant", finish: "stop", content: [expectedContent] },
        expectedContent,
      }
    }
    case "reasoning": {
      const partialEvents = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.reasoningStart({ id }),
        ...chunks.map((text) => LLMEvent.reasoningDelta({ id, text })),
      ]
      const expectedContent = { type: "reasoning", text }
      return {
        delta: SessionEvent.Reasoning.Delta,
        partialEvents,
        completeEvents: [
          ...partialEvents,
          LLMEvent.reasoningEnd({ id }),
          LLMEvent.stepFinish({ index: 0, reason: { normalized: "stop" } }),
          LLMEvent.finish({ reason: { normalized: "stop" } }),
        ],
        expectedAssistant: { type: "assistant", finish: "stop", content: [expectedContent] },
        expectedContent,
      }
    }
    case "tool input": {
      const partialEvents = [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolInputStart({ id, name: "echo" }),
        ...chunks.map((text) => LLMEvent.toolInputDelta({ id, name: "echo", text })),
      ]
      const expectedContent = { type: "tool", id, state: { status: "streaming", input: text } }
      return {
        partialEvents,
        // Finished, so the response is accepted and the unfinished call keeps upstream's input-incomplete settlement.
        completeEvents: [
          ...partialEvents,
          LLMEvent.toolInputEnd({ id, name: "echo" }),
          LLMEvent.stepFinish({ index: 0, reason: { normalized: "stop" } }),
          LLMEvent.finish({ reason: { normalized: "stop" } }),
        ],
        expectedAssistant: {
          type: "assistant",
          content: [
            {
              type: "tool",
              id,
              state: { status: "error", input: {}, error: { type: "tool.input-incomplete" } },
            },
          ],
        },
        expectedContent,
      }
    }
  }
}

function* verifyEphemeralDeltas(s: Scenario, kind: FragmentKind) {
  const prompt = `Stream ${kind}`
  const chunks = Array.from({ length: 32 }, (_, index) => `${index},`)
  const fixture = fragmentFixture(kind, fragmentID(kind, "many"), chunks)
  const expectedContext = [{ type: "user", text: prompt }, fixture.expectedAssistant]
  yield* s.admit(prompt)
  const live = fixture.delta
    ? yield* s.bus.subscribe(fixture.delta).pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
    : undefined
  yield* Effect.yieldNow
  yield* s.llm.push(fixture.completeEvents)

  yield* s.resume

  const deltas = fixture.delta
    ? yield* s.db
        .select({ type: EventTable.type })
        .from(EventTable)
        .where(eq(EventTable.type, Bus.versionedType(fixture.delta.type, 1)))
        .all()
        .pipe(Effect.orDie)
    : []
  if (live) {
    const streamed = Array.from(yield* Fiber.join(live))
    expect(streamed).toHaveLength(1)
    expect(
      streamed
        .map((event) => {
          if (!event.data || typeof event.data !== "object" || !("delta" in event.data))
            throw new Error("Expected delta event")
          if (typeof event.data.delta !== "string") throw new Error("Expected string delta")
          return event.data.delta
        })
        .join(""),
    ).toBe(chunks.join(""))
  }
  expect(deltas).toHaveLength(0)
  expect(yield* s.context).toMatchObject(expectedContext)

  yield* replaySessionProjection(sessionID)

  expect(yield* s.context).toMatchObject(expectedContext)
}

function* verifyPartialFlushOnFailure(s: Scenario, kind: FragmentKind) {
  const prompt = `Fail after ${kind}`
  const fixture = fragmentFixture(kind, fragmentID(kind, "partial"), ["Partial"])
  // A non-retryable failure keeps the step terminal so the flushed fragments settle durably.
  const failure = invalidRequest()
  yield* s.admit(prompt)
  yield* s.llm.push(TestLLM.failAfter(failure, ...fixture.partialEvents))

  expect(yield* s.resume.pipe(Effect.flip)).toBe(failure)
  expect(yield* s.context).toMatchObject([
    Expected.user(prompt),
    Expected.assistant({ finish: "error", error: { type: "provider.invalid-request", message: "Invalid request" } }, [
      kind === "tool input"
        ? Expected.failedTool(
            { id: fragmentID(kind, "partial") },
            { error: { type: "tool.not-run" }, metadata: { received_text: "Partial" } },
          )
        : fixture.expectedContent,
    ]),
  ])
  expect(s.requests).toHaveLength(1)
}

function* verifyPartialFlushOnInterruption(s: Scenario, kind: FragmentKind) {
  const prompt = `Interrupt after ${kind}`
  const fixture = fragmentFixture(kind, fragmentID(kind, "interrupted"), ["Partial"])
  const streamed = yield* Deferred.make<void>()
  yield* s.admit(prompt)
  yield* s.llm.push(
    Stream.concat(
      Stream.fromIterable(fixture.partialEvents),
      Stream.fromEffect(Deferred.succeed(streamed, undefined)).pipe(Stream.flatMap(() => Stream.never)),
    ),
  )

  const runner = yield* SessionRunner.Service
  const fiber = yield* runner.drain({ sessionID, at: { _tag: "Fresh", forced: true } }).pipe(Effect.forkChild)
  yield* Deferred.await(streamed)
  yield* Fiber.interrupt(fiber)
  expect(yield* s.context).toMatchObject([
    Expected.user(prompt),
    Expected.assistant({ finish: "error", error: { type: "aborted", message: "Step interrupted" } }, [
      kind === "tool input"
        ? Expected.failedTool({ id: fragmentID(kind, "interrupted") }, {})
        : fixture.expectedContent,
    ]),
  ])
}

const prepareTitleGeneration = Effect.gen(function* () {
  const agents = yield* Agent.Service
  const { db } = yield* Database.Service
  yield* db.update(SessionTable).set({ title: null }).where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie)
  yield* agents.transform((editor) =>
    editor.update(Agent.ID.make("title"), (agent) => {
      agent.mode = "primary"
      agent.hidden = true
      agent.system = "Generate a title."
    }),
  )
})

const watchRename = Effect.fnUntraced(function* (sessionID: Session.ID) {
  const bus = yield* Bus.Service
  return yield* bus.subscribe(SessionEvent.Renamed).pipe(
    Stream.filter((event) => event.data.sessionID === sessionID),
    Stream.take(1),
    Stream.runDrain,
    Effect.forkScoped({ startImmediately: true }),
  )
})

describe("SessionRunnerLLM", () => {
  scenario("CP-ocp-094 refresh is durable without a message, compaction, inbox or model call", function* (s) {
    yield* s.runPrompt("First")
    const legacy = yield* legacyInstructionNotice(s)
    s.systemBaseline = "Changed context"
    yield* s.runPrompt("Second")
    const before = yield* s.messages
    const requests = s.requests.length
    expect(instructionRows(before)).toHaveLength(1)
    const events: string[] = []
    const stop = yield* s.bus.listen((event) => Effect.sync(() => void events.push(event.type)))
    expect(yield* s.session.refreshInstructions({ sessionID })).toEqual({ status: "refreshed", retired: 1 })
    yield* stop
    expect(events).toEqual(["session.instructions.refreshed"])
    expect(s.requests).toHaveLength(requests)
    expect(yield* s.inbox).toEqual([])
    const stored = yield* s.db
      .select()
      .from(EventTable)
      .where(and(eq(EventTable.aggregate_id, sessionID), eq(EventTable.type, "session.instructions.refreshed.1")))
      .all()
    expect(stored).toHaveLength(1)
    expect(
      yield* s.db.select().from(InstructionStateTable).where(eq(InstructionStateTable.session_id, sessionID)).get(),
    ).toMatchObject({
      epoch_start: stored[0]!.seq,
      through_seq: stored[0]!.seq,
      initial_values: { "test/context": Instructions.hash("Changed context") },
      current_values: { "test/context": Instructions.hash("Changed context") },
    })
    const after = yield* s.messages
    expect(after.map((row) => row.id)).toEqual(before.map((row) => row.id))
    expect(instructionRows(after)[0]).toMatchObject({
      text: instructionRows(before)[0]!.text,
      metadata: { instructionsRebaselined: { by: sessionID, seq: stored[0]!.seq } },
    })
    expect(after.find((row) => row.id === legacy)?.metadata).toEqual({ notice: "legacy-tool" })
    expect((yield* SessionHistory.load(s.db, sessionID, "latest")).map((row) => row.id)).toEqual(
      after.toReversed().map((row) => row.id),
    )
    expect(
      instructionRows(
        (yield* SessionHistory.entriesForRunner(s.db, sessionID, rebaselineSources(s), "latest")).entries.map(
          (entry) => entry.message,
        ),
      ),
    ).toEqual([])
    expect(
      instructionRows((yield* SessionHistory.preview(s.db, sessionID, rebaselineSources(s), "latest")).messages),
    ).toEqual([])
  })

  scenario(
    "CP-ocp-094 next request uses the refreshed front, retires old narration, and narrates a later change once",
    function* (s) {
      s.currentModel = AnthropicMessages.route.model({ id: "claude-sonnet-4-5", provider: "fake" })
      yield* s.runPrompt("First")
      s.systemBaseline = "Changed context"
      yield* s.runPrompt("Second")
      const retired = instructionRows(yield* s.messages)[0]!.text
      yield* s.session.refreshInstructions({ sessionID })
      yield* s.runPrompt("Third")
      expect(
        s.requests
          .at(-1)!
          .system.map((part) => part.text)
          .join("\n"),
      ).toContain("Changed context")
      expect(requestText(s.requests.at(-1)!)).not.toContain(retired)
      const encoded = yield* compileRequest({ ...s.requests.at(-1)!, cache: "auto" })
      const body = yield* Schema.decodeUnknownEffect(AnthropicMessages.AnthropicMessagesBody)(encoded.body)
      const last = body.messages
        .flatMap((message) =>
          message.content
            .filter((part) => part.type === "text")
            .map((part) => ({ text: part.text, cache: part.cache_control })),
        )
        .find((part) => part.text === "Third")
      expect(last?.cache).toBeDefined()
      s.systemBaseline = "Later context"
      yield* s.runPrompt("Fourth")
      const updates = s.requests
        .at(-1)!
        .messages.flatMap<Message["content"][number]>((message) => message.content)
        .filter((part) => part.type === "text" && part.text.includes("Later context"))
      expect(updates).toHaveLength(1)
      expect(instructionRows(yield* s.messages)).toHaveLength(2)
    },
  )

  scenario("CP-ocp-094 manual compaction preview omits retired narration but keeps the front", function* (s) {
    yield* s.runPrompt("First")
    s.systemBaseline = "Changed context"
    yield* s.runPrompt("Second")
    const text = instructionRows(yield* s.messages)[0]!.text
    yield* s.session.refreshInstructions({ sessionID })
    const hooks = yield* PluginHooks.Service
    const seen: SessionHooks["compaction"][] = []
    yield* hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        seen.push(event)
        event.result = { summary: "## Objective\n- continue" }
      }),
    )
    yield* s.session.compact({ sessionID })
    yield* s.session.wait(sessionID)
    expect(seen).toHaveLength(1)
    expect(
      seen[0]!.messages
        .flatMap<Message["content"][number]>((message) => message.content)
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n"),
    ).not.toContain(text)
    expect(seen[0]!.system.map((part) => part.text).join("\n")).toContain("Changed context")
  })

  scenario(
    "CP-ocp-094 refresh is legal inside a running tool and leaves that tool's unadmitted edit to narrate once",
    function* (s) {
      yield* s.runPrompt("First")
      s.systemBaseline = "Admitted context"
      yield* s.runPrompt("Second")
      const tools = yield* Tool.Service
      const observed: string[] = []
      yield* transformTools(tools, {
        refresh: {
          name: "refresh",
          description: "Test refresh",
          options: { codemode: false },
          input: Schema.Struct({}),
          output: Schema.Struct({}),
          execute: () =>
            Effect.gen(function* () {
              observed.push("entered")
              s.systemBaseline = "Unadmitted tool edit"
              const requests = s.requests.length
              expect(yield* s.session.refreshInstructions({ sessionID }).pipe(Effect.orDie)).toEqual({
                status: "refreshed",
                retired: 1,
              })
              observed.push("refreshed")
              expect(s.requests).toHaveLength(requests)
              expect(yield* s.inbox.pipe(Effect.orDie)).toEqual([])
              return { output: {}, content: "management complete" }
            }),
        },
      })
      yield* s.llm.push(TestLLM.toolCall("cp094-refresh", "refresh", {}), TestLLM.text("Done", "cp094-done"))
      const requests = s.requests.length
      yield* s.runPrompt("Manage while running")
      expect(observed).toEqual(["entered", "refreshed"])
      expect(s.requests).toHaveLength(requests + 2)
      expect(instructionRows(yield* s.messages).filter((row) => !row.metadata?.instructionsRebaselined)).toHaveLength(1)
      expect(JSON.stringify(s.requests.at(-1)!.messages)).toContain("Unadmitted tool edit")
      expect(JSON.stringify(s.requests.at(-1)!.messages)).not.toContain("Admitted context")
      expect(
        s.requests
          .at(-1)!
          .system.map((part) => part.text)
          .join("\n"),
      ).toContain("Admitted context")
    },
  )

  scenario(
    "CP-ocp-094 first marks win, a later revert keeps an earlier refresh, and re-initialisation folds the rest",
    function* (s) {
      yield* s.runPrompt("First")
      s.systemBaseline = "First admitted change"
      yield* s.runPrompt("Second")
      yield* s.session.refreshInstructions({ sessionID })
      const first = instructionRows(yield* s.messages)[0]!
      const marker = Schema.decodeUnknownSync(Schema.Struct({ by: Session.ID, seq: Schema.Number }))(
        first.metadata?.instructionsRebaselined,
      )
      s.systemBaseline = "Second admitted change"
      const boundary = yield* s.runPrompt("Later undo boundary")
      yield* s.session.refreshInstructions({ sessionID })
      expect(
        instructionRows(yield* s.messages).find((row) => row.id === first.id)!.metadata?.instructionsRebaselined,
      ).toEqual(marker)
      yield* s.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID, to: boundary.id })
      const after = instructionRows(yield* s.messages)
      expect(after.find((row) => row.id === first.id)!.metadata?.instructionsRebaselined).toEqual(marker)
      expect(after.find((row) => row.id !== first.id)!.metadata?.instructionsRebaselined).toBeUndefined()
      expect(
        yield* s.db.select().from(InstructionStateTable).where(eq(InstructionStateTable.session_id, sessionID)).get(),
      ).toBeUndefined()
      // P-4: without state the next preparation is a baseline, so the preview already folds the unmarked update.
      expect(
        instructionRows((yield* SessionHistory.preview(s.db, sessionID, rebaselineSources(s), "latest")).messages),
      ).toEqual([])
    },
  )

  scenario(
    "CP-ocp-094 revert across a refresh unmarks the update, then re-initialisation folds it into the front",
    function* (s) {
      yield* s.runPrompt("First")
      s.systemBaseline = "Changed context"
      yield* s.runPrompt("Second")
      const boundary = yield* s.runPrompt("Boundary")
      yield* s.session.refreshInstructions({ sessionID })
      yield* s.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID, to: boundary.id })
      const delta = instructionRows(yield* s.messages)[0]!
      expect(delta.metadata?.instructionsRebaselined).toBeUndefined()
      yield* s.runPrompt("After revert")
      expect(JSON.stringify(s.requests.at(-1)!.messages)).not.toContain(delta.text)
      expect(
        s.requests
          .at(-1)!
          .system.map((part) => part.text)
          .join("\n"),
      ).toContain("Changed context")
      expect(instructionRows(yield* s.messages)[0]!.metadata?.instructionsRebaselined).toBeDefined()
    },
  )

  scenario("CP-ocp-094 fork through an earlier point keeps parent marks across a child revert", function* (s) {
    yield* s.runPrompt("First")
    s.systemBaseline = "Changed context"
    yield* s.runPrompt("Second")
    yield* s.session.refreshInstructions({ sessionID })
    const before = yield* s.runPrompt("Fork boundary")
    const fork = yield* s.session.fork({ sessionID, before: before.id })
    // T10: the copied rows carry the parent's marks, which never count as the child's.
    expect(yield* s.session.refreshInstructions({ sessionID: fork.id })).toEqual({ status: "unchanged" })
    const rows = yield* s.session.messages({ sessionID: fork.id, order: "asc" })
    const delta = instructionRows(rows)[0]!
    const marker = Schema.decodeUnknownSync(Schema.Struct({ by: Session.ID, seq: Schema.Number }))(
      delta.metadata?.instructionsRebaselined,
    )
    const boundary = rows.find((row) => row.type === "user" && row.text === "Second")!
    const stored = yield* s.db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, boundary.id)).get()
    expect(stored).toBeDefined()
    expect(marker.by).toBe(sessionID)
    expect(marker.seq).toBeGreaterThanOrEqual(stored!.seq)
    yield* s.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: fork.id, to: boundary.id })
    const kept = instructionRows(yield* s.session.messages({ sessionID: fork.id }))[0]!
    expect(kept.metadata?.instructionsRebaselined).toEqual(marker)
    expect(
      instructionRows(
        (yield* SessionHistory.entriesForRunner(s.db, fork.id, rebaselineSources(s), "latest")).entries.map(
          (entry) => entry.message,
        ),
      ),
    ).toEqual([])
  })

  scenario(
    "CP-ocp-094 a revert past an instruction change folds the stale update at re-initialisation; both readers agree",
    function* (s) {
      yield* s.runPrompt("First")
      const legacy = yield* legacyInstructionNotice(s)
      s.systemBaseline = "Second context"
      yield* s.runPrompt("Second")
      s.systemBaseline = "Third context"
      yield* s.runPrompt("Third")
      const third = instructionRows(yield* s.messages).find((row) => row.text.includes("Third context"))!
      yield* s.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID, to: third.id })
      yield* s.runPrompt("Fresh fold")
      const raw = yield* SessionHistory.load(s.db, sessionID, "latest")
      expect(raw.some((row) => row.id === legacy)).toBe(true)
      const stale = instructionRows(raw)
      expect(stale).toHaveLength(1)
      expect(stale[0]!.metadata?.instructionsRebaselined).toBeDefined()
      const kept = raw.filter((row) => row.id !== stale[0]!.id)
      const entries = (yield* SessionHistory.entriesForRunner(
        s.db,
        sessionID,
        rebaselineSources(s),
        "latest",
      )).entries.map((entry) => entry.message)
      const preview = (yield* SessionHistory.preview(s.db, sessionID, rebaselineSources(s), "latest")).messages
      expect(entries).toEqual(kept)
      expect(preview).toEqual(kept)
    },
  )

  scenario("CP-ocp-094 R-9: import strips foreign marks and its first baseline folds the stale update", function* (s) {
    yield* s.runPrompt("First")
    s.systemBaseline = "Historical context"
    yield* s.runPrompt("Second")
    yield* s.session.refreshInstructions({ sessionID })
    const transfer = yield* SessionTransfer.Service
    const data = yield* transfer.export({ sessionID })
    expect(instructionRows(data.messages)[0]!.metadata?.instructionsRebaselined).toBeDefined()
    const importedID = Session.ID.make("ses_cp074_imported")
    const imported = {
      ...data,
      info: { ...data.info, id: importedID },
      messages: data.messages.map((message) => ({ ...message, id: SessionMessage.ID.create() })),
    }
    s.systemRemoved = true
    s.skillBaselines.set(Agent.ID.make("build"), "Destination guidance")
    yield* transfer.import({
      data: imported,
      location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
    })
    expect(
      instructionRows(yield* s.session.messages({ sessionID: importedID }))[0]!.metadata?.instructionsRebaselined,
    ).toBeUndefined()
    expect(instructionRows(data.messages)[0]!.metadata?.instructionsRebaselined).toBeDefined()
    yield* s.session.prompt({ sessionID: importedID, text: "Imported view", resume: false })
    yield* s.session.resume(importedID)
    expect(JSON.stringify(s.requests.at(-1)!.messages)).not.toContain("Historical context")
    expect(yield* s.session.refreshInstructions({ sessionID: importedID })).toEqual({ status: "unchanged" })
    expect(
      s.requests
        .at(-1)!
        .system.map((part) => part.text)
        .join("\n"),
    ).toContain("Destination guidance")
  })

  scenario("CP-074 S10 keeps preparation identity on plain Retry and changes it after compaction", function* (s) {
    const hooks = yield* PluginHooks.Service
    const seen: Array<{ response: SessionMessage.ID | undefined; api: string | undefined }> = []
    yield* hooks.register("session", "context", (event) =>
      Effect.sync(() => {
        seen.push({ response: event.assistantMessageID, api: event.apiModelID })
      }),
    )
    yield* hooks.register("session", "retry", (event) =>
      Effect.sync(() => {
        event.decision = { retry: true, delay: 0 }
      }),
    )
    yield* s.llm.push(Stream.fail(providerUnavailable()), TestLLM.text("Recovered", "cp074-retry"))
    yield* s.runPrompt("Retry once")
    expect(seen).toHaveLength(2)
    const first = requireAssistant(yield* s.context)
    expect(seen).toEqual([
      { response: first.id, api: "fake-model" },
      { response: first.id, api: "fake-model" },
    ])
    yield* setupOverflowRecovery(s)
    const count = seen.length
    yield* s.llm.push(
      TestLLM.failAfter(
        providerRejected({ message: "prompt too long", classification: "context-overflow" }),
        LLMEvent.stepStart({ index: 0 }),
      ),
      TestLLM.text("## Objective\n- Recover overflow", "cp074-summary"),
      TestLLM.text("After compaction", "cp074-after"),
    )
    yield* s.runPrompt("Continue through an in-step compaction")
    const after = requireAssistant(yield* s.context)
    expect(seen.slice(count)).toHaveLength(2)
    expect(seen[count]!.response).toBeDefined()
    expect(seen[count]!.response).not.toBe(after.id)
    expect(seen.at(-1)).toEqual({ response: after.id, api: "recovery" })
  })

  const cases: Array<{
    name: string
    limit: ModelLimit
    settings?: Partial<SessionCompaction.Settings>
    expected: SessionHooks["context"]["compaction"]
  }> = [
    { name: "default", limit: defaultModelLimit, expected: { auto: true, buffer: undefined, ceiling: 170_000 } },
    {
      name: "disabled",
      limit: defaultModelLimit,
      settings: { auto: false, buffer: 20_000 },
      expected: { auto: false, buffer: 20_000, ceiling: 180_000 },
    },
    {
      name: "zero",
      limit: defaultModelLimit,
      settings: { buffer: 0 },
      expected: { auto: true, buffer: 0, ceiling: 200_000 },
    },
    {
      name: "oversized",
      limit: defaultModelLimit,
      settings: { buffer: 200_000 },
      expected: { auto: true, buffer: 200_000, ceiling: 170_000 },
    },
    {
      name: "small",
      limit: { context: 20_000, output: 1_000 },
      expected: { auto: true, buffer: undefined, ceiling: 17_000 },
    },
    {
      name: "input",
      limit: { context: 200_000, input: 100_000, output: 1_000 },
      expected: { auto: true, buffer: undefined, ceiling: 84_000 },
    },
    {
      name: "input-zero",
      limit: { context: 200_000, input: 0, output: 1_000 },
      expected: { auto: true, buffer: undefined, ceiling: 170_000 },
    },
    {
      name: "unknown",
      limit: { context: 0, input: 0, output: 1_000 },
      expected: { auto: true, buffer: undefined, ceiling: undefined },
    },
  ]
  for (const item of cases) {
    scenario(
      `CP-074 S4 reports ${item.name} effective compaction settings to Effect and Promise plugins`,
      function* (s) {
        const compaction = yield* SessionCompaction.Service
        if (item.settings) yield* compaction.transform((editor) => editor.configure(item.settings!))
        s.currentModel = testModel(`cp074-${item.name}`, item.limit)
        const hooks = yield* PluginHooks.Service
        const seen: Array<SessionHooks["context"]["compaction"]> = []
        yield* hooks.register("session", "context", (event) => Effect.sync(() => void seen.push(event.compaction)))
        yield* PluginPromise.fromPromise({
          id: "test.cp074-compaction",
          async setup(ctx) {
            await ctx.session.hook("context", (event) => {
              seen.push(event.compaction)
            })
          },
        }).effect(host({ session: { hook: (name, callback) => hooks.register("session", name, callback) } }))
        yield* s.runPrompt("Read the effective settings")
        expect(seen).toEqual([item.expected, item.expected])
      },
    )
  }

  scenario("generates the title while the first model step is still running", function* (s) {
    yield* prepareTitleGeneration

    yield* s.admit("First prompt")
    yield* s.llm.push(TestLLM.text("Generated title", "text-title"), Stream.never)
    const renamed = yield* watchRename(sessionID)
    const runner = yield* SessionRunner.Service
    const fiber = yield* runner.drain({ sessionID, at: { _tag: "Fresh", forced: true } }).pipe(Effect.forkChild)
    yield* Fiber.join(renamed)

    expect((yield* s.session.get(sessionID)).title).toBe("Generated title")
    yield* Fiber.interrupt(fiber)
  })

  scenario("does not automatically replace an existing session title", function* (s) {
    yield* prepareTitleGeneration
    yield* s.session.rename({ sessionID, title: "Manual title" })
    yield* s.admit("Follow-up prompt")
    yield* s.llm.push(TestLLM.text("Assistant response", "text-response"))

    yield* s.resume

    expect(s.requests).toHaveLength(1)
    expect((yield* s.session.get(sessionID)).title).toBe("Manual title")
  })

  scenario("coalesces title generation while a request is active", function* (s) {
    yield* prepareTitleGeneration

    const titleStarted = yield* Deferred.make<void>()
    const releaseTitle = yield* Deferred.make<void>()
    yield* Effect.gen(function* () {
      yield* s.admit("First prompt")
      yield* s.llm.push(
        Stream.unwrap(
          Deferred.succeed(titleStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseTitle)),
            Effect.as(Stream.fromIterable(TestLLM.text("Generated title", "text-title"))),
          ),
        ),
        TestLLM.text("First response", "text-first"),
        TestLLM.text("Second response", "text-second"),
      )

      const first = yield* s.resume.pipe(Effect.forkChild)
      yield* Deferred.await(titleStarted).pipe(Effect.timeout("5 seconds"))
      expect(s.requests[0]?.system.map((part) => part.text)).toContain("Generate a title.")
      yield* Fiber.join(first)
      yield* s.admit("Second prompt")
      yield* s.resume

      expect(s.requests).toHaveLength(3)
      const renamed = yield* watchRename(sessionID)
      yield* Deferred.succeed(releaseTitle, undefined)
      yield* Fiber.join(renamed)
      expect((yield* s.session.get(sessionID)).title).toBe("Generated title")
    }).pipe(Effect.ensuring(Deferred.succeed(releaseTitle, undefined)))
  })

  scenario("retries title generation from the first prompt after title and execution failures", function* (s) {
    yield* prepareTitleGeneration

    yield* s.admit("First prompt")
    yield* s.llm.push(Stream.fail(invalidRequest()), Stream.fail(invalidRequest()))
    expect((yield* s.resume.pipe(Effect.exit))._tag).toBe("Failure")

    yield* s.admit("Second prompt")
    const titleFailed = yield* Deferred.make<void>()
    yield* s.llm.push(
      Stream.fail(providerRejected({ message: "Title provider unavailable" })).pipe(
        Stream.ensuring(Deferred.succeed(titleFailed, undefined)),
      ),
      TestLLM.text("Recovered", "text-recovered"),
    )
    yield* s.resume
    yield* Deferred.await(titleFailed)
    yield* Effect.yieldNow
    expect((yield* s.session.get(sessionID)).title).toBeUndefined()

    const renamed = yield* watchRename(sessionID)
    yield* s.admit("Third prompt")
    yield* s.llm.push(
      TestLLM.text("Generated title", "text-title"),
      TestLLM.text("Recovered again", "text-recovered-again"),
    )
    yield* s.resume
    yield* Fiber.join(renamed)

    expect(s.requests).toHaveLength(6)
    expect(JSON.stringify(s.requests[2]?.messages)).toContain("First prompt")
    expect(JSON.stringify(s.requests[2]?.messages)).not.toContain("Second prompt")
    expect(JSON.stringify(s.requests[4]?.messages)).toContain("First prompt")
    expect(JSON.stringify(s.requests[4]?.messages)).not.toContain("Third prompt")
    expect((yield* s.session.get(sessionID)).title).toBe("Generated title")
  })

  scenario("advertises and executes a location registered tool", function* (s) {
    const registry = yield* Tool.Service
    const contexts: Tool.Context[] = []
    yield* transformTools(
      registry,
      {
        location_context: {
          name: "location_context",
          description: "Read application context",
          input: Schema.Struct({ query: Schema.String }),
          output: Schema.Struct({ answer: Schema.String }),
          execute: ({ query }, context) =>
            Effect.gen(function* () {
              contexts.push(context)
              yield* context.progress({ phase: "reading" })
              return { output: { answer: query.toUpperCase() } }
            }),
        },
      },
      { codemode: false },
    )
    yield* s.admit("Use application context")
    yield* s.llm.push(TestLLM.toolCall("call-location", "location_context", { query: "hello" }), [])

    const progressFiber = yield* s.bus.subscribe(SessionEvent.Tool.Progress).pipe(
      Stream.filter((event) => event.data.sessionID === sessionID && event.data.id === "call-location"),
      Stream.take(1),
      Stream.runCollect,
      Effect.forkScoped({ startImmediately: true }),
    )

    yield* s.resume

    expect(s.requests[0]?.tools.map((tool) => tool.name)).toContain("location_context")
    expect(contexts).toEqual([
      {
        sessionID,
        agent: Agent.ID.make("build"),
        messageID: expect.stringMatching(/^msg_/),
        id: Tool.CallID.make("call-location"),
        progress: expect.any(Function),
        cancel: expect.anything(),
        tool: { call: expect.any(Function) },
      },
    ])
    expect(Array.from(yield* Fiber.join(progressFiber))[0]?.data.metadata).toEqual({ phase: "reading" })
    expect(yield* s.context).toMatchObject([
      Expected.user("Use application context"),
      Expected.assistant({}, [
        Expected.completedTool({ id: "call-location" }, { content: [Expected.text('{"answer":"HELLO"}')] }),
      ]),
    ])
  })

  scenario("executes a tool renamed by a session context hook", function* (s) {
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "context", (event) =>
      Effect.sync(() => {
        event.tools.renamed_echo = event.tools.echo!
        delete event.tools.echo
      }),
    )
    yield* s.admit("Use the renamed tool")
    yield* s.llm.push(TestLLM.toolCall("call-renamed", "renamed_echo", { text: "renamed" }), [])

    yield* s.resume

    expect(s.requests[0]?.tools.map((tool) => tool.name)).toContain("renamed_echo")
    expect(s.requests[0]?.tools.map((tool) => tool.name)).not.toContain("echo")
    expect(s.executions).toEqual(["renamed"])
  })

  // ACF (CP-ocp-060): a waiting notice is not work, whether already queued or admitted by the idle hook.
  for (const waiting of [false, true])
    scenario(
      `B13 ${waiting ? "pre-existing" : "hook-admitted"} stored notice ends a stepped drain once`,
      function* (s) {
        const runner = yield* SessionRunner.Service
        const hooks = yield* PluginHooks.Service
        const idles: number[] = []
        const notices: SessionMessage.ID[] = []
        const admit = s.session
          .synthetic({
            sessionID,
            text: "B13 notice only",
            metadata: { stored_notice: { producer: "test", key: "b13-only", kind: "event" } },
            resume: false,
          })
          .pipe(
            Effect.tap((item) => Effect.sync(() => notices.push(item.id))),
            Effect.orDie,
          )
        yield* hooks.register("session", "experimental.idle", () =>
          Effect.gen(function* () {
            idles.push(s.requests.length)
            // This is also the spin trap: the wrong `has(input)` check fails at invocation two, not by timeout.
            expect(idles.length).toBe(1)
            if (!waiting) yield* admit
          }),
        )
        yield* s.admit("B13 first input")
        yield* s.llm.push(TestLLM.text("Done", "b13-first"))
        const gate = yield* s.llm.gate()
        const run = yield* runner.drain({ sessionID }).pipe(Effect.forkChild)
        yield* gate.started
        if (waiting) yield* admit
        yield* gate.release
        expect(yield* Fiber.join(run)).toEqual(SessionRunner.DrainResult.Complete())
        expect(idles).toEqual([1])
        expect(s.requests).toHaveLength(1)
        expect(notices).toHaveLength(1)
        expect((yield* s.inbox).map((item) => item.id)).toEqual(notices)
        expect((yield* s.messages).some((message) => notices.includes(message.id))).toBe(false)
        // `has` intentionally retains its broader contract; only the idle caller changed.
        expect(yield* SessionInbox.has(s.db, sessionID, "input")).toBe(true)
        expect(yield* SessionInbox.nextPromotable(s.db, sessionID, "input")).toBeUndefined()
      },
    )

  scenario(
    "B13 ordinary idle-hook input continues with a waiting notice before it and a fresh response",
    function* (s) {
      const runner = yield* SessionRunner.Service
      const hooks = yield* PluginHooks.Service
      const idles: number[] = []
      const responses: Array<SessionMessage.ID | undefined> = []
      yield* hooks.register("session", "context", (event) =>
        Effect.sync(() => responses.push(event.assistantMessageID)),
      )
      yield* hooks.register("session", "experimental.idle", () =>
        Effect.gen(function* () {
          idles.push(s.requests.length)
          expect(idles.length).toBeLessThanOrEqual(2)
          if (idles.length !== 1) return
          yield* s.session.synthetic({ sessionID, text: "B13 ordinary continuation", resume: false }).pipe(Effect.orDie)
        }),
      )
      yield* s.admit("B13 first input")
      yield* s.llm.push(TestLLM.text("First", "b13-first"), TestLLM.text("Second", "b13-second"))
      const gate = yield* s.llm.gate()
      const run = yield* runner.drain({ sessionID }).pipe(Effect.forkChild)
      yield* gate.started
      const notice = yield* s.session.synthetic({
        sessionID,
        text: "B13 waiting notice",
        metadata: { stored_notice: { producer: "test", key: "b13-waiting", kind: "event" } },
        resume: false,
      })
      yield* gate.release
      expect(yield* Fiber.join(run)).toEqual(SessionRunner.DrainResult.Complete())
      expect(idles).toEqual([1, 2])
      expect(s.requests).toHaveLength(2)
      expect(userTexts(s.requests[1]).slice(-2)).toEqual(["B13 waiting notice", "B13 ordinary continuation"])
      expect(yield* s.inbox).toEqual([])
      expect(responses).toHaveLength(2)
      expect(responses.every((id) => id !== undefined)).toBe(true)
      expect(new Set(responses).size).toBe(2)
      const rows = (yield* s.messages).toReversed()
      expect(responses).toEqual(rows.filter((row) => row.type === "assistant").map((row) => row.id))
      expect(rows.findIndex((row) => row.id === notice.id)).toBeLessThan(
        rows.findIndex((row) => row.type === "synthetic" && row.text === "B13 ordinary continuation"),
      )
    },
  )

  scenario("B13 pending real input and a notice bypass the idle hook until that input finishes", function* (s) {
    const runner = yield* SessionRunner.Service
    const hooks = yield* PluginHooks.Service
    const idles: number[] = []
    yield* hooks.register("session", "experimental.idle", () =>
      Effect.sync(() => {
        idles.push(s.requests.length)
        expect(idles.length).toBe(1)
        expect(s.requests.length).toBe(2)
      }),
    )
    yield* s.admit("B13 first input")
    yield* s.llm.push(TestLLM.text("First", "b13-first"), TestLLM.text("Second", "b13-second"))
    const first = yield* s.llm.gate()
    const run = yield* runner.drain({ sessionID }).pipe(Effect.forkChild)
    yield* first.started
    const second = yield* s.llm.gate()
    yield* s.session.synthetic({
      sessionID,
      text: "B13 pending notice",
      metadata: { stored_notice: { producer: "test", key: "b13-pending", kind: "event" } },
      resume: false,
    })
    yield* s.session.prompt({ sessionID, text: "B13 real input", delivery: "queue", resume: false })
    yield* first.release
    yield* second.started
    expect(idles).toEqual([])
    expect(s.requests).toHaveLength(2)
    expect(userTexts(s.requests[1]).slice(-2)).toEqual(["B13 pending notice", "B13 real input"])
    yield* second.release
    expect(yield* Fiber.join(run)).toEqual(SessionRunner.DrainResult.Complete())
    expect(idles).toEqual([2])
    expect(yield* s.inbox).toEqual([])
  })

  for (const allow of [true, false])
    scenario(
      `passes stored metadata to hooks, then ${allow ? "allows" : "refuses"} their undeclared edit`,
      function* (s) {
        // ACF: #63590 metadata is visible to either hook, but only an explicitly opted-in model accepts the edit.
        if (allow) s.notices = { requestOnly: "allow" }
        const hooks = yield* PluginHooks.Service
        yield* hooks.register("session", "prompt", (event) =>
          Effect.sync(() => {
            event.metadata = { canary: { context: ["CANARY-TOKEN"] } }
          }),
        )
        const seen: string[] = []
        yield* hooks.register("session", "context", (event) =>
          Effect.sync(() => {
            // Mirrors JavaScript plugins, which edit the payload in place.
            for (const message of event.messages) {
              const canary = hookMetadata(message)?.canary as { context: string[] } | undefined
              if (message.role !== "user" || canary === undefined) continue
              seen.push(...canary.context)
              ;(message.content as Array<UserMessage["content"][number]>).unshift(
                Message.text(canary.context.join("\n")),
              )
            }
          }),
        )
        yield* s.llm.push(TestLLM.text("Done", "text-done"))
        yield* s.runPrompt("Start")

        expect(seen).toEqual(["CANARY-TOKEN"])
        expect(s.requests[0]?.messages.at(-1)?.content).toEqual([
          ...(allow ? [Message.text("CANARY-TOKEN")] : []),
          Message.text("Start"),
        ])
        expect(s.requests[0]?.messages.some((message) => Object.hasOwn(message, "metadata"))).toBe(false)
        const compiled = yield* compileRequest(s.requests[0]!)
        expect(JSON.stringify(compiled.body).includes("CANARY-TOKEN")).toBe(allow)
        expect(JSON.stringify(compiled.body)).not.toContain('"metadata"')
      },
    )

  scenario("keeps context hook edits to messages without stored metadata", function* (s) {
    // ACF: an ordinary upstream in-place context edit requires an explicit opt-in.
    s.notices = { requestOnly: "allow" }
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "context", (event) =>
      Effect.sync(() => {
        for (const message of event.messages) {
          if (message.role !== "user" || hookMetadata(message) !== undefined) continue
          ;(message.content as Array<UserMessage["content"][number]>).unshift(Message.text("EDITED"))
        }
      }),
    )
    yield* s.llm.push(TestLLM.text("Done", "text-done"))

    yield* s.runPrompt("Start")

    expect(s.requests[0]?.messages.at(-1)?.content).toEqual([Message.text("EDITED"), Message.text("Start")])
  })

  for (const resume of [false, true]) {
    scenario(
      `continues instead of going idle when a session idle hook admits input (resume: ${resume})`,
      function* (s) {
        const hooks = yield* PluginHooks.Service
        const idles: Session.ID[] = []
        yield* hooks.register("session", "experimental.idle", (event) =>
          Effect.gen(function* () {
            idles.push(event.sessionID)
            if (idles.length > 1) return
            yield* s.session
              .synthetic({
                sessionID: event.sessionID,
                text: "Keep going",
                description: "Continuing",
                metadata: { source: "test" },
                resume,
              })
              .pipe(Effect.orDie)
          }),
        )
        yield* s.llm.push(TestLLM.text("First answer", "text-first"), TestLLM.text("Second answer", "text-second"))

        yield* s.runPrompt("Start")

        expect(idles).toEqual([sessionID, sessionID])
        expect(s.requests).toHaveLength(2)
        expect(s.requests[1]?.messages.at(-1)).toMatchObject({
          role: "user",
          content: [{ type: "text", text: "Keep going" }],
        })
        expect(yield* s.context).toMatchObject([
          Expected.user("Start"),
          Expected.assistant({}, [Expected.text("First answer")]),
          { type: "synthetic", text: "Keep going", description: "Continuing", metadata: { source: "test" } },
          Expected.assistant({}, [Expected.text("Second answer")]),
        ])
      },
    )
  }

  scenario("runs the session idle hook only once the session would go idle", function* (s) {
    const hooks = yield* PluginHooks.Service
    const idles: number[] = []
    yield* hooks.register("session", "experimental.idle", () => Effect.sync(() => idles.push(s.requests.length)))
    yield* s.admit("First")
    yield* s.llm.push(TestLLM.toolCall("call-echo", "echo", { text: "hello" }), TestLLM.text("Done", "text-done"))

    yield* s.resume

    expect(s.requests).toHaveLength(2)
    expect(idles).toEqual([2])
  })

  scenario("passes background work of the session and its descendants to the idle hook", function* (s) {
    const jobs = yield* Job.Service
    const hooks = yield* PluginHooks.Service
    const childID = Session.ID.make("ses_runner_child")
    yield* insertSession(childID, sessionID)
    yield* insertSession(otherSessionID)
    const background = (recovery: Job.Recovery, id: string) =>
      jobs.start({ id, type: recovery.kind, recovery, run: Effect.never }).pipe(Effect.andThen(jobs.background(id)))
    yield* background({ kind: "shell", sessionID, shellID: "shell-own", command: "bun dev" }, "shell-own")
    yield* background(
      {
        kind: "subagent",
        parentSessionID: sessionID,
        childSessionID: childID,
        agent: "explore",
        description: "Find callers",
      },
      childID,
    )
    yield* background({ kind: "shell", sessionID: childID, shellID: "shell-child", command: "bun test" }, "shell-child")
    yield* background(
      { kind: "shell", sessionID: otherSessionID, shellID: "shell-other", command: "bun build" },
      "shell-other",
    )
    // Blocking work is not background work: only jobs moved to the background count.
    yield* jobs.start({
      id: "shell-blocking",
      type: "shell",
      recovery: { kind: "shell", sessionID, shellID: "shell-blocking", command: "sleep 10" },
      run: Effect.never,
    })
    const events: SessionHooks["experimental.idle"][] = []
    yield* hooks.register("session", "experimental.idle", (event) => Effect.sync(() => events.push(event)))
    yield* s.llm.push(TestLLM.text("Waiting on background work", "text-waiting"))

    yield* s.runPrompt("Start")

    expect(events).toHaveLength(1)
    expect(events[0]?.background).toEqual([
      { kind: "shell", sessionID, shellID: "shell-own", command: "bun dev" },
      { kind: "subagent", sessionID, childSessionID: childID, agent: "explore", description: "Find callers" },
      { kind: "shell", sessionID: childID, shellID: "shell-child", command: "bun test" },
    ])
  })

  scenario("runs the idle hook again when a background notice wakes the session", function* (s) {
    const jobs = yield* Job.Service
    const hooks = yield* PluginHooks.Service
    const done = yield* Deferred.make<string>()
    yield* jobs.start({
      id: "shell-own",
      type: "shell",
      recovery: { kind: "shell", sessionID, shellID: "shell-own", command: "bun test" },
      run: Deferred.await(done),
    })
    yield* jobs.background("shell-own")
    const background: number[] = []
    yield* hooks.register("session", "experimental.idle", (event) =>
      Effect.sync(() => background.push(event.background.length)),
    )
    yield* s.llm.push(
      TestLLM.text("Waiting for the tests", "text-waiting"),
      TestLLM.text("Tests passed", "text-passed"),
    )

    yield* s.runPrompt("Start")
    yield* Deferred.succeed(done, "ok")
    yield* jobs.wait({ id: "shell-own" })
    // Admitted the way the shell tool delivers a background notice: the default resume wakes the Session.
    yield* s.session.synthetic({ sessionID, text: "Command finished" }).pipe(Effect.orDie)
    yield* s.session.wait(sessionID)

    expect(background).toEqual([1, 0])
    expect(s.requests).toHaveLength(2)
  })

  scenario("runs the idle hook after a move delivered at the idle boundary", function* (s) {
    const runner = yield* SessionRunner.Service
    const hooks = yield* PluginHooks.Service
    const idles: Session.ID[] = []
    yield* hooks.register("session", "experimental.idle", (event) => Effect.sync(() => idles.push(event.sessionID)))
    yield* s.admit("Before moving")
    yield* s.llm.push(TestLLM.text("Done", "text-done"))
    const stream = yield* s.llm.gate()
    const run = yield* runner.drain({ sessionID }).pipe(Effect.forkChild)
    yield* stream.started
    yield* s.sessionInbox.admit({
      id: SessionMessage.ID.create(),
      sessionID,
      item: {
        type: "move",
        payload: {
          location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
          projectID: Project.ID.global,
        },
        delivery: "queue",
      },
    })
    yield* stream.release
    const moved = yield* Fiber.join(run)

    expect(moved).toEqual(SessionRunner.DrainResult.Moved({ at: { _tag: "BetweenTurns" } }))
    expect(idles).toEqual([])
    if (moved._tag !== "Moved") throw new Error("Expected a Location handoff")

    // The destination drain has nothing to promote but still owes the idle hook for the step before the move.
    yield* runner.drain({ sessionID, at: moved.at })

    expect(idles).toEqual([sessionID])
    expect(s.requests).toHaveLength(1)
  })

  scenario("keeps idle hook input pending across a compaction admitted with it", function* (s) {
    const hooks = yield* PluginHooks.Service
    const idles: Session.ID[] = []
    yield* hooks.register("session", "experimental.idle", (event) =>
      Effect.gen(function* () {
        idles.push(event.sessionID)
        if (idles.length > 1) return
        yield* s.session.synthetic({ sessionID, text: "Keep going", resume: false }).pipe(Effect.orDie)
        yield* s.session.compact({ sessionID }).pipe(Effect.orDie)
      }),
    )
    yield* s.llm.push(
      TestLLM.text("First answer", "text-first"),
      TestLLM.text("## Objective\n- summary", "hook-summary"),
      TestLLM.text("Second answer", "text-second"),
    )

    yield* s.runPrompt("Start")

    expect(idles).toEqual([sessionID, sessionID])
    expect(s.requests).toHaveLength(3)
    expect(userTexts(s.requests[2])).toContain("Keep going")
    expect((yield* s.context).filter((message) => message.type === "synthetic")).toHaveLength(1)
    expect(yield* s.inbox).toEqual([])
  })

  scenario("does not run the session idle hook after manual compaction of an idle session", function* (s) {
    yield* s.runPrompt("First")
    const hooks = yield* PluginHooks.Service
    const idles: Session.ID[] = []
    yield* hooks.register("session", "experimental.idle", (event) => Effect.sync(() => idles.push(event.sessionID)))
    yield* s.llm.push(TestLLM.text("## Objective\n- summary", "idle-summary"))

    yield* s.session.compact({ sessionID })
    yield* s.resume

    expect(s.requests).toHaveLength(2)
    expect(idles).toEqual([])
  })

  scenario("executes the tool advertised before a registry reload", function* (s) {
    const registry = yield* Tool.Service
    const scope = yield* Scope.make()
    const executions: string[] = []
    yield* transformTools(
      registry,
      {
        reloaded: {
          name: "reloaded",
          description: "Record the advertised tool",
          input: Schema.Struct({}),
          output: Schema.Struct({ value: Schema.String }),
          execute: () =>
            Effect.sync(() => executions.push("advertised")).pipe(Effect.as({ output: { value: "advertised" } })),
        },
      },
      { codemode: false },
    ).pipe(Scope.provide(scope))
    yield* s.admit("Use the reloaded tool")
    yield* s.llm.push(TestLLM.toolCall("call-reloaded", "reloaded", {}), [])

    const run = yield* s.resumePaused
    yield* Scope.close(scope, Exit.void)
    yield* transformTools(
      registry,
      {
        reloaded: {
          name: "reloaded",
          description: "Record the replacement tool",
          input: Schema.Struct({}),
          output: Schema.Struct({ value: Schema.String }),
          execute: () =>
            Effect.sync(() => executions.push("replacement")).pipe(Effect.as({ output: { value: "replacement" } })),
        },
      },
      { codemode: false },
    )
    yield* run.finish

    expect(executions).toEqual(["advertised"])
    expect(yield* s.context).toMatchObject([
      Expected.user("Use the reloaded tool"),
      Expected.assistant({}, [
        Expected.completedTool({ id: "call-reloaded" }, { content: [Expected.text('{"value":"advertised"}')] }),
      ]),
    ])
  })

  scenario("starts a real runner step after default prompt recording", function* (s) {
    const message = yield* s.session.prompt({
      sessionID,
      text: "Run automatically",
    })
    yield* s.session.wait(sessionID)

    expect(s.requests).toHaveLength(1)
    expect(yield* s.messages).toMatchObject([{ id: message.id, type: "user", text: "Run automatically" }])
  })

  scenario("runs a follow-up when synthetic input arrives during an active continuation", function* (s) {
    const secondStarted = yield* Deferred.make<void>()
    const releaseSecond = yield* Deferred.make<void>()
    yield* s.llm.push(
      Stream.fromIterable(TestLLM.toolCall("call-echo", "echo", { text: "background started" })),
      Stream.unwrap(
        Deferred.succeed(secondStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseSecond)),
          Effect.as(Stream.fromIterable(TestLLM.stop())),
        ),
      ),
      Stream.fromIterable(TestLLM.text("Handled completion", "text-completion")),
    )
    yield* s.admit("Start background work")
    const running = yield* s.resume.pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(secondStarted)

    yield* s.session.synthetic({ sessionID, text: "Background work completed" })
    yield* Deferred.succeed(releaseSecond, undefined)
    yield* Fiber.join(running)

    expect(s.requests).toHaveLength(3)
    expect(userTexts(s.requests[2])).toContain("Background work completed")
  })

  scenario("streams one request with registry definitions from chronological user history", function* (s) {
    yield* s.admit("First")
    yield* s.runPrompt("Second")

    expect(s.requests).toHaveLength(1)
    expect(s.requests[0]?.model).toBe(model)
    expect(s.requests[0]?.tools.map((tool) => tool.name)).toEqual(["defect", "echo", "storefail"])
    expect(s.requests[0]?.messages.map((message) => ({ role: message.role, content: message.content }))).toEqual([
      { role: "user", content: [{ type: "text", text: "First" }] },
      { role: "user", content: [{ type: "text", text: "Second" }] },
    ])
    expect(yield* s.messages).toHaveLength(2)
  })

  scenario("marks the initial instruction sync as baseline metadata", function* (s) {
    const instructionEvents: Event.Payload[] = []
    const unsubscribe = yield* s.bus.listen((event) =>
      Effect.sync(() => {
        if (event.type === "session.instructions.updated") instructionEvents.push(event)
      }),
    )
    yield* s.runPrompt("First")
    s.systemBaseline = "Changed context"
    yield* s.runPrompt("Second")
    yield* unsubscribe

    expect(instructionEvents).toHaveLength(2)
    expect(instructionEvents[0]?.metadata).toEqual({ instructions: { initial: true } })
    expect(instructionEvents[1]?.metadata).toBeUndefined()
  })

  for (const policy of ["allow", "refuse"] as const)
    scenario(
      `T-23 ${policy}: missing instruction fold stays blocked until its initial source is available`,
      function* (s) {
        s.notices = policy === "allow" ? { requestOnly: "allow" } : { default: "refuse" }
        const messageID = SessionMessage.ID.create()
        s.systemUnavailable = true
        yield* s.session.prompt({
          id: messageID,
          sessionID,
          text: "First",
          resume: false,
        })

        const exit = yield* s.resume.pipe(Effect.exit)

        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(Instructions.InitializationBlocked)
        expect(s.requests).toHaveLength(0)
        expect(yield* SessionInbox.has(s.db, sessionID, "steer")).toBe(true)
        expect(
          yield* s.db.select().from(InstructionStateTable).where(eq(InstructionStateTable.session_id, sessionID)).get(),
        ).toBeUndefined()

        s.systemUnavailable = false
        yield* s.session.prompt({ id: messageID, sessionID, text: "First" })
        yield* s.session.wait(sessionID)

        expect(s.requests).toHaveLength(1)
        expect(messageRoles(s.requests[0])).toEqual(["user"])
      },
    )

  scenario(
    "preserves instruction state and interrupts the source Location runner after a Session moves",
    function* (s) {
      yield* s.runPrompt("First")
      const instructionState = yield* s.db
        .select()
        .from(InstructionStateTable)
        .where(eq(InstructionStateTable.session_id, sessionID))
        .get()

      yield* s.bus.publish(SessionEvent.Moved, {
        sessionID,
        location: Location.Ref.make({ directory: AbsolutePath.make("/moved") }),
        projectID: Project.ID.global,
      })
      expect(
        yield* s.db.select().from(InstructionStateTable).where(eq(InstructionStateTable.session_id, sessionID)).get(),
      ).toEqual(instructionState)

      yield* s.admit("Second")
      const exit = yield* s.resume.pipe(Effect.exit)

      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
      expect(s.requests).toHaveLength(1)
      expect(yield* SessionInbox.has(s.db, sessionID, "steer")).toBe(true)
    },
  )

  scenario("settles compaction and delivers a move while initial instructions are unavailable", function* (s) {
    const runner = yield* SessionRunner.Service
    s.systemUnavailable = true
    let reads = 0
    s.systemLoadHook = Effect.sync(() => {
      reads++
    })
    const compaction = yield* s.sessionInbox.admitCompaction({
      id: SessionMessage.ID.create(),
      sessionID,
      delivery: "queue",
    })
    yield* s.sessionInbox.admit({
      id: SessionMessage.ID.create(),
      sessionID,
      item: {
        type: "move",
        payload: {
          location: Location.Ref.make({ directory: AbsolutePath.make("/moved") }),
          projectID: Project.ID.global,
        },
        delivery: "queue",
      },
    })

    expect(yield* runner.drain({ sessionID })).toEqual(
      SessionRunner.DrainResult.Moved({ at: { _tag: "Fresh", forced: false } }),
    )

    // Compaction needs the model and instructions, so it reads them and fails; the move does not.
    expect(reads).toBe(1)
    expect(s.requests).toHaveLength(0)
    expect(yield* s.inbox).toEqual([])
    expect((yield* s.session.get(sessionID)).location.directory).toBe(AbsolutePath.make("/moved"))
    expect((yield* s.messages).find((message) => message.id === compaction.id)).toMatchObject({
      type: "compaction",
      status: "failed",
      error: { message: "Instruction initialization blocked by unavailable sources: test/context" },
    })
  })

  scenario("delivers a queued move atomically at the idle boundary", function* (s) {
    const inboxID = SessionMessage.ID.create()
    yield* s.sessionInbox.admit({
      id: inboxID,
      sessionID,
      item: {
        type: "move",
        payload: {
          location: Location.Ref.make({ directory: AbsolutePath.make("/moved") }),
          projectID: Project.ID.global,
        },
        delivery: "queue",
      },
    })

    yield* s.resume

    expect((yield* s.session.get(sessionID)).location.directory).toBe(AbsolutePath.make("/moved"))
    expect(yield* s.inbox).toEqual([])
    expect(s.requests).toEqual([])
    expect(s.closedTransports).toEqual([sessionID])
    expect(
      (yield* s.db
        .select({ type: EventTable.type })
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, sessionID))
        .orderBy(desc(EventTable.seq))
        .limit(2)
        .all()).map((event) => event.type),
    ).toEqual([Bus.versionedType(SessionEvent.Moved.type, 1), Bus.versionedType(SessionEvent.InboxDelivered.type, 1)])
  })

  for (const delivery of ["steer", "queue"] as const) {
    scenario(`preserves a tool continuation and step allowance across chained moves (${delivery})`, function* (s) {
      const agents = yield* Agent.Service
      yield* agents.transform((editor) =>
        editor.update(Agent.ID.make("build"), (agent) => {
          agent.steps = 2
        }),
      )
      yield* s.admit("Echo before moving")
      yield* s.llm.push(
        TestLLM.toolCall("call-move", "echo", { text: "moving" }),
        TestLLM.text("Done", "text-after-move"),
      )
      const tools = yield* s.blockTools()
      const run = yield* s.resume.pipe(Effect.forkChild)
      yield* tools.started
      yield* Effect.forEach(["steer", delivery] as const, (delivery) =>
        s.sessionInbox.admit({
          id: SessionMessage.ID.create(),
          sessionID,
          item: {
            type: "move",
            payload: {
              location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
              projectID: Project.ID.global,
            },
            delivery,
          },
        }),
      )

      yield* tools.release
      yield* Fiber.join(run)

      expect(s.requests).toHaveLength(2)
      expect(messageRoles(s.requests[1])?.slice(0, 3)).toEqual(["user", "assistant", "tool"])
      expect(s.requests[0]?.toolChoice).toBeUndefined()
      expect(s.requests[1]?.toolChoice).toMatchObject({ type: "none" })
      expect(
        (yield* recordedEventTypes(sessionID)).filter(
          (type) => type === "session.step.started.1" || type === "session.moved.1",
        ),
      ).toEqual(["session.step.started.1", "session.moved.1", "session.moved.1", "session.step.started.1"])
      expect(yield* s.inbox).toEqual([])
    })
  }

  scenario("keeps queued input parked across a mid-turn move", function* (s) {
    yield* s.admit("Echo before moving")
    yield* s.llm.push(
      TestLLM.toolCall("call-move", "echo", { text: "moving" }),
      TestLLM.text("Done", "text-after-move"),
      TestLLM.text("Handled queue", "text-after-queue"),
    )
    const tools = yield* s.blockTools()
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* tools.started
    yield* s.session.prompt({ sessionID, text: "Queued for later", delivery: "queue", resume: false })
    yield* s.sessionInbox.admit({
      id: SessionMessage.ID.create(),
      sessionID,
      item: {
        type: "move",
        payload: {
          location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
          projectID: Project.ID.global,
        },
        delivery: "steer",
      },
    })

    yield* tools.release
    yield* Fiber.join(run)

    // The resumed turn absorbs steers only; queued input waits for the turn to end.
    expect(s.requests).toHaveLength(3)
    expect(userTexts(s.requests[1])).not.toContain("Queued for later")
    expect(userTexts(s.requests[2])).toContain("Queued for later")
  })

  scenario("runs a queued control on Location entry before a carried continuation", function* (s) {
    const runner = yield* SessionRunner.Service
    yield* s.admit("Echo before moving")
    yield* s.llm.push(
      TestLLM.toolCall("call-entry", "echo", { text: "moving" }),
      TestLLM.text("## Objective\n- Entry summary", "entry-summary"),
      TestLLM.text("Continued", "entry-continuation"),
    )
    const stream = yield* s.llm.gate()
    const run = yield* runner.drain({ sessionID }).pipe(Effect.forkChild)
    yield* stream.started
    const compaction = yield* s.sessionInbox.admitCompaction({
      id: SessionMessage.ID.create(),
      sessionID,
      delivery: "queue",
    })
    yield* s.sessionInbox.admit({
      id: SessionMessage.ID.create(),
      sessionID,
      item: {
        type: "move",
        payload: {
          location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
          projectID: Project.ID.global,
        },
        delivery: "steer",
      },
    })
    yield* stream.release
    const moved = yield* Fiber.join(run)

    // ACF: the first response keys the stored max-step warning, including across moves.
    expect(moved).toEqual(
      SessionRunner.DrainResult.Moved({
        at: {
          _tag: "Continue",
          step: 2,
          first: (yield* s.messages).find((message) => message.type === "assistant")!.id,
        },
      }),
    )
    expect(s.requests).toHaveLength(1)
    expect(yield* SessionInbox.find(s.db, compaction.id)).toMatchObject({ id: compaction.id })
    if (moved._tag !== "Moved") throw new Error("Expected a Location handoff")

    // Location entry considers queued controls even when model work carries across the move.
    yield* runner.drain({ sessionID, at: moved.at })

    expect(s.requests).toHaveLength(3)
    expect(userTexts(s.requests[2])[0]).toContain("<summary>\n## Objective\n- Entry summary\n</summary>")
    expect(yield* s.inbox).toEqual([])
  })

  scenario(
    "restores installed native context with auto disabled and preserves it across fork and revert",
    function* (s) {
      const compaction = yield* SessionCompaction.Service
      yield* compaction.transform((editor) => editor.configure({ auto: false }))
      yield* s.runPrompt("Original request")
      s.systemBaseline = "Checkpoint instructions"
      yield* s.runPrompt("Before checkpoint")
      const replacement = [
        Message.assistant(CompactionPart.make({ provider: s.currentModel.provider, encrypted: "checkpoint" })),
      ]
      const native = { messages: JSON.parse(JSON.stringify(replacement)) }
      yield* s.bus.publish(SessionEvent.Compaction.Ended, {
        sessionID,
        reason: "manual",
        model: Model.Ref.make({
          id: Model.ID.make(s.currentModel.id),
          providerID: Provider.ID.make(s.currentModel.provider),
        }),
        text: "",
        native,
      })
      const checkpoint = (yield* s.messages).find((message) => message.type === "compaction")
      if (!checkpoint) throw new Error("Expected checkpoint")

      s.systemBaseline = "Newest instructions"
      const after = yield* s.runPrompt("After checkpoint")
      const continued = s.requests.at(-1)
      if (!continued) throw new Error("Expected continuation request")
      expect(continued.messages[0]).toEqual(replacement[0])
      expect(continued.system.map((part) => part.text)).toContain("Checkpoint instructions")
      expect(systemTexts(continued)).toEqual(["Newest instructions"])

      const forked = yield* s.session.fork({ sessionID, before: after.id })
      yield* s.session.prompt({ sessionID: forked.id, text: "Fork prompt", resume: false })
      yield* s.session.resume(forked.id)
      expect(s.requests.at(-1)?.messages[0]).toEqual(replacement[0])
      expect(s.requests.at(-1)?.system.map((part) => part.text)).toContain("Newest instructions")
      expect(s.requests.at(-1)?.messages.filter((message) => message.role === "system")).toEqual([
        Message.system("Newest instructions"),
      ])
      expect(
        (yield* s.session.messages({ sessionID: forked.id })).find((message) => message.type === "compaction"),
      ).toMatchObject({ native })

      const original = s.currentModel
      s.currentModel = LanguageModel.update(original, { id: "different-deployment" })
      yield* s.session.prompt({ sessionID: forked.id, text: "Switched fork", resume: false })
      yield* s.session.resume(forked.id)
      expect(s.requests.at(-1)?.messages[0]?.content).toEqual([Message.text("Original request")])
      expect(s.requests.at(-1)?.messages.filter((message) => message.role === "system")).toEqual([
        Message.system("Newest instructions"),
      ])
      s.currentModel = original

      yield* s.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID, to: checkpoint.id })
      yield* s.runPrompt("After revert")
      expect(
        s.requests
          .at(-1)
          ?.messages.flatMap((message) => [...message.content])
          .some((part) => part.type === "compaction"),
      ).toBe(false)
      expect(s.requests.at(-1)?.messages[0]?.content).toEqual([Message.text("Original request")])
      expect(
        (yield* s.session.messages({ sessionID: forked.id })).find((message) => message.type === "compaction"),
      ).toMatchObject({ native })
    },
  )

  scenario("seeds a fork with the parent's newest instruction values", function* (s) {
    yield* s.runPrompt("First")
    s.systemBaseline = "Changed context"
    const second = yield* s.runPrompt("Second")
    s.systemBaseline = "Latest context"
    yield* s.runPrompt("Third")

    const forked = yield* s.session.fork({ sessionID, before: second.id })
    expect(
      yield* s.db.select().from(InstructionStateTable).where(eq(InstructionStateTable.session_id, forked.id)).get(),
    ).toMatchObject({
      initial_values: { "test/context": Instructions.hash("Latest context") },
      current_values: { "test/context": Instructions.hash("Latest context") },
    })
    yield* s.session.prompt({ sessionID: forked.id, text: "Forked", resume: false })
    yield* s.session.resume(forked.id)

    expect(s.requests.at(-1)?.system.map((part) => part.text)).toEqual([defaultSystem, fakeIdentity, "Latest context"])
    // Copied history keeps the frozen chronological update; no new update is emitted.
    expect(systemTexts(s.requests.at(-1)!)).toContain("Changed context")
    expect(systemTexts(s.requests.at(-1)!)).not.toContain("Latest context")

    const recorded = yield* s.db
      .select()
      .from(EventTable)
      .where(eq(EventTable.aggregate_id, forked.id))
      .orderBy(asc(EventTable.seq))
      .all()
    yield* s.db.delete(SessionTable).where(eq(SessionTable.id, forked.id)).run()
    yield* s.bus.remove(forked.id)
    yield* Effect.forEach(
      recorded.map((event) => ({
        id: event.id,
        created: event.created,
        aggregateID: event.aggregate_id,
        seq: event.seq,
        type: event.type,
        data: event.data,
      })),
      (event) => s.bus.replay(event),
      { discard: true },
    )
    expect(
      yield* s.db.select().from(InstructionStateTable).where(eq(InstructionStateTable.session_id, forked.id)).get(),
    ).toMatchObject({ current_values: { "test/context": Instructions.hash("Latest context") } })
  })

  scenario("keeps nested forks self-contained", function* (s) {
    yield* s.runPrompt("First")
    s.systemBaseline = "Changed context"
    const second = yield* s.runPrompt("Second")

    const child = yield* s.session.fork({ sessionID, before: second.id })
    const inheritedFirst = (yield* s.session.messages({ sessionID: child.id })).find(
      (message) => message.type === "user" && message.text === "First",
    )
    if (!inheritedFirst) return yield* Effect.die(new Error("Nested fork boundary message not found"))
    const grandchild = yield* s.session.fork({
      sessionID: child.id,
      before: inheritedFirst.id,
    })

    expect(
      yield* s.db.select().from(InstructionStateTable).where(eq(InstructionStateTable.session_id, grandchild.id)).get(),
    ).toMatchObject({
      initial_values: { "test/context": Instructions.hash("Changed context") },
      current_values: { "test/context": Instructions.hash("Changed context") },
    })
    return undefined
  })

  scenario("re-establishes a fresh baseline when instruction state is missing", function* (s) {
    yield* s.runPrompt("First")
    yield* s.db.delete(InstructionStateTable).where(eq(InstructionStateTable.session_id, sessionID)).run()
    yield* s.admit("Second")
    s.requests.length = 0

    yield* s.resume

    expect(s.requests).toHaveLength(1)
    expect(s.requests[0]?.system.map((part) => part.text)).toEqual([defaultSystem, fakeIdentity, "Initial context"])
    expect(messageRoles(s.requests[0])).toEqual(["user", "user"])
    // The projected row is authoritative: a missing row admits a fresh baseline
    // instead of rebuilding from durable events.
    expect(
      yield* s.db
        .select({ data: EventTable.data })
        .from(EventTable)
        .where(eq(EventTable.type, "session.instructions.updated.2"))
        .all(),
    ).toHaveLength(2)
    expect(yield* s.db.select().from(InstructionStateTable).get()).toMatchObject({
      initial_values: { "test/context": Instructions.hash("Initial context") },
      current_values: { "test/context": Instructions.hash("Initial context") },
    })
  })

  scenario("keeps the initial instructions stable and derives a chronological update from values", function* (s) {
    yield* s.runPrompt("First")
    s.systemBaseline = "Changed context"
    yield* s.runPrompt("Second")

    for (const field of [
      "model",
      "maxTokens",
      "temperature",
      "topP",
      "topK",
      "frequencyPenalty",
      "presencePenalty",
      "seed",
      "stop",
      "providerOptions",
      "http",
      "headers",
      "toolChoice",
      "cache",
      "tools",
      "system",
    ] as const)
      expect(s.requests[1][field]).toEqual(s.requests[0][field])
    expect(s.requests[0].messages).toHaveLength(1)
    expect(s.requests[1].messages.slice(0, 1)).toEqual([...s.requests[0].messages])
    expect(s.requests.map((request) => request.system.map((part) => part.text))).toEqual([
      [defaultSystem, fakeIdentity, "Initial context"],
      [defaultSystem, fakeIdentity, "Initial context"],
    ])
    expect(messageRoles(s.requests[1])).toEqual(["user", "system", "user"])
    expect(s.requests[1]?.messages.at(1)?.content).toEqual([Expected.text("Changed context")])
    // The chronological update is a durable client-visible system message.
    const messages = yield* s.messages
    expect(messages).toHaveLength(3)
    expect(messages[1]).toMatchObject({ type: "system", text: "Changed context" })

    const updates = yield* s.db
      .select({ data: EventTable.data })
      .from(EventTable)
      .where(eq(EventTable.type, "session.instructions.updated.2"))
      .orderBy(asc(EventTable.seq))
      .all()
      .pipe(Effect.orDie)
    expect(updates).toHaveLength(2)
    expect(updates[0]?.data).toMatchObject({
      sessionID,
      delta: { "test/context": Instructions.hash("Initial context") },
    })
    expect(updates[1]?.data).toEqual({
      sessionID,
      delta: { "test/context": Instructions.hash("Changed context") },
      text: "Changed context",
    })
    yield* replaySessionProjection(sessionID)
    expect(yield* s.messages).toHaveLength(3)
  })

  scenario("keeps the system prompt stable across a committed revert", function* (s) {
    yield* s.runPrompt("First")
    s.systemBaseline = "Changed context"
    yield* s.runPrompt("Second")
    const third = yield* s.runPrompt("Third")
    const before = s.requests.at(-1)?.system.map((part) => part.text)
    expect(before).toEqual([defaultSystem, fakeIdentity, "Initial context"])

    yield* s.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID, to: third.id })
    yield* s.runPrompt("Fourth")

    expect(s.requests.at(-1)?.system.map((part) => part.text)).toEqual(before)
  })

  scenario("resyncs the instruction state when a committed revert removes an update", function* (s) {
    yield* s.runPrompt("First")
    s.systemBaseline = "Changed context"
    const second = yield* s.runPrompt("Second")
    s.systemBaseline = "Latest context"
    yield* s.runPrompt("Third")

    // The "Latest context" update is delivered with "Third", after the boundary.
    yield* s.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID, to: second.id })
    yield* s.runPrompt("Fourth")

    expect(s.requests.at(-1)?.system.map((part) => part.text)).toEqual([defaultSystem, fakeIdentity, "Latest context"])
    // The surviving "Changed context" update predates the fresh baseline and would contradict it.
    expect(messageRoles(s.requests.at(-1))).toEqual(["user", "user"])
    // ACF (CP-ocp-094): re-initialisation retires that update, which stays in the history as a marked row; only the
    // model's view (the request above) drops it.
    expect(
      (yield* s.context).flatMap((message) =>
        message.type === "system" ? [message.metadata?.instructionsRebaselined !== undefined] : [],
      ),
    ).toEqual([true])
  })

  scenario("hides an update a revert left behind once the source is removed", function* (s) {
    s.systemRemoved = true
    yield* s.runPrompt("First")
    s.systemRemoved = false
    s.systemBaseline = "Entered mode"
    const second = yield* s.runPrompt("Second")
    s.systemRemoved = true
    yield* s.runPrompt("Third")

    // The removal is delivered with "Third"; the "Entered mode" update survives before "Second".
    yield* s.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID, to: second.id })
    yield* s.runPrompt("Fourth")

    const last = s.requests.at(-1)!
    expect(systemTexts(last)).toEqual([])
    expect(userTexts(last)).toEqual(["First", "Fourth"])
    expect(last.system.map((part) => part.text).join("\n")).not.toContain("Entered mode")
    // Clients still see every message; only the model context hides the stale update.
    expect((yield* s.messages).filter((message) => message.type === "system")).toMatchObject([{ text: "Entered mode" }])
  })

  describe("agent instructions", () => {
    const plan = Agent.ID.make("plan")
    const build = Agent.ID.make("build")
    const orchestrator = Agent.ID.make("orchestrator")
    const leftPlan =
      "You are no longer the Plan agent. Stop following the instructions you were given as the Plan agent. Keep following anything the user asked for."
    const enteredPlan = "You are the Plan agent. Follow these instructions while you are the Plan agent:\n\nPlan rules"

    const defineAgents = Effect.fnUntraced(function* (rules = "Plan rules") {
      const agent = yield* Agent.Service
      yield* agent.transform((editor) => {
        editor.update(plan, (item) => {
          item.name = Agent.Name.make("Plan")
          item.mode = "primary"
          item.instructions = rules
        })
        editor.update(orchestrator, (item) => {
          item.name = Agent.Name.make("Orchestrator")
          item.mode = "primary"
          item.instructions = "Orchestrator rules"
        })
      })
    })
    const select = (s: Scenario, agent: Agent.ID) => s.session.switchAgent({ sessionID, agent })
    const texts = (request: LLMRequest) =>
      request.messages.flatMap((message) =>
        message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])),
      )
    const prompt = (request: LLMRequest | undefined) => request?.system.map((part) => part.text).join("\n") ?? ""

    scenario("puts a starting agent's instructions in the system prompt", function* (s) {
      yield* defineAgents()
      yield* select(s, plan)
      yield* s.runPrompt("First")

      expect(prompt(s.requests.at(-1))).toContain(enteredPlan)
      expect(systemTexts(s.requests.at(-1)!)).toEqual([])
    })

    scenario("adds instructions before the next prompt when switching in, keeping the system prompt", function* (s) {
      yield* defineAgents()
      yield* s.runPrompt("First")
      yield* select(s, plan)
      yield* s.runPrompt("Second")

      expect(s.requests[1]?.system).toEqual(s.requests[0]?.system)
      expect(prompt(s.requests[1])).not.toContain("Plan rules")
      expect(texts(s.requests[1]!)).toEqual(["First", enteredPlan, "Second"])
    })

    scenario("withdraws instructions when switching to an agent without any", function* (s) {
      yield* defineAgents()
      yield* select(s, plan)
      yield* s.runPrompt("First")
      yield* select(s, build)
      yield* s.runPrompt("Second")

      expect(s.requests[1]?.system).toEqual(s.requests[0]?.system)
      expect(systemTexts(s.requests[1]!)).toEqual([expect.stringContaining(leftPlan)])
      expect(messageRoles(s.requests[1])).toEqual(["user", "system", "user"])
    })

    scenario("sends nothing when switching away and back before the next step", function* (s) {
      yield* defineAgents()
      yield* select(s, plan)
      yield* s.runPrompt("First")
      yield* select(s, build)
      yield* select(s, plan)
      yield* s.runPrompt("Second")

      expect(systemTexts(s.requests[1]!)).toEqual([])
    })

    scenario("replaces one agent's instructions with another's in one update", function* (s) {
      yield* defineAgents()
      yield* select(s, plan)
      yield* s.runPrompt("First")
      yield* select(s, orchestrator)
      yield* s.runPrompt("Second")

      const updates = systemTexts(s.requests[1]!)
      expect(updates).toHaveLength(1)
      expect(updates[0]).toContain(leftPlan)
      expect(updates[0]).toContain("Orchestrator rules")
    })

    scenario("sends changed instructions when a plugin edits the selected agent", function* (s) {
      yield* defineAgents()
      yield* select(s, plan)
      yield* s.runPrompt("First")
      yield* defineAgents("New plan rules")
      yield* s.runPrompt("Second")

      expect(systemTexts(s.requests[1]!)).toEqual([
        "Your instructions as the Plan agent changed. These replace the previous ones:\n\nNew plan rules",
      ])
    })

    scenario("sends an agent's own selected and unselected texts exactly as written", function* (s) {
      const agent = yield* Agent.Service
      const define = (unselected: string) =>
        agent.transform((editor) =>
          editor.update(plan, (item) => {
            item.name = Agent.Name.make("Plan")
            item.mode = "primary"
            item.instructions = { selected: "Plan rules", unselected }
          }),
        )
      yield* define("Left Plan mode")
      yield* select(s, plan)
      yield* s.runPrompt("First")
      expect(prompt(s.requests[0])).toContain("Plan rules")
      expect(prompt(s.requests[0])).not.toContain("You are the Plan agent")

      // Editing only the unselected text sends nothing while the agent is still selected.
      yield* define("You have left Plan mode")
      yield* s.runPrompt("Second")
      expect(systemTexts(s.requests[1]!)).toEqual([])

      yield* select(s, build)
      yield* s.runPrompt("Third")
      expect(systemTexts(s.requests[2]!)).toEqual(["You have left Plan mode"])

      // After compaction on build, neither text is shown: unselected is only for the switch itself.
      yield* s.llm.push(TestLLM.text("## Objective\n- summary", "custom-summary"))
      yield* s.session.compact({ sessionID })
      yield* s.resume
      yield* s.runPrompt("Fourth")
      expect(prompt(s.requests.at(-1))).not.toContain("Plan rules")
      expect(prompt(s.requests.at(-1))).not.toContain("left Plan mode")
      expect(systemTexts(s.requests.at(-1)!)).toEqual([])
    })

    scenario("sends an agent's new selected text as written when a plugin edits it", function* (s) {
      const agent = yield* Agent.Service
      const define = (selected: string) =>
        agent.transform((editor) =>
          editor.update(plan, (item) => {
            item.name = Agent.Name.make("Plan")
            item.mode = "primary"
            item.instructions = { selected, unselected: "Left Plan mode" }
          }),
        )
      yield* define("Plan rules")
      yield* select(s, plan)
      yield* s.runPrompt("First")
      yield* define("New plan rules")
      yield* s.runPrompt("Second")
      expect(systemTexts(s.requests[1]!)).toEqual(["New plan rules"])
    })

    scenario("moves instructions into the system prompt at compaction", function* (s) {
      yield* defineAgents()
      yield* s.runPrompt("First")
      yield* select(s, plan)
      yield* s.runPrompt("Second")
      yield* s.llm.push(TestLLM.text("## Objective\n- summary", "agent-summary"))
      yield* s.session.compact({ sessionID })
      yield* s.resume
      yield* s.runPrompt("Third")

      expect(prompt(s.requests.at(-1))).toContain("Plan rules")
      expect(systemTexts(s.requests.at(-1)!)).toEqual([])
    })

    scenario("keeps instructions after reverting past the switch into the agent", function* (s) {
      yield* defineAgents()
      const first = yield* s.runPrompt("First")
      yield* select(s, plan)
      yield* s.runPrompt("Second")
      yield* s.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID, to: first.id })
      yield* s.runPrompt("Third")

      expect(prompt(s.requests.at(-1))).toContain("Plan rules")
      expect(texts(s.requests.at(-1)!)).toEqual(["Third"])
    })

    scenario("drops instructions after reverting between entering and leaving the agent", function* (s) {
      yield* defineAgents()
      yield* s.runPrompt("First")
      yield* select(s, plan)
      const second = yield* s.runPrompt("Second")
      yield* select(s, build)
      yield* s.runPrompt("Third")
      yield* s.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID, to: second.id })
      yield* s.runPrompt("Fourth")

      expect(prompt(s.requests.at(-1))).not.toContain("Plan rules")
      expect(texts(s.requests.at(-1)!)).toEqual(["First", "Fourth"])
    })
  })

  scenario("uses the selected model family prompt when the agent does not override it", function* (s) {
    s.currentModel = LanguageModel.make({ id: "gpt-5", provider: "openai", route: OpenAIChat.route })
    yield* s.admit("First")

    yield* s.llm.push(TestLLM.text("Done", "text-provider-prompt"))
    yield* s.resume

    expect(s.requests.at(-1)?.system.map((part) => part.text)).toEqual([
      expect.stringContaining("# Delegation"),
      gptIdentity,
      "Initial context",
    ])
  })

  scenario("uses the selected model family prompt when the agent system override is empty", function* (s) {
    s.currentModel = LanguageModel.make({ id: "gpt-5", provider: "openai", route: OpenAIChat.route })
    const agent = yield* Agent.Service
    yield* agent.transform((editor) =>
      editor.update(Agent.ID.make("build"), (agent) => {
        agent.system = ""
        agent.mode = "primary"
      }),
    )
    yield* s.admit("First")

    yield* s.llm.push(TestLLM.text("Done", "text-empty-agent-system"))
    yield* s.resume

    expect(s.requests.at(-1)?.system.map((part) => part.text)).toEqual([
      expect.stringContaining("# Delegation"),
      gptIdentity,
      "Initial context",
    ])
  })

  scenario("includes the effective default agent system before durable context", function* (s) {
    const agent = yield* Agent.Service
    yield* agent.transform((editor) =>
      editor.update(Agent.ID.make("build"), (agent) => {
        agent.system = "Build agent instructions"
        agent.mode = "primary"
      }),
    )
    yield* s.admit("First")

    yield* s.llm.push(TestLLM.text("Done", "text-build"))
    yield* s.resume

    expect(s.requests.at(-1)?.system.map((part) => part.text)).toEqual([
      "Build agent instructions",
      fakeIdentity,
      "Initial context",
    ])
  })

  scenario("uses the configured default agent system for omitted-agent sessions", function* (s) {
    const agent = yield* Agent.Service
    yield* agent.transform((editor) => {
      editor.update(Agent.ID.make("build"), (agent) => {
        agent.system = "Build agent instructions"
        agent.mode = "primary"
      })
      editor.update(Agent.ID.make("reviewer"), (agent) => {
        agent.system = "Reviewer instructions"
        agent.mode = "primary"
      })
      editor.default(Agent.ID.make("reviewer"))
    })
    yield* s.admit("First")

    yield* s.llm.push(TestLLM.text("Done", "text-reviewer"))
    yield* s.resume

    expect(s.requests.at(-1)?.system.map((part) => part.text)).toEqual([
      "Reviewer instructions",
      fakeIdentity,
      "Initial context",
    ])
    expect((yield* s.messages)[0]).toMatchObject({ type: "assistant", agent: "reviewer" })
  })

  scenario("uses an explicitly selected non-build agent system", function* (s) {
    const agent = yield* Agent.Service
    yield* agent.transform((editor) =>
      editor.update(Agent.ID.make("reviewer"), (agent) => {
        agent.system = "Reviewer instructions"
        agent.mode = "primary"
      }),
    )
    yield* s.db
      .update(SessionTable)
      .set({ agent: Agent.ID.make("reviewer") })
      .where(eq(SessionTable.id, sessionID))
      .run()
      .pipe(Effect.orDie)
    yield* s.admit("First")

    yield* s.llm.push(TestLLM.text("Done", "text-selected"))
    yield* s.resume

    expect(s.requests.at(-1)?.system.map((part) => part.text)).toEqual([
      "Reviewer instructions",
      fakeIdentity,
      "Initial context",
    ])
    expect((yield* s.messages)[0]).toMatchObject({ type: "assistant", agent: "reviewer" })
  })

  scenario("fails before the model request when the selected agent is unavailable", function* (s) {
    yield* s.db
      .update(SessionTable)
      .set({ agent: Agent.ID.make("explore") })
      .where(eq(SessionTable.id, sessionID))
      .run()
      .pipe(Effect.orDie)
    yield* s.session.prompt({ sessionID, text: "Inspect files", resume: false })

    s.requests.length = 0
    yield* s.llm.push([])
    const failure = yield* s.resume.pipe(Effect.flip)

    expect(failure).toMatchObject({
      _tag: "Session.AgentNotFoundError",
      sessionID,
      agent: "explore",
    })
    expect(s.requests).toHaveLength(0)
  })

  scenario("updates selected-agent skill instructions after an agent switch", function* (s) {
    const agents = yield* Agent.Service
    yield* agents.transform((editor) =>
      editor.update(Agent.ID.make("reviewer"), (agent) => {
        agent.mode = "primary"
      }),
    )
    s.skillBaselines.set(Agent.ID.make("build"), "Build skills")
    yield* s.runPrompt("First")
    s.skillBaselines.set(Agent.ID.make("reviewer"), "Reviewer skills")
    yield* s.bus.publish(SessionEvent.AgentSelected, {
      sessionID,
      agent: Agent.ID.make("reviewer"),
    })
    yield* s.runPrompt("Second")

    expect(s.requests.map((request) => request.system.map((part) => part.text))).toEqual([
      [defaultSystem, fakeIdentity, "Build skills\n\nInitial context"],
      [defaultSystem, fakeIdentity, "Build skills\n\nInitial context"],
    ])
    expect(systemTexts(s.requests[1])).toContainEqual(expect.stringContaining("Reviewer skills"))
  })

  scenario("keeps the sampled agent when selection changes during observation", function* (s) {
    s.skillBaselines.set(Agent.ID.make("build"), "Build skills")
    s.skillBaselines.set(Agent.ID.make("reviewer"), "Reviewer skills")
    let switched = false
    s.systemLoadHook = Effect.suspend(() => {
      if (switched) return Effect.void
      switched = true
      return s.bus
        .publish(SessionEvent.AgentSelected, {
          sessionID,
          agent: Agent.ID.make("reviewer"),
        })
        .pipe(Effect.asVoid)
    })
    yield* s.runPrompt("First")

    expect(s.requests.map((request) => request.system.map((part) => part.text))).toEqual([
      [defaultSystem, fakeIdentity, "Build skills\n\nInitial context"],
    ])
  })

  scenario("keeps the sampled model when selection changes during model resolution", function* (s) {
    let switched = false
    s.modelResolveHook = Effect.suspend(() => {
      if (switched) return Effect.void
      switched = true
      return s.bus
        .publish(SessionEvent.ModelSelected, {
          sessionID,
          model: { id: ID.make("replacement"), providerID: Provider.ID.make("fake") },
        })
        .pipe(Effect.asVoid)
    })
    yield* s.runPrompt("First")
    expect(s.requests.map((request) => request.model)).toEqual([model])
    expect(s.requests.map((request) => request.system.map((part) => part.text))).toEqual([
      [defaultSystem, fakeIdentity, "Initial context"],
    ])
  })

  scenario("admits removed context as a chronological System message", function* (s) {
    yield* s.runPrompt("First")
    s.systemRemoved = true
    yield* s.runPrompt("Second")

    expect(messageRoles(s.requests[1])).toEqual(["user", "system", "user"])
    expect(s.requests[1]?.messages.at(1)?.content).toEqual([
      Expected.text("System context source removed: test/context"),
    ])
    expect(yield* s.messages).toHaveLength(3)
  })

  scenario("renders API context entries through add, change, and removal", function* (s) {
    const contextEntries = yield* InstructionEntry.Service
    yield* contextEntries.put({ sessionID, key: "deploy-target", value: "production" })
    yield* s.runPrompt("First")

    // String values render verbatim inside the initial tagged block.
    expect(s.requests[0]?.system.map((part) => part.text)).toEqual([
      defaultSystem,
      fakeIdentity,
      ["Initial context", "", '<context key="deploy-target">', "production", "</context>"].join("\n"),
    ])
    // Each source stays keyed, so a provider can leave out what its own harness already supplies.
    // `testLLM` strips the empty Code Mode notice from the text only.
    expect(s.requests[0]?.system.at(-1)?.metadata?.experimental).toEqual({
      instructions: [
        expect.objectContaining({ key: "core/codemode" }),
        { key: "test/context", text: "Initial context" },
        { key: "api/deploy-target", text: '<context key="deploy-target">\nproduction\n</context>' },
      ],
    })

    // Non-string JSON pretty-prints; the change narrates as a System update.
    yield* contextEntries.put({ sessionID, key: "deploy-target", value: { region: "us-east-1" } })
    yield* s.runPrompt("Second")

    expect(messageRoles(s.requests[1])).toEqual(["user", "system", "user"])
    expect(s.requests[1]?.messages.at(1)?.content).toEqual([
      Expected.text(
        [
          'The context under "deploy-target" changed and supersedes the previous value:',
          '<context key="deploy-target">',
          "{",
          '  "region": "us-east-1"',
          "}",
          "</context>",
        ].join("\n"),
      ),
    ])
    expect(yield* contextEntries.list(sessionID)).toEqual([{ key: "deploy-target", value: { region: "us-east-1" } }])

    // Deleting the row announces removal through the stored removal text.
    yield* contextEntries.remove({ sessionID, key: "deploy-target" })
    yield* s.runPrompt("Third")

    expect(messageRoles(s.requests[2])).toEqual(["user", "system", "user", "system", "user"])
    expect(s.requests[2]?.messages.at(-2)?.content).toEqual([
      Expected.text('The context under "deploy-target" no longer applies. Disregard it.'),
    ])
    expect(yield* contextEntries.list(sessionID)).toEqual([])
  })

  scenario("retains JSON null API entries as values", function* (s) {
    const entries = yield* InstructionEntry.Service
    yield* entries.put({ sessionID, key: "nullable", value: "present" })
    yield* s.runPrompt("First")

    yield* entries.put({ sessionID, key: "nullable", value: null })
    yield* s.runPrompt("Second")

    expect(s.requests[1]?.messages.at(1)?.content).toEqual([
      Expected.text(
        [
          'The context under "nullable" changed and supersedes the previous value:',
          '<context key="nullable">',
          "null",
          "</context>",
        ].join("\n"),
      ),
    ])
    expect(yield* entries.list(sessionID)).toEqual([{ key: "nullable", value: null }])
  })

  scenario("accepts API instruction entries up to 256 KiB", function* () {
    const entries = yield* InstructionEntry.Service
    const value = "x".repeat(InstructionEntry.MaxValueBytes - 2)

    yield* entries.put({ sessionID, key: "large", value })

    expect(yield* entries.list(sessionID)).toEqual([{ key: "large", value }])
  })

  scenario("rejects API instruction entries larger than 256 KiB", function* () {
    const entries = yield* InstructionEntry.Service

    const exit = yield* entries
      .put({ sessionID, key: "oversized", value: "x".repeat(InstructionEntry.MaxValueBytes) })
      .pipe(Effect.exit)

    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(InstructionEntry.ValueTooLargeError)
    expect(yield* entries.list(sessionID)).toEqual([])
  })

  scenario("keeps initial instructions and chronological updates after a model switch", function* (s) {
    yield* s.runPrompt("First")
    s.systemBaseline = "Changed context"
    yield* s.runPrompt("Second")
    yield* s.bus.publish(SessionEvent.ModelSelected, {
      sessionID,
      model: { id: ID.make("replacement"), providerID: Provider.ID.make("fake") },
    })
    s.systemBaseline = "Replacement context"
    yield* s.runPrompt("Third")

    expect(s.requests.map((request) => request.system.map((part) => part.text))).toEqual([
      [defaultSystem, fakeIdentity, "Initial context"],
      [defaultSystem, fakeIdentity, "Initial context"],
      [defaultSystem, replacementIdentity, "Initial context"],
    ])
    expect(messageRoles(s.requests[1])).toEqual(["user", "system", "user"])
    expect(s.requests[2]?.messages.filter((message) => message.role === "system")).toHaveLength(2)
    expect((yield* s.context).map((message) => message.type)).toEqual([
      "user",
      "system",
      "user",
      "model-switched",
      "system",
      "user",
    ])
    yield* replaySessionProjection(sessionID)
    expect(yield* s.messages).toHaveLength(6)
    yield* s.runPrompt("Fourth")
  })

  scenario("records a same-model effort switch as a cache-preserving effort update", function* (s) {
    s.currentModel = LanguageModel.make({ id: "claude-opus-5", provider: "anthropic", route: AnthropicMessages.route })
    const model = { id: ID.make("claude-opus-5"), providerID: Provider.ID.make("anthropic") }
    yield* s.bus.publish(SessionEvent.ModelSelected, {
      sessionID,
      model: { ...model, variant: Model.VariantID.make("high") },
    })
    yield* s.llm.push(TestLLM.text("Earlier answer", "text-effort-high"))
    yield* s.runPrompt("First")
    yield* s.bus.publish(SessionEvent.ModelSelected, {
      sessionID,
      model: { ...model, variant: Model.VariantID.make("low") },
    })
    s.currentModel = LanguageModel.update(s.currentModel, { options: { providerOptions: { effort: "low" } } })
    yield* s.llm.push(TestLLM.text("Later answer", "text-effort-low"))
    yield* s.runPrompt("Second")

    expect(messageRoles(s.requests[1])).toEqual(["user", "assistant", "system", "user"])
    expect(s.requests[1]?.messages[2]).toEqual(Message.effort({ effort: "low", previous: "high" }))

    const compiled = yield* compileRequest(s.requests[1]!)
    expect(compiled.body).toMatchObject({
      output_config: { effort: "high" },
      messages: [
        { role: "user" },
        { role: "assistant" },
        { role: "system", content: [], output_config: { effort: "low" } },
        { role: "user" },
      ],
    })
  })

  scenario("preserves instruction values while a source is temporarily unavailable", function* (s) {
    yield* s.runPrompt("First")
    yield* s.bus.publish(SessionEvent.ModelSelected, {
      sessionID,
      model: { id: ID.make("replacement"), providerID: Provider.ID.make("fake") },
    })
    s.systemUnavailable = true
    yield* s.runPrompt("Second")
    s.systemUnavailable = false
    s.systemBaseline = "Replacement context"
    yield* s.runPrompt("Third")

    expect(s.requests.map((request) => request.system.map((part) => part.text))).toEqual([
      [defaultSystem, fakeIdentity, "Initial context"],
      [defaultSystem, replacementIdentity, "Initial context"],
      [defaultSystem, replacementIdentity, "Initial context"],
    ])
  })

  scenario("narrates only the Code Mode tools that change, through compaction and fork", function* (s) {
    const registry = yield* Tool.Service
    const register = (name: string, count: number, from = 0) =>
      Effect.gen(function* () {
        const scope = yield* Scope.make()
        const tools = Object.fromEntries(
          Array.from({ length: count }, (_, offset) => [
            `${name}_${from + offset}`,
            {
              name: `${name}_${from + offset}`,
              description: `${name} tool ${from + offset}`,
              input: Schema.Struct({ id: Schema.String }),
              output: Schema.String,
              execute: () => Effect.succeed({ output: "ok" }),
            } satisfies ToolInfo,
          ]),
        )
        yield* transformTools(registry, tools, { namespace: name }).pipe(Scope.provide(scope))
        return scope
      })
    const catalogOf = (request: LLMRequest | undefined) =>
      request?.system.map((part) => part.text).find((text) => text.includes("# Code Mode")) ?? ""
    const updates = (request: LLMRequest | undefined) =>
      request ? systemTexts(request).filter((text) => text.startsWith("The Code Mode tool catalog has changed")) : []
    const signature = (name: string, index: number) =>
      `  - tools.${name}.${name}_${index}({\n  id: string,\n}): Promise<string> // ${name} tool ${index}`

    yield* register("alpha", 12)
    yield* s.runPrompt("First")
    expect(catalogOf(s.requests.at(-1))).toContain(`- alpha (12 tools)\n${signature("alpha", 0)}`)

    const beta = yield* register("beta", 1)
    yield* s.runPrompt("Second")
    expect(updates(s.requests.at(-1))).toEqual([
      `The Code Mode tool catalog has changed.\n\nNew tools are available:\n- beta (1 tool)\n${signature("beta", 0)}`,
    ])
    // The next step rebuilds the same catalog and has nothing to say.
    yield* s.runPrompt("Again")
    expect(updates(s.requests.at(-1))).toHaveLength(1)

    yield* Scope.close(beta, Exit.void)
    yield* s.runPrompt("Third")
    expect(updates(s.requests.at(-1)).at(-1)).toBe(
      "The Code Mode tool catalog has changed.\n\nThe following tool namespaces are no longer available and must not be used: `beta`.",
    )

    yield* register("alpha", 1, 12)
    yield* s.runPrompt("Fourth")
    expect(updates(s.requests.at(-1)).at(-1)).toBe(
      `The Code Mode tool catalog has changed.\n\nNew tools are available in addition to those previously listed:\n${signature("alpha", 12)}`,
    )

    // Compaction restates the current catalog as the new baseline and has no update to send.
    yield* s.llm.push(TestLLM.text("## Objective\n- summary", "catalog-summary"))
    yield* s.session.compact({ sessionID })
    yield* s.resume
    const latest = yield* s.runPrompt("Fifth")
    expect(catalogOf(s.requests.at(-1))).toContain(signature("alpha", 12))
    expect(catalogOf(s.requests.at(-1))).not.toContain("- beta")
    expect(updates(s.requests.at(-1))).toEqual([])

    // A fork starts from the same catalog and has nothing to narrate.
    const forked = yield* s.session.fork({ sessionID, before: latest.id })
    yield* s.session.prompt({ sessionID: forked.id, text: "Forked", resume: false })
    yield* s.session.resume(forked.id)
    expect(catalogOf(s.requests.at(-1))).toContain(signature("alpha", 12))
    expect(updates(s.requests.at(-1))).toEqual([])
  })

  scenario("moves the epoch at compaction and narrates later changes", function* (s) {
    yield* s.runPrompt("First")
    s.systemBaseline = "Changed before compaction"
    yield* s.llm.push(TestLLM.text("## Objective\n- summary", "epoch-summary"))
    yield* s.session.compact({ sessionID })
    yield* s.resume
    expect(systemTexts(s.requests[1])).toEqual([])
    expect((yield* s.context).some((message) => message.type === "system")).toBe(false)
    s.systemBaseline = "Replacement context"
    yield* s.runPrompt("Second")

    expect(s.requests.map((request) => request.system.map((part) => part.text))).toEqual([
      [defaultSystem, fakeIdentity, "Initial context"],
      [defaultSystem, fakeIdentity, "Initial context"],
      [defaultSystem, fakeIdentity, "Initial context"],
    ])
    expect(messageRoles(s.requests[2])).toEqual(["user", "system", "user"])
    expect(s.requests[2]?.messages.at(1)?.content).toEqual([Expected.text("Replacement context")])
    yield* replaySessionProjection(sessionID)
    const latest = yield* s.runPrompt("Third")
    expect(systemTexts(s.requests[3])).toEqual(["Replacement context"])
    const fork = yield* s.session.fork({ sessionID, before: latest.id })
    expect(
      (yield* s.session.context(fork.id)).flatMap((message) => (message.type === "system" ? [message.text] : [])),
    ).toEqual(["Replacement context"])
  })

  for (const order of ["before", "between", "after"] as const) {
    scenario(`prioritizes manual compaction admitted ${order} two steers at the safe boundary`, function* (s) {
      s.currentModel = recoveryModel
      yield* s.llm.push(
        TestLLM.text("Active complete", "active"),
        TestLLM.text("## Objective\n- Active work checkpoint", "summary"),
        TestLLM.text("Steers complete", "steers"),
      )
      yield* s.admit("Active work")
      const active = yield* s.resumePaused
      const compactID = SessionMessage.ID.create()
      if (order === "before") yield* s.session.compact({ sessionID, id: compactID })
      const first = yield* s.admit("STEER_A")
      if (order === "between") yield* s.session.compact({ sessionID, id: compactID })
      const second = yield* s.admit("STEER_B")
      if (order === "after") yield* s.session.compact({ sessionID, id: compactID })
      expect((yield* s.session.compact({ sessionID })).id).toBe(compactID)

      expect(s.requests).toHaveLength(1)
      expect(yield* s.inbox).toHaveLength(3)
      expect((yield* s.messages).some((message) => message.type === "compaction")).toBe(false)
      yield* active.finish

      expect(userTexts(s.requests[1]).at(-1)).toContain("Summarize only what the user and the assistant said and did")
      expect(s.requests).toHaveLength(3)
      expect(userTexts(s.requests[1])).not.toContain("STEER_A")
      expect(userTexts(s.requests[1])).not.toContain("STEER_B")
      expect(userTexts(s.requests[2]).slice(-2)).toEqual(["STEER_A", "STEER_B"])
      expect(yield* s.inbox).toEqual([])
      expect((yield* s.messages).filter((message) => message.id === compactID)).toMatchObject([
        { type: "compaction", status: "completed" },
      ])
      expect((yield* s.context).filter((message) => message.type === "user").map((message) => message.id)).toEqual([
        first.id,
        second.id,
      ])
      // An advisory drain must not redeliver either steer or rerun compaction.
      const runner = yield* SessionRunner.Service
      yield* runner.drain({ sessionID })
      expect(s.requests).toHaveLength(3)
    })
  }

  scenario("waits for active tools before prioritizing compaction over pending steers", function* (s) {
    yield* s.llm.push(
      TestLLM.toolCall("call-active", "echo", { text: "active" }),
      TestLLM.text("## Objective\n- Tool work checkpoint", "summary"),
      TestLLM.text("Steers complete", "steers"),
    )
    yield* s.admit("Active work")
    const tools = yield* s.blockTools()
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* tools.started
    yield* s.admit("STEER_A")
    yield* s.admit("STEER_B")
    const compact = yield* s.session.compact({ sessionID })
    expect(s.requests).toHaveLength(1)
    expect((yield* s.messages).some((message) => message.id === compact.id)).toBe(false)
    yield* tools.release
    yield* Fiber.join(run)

    expect(s.requests).toHaveLength(3)
    expect(userTexts(s.requests[1]).at(-1)).toContain("Summarize only what the user and the assistant said and did")
    expect(s.requests[1].messages.some((message) => message.role === "tool")).toBe(true)
    expect(userTexts(s.requests[2]).slice(-2)).toEqual(["STEER_A", "STEER_B"])
    expect(yield* s.inbox).toEqual([])
  })

  scenario("rechecks compaction admitted during boundary context preparation", function* (s) {
    yield* s.runPrompt("Earlier work")
    yield* s.admit("STEER_A")
    yield* s.admit("STEER_B")
    const preparing = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    s.systemLoadHook = Deferred.succeed(preparing, undefined).pipe(Effect.andThen(Deferred.await(release)))
    yield* s.llm.push(
      TestLLM.text("## Objective\n- Earlier work checkpoint", "summary"),
      TestLLM.text("Steers complete", "steers"),
    )
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* Deferred.await(preparing)
    yield* s.session.compact({ sessionID })
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(run)
    expect(s.requests).toHaveLength(3)
    expect(userTexts(s.requests[1]).at(-1)).toContain("Summarize only what the user and the assistant said and did")
    expect(userTexts(s.requests[2]).slice(-2)).toEqual(["STEER_A", "STEER_B"])
    expect(yield* s.inbox).toEqual([])
  })

  for (const outcome of ["cancelled", "failed"] as const) {
    scenario(`preserves both earlier steers when prioritized compaction is ${outcome}`, function* (s) {
      yield* s.llm.push(TestLLM.text("Active complete", "active"))
      yield* s.admit("Active work")
      const active = yield* s.resumePaused
      const first = yield* s.admit("STEER_A")
      const second = yield* s.admit("STEER_B")
      const compact = yield* s.session.compact({ sessionID })
      if (outcome === "cancelled") yield* s.session.cancelInbox({ sessionID, inboxID: compact.id })
      if (outcome === "failed")
        yield* s.llm.push(TestLLM.failAfter(providerRejected({ message: "summary unavailable" })))
      yield* s.llm.push(TestLLM.text("Steers complete", "steers"))
      yield* active.finish

      expect(s.requests).toHaveLength(outcome === "cancelled" ? 2 : 3)
      if (outcome === "failed") {
        expect(userTexts(s.requests[1]).at(-1)).toContain("Summarize only what the user and the assistant said and did")
        expect((yield* s.messages).find((message) => message.id === compact.id)).toMatchObject({
          status: "failed",
          error: { type: "provider.invalid-request", message: "summary unavailable" },
        })
      }
      if (outcome === "cancelled") expect((yield* s.messages).some((message) => message.id === compact.id)).toBe(false)
      expect(userTexts(s.requests[s.requests.length - 1]).slice(-2)).toEqual(["STEER_A", "STEER_B"])
      expect(
        (yield* s.context)
          .filter((message) => message.id === first.id || message.id === second.id)
          .map((message) => message.id),
      ).toEqual([first.id, second.id])
      expect(yield* s.inbox).toEqual([])
    })
  }

  scenario("keeps steers durable across interrupted priority compaction and replay", function* (s) {
    yield* s.runPrompt("Earlier work")
    const first = yield* s.admit("STEER_A")
    const second = yield* s.admit("STEER_B")
    yield* s.llm.push(TestLLM.text("## Objective\n- Interrupted checkpoint", "summary"))
    const summary = yield* s.llm.gate()
    const compact = yield* s.session.compact({ sessionID })
    yield* summary.started
    expect(userTexts(s.requests[1]).at(-1)).toContain("Summarize only what the user and the assistant said and did")
    expect((yield* s.inbox).map((item) => item.id)).toEqual([first.id, second.id])
    yield* s.session.interrupt(sessionID)
    yield* s.session.wait(sessionID)
    yield* summary.release
    expect((yield* s.messages).find((message) => message.id === compact.id)).toMatchObject({ status: "failed" })
    yield* replaySessionProjection(sessionID)
    expect((yield* s.inbox).map((item) => item.id)).toEqual([first.id, second.id])

    yield* s.llm.push(TestLLM.text("Recovered steers", "steers"))
    yield* s.resume
    expect(s.requests).toHaveLength(3)
    expect(userTexts(s.requests[2]).slice(-2)).toEqual(["STEER_A", "STEER_B"])
    expect(yield* s.inbox).toEqual([])
  })

  scenario("does not pull compaction across an earlier move", function* (s) {
    yield* s.admit("STEER_A")
    yield* s.sessionInbox.admit({
      id: SessionMessage.ID.create(),
      sessionID,
      item: {
        type: "move",
        payload: {
          location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
          projectID: Project.ID.global,
        },
        delivery: "steer",
      },
    })
    yield* s.admit("STEER_B")
    yield* s.sessionInbox.admitCompaction({ id: SessionMessage.ID.create(), sessionID, delivery: "steer" })
    yield* s.llm.push(
      TestLLM.text("First steer complete", "first"),
      TestLLM.text("## Objective\n- Source work checkpoint", "summary"),
      TestLLM.text("Second steer complete", "second"),
    )
    yield* s.resume
    expect(s.requests).toHaveLength(3)
    expect(userTexts(s.requests[0])).toEqual(["STEER_A"])
    expect(userTexts(s.requests[1]).at(-1)).toContain("Summarize only what the user and the assistant said and did")
    expect(userTexts(s.requests[2]).at(-1)).toBe("STEER_B")
    expect(
      (yield* recordedEventTypes(sessionID)).filter(
        (type) => type === "session.moved.1" || type === "session.compaction.started.1",
      ),
    ).toEqual(["session.moved.1", "session.compaction.started.1"])
  })

  scenario("runs steers before queued compaction and later queued input", function* (s) {
    s.currentModel = recoveryModel
    yield* s.llm.push(
      TestLLM.toolCall("call-active", "echo", { text: "active" }),
      TestLLM.text("Steer complete", "text-steer"),
      [LLMEvent.textDelta({ id: "summary", text: "## Objective\n- durable summary" })],
      TestLLM.text("Queue complete", "text-queue"),
    )
    yield* s.admit("Active work")
    const active = yield* s.resumePaused

    const first = yield* s.session.compact({ sessionID, delivery: "queue" })
    expect(yield* SessionInbox.find(s.db, first.id)).toMatchObject({
      id: first.id,
    })
    expect((yield* s.messages).find((message) => message.id === first.id)).toBeUndefined()

    yield* s.admit("Steer after compaction")
    yield* s.session.synthetic({ sessionID, text: "Completion after compaction", resume: false })
    yield* s.session.prompt({
      sessionID,
      text: "Queue after compaction",
      delivery: "queue",
      resume: false,
    })
    expect(yield* SessionInbox.has(s.db, sessionID, "steer")).toBe(true)

    yield* active.finish

    expect(s.requests).toHaveLength(4)
    expect(userTexts(s.requests[1])).toContain("Steer after compaction")
    expect(userTexts(s.requests[1])).toContain("Completion after compaction")
    expect(userTexts(s.requests[3])).toContain("Queue after compaction")
    expect(yield* SessionInbox.find(s.db, first.id)).toBeUndefined()
    expect((yield* s.messages).find((message) => message.id === first.id)).toMatchObject({
      type: "compaction",
      status: "completed",
      summary: "## Objective\n- durable summary",
    })
  })

  scenario("releases queued prompts when durable compaction fails", function* (s) {
    s.currentModel = recoveryModel
    yield* s.llm.push(
      TestLLM.text("Active complete", "text-active-failure"),
      [],
      [],
      TestLLM.text("Continued", "text-after-failure"),
    )
    yield* s.admit("Active work")
    const active = yield* s.resumePaused

    const compaction = yield* s.session.compact({ sessionID })
    yield* s.session.prompt({
      sessionID,
      text: "Continue after failure",
      delivery: "queue",
      resume: false,
    })
    yield* active.finish

    expect(s.requests).toHaveLength(4)
    expect(userTexts(s.requests[3])).toContain("Continue after failure")
    expect(yield* SessionInbox.find(s.db, compaction.id)).toBeUndefined()
    expect((yield* s.messages).find((message) => message.id === compaction.id)).toMatchObject({
      type: "compaction",
      status: "failed",
    })
    expect(
      (yield* recordedEventTypes(sessionID)).filter(
        (type) => type === Bus.versionedType(SessionEvent.Compaction.Failed.type, 1),
      ),
    ).toHaveLength(1)
  })

  scenario("explains when manual compaction has no history", function* (s) {
    const compaction = yield* s.session.compact({ sessionID })

    yield* s.resume

    expect(yield* SessionInbox.find(s.db, compaction.id)).toBeUndefined()
    expect((yield* s.messages).find((message) => message.id === compaction.id)).toMatchObject({
      type: "compaction",
      status: "failed",
      reason: "manual",
      error: { type: "compaction.unavailable", message: "Nothing to compact yet" },
    })
    expect(
      (yield* recordedEventTypes(sessionID)).filter(
        (type) => type === Bus.versionedType(SessionEvent.Compaction.Failed.type, 1),
      ),
    ).toHaveLength(1)
  })

  scenario("delivers steered manual compaction when the model has no context limit", function* (s) {
    s.currentModel = unknownContextModel
    yield* s.llm.push(TestLLM.text("Earlier answer", "text-manual-unknown-history"))
    yield* s.runPrompt("Earlier question")

    s.requests.length = 0
    yield* s.llm.push(TestLLM.text("## Objective\n- Manual summary", "text-manual-unknown-summary"))
    const compaction = yield* s.session.compact({ sessionID, delivery: "steer" })
    yield* s.resume

    expect(s.requests).toHaveLength(1)
    expect(userTexts(s.requests[0])[0]).toContain("Earlier question")
    expect((yield* s.messages).find((message) => message.id === compaction.id)).toMatchObject({
      type: "compaction",
      status: "completed",
      summary: "## Objective\n- Manual summary",
    })
  })

  scenario("runs manual compaction at the next step boundary before queued prompts", function* (s) {
    s.currentModel = recoveryModel
    yield* s.llm.push(
      TestLLM.text("Active complete", "text-active-steer-compact"),
      [LLMEvent.textDelta({ id: "summary", text: "## Objective\n- durable summary" })],
      TestLLM.text("Queue complete", "text-queue-after-compact"),
    )
    yield* s.admit("Active work")
    const active = yield* s.resumePaused

    const compaction = yield* s.session.compact({ sessionID })
    yield* s.session.prompt({ sessionID, text: "Queued prompt", delivery: "queue", resume: false })
    yield* active.finish

    // Steer-delivered compaction runs at the boundary after the active step, ahead of
    // the queued prompt, and consuming it does not trigger an input-free model call.
    expect(s.requests).toHaveLength(3)
    expect(userTexts(s.requests[2])).toContain("Queued prompt")
    expect(yield* SessionInbox.find(s.db, compaction.id)).toBeUndefined()
    expect((yield* s.messages).find((message) => message.id === compaction.id)).toMatchObject({
      type: "compaction",
      status: "completed",
      summary: "## Objective\n- durable summary",
    })
  })

  scenario("runs manual compaction before the continuation of an active tool turn", function* (s) {
    s.currentModel = recoveryModel
    yield* s.llm.push(
      TestLLM.toolCall("call-active", "echo", { text: "active" }),
      [LLMEvent.textDelta({ id: "summary", text: "## Objective\n- durable summary" })],
      TestLLM.text("Continued", "text-continued-after-compact"),
    )
    yield* s.admit("Active work")
    const active = yield* s.resumePaused

    const compaction = yield* s.session.compact({ sessionID })
    yield* active.finish

    // The compaction summary is requested before the tool turn's continuation step.
    expect(s.requests).toHaveLength(3)
    expect((yield* s.messages).find((message) => message.id === compaction.id)).toMatchObject({
      type: "compaction",
      status: "completed",
      summary: "## Objective\n- durable summary",
    })
  })

  scenario("preserves provider errors from manual compaction", function* (s) {
    yield* s.llm.push(TestLLM.text("Earlier answer", "text-manual-provider-history"))
    yield* s.runPrompt("Earlier question")

    yield* s.llm.push(TestLLM.failAfter(providerRejected({ message: "summary unavailable" })))
    const compaction = yield* s.session.compact({ sessionID })
    yield* s.resume

    expect((yield* s.messages).find((message) => message.id === compaction.id)).toMatchObject({
      type: "compaction",
      status: "failed",
      error: { type: "provider.invalid-request", message: "summary unavailable" },
    })
  })

  for (const route of [OpenAIChat.route, OpenAIResponses.route, AnthropicMessages.route]) {
    for (const reason of ["manual", "auto"] as const) {
      scenario(`preserves the session request prefix during ${reason} compaction (${route.id})`, function* (s) {
        const agents = yield* Agent.Service
        const hooks = yield* PluginHooks.Service
        const compaction = yield* SessionCompaction.Service
        // The idle step past the threshold would start a background summary, which keeps the next prompt verbatim
        // instead of summarizing it; this covers the summary written when compaction is due.
        yield* compaction.transform((editor) => editor.configure({ background: false }))
        const agentID = Agent.ID.make("reviewer")
        const variant = Model.VariantID.make("test-variant")
        s.currentModel = LanguageModel.make({
          id: route === AnthropicMessages.route ? "claude-sonnet-4-6" : "gpt-5",
          provider: route === AnthropicMessages.route ? "anthropic" : "openai",
          route,
        })
        yield* agents.transform((editor) =>
          editor.update(agentID, (agent) => {
            agent.system = "Review the project carefully."
          }),
        )
        yield* s.bus.publish(SessionEvent.AgentSelected, { sessionID, agent: agentID })
        yield* s.bus.publish(SessionEvent.ModelSelected, {
          sessionID,
          model: { id: ID.make(s.currentModel.id), providerID: Provider.ID.make(s.currentModel.provider), variant },
        })
        const requestAgents: Agent.ID[] = []
        const hook = (event: SessionHooks["context"]) =>
          Effect.sync(() => {
            expect(event.agent).toBe(agentID)
            expect(event.model.variant).toBe(variant)
            event.system.push(SystemPart.make("Hook-provided instructions"))
            event.tools.echo.description = "Hook-provided tool description"
            event.options.maxTokens = 4_000
          })
        yield* hooks.register("session", "context", hook)
        yield* hooks.register("session", "compaction", hook)
        yield* hooks.register("session", "model.request", (event) =>
          Effect.sync(() => {
            requestAgents.push(event.agent)
          }),
        )
        yield* s.llm.push(
          TestLLM.toolCall("call-prefix", "echo", { text: "x".repeat(4_000) }),
          TestLLM.textWithUsage("Earlier answer", "prefix-answer", 185_000),
          TestLLM.complete(
            {
              reason: { normalized: "stop" },
              providerMetadata: { [s.currentModel.provider]: { responseId: "summary" } },
            },
            LLMEvent.textDelta({ id: "prefix-summary", text: "## Objective\n- Checkpoint summary" }),
          ),
        )
        yield* s.runPrompt("Review these changes")
        if (reason === "manual") {
          yield* s.session.compact({ sessionID })
          yield* s.resume
        }
        if (reason === "auto") {
          yield* s.llm.push(TestLLM.text("Continued", "prefix-continued"))
          yield* s.runPrompt("Retained recent request")
        }

        const normal = s.requests[1]
        const compact = s.requests[2]
        expect(compact.messages.slice(0, normal.messages.length)).toEqual([...normal.messages])
        expect(compact.messages.at(-1)).toMatchObject({
          role: "user",
          content: [{ type: "text", text: SessionCompaction.buildPrompt(false) }],
        })
        expect(userTexts(compact).includes("Retained recent request")).toBe(reason === "auto")
        for (const field of [
          "model",
          "system",
          "tools",
          "maxTokens",
          "temperature",
          "topP",
          "topK",
          "frequencyPenalty",
          "presencePenalty",
          "seed",
          "stop",
          "providerOptions",
          "toolChoice",
          "cache",
          "promptCacheKey",
          "http",
          "headers",
        ] as const)
          expect(compact[field]).toEqual(normal[field])
        expect(compact.toolChoice).toBeUndefined()
        expect(compact.system.map((part) => part.text)).toContain("Review the project carefully.")
        expect(requestAgents[2]).toBe(agentID)
        expect(s.executions).toEqual(["x".repeat(4_000)])
        const stored = (yield* s.messages).find((message) => message.type === "compaction")
        expect(stored).toMatchObject({ model: { id: s.currentModel.id, providerID: s.currentModel.provider, variant } })
        // The summary call's provider metadata is never replayed, so it is not stored.
        expect(stored).not.toHaveProperty("native")

        // Compare wire content without the cache breakpoints that move to the new final message.
        const before = yield* compileRequest({ ...normal, cache: "none" })
        const after = yield* compileRequest({ ...compact, cache: "none" })
        const key = route === OpenAIResponses.route ? "input" : "messages"
        const input = Schema.decodeUnknownSync(Schema.Array(Schema.Unknown))
        const prefix = input(before.body[key])
        expect(input(after.body[key]).slice(0, prefix.length)).toEqual([...prefix])
        expect(after.body).toMatchObject(
          Object.fromEntries(Object.entries(before.body).filter(([name]) => name !== key)),
        )
      })
    }
  }

  for (const response of ["tools", "reasoning", "invalid text"] as const) {
    for (const summary of [true, false]) {
      scenario(
        `compaction ${summary ? "recovers" : "stops"} after one template reminder for ${response}`,
        function* (s) {
          yield* s.llm.push(TestLLM.text("Earlier answer", "summary-history"))
          yield* s.runPrompt("Earlier question")
          s.requests.length = 0
          const invalid =
            response === "tools"
              ? TestLLM.toolCall("call-summary", "echo", { text: "must not execute" })
              : response === "reasoning"
                ? TestLLM.stop(
                    LLMEvent.reasoningDelta({ id: "summary-reasoning", text: "## Objective\n- Not a summary" }),
                  )
                : TestLLM.text("Let me search the codebase. I will fill in ## Objective later.", "invalid-summary")
          yield* s.llm.push(
            invalid.map((event) =>
              LLMEvent.is.stepFinish(event)
                ? { ...event, providerMetadata: { openai: { responseId: "rejected-summary-state" } } }
                : event,
            ),
            summary
              ? [LLMEvent.textDelta({ id: "summary-recovered", text: "### Active\n- Recovered summary" })]
              : invalid,
          )
          const compact = yield* s.session.compact({ sessionID })
          yield* s.resume

          expect(s.requests).toHaveLength(2)
          expect(s.requests[1].messages.slice(0, -1)).toEqual([...s.requests[0].messages])
          expect(userTexts(s.requests[1]).at(-1)).toContain("did not fill in the required summary template")
          // ACF CP-ocp-063: the summary instruction and the reminder are request-only; the history before them is not.
          const flags = s.requests[1].messages.map(requestOnly)
          expect(flags.slice(-2)).toEqual([true, true])
          expect(flags.slice(0, -2).some(Boolean)).toBe(false)
          expect(s.requests.every((request) => request.toolChoice === undefined)).toBe(true)
          expect(s.executions).toEqual([])
          expect(JSON.stringify(yield* s.messages)).not.toContain("rejected-summary-state")
          expect((yield* s.messages).find((message) => message.id === compact.id)).toMatchObject(
            summary
              ? { status: "completed", summary: "### Active\n- Recovered summary" }
              : {
                  status: "failed",
                  error: {
                    type: "compaction.failed",
                    message:
                      response === "invalid text"
                        ? "Compaction summary did not match the required template"
                        : "Compaction produced no summary",
                  },
                },
          )
          if (!summary)
            expect(
              (yield* s.context).some((message) => message.type === "user" && message.text === "Earlier question"),
            ).toBe(true)
        },
      )
    }
  }

  scenario("waits for plugin activation before each step and tool call", function* (s) {
    const waits: Array<[number, number]> = []
    s.activationHook = Effect.sync(() => {
      waits.push([s.requests.length, s.executions.length])
    })
    yield* s.llm.push(
      TestLLM.toolCall("call-activation", "echo", { text: "echo" }),
      TestLLM.text("Done", "text-after-activation"),
    )
    yield* s.runPrompt("Question")

    // Model requests and tool executions seen at each wait: drain entry, step 1, the tool call, step 2.
    expect(waits).toEqual([
      [0, 0],
      [0, 0],
      [1, 0],
      [1, 1],
    ])
  })

  scenario("B3 primary retry awaits activation before context selection and hook dispatch", function* (s) {
    const hooks = yield* PluginHooks.Service
    const order: string[] = []
    const state = { armed: false, activated: false, retries: 0 }
    s.activationHook = Effect.sync(() => {
      if (!state.armed) return
      order.push("activation")
      state.activated = true
    })
    // InstructionBuiltIns.load is performed inside the real SessionContext.select, before history loading.
    // Moving the retry wait below select (or removing it) trips this witness, not just a request-time count.
    s.selectionHook = Effect.sync(() => {
      if (!state.armed) return
      order.push("select")
      expect(state.activated).toBe(true)
    })
    yield* hooks.register("session", "retry", (event) =>
      Effect.sync(() => {
        state.retries++
        expect(state.retries).toBe(1)
        order.push("retry")
        state.armed = true
        event.decision = { retry: true, delay: 0 }
      }),
    )
    yield* hooks.register("session", "context", () =>
      Effect.sync(() => {
        if (!state.armed) return
        order.push("context")
        expect(state.activated).toBe(true)
      }),
    )
    yield* s.llm.push(Stream.fail(providerUnavailable()), TestLLM.text("Retry accepted", "b3-retry"))
    yield* s.runPrompt("Retry after plugins reload")
    expect(s.requests).toHaveLength(2)
    expect(order).toEqual(["retry", "activation", "select", "context"])
    expect(state.retries).toBe(1)
    expect(yield* s.inbox).toEqual([])
  })

  scenario("restarts compaction drafts after transient failures and unsuccessful finishes", function* (s) {
    yield* s.llm.push(TestLLM.text("Earlier answer", "text-manual-failure-history"))
    yield* s.runPrompt("Earlier question")
    s.requests.length = 0
    const hooks = yield* PluginHooks.Service
    const retries: PluginHooks.Domains["session"]["retry"][] = []
    yield* hooks.register("session", "retry", (event) =>
      Effect.sync(() => {
        retries.push({ ...event })
        event.decision = { retry: true, delay: 0 }
      }),
    )
    const draft = TestLLM.complete(
      {
        reason: { normalized: "unknown" },
        usage: { nonCachedInputTokens: 10 },
        providerMetadata: { openai: { responseId: "discarded-draft" } },
      },
      LLMEvent.textDelta({ id: "draft", text: "## Objective\n- Partial draft" }),
    )
    yield* s.llm.push(
      TestLLM.failAfter(streamDisconnected(), ...draft.slice(0, -1)),
      draft,
      TestLLM.complete(
        { reason: { normalized: "error" } },
        LLMEvent.textDelta({ id: "failed", text: "## Objective\n- Failed draft" }),
      ),
      Stream.fail(rateLimited(60_000)),
      TestLLM.textWithUsage("## Objective\n- Accepted summary", "accepted", 30),
    )
    const compaction = yield* s.session.compact({ sessionID })
    yield* s.resume

    expect(s.requests).toHaveLength(5)
    for (const request of s.requests) expect(request).toEqual(s.requests[0])
    expect(retries.map((event) => event.attempt)).toEqual([2, 3, 4, 5])
    expect(retries.every((event) => event.sessionID === sessionID && event.agent === "build")).toBe(true)
    expect(retries[3].decision).toEqual({ retry: true, delay: 60_000 })
    expect((yield* s.messages).find((message) => message.id === compaction.id)).toMatchObject({
      status: "completed",
      summary: "## Objective\n- Accepted summary",
    })
    expect(JSON.stringify(yield* s.messages)).not.toContain("discarded-draft")
    expect((yield* s.session.get(sessionID))?.tokens.input).toBe(50)
  })

  scenario("bounds compaction network retries across a template correction", function* (s) {
    // ACF: CP-ocp-117. Persistent retry is on by default; this scenario checks the standard allowance.
    yield* (yield* SessionRetrySettings.Service).transform((editor) => editor.configure({ persistent: false }))
    yield* s.llm.push(TestLLM.text("Earlier answer", "history"))
    yield* s.runPrompt("Earlier question")
    s.requests.length = 0
    const hooks = yield* PluginHooks.Service
    const attempts: number[] = []
    yield* hooks.register("session", "retry", (event) =>
      Effect.sync(() => {
        attempts.push(event.attempt)
        expect(event.decision).toMatchObject({ retry: true })
        event.decision = { retry: true, delay: 0 }
      }),
    )
    yield* s.llm.push(Stream.fail(providerUnavailable()), TestLLM.text("Not a summary", "invalid"))
    yield* s.llm.always(Stream.fail(providerUnavailable()))
    const compaction = yield* s.session.compact({ sessionID })
    yield* s.resume

    expect(attempts).toEqual(RETRY_ATTEMPTS)
    expect(s.requests).toHaveLength(RETRY_ATTEMPTS.length + 2)
    expect((yield* s.messages).find((message) => message.id === compaction.id)).toMatchObject({
      status: "failed",
      error: { type: "provider.transport", message: "Provider unavailable" },
    })
    expect((yield* s.context).some((message) => message.type === "user" && message.text === "Earlier question")).toBe(
      true,
    )
  })

  scenario("explains a compaction blocked by the provider", function* (s) {
    yield* s.llm.push(TestLLM.text("Earlier answer", "history"))
    yield* s.runPrompt("Earlier question")
    yield* s.llm.push(
      TestLLM.complete({
        reason: {
          normalized: "content-filter",
          raw: "refusal",
          category: "cyber",
          explanation: "This request was declined because it could enable cyber harm.",
        },
      }),
    )
    const compaction = yield* s.session.compact({ sessionID })
    yield* s.resume

    expect((yield* s.messages).find((message) => message.id === compaction.id)).toMatchObject({
      status: "failed",
      error: {
        type: "provider.content-filter",
        message:
          "Compaction summary was blocked by the provider (cyber): This request was declined because it could enable cyber harm.",
      },
    })
  })

  for (const header of [false, true]) {
    scenario(`stops compaction retries through the ${header ? "provider header" : "retry hook"}`, function* (s) {
      yield* s.llm.push(TestLLM.text("Earlier answer", "history"))
      yield* s.runPrompt("Earlier question")
      s.requests.length = 0
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "retry", (event) =>
        Effect.sync(() => {
          expect(event.decision.retry).toBe(!header)
          event.decision = { retry: false }
        }),
      )
      yield* s.llm.push(
        Stream.fail(
          header
            ? new AIError({
                reason: new RateLimitError({
                  message: "Slow down",
                  http: new HttpContext({
                    url: "https://example.com",
                    status: 429,
                    headers: { "x-should-retry": "false" },
                  }),
                }),
              })
            : incompleteStream(),
        ),
      )
      const compaction = yield* s.session.compact({ sessionID })
      yield* s.resume

      expect(s.requests).toHaveLength(1)
      expect((yield* s.messages).find((message) => message.id === compaction.id)).toMatchObject({
        status: "failed",
        error: { type: header ? "provider.rate-limit" : "provider.invalid-output" },
      })
    })
  }

  for (const response of ["length", "content-filter"] as const) {
    scenario(`rejects compaction ${response} without retrying or committing its draft`, function* (s) {
      yield* s.llm.push(TestLLM.text("Earlier answer", "history"))
      yield* s.runPrompt("Earlier question")
      s.requests.length = 0
      yield* s.llm.push(
        TestLLM.complete(
          { reason: { normalized: response } },
          LLMEvent.textDelta({ id: "truncated", text: "## Objective\n- Incomplete summary" }),
        ),
      )
      const compaction = yield* s.session.compact({ sessionID })
      yield* s.resume

      expect(s.requests).toHaveLength(1)
      expect((yield* s.messages).find((message) => message.id === compaction.id)).toMatchObject({ status: "failed" })
      yield* s.llm.push(TestLLM.text("Continued", "continued"))
      yield* s.runPrompt("Continue")
      expect(userTexts(s.requests[1])).toContain("Earlier question")
      expect(JSON.stringify(s.requests[1])).not.toContain("Incomplete summary")
    })
  }

  scenario("stops after four smaller compaction inputs overflow", function* (s) {
    // Large enough that the conversation, not the system prompt, is most of the request. Twice what `keep` retains,
    // so the history before the tail has exchanges left to drop.
    const filler = "context ".repeat(1_000)
    yield* s.llm.push(...Array.from({ length: 16 }, (_, index) => TestLLM.text(`Answer ${index}`, `answer-${index}`)))
    yield* Effect.forEach(
      Array.from({ length: 16 }, (_, index) => index),
      (index) => s.runPrompt(`Request ${index}: ${filler}`),
    )
    s.currentModel = unknownContextModel
    s.requests.length = 0
    const overflow = () =>
      Stream.fail(
        new AIError({ reason: new InvalidRequestError({ message: "Too long", classification: "context-overflow" }) }),
      )
    yield* s.llm.push(overflow(), overflow(), overflow(), overflow(), overflow())
    const compaction = yield* s.session.compact({ sessionID })
    yield* s.resume

    expect(s.requests).toHaveLength(5)
    // The history before the tail goes out unchanged once, then only as ever shorter text.
    expect(userTexts(s.requests[1])[0]).toBe(`Request 0: ${filler}`)
    expect(userTexts(s.requests[2])[0]).not.toBe(`Request 0: ${filler}`)
    expect(userTexts(s.requests[3])[0].length).toBeLessThan(userTexts(s.requests[2])[0].length)
    expect(userTexts(s.requests[4])[0].length).toBeLessThan(userTexts(s.requests[3])[0].length)
    expect((yield* s.messages).find((message) => message.id === compaction.id)).toMatchObject({ status: "failed" })
    yield* s.llm.push(TestLLM.text("Continued", "continued"))
    yield* s.runPrompt("Continue")
    expect(userTexts(s.requests[5])).toContain(`Request 0: ${filler}`)
  })

  scenario("resends compaction as text after payload too large, then shrinks later rejections", function* (s) {
    const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    const filler = "context ".repeat(1_000)
    yield* s.session.prompt({
      sessionID,
      text: "Request 0 with an image",
      files: [{ uri: `data:image/png;base64,${image}` }],
      resume: false,
    })
    yield* s.llm.push(...Array.from({ length: 7 }, (_, index) => TestLLM.text(`Answer ${index}`, `answer-${index}`)))
    yield* s.resume
    yield* Effect.forEach(
      Array.from({ length: 6 }, (_, index) => index + 1),
      (index) => s.runPrompt(`Request ${index}: ${filler}`),
    )
    s.currentModel = unknownContextModel
    s.requests.length = 0
    yield* s.llm.push(...Array.from({ length: 6 }, () => Stream.fail(payloadTooLarge())))
    const compaction = yield* s.session.compact({ sessionID })
    yield* s.resume

    // The first rejection resends everything as text, which carries no media; later ones shrink like "too long".
    expect(s.requests).toHaveLength(6)
    expect(s.requests[0]?.messages.some((message) => message.content.some((part) => part.type === "media"))).toBeTrue()
    expect(s.requests[1]?.messages.every((message) => message.role === "user")).toBeTrue()
    expect(userTexts(s.requests[1])[0]).toContain("[image/png omitted]")
    expect(userTexts(s.requests[1])[0]).not.toMatch(/older exchanges? omitted/)
    expect(userTexts(s.requests[2])[0].length).toBeLessThan(userTexts(s.requests[1])[0].length)
    expect(userTexts(s.requests[3])[0].length).toBeLessThan(userTexts(s.requests[2])[0].length)
    expect(userTexts(s.requests[4])[0].length).toBeLessThan(userTexts(s.requests[3])[0].length)
    expect(userTexts(s.requests[5])[0].length).toBeLessThan(userTexts(s.requests[4])[0].length)
    expect((yield* s.messages).find((message) => message.id === compaction.id)).toMatchObject({ status: "failed" })
  })

  scenario("shortens the only exchange's user text when it does not fit", function* (s) {
    const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    yield* s.session.prompt({
      sessionID,
      text: `Request 0: ${"x".repeat(40_000)}`,
      files: [{ uri: `data:image/png;base64,${image}` }],
      resume: false,
    })
    yield* s.llm.push(TestLLM.text("Answer 0", "answer-0"))
    yield* s.resume
    s.currentModel = testModel("smaller-history", { context: 7_000, output: 1_000 })
    s.requests.length = 0
    yield* s.llm.push(TestLLM.text("## Objective\n- Recovered", "summary"))
    const compaction = yield* s.session.compact({ sessionID })
    yield* s.resume

    // The only exchange is over the estimated limit, so its text is cut to its start and end rather than sent whole.
    expect(s.requests).toHaveLength(1)
    expect(s.requests[0]?.messages.every((message) => message.role === "user")).toBeTrue()
    expect(userTexts(s.requests[0])[0]).toContain("characters omitted")
    expect(userTexts(s.requests[0])[0]).not.toContain("x".repeat(2_001))
    expect((yield* s.messages).find((message) => message.id === compaction.id)).toMatchObject({ status: "completed" })
  })

  scenario("shrinks after payload too large on a compaction already sent as text", function* (s) {
    const service = yield* SessionCompaction.Service
    yield* service.transform((editor) => editor.configure({ buffer: 3_000 }))
    s.currentModel = testModel("large-history", { context: 1_000_000, output: 32_000 })
    yield* s.llm.push(...Array.from({ length: 6 }, (_, index) => TestLLM.text(`Answer ${index}`, `answer-${index}`)))
    yield* Effect.forEach(
      Array.from({ length: 6 }, (_, index) => index),
      (index) => s.runPrompt(`Request ${index}: ${"x".repeat(8_000)}`),
    )
    s.currentModel = testModel("smaller-history", { context: 12_000, output: 1_000 })
    s.requests.length = 0
    yield* s.llm.push(Stream.fail(payloadTooLarge()), TestLLM.text("## Objective\n- Recovered", "summary"))
    const compaction = yield* s.session.compact({ sessionID })
    yield* s.resume

    // The first send was already text, so there is no media left to drop; the rejection counts like "too long".
    expect(s.requests).toHaveLength(2)
    expect(s.requests[0]?.messages.every((message) => message.role === "user")).toBeTrue()
    expect(userTexts(s.requests[1])[0].length).toBeLessThan(userTexts(s.requests[0])[0].length)
    expect((yield* s.messages).find((message) => message.id === compaction.id)).toMatchObject({ status: "completed" })
  })

  scenario("does not resend a rejected conversation unchanged when compacting", function* (s) {
    const filler = "context ".repeat(1_000)
    // The provider counts far more than the characters suggest, so only its rejection shows the conversation is too long.
    const answer = (index: number) =>
      TestLLM.complete(
        {
          reason: { normalized: "stop" },
          usage: { inputTokens: 60_000, nonCachedInputTokens: 60_000, outputTokens: 10 },
        },
        LLMEvent.textStart({ id: `answer-${index}` }),
        LLMEvent.textDelta({ id: `answer-${index}`, text: `Answer ${index}` }),
        LLMEvent.textEnd({ id: `answer-${index}` }),
      )
    yield* s.llm.push(...Array.from({ length: 4 }, (_, index) => answer(index)))
    yield* Effect.forEach(
      Array.from({ length: 4 }, (_, index) => index),
      (index) => s.runPrompt(`Request ${index}: ${filler}`),
    )
    s.currentModel = recoveryModel
    s.requests.length = 0
    yield* s.llm.push(
      TestLLM.failAfter(providerRejected({ message: "prompt too long", classification: "context-overflow" })),
      TestLLM.text("## Objective\n- Recovered", "summary"),
      TestLLM.text("Recovered", "recovered"),
    )
    yield* s.runPrompt("Continue")

    expect(s.requests).toHaveLength(3)
    expect(s.requests[1]?.tools).toEqual([])
    expect(s.requests[1]?.messages.every((message) => message.role === "user")).toBeTrue()
  })

  scenario("aims the first overflow compaction below the rejected context", function* (s) {
    const filler = "context ".repeat(1_000)
    yield* s.llm.push(...Array.from({ length: 4 }, (_, index) => TestLLM.text(`Answer ${index}`, `answer-${index}`)))
    yield* Effect.forEach(
      Array.from({ length: 4 }, (_, index) => index),
      (index) => s.runPrompt(`Request ${index}: ${filler}`),
    )
    s.currentModel = recoveryModel
    s.requests.length = 0
    yield* s.llm.push(
      TestLLM.failAfter(providerRejected({ message: "prompt too long", classification: "context-overflow" })),
      TestLLM.text("## Objective\n- Recovered", "summary"),
      TestLLM.text("Recovered", "recovered"),
    )
    yield* s.runPrompt("Continue")

    // The history fits the model's window by estimate, but the provider just rejected it, so older exchanges are cut.
    expect(s.requests).toHaveLength(3)
    expect(userTexts(s.requests[1])[0]).toContain("characters omitted")
    expect(userTexts(s.requests[1])[0]).not.toContain(`Request 0: ${filler}`)
    expect(userTexts(s.requests[1])[0]).toContain("Request 3:")
  })

  scenario("serializes history without tools or media after a summary input overflow", function* (s) {
    const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    yield* s.session.prompt({
      sessionID,
      text: "Earlier question",
      files: [{ uri: `data:image/png;base64,${image}` }],
      resume: false,
    })
    yield* s.llm.push(
      TestLLM.stop(
        LLMEvent.toolCall({ id: "hosted", name: "web_search", input: { query: "earlier" }, providerExecuted: true }),
        LLMEvent.toolResult({
          id: "hosted",
          name: "web_search",
          result: { type: "text", value: "x".repeat(5_000) },
          providerExecuted: true,
        }),
        LLMEvent.textStart({ id: "history" }),
        LLMEvent.textDelta({ id: "history", text: "Earlier answer" }),
        LLMEvent.textEnd({ id: "history" }),
      ),
    )
    yield* s.resume
    s.requests.length = 0
    yield* s.llm.push(
      TestLLM.failAfter(providerRejected({ message: "Too long", classification: "context-overflow" })),
      TestLLM.text("## Objective\n- Recovered", "summary"),
    )
    const compaction = yield* s.session.compact({ sessionID })
    yield* s.resume

    expect(s.requests).toHaveLength(2)
    expect(s.requests[0]?.messages.some((message) => message.content.some((part) => part.type === "media"))).toBeTrue()
    expect(s.requests[1]?.messages.every((message) => message.role === "user")).toBeTrue()
    expect(userTexts(s.requests[1])[0]).toContain("[image/png omitted]")
    expect(userTexts(s.requests[1])[0]).toContain("[Tool result]:")
    // Tool output is only cut when the transcript would not fit whole.
    expect(userTexts(s.requests[1])[0]).toContain("x".repeat(5_000))
    expect(s.requests[1]?.system).toEqual(s.requests[0]?.system)
    expect(s.requests[1]?.tools).toEqual([])
    expect((yield* s.messages).find((message) => message.id === compaction.id)).toMatchObject({ status: "completed" })
  })

  scenario("drops tool output in serialized compaction history before omitting exchanges", function* (s) {
    const service = yield* SessionCompaction.Service
    yield* service.transform((editor) => editor.configure({ buffer: 3_000 }))
    s.currentModel = testModel("large-history", { context: 1_000_000, output: 32_000 })
    yield* s.llm.push(
      ...Array.from({ length: 2 }, (_, index) =>
        TestLLM.stop(
          ...Array.from({ length: 12 }, (_, call) => [
            LLMEvent.toolCall({
              id: `hosted-${index}-${call}`,
              name: "web_search",
              input: { query: "q" },
              providerExecuted: true,
            }),
            LLMEvent.toolResult({
              id: `hosted-${index}-${call}`,
              name: "web_search",
              result: { type: "text", value: "x".repeat(2_000) },
              providerExecuted: true,
            }),
          ]).flat(),
          LLMEvent.textStart({ id: `answer-${index}` }),
          LLMEvent.textDelta({ id: `answer-${index}`, text: `Answer ${index}` }),
          LLMEvent.textEnd({ id: `answer-${index}` }),
        ),
      ),
    )
    yield* Effect.forEach([0, 1], (index) => s.runPrompt(`Request ${index}`))
    s.currentModel = testModel("smaller-history", { context: 7_000, output: 1_000 })
    s.requests.length = 0
    yield* s.llm.push(TestLLM.text("## Objective\n- Recovered", "summary"))
    yield* s.session.compact({ sessionID })
    yield* s.resume

    expect(s.requests).toHaveLength(1)
    expect(userTexts(s.requests[0])[0]).toContain("Request 0")
    // The oldest exchange loses its tool outputs rather than being dropped.
    expect(userTexts(s.requests[0])[0]).toContain("[Tool result omitted]")
    expect(userTexts(s.requests[0])[0]).not.toMatch(/older exchanges? omitted/)
  })

  scenario("fits serialized compaction history by omitting oldest exchanges", function* (s) {
    const service = yield* SessionCompaction.Service
    yield* service.transform((editor) => editor.configure({ buffer: 3_000 }))
    s.currentModel = testModel("large-history", { context: 1_000_000, output: 32_000 })
    yield* s.llm.push(...Array.from({ length: 16 }, (_, index) => TestLLM.text(`Answer ${index}`, `answer-${index}`)))
    yield* Effect.forEach(
      Array.from({ length: 16 }, (_, index) => index),
      (index) => s.runPrompt(`Request ${index}: ${"x".repeat(8_000)}`),
    )
    s.currentModel = testModel("smaller-history", { context: 7_000, output: 1_000 })
    s.requests.length = 0
    yield* s.llm.push(TestLLM.text("## Objective\n- Recovered", "summary"))
    const compaction = yield* s.session.compact({ sessionID })
    yield* s.resume

    // Even cut to the user's text, the older exchanges do not all fit, so the oldest are omitted.
    expect(s.requests).toHaveLength(1)
    expect(userTexts(s.requests[0])[0]).toContain("older exchanges omitted")
    expect(userTexts(s.requests[0])[0]).not.toContain("Request 0:")
    // The newest exchanges are the retained tail, so shrinking drops only exchanges before them.
    expect(userTexts(s.requests[0])[0]).not.toContain("Request 15:")
    expect((yield* s.messages).find((message) => message.id === compaction.id)).toMatchObject({
      status: "completed",
      summary: "## Objective\n- Recovered",
    })
  })

  scenario("records cancelled manual compaction without surfacing an internal failure", function* (s) {
    yield* s.llm.push(TestLLM.text("Earlier answer", "text-manual-interrupt-history"))
    yield* s.runPrompt("Earlier question")

    const streamed = yield* Deferred.make<void>()
    const partial = fragmentFixture("text", "text-manual-interrupt-summary", ["Partial summary"])
    yield* s.llm.push(
      Stream.concat(
        Stream.fromIterable(partial.partialEvents),
        Stream.fromEffect(Deferred.succeed(streamed, undefined)).pipe(Stream.flatMap(() => Stream.never)),
      ),
    )
    const compaction = yield* s.session.compact({ sessionID })
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* Deferred.await(streamed)
    yield* s.session.interrupt(sessionID)

    yield* Fiber.await(run)
    expect(yield* SessionInbox.find(s.db, compaction.id)).toBeUndefined()
    expect((yield* s.messages).find((message) => message.id === compaction.id)).toMatchObject({
      type: "compaction",
      status: "failed",
      reason: "manual",
      error: { type: "aborted", message: "Compaction cancelled" },
    })
  })

  scenario("settles an admitted manual compaction when pre-start resolution throws", function* (s) {
    yield* s.llm.push(TestLLM.text("Earlier answer", "text-manual-resolution-history"))
    yield* s.runPrompt("Earlier question")

    const compaction = yield* s.session.compact({ sessionID })
    s.modelResolveHook = Effect.die("model resolution failed")

    expect(yield* Effect.exit(s.resume)).toMatchObject({ _tag: "Failure" })

    expect(yield* SessionInbox.find(s.db, compaction.id)).toBeUndefined()
    expect((yield* s.messages).find((message) => message.id === compaction.id)).toMatchObject({
      type: "compaction",
      status: "failed",
      reason: "manual",
    })
    expect(
      (yield* recordedEventTypes(sessionID)).filter(
        (type) => type === Bus.versionedType(SessionEvent.Compaction.Failed.type, 1),
      ),
    ).toHaveLength(1)
  })

  scenario("records manual compaction model resolution failures without calling the model", function* (s) {
    yield* s.llm.push(TestLLM.text("Earlier answer", "text-manual-unavailable-history"))
    yield* s.runPrompt("Earlier question")
    s.requests.length = 0

    const compaction = yield* s.session.compact({ sessionID })
    s.modelResolveHook = Effect.fail(
      new SessionRunnerModel.ModelUnavailableError({
        providerID: Provider.ID.make("test"),
        modelID: Model.ID.make("missing"),
      }),
    )
    yield* s.resume

    expect(s.requests).toHaveLength(0)
    expect(yield* SessionInbox.find(s.db, compaction.id)).toBeUndefined()
    expect((yield* s.messages).find((message) => message.id === compaction.id)).toMatchObject({
      type: "compaction",
      status: "failed",
      reason: "manual",
      error: { type: "provider.no-route", message: "Model unavailable: test/missing" },
    })
  })

  scenario("automatically compacts into a completed summary and retained recent turn", function* (s) {
    const store = yield* SessionStore.Service
    yield* s.llm.push(TestLLM.textWithUsage("Earlier answer", "text-first", 3_950))
    yield* s.runPrompt("Earlier question ".repeat(180))

    s.currentModel = compactModel
    s.requests.length = 0
    yield* s.llm.push(
      TestLLM.text("## Objective\n- Preserve the task", "text-summary"),
      TestLLM.textWithUsage("Continued", "text-final", 3_950),
    )
    yield* s.runPrompt("Recent exact request ".repeat(180))

    expect(s.requests).toHaveLength(2)
    expect(JSON.stringify(s.requests[0].messages)).toContain("Recent exact request ".repeat(180))
    expect(userTexts(s.requests[0]).at(-1)).toContain("## Objective")
    expect(userTexts(s.requests[1])).toHaveLength(1)
    expect(userTexts(s.requests[1])[0]).toContain("<summary>\n## Objective\n- Preserve the task\n</summary>")
    expect(userTexts(s.requests[1])[0]).toContain(`[User]: ${"Recent exact request ".repeat(180)}`)

    const context = yield* store.context(sessionID)
    expect(context.map((message) => message.type)).toEqual(["compaction", "assistant"])
    expect(context[0]).toMatchObject({
      type: "compaction",
      summary: "## Objective\n- Preserve the task",
      metadata: { recent: `[User]: ${"Recent exact request ".repeat(180)}` },
    })
    // Only a reference to the kept messages is stored; history rebuilds their text.
    const db = (yield* Database.Service).db
    const stored = yield* db
      .select()
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.id, context[0].id))
      .get()
      .pipe(Effect.orDie)
    const kept = yield* db
      .select()
      .from(SessionMessageTable)
      .where(sql`${SessionMessageTable.session_id} = ${sessionID} and ${SessionMessageTable.type} = 'user'`)
      .orderBy(desc(SessionMessageTable.seq))
      .get()
      .pipe(Effect.orDie)
    expect(stored?.data).toMatchObject({ metadata: { keepID: kept?.id } })
    expect(stored?.data).not.toHaveProperty("recent")

    s.requests.length = 0
    s.executions.length = 0
    yield* s.llm.push(
      TestLLM.text("## Objective\n- Preserve the updated task", "text-summary-2"),
      TestLLM.text("Continued again", "text-final-2"),
    )
    yield* s.runPrompt("Newest exact request ".repeat(180))

    expect(s.requests).toHaveLength(2)
    expect(userTexts(s.requests[0])[0]).toContain("<summary>\n## Objective\n- Preserve the task\n</summary>")
    expect(userTexts(s.requests[0])[0]).toContain("Recent exact request")
    expect(userTexts(s.requests[0]).at(-1)).toBe(SessionCompaction.buildPrompt(true))
    expect((yield* store.context(sessionID))[0]).toMatchObject({
      type: "compaction",
      summary: "## Objective\n- Preserve the updated task",
      metadata: { recent: `[User]: ${"Newest exact request ".repeat(180)}` },
    })
  })

  scenario("automatically persists native windows, retains earlier users, and waits for fresh usage", function* (s) {
    s.currentModel = LanguageModel.make({ id: "native", provider: "openai", route: OpenAIResponses.route })
    modelLimits.set("native", { context: 11_000, output: 1_000 })
    s.compaction = { type: "native" }
    const agents = yield* Agent.Service
    yield* agents.transform((editor) =>
      editor.update(Agent.defaultID, (agent) => {
        agent.steps = 2
      }),
    )
    yield* s.llm.push(TestLLM.textWithUsage("Earlier answer", "before-native", 10_000))
    yield* s.runPrompt("First real request")
    const checkpoint = (encrypted: string) =>
      CompactionCheckpointResponse.make({
        responseID: `resp_${encrypted}`,
        checkpoint: { type: "compaction", provider: s.currentModel.provider, encrypted },
      })
    yield* s.llm.push(
      checkpoint("first"),
      TestLLM.toolCall("echo-native", "echo", { text: "continue" }),
      TestLLM.text("No usage yet", "no-usage"),
    )
    yield* s.runPrompt("Second real request")
    expect(s.requests).toHaveLength(4)
    expect(s.requests[2].toolChoice).not.toEqual({ type: "none" })
    expect(s.executions).toEqual(["continue"])
    expect(JSON.stringify(s.requests[2].messages)).toContain("first")
    const installed = (yield* s.messages).filter((message) => message.type === "compaction")
    expect(installed).toMatchObject([{ status: "completed", reason: "auto", native: { messages: expect.any(Array) } }])
    // New input without a post-checkpoint usage anchor must not retrigger compaction.
    yield* s.llm.push(TestLLM.textWithUsage("Measured", "measured", 10_000))
    yield* s.runPrompt("Third real request")
    expect(s.requests).toHaveLength(5)
    yield* s.llm.push(checkpoint("second"), TestLLM.textWithUsage("Continued", "continued", 10_000))
    yield* s.runPrompt("Fourth real request")
    expect(s.requests).toHaveLength(7)
    expect(userTexts(s.requests[6])).toEqual([
      "First real request",
      "Second real request",
      "Third real request",
      "Fourth real request",
    ])
    expect(JSON.stringify(s.requests[6].messages)).not.toContain('"encrypted":"first"')
    const compaction = yield* SessionCompaction.Service
    yield* compaction.transform((editor) => editor.configure({ auto: false }))
    yield* replaySessionProjection(sessionID)
    yield* s.llm.push(TestLLM.text("Disabled auto still replays", "disabled"))
    yield* s.runPrompt("Fifth real request")
    expect(s.requests).toHaveLength(8)
    expect(JSON.stringify(s.requests[7].messages)).toContain('"encrypted":"second"')
  })

  scenario("recovers an overflowing native window with another native compaction", function* (s) {
    s.currentModel = LanguageModel.make({ id: "native", provider: "openai", route: OpenAIResponses.route })
    modelLimits.set("native", { context: 11_000, output: 1_000 })
    s.compaction = { type: "native" }
    const checkpoint = (encrypted: string) =>
      CompactionCheckpointResponse.make({
        responseID: `resp_${encrypted}`,
        checkpoint: { type: "compaction", provider: s.currentModel.provider, encrypted },
      })
    yield* s.llm.push(TestLLM.textWithUsage("Earlier answer", "before-native", 10_000))
    yield* s.runPrompt("Original durable request")
    yield* s.llm.push(checkpoint("native-window"), TestLLM.text("After native", "after-native"))
    yield* s.runPrompt("Before native checkpoint")
    s.requests.length = 0
    yield* s.llm.push(
      TestLLM.failAfter(providerRejected({ message: "prompt too long", classification: "context-overflow" })),
      checkpoint("recovered-window"),
      TestLLM.text("Recovered", "recovered"),
    )
    yield* s.runPrompt("Overflow request")
    expect(s.requests).toHaveLength(3)
    expect(JSON.stringify(s.requests[0].messages)).toContain("native-window")
    expect(JSON.stringify(s.requests[2].messages)).toContain("recovered-window")
    expect(JSON.stringify(s.requests[2].messages)).not.toContain('"encrypted":"native-window"')
    expect(yield* s.context).toMatchObject([
      { type: "compaction", status: "completed", native: { messages: expect.any(Array) } },
      { type: "assistant" },
    ])
  })

  scenario("does not compact immediately when the advertised output limit fills the context", function* (s) {
    s.currentModel = fullOutputModel
    yield* s.llm.push(TestLLM.textWithUsage("Earlier answer", "text-full-output-first", 9_500))
    yield* s.runPrompt("Earlier question")

    s.requests.length = 0
    yield* s.llm.push(TestLLM.text("Continued", "text-full-output-final"))
    yield* s.runPrompt("Continue")

    expect(s.requests).toHaveLength(1)
    expect(userTexts(s.requests[0])).toContain("Continue")
    expect(yield* s.context).not.toContainEqual(expect.objectContaining({ type: "compaction" }))
  })

  scenario("stops after required automatic compaction fails", function* (s) {
    yield* s.llm.push(TestLLM.textWithUsage("Earlier answer", "text-before-failed-compaction", 3_950))
    yield* s.runPrompt("Earlier question ".repeat(180))

    s.currentModel = compactModel
    s.requests.length = 0
    yield* s.llm.push(
      TestLLM.failAfter(providerRejected({ message: "Unsupported parameter: max_output_tokens" })),
      TestLLM.text("Must not run", "text-after-failed-compaction"),
    )
    yield* s.admit("Recent exact request ".repeat(180))
    expect(yield* Effect.exit(s.resume)).toMatchObject({ _tag: "Failure" })

    expect(s.requests).toHaveLength(1)
    expect(s.requests[0]?.maxTokens).toBe(50)
    expect(yield* s.context).toContainEqual(
      expect.objectContaining({
        type: "compaction",
        status: "failed",
        reason: "auto",
        error: expect.objectContaining({ message: "Unsupported parameter: max_output_tokens" }),
      }),
    )
  })

  scenario("forces one compaction and retries after provider context overflow", function* (s) {
    yield* setupOverflowRecovery(s)
    yield* s.llm.push(
      TestLLM.failAfter(
        providerRejected({ message: "prompt too long", classification: "context-overflow" }),
        LLMEvent.stepStart({ index: 0 }),
      ),
      TestLLM.text("## Objective\n- Recover overflow", "text-summary"),
      TestLLM.text("Recovered", "text-final"),
    )
    yield* s.runPrompt("Continue")

    expect(s.requests).toHaveLength(3)
    expect(userTexts(s.requests[1]).at(-1)).toContain("## Objective")
    expect(userTexts(s.requests[2])[0]).toContain("<summary>\n## Objective\n- Recover overflow\n</summary>")
    expect(yield* s.context).toMatchObject([
      { type: "compaction", summary: "## Objective\n- Recover overflow" },
      { type: "assistant", finish: "stop" },
    ])
    yield* replaySessionProjection(sessionID)
    expect(yield* s.context).toMatchObject([{ type: "compaction" }, { type: "assistant", finish: "stop" }])
  })

  scenario("refreshes preparation after overflow compaction without promoting new input", function* (s) {
    yield* setupOverflowRecovery(s)

    let reads = 0
    let resolutions = 0
    s.systemLoadHook = Effect.sync(() => {
      reads++
    })
    s.modelResolveHook = Effect.sync(() => {
      resolutions++
    })
    yield* s.admit("Continue")
    yield* s.llm.push(
      TestLLM.failAfter(providerRejected({ message: "prompt too long", classification: "context-overflow" })),
      TestLLM.text("## Objective\n- Overflow summary", "overflow-summary"),
      TestLLM.text("Recovered", "overflow-recovered"),
      TestLLM.stop(),
      TestLLM.stop(),
    )
    const first = yield* s.llm.gate()
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* first.started
    expect(reads).toBe(1)
    expect(resolutions).toBe(1)
    expect(s.requests[0]?.model).toBe(recoveryModel)

    const summary = yield* s.llm.gate()
    yield* first.release
    yield* summary.started
    s.systemBaseline = "Changed during compaction"
    yield* s.bus.publish(SessionEvent.ModelSelected, {
      sessionID,
      model: { id: ID.make("replacement"), providerID: Provider.ID.make("fake") },
    })
    const queued = yield* s.session.prompt({
      sessionID,
      text: "Queued during compaction",
      delivery: "queue",
      resume: false,
    })
    const steered = yield* s.admit("Steered during compaction")
    const retry = yield* s.llm.gate()
    yield* summary.release
    yield* retry.started

    expect(reads).toBe(2)
    expect(resolutions).toBe(2)
    expect(s.requests).toHaveLength(3)
    expect(s.requests[2]?.model).toBe(replacementModel)
    expect(s.requests[2]?.system.map((part) => part.text)).toEqual([
      defaultSystem,
      replacementIdentity,
      "Initial context",
    ])
    expect(systemTexts(s.requests[2])).toContain("Changed during compaction")
    expect(userTexts(s.requests[2])[0]).toContain("<summary>\n## Objective\n- Overflow summary\n</summary>")
    expect(userTexts(s.requests[2]).join("\n")).not.toContain("Queued during compaction")
    expect(userTexts(s.requests[2]).join("\n")).not.toContain("Steered during compaction")
    expect((yield* s.inbox).map((item) => item.id)).toEqual([queued.id, steered.id])

    yield* retry.release
    yield* Fiber.join(run)

    expect(s.requests).toHaveLength(5)
    expect(userTexts(s.requests[3])).toContain("Steered during compaction")
    expect(userTexts(s.requests[3])).not.toContain("Queued during compaction")
    expect(userTexts(s.requests[4])).toContain("Queued during compaction")
    expect(yield* s.inbox).toEqual([])
  })

  scenario("does not recover provider context overflow when automatic compaction is disabled", function* (s) {
    yield* setupOverflowRecovery(s)
    const compaction = yield* SessionCompaction.Service
    yield* compaction.transform((editor) => editor.configure({ auto: false }))
    yield* s.llm.push(
      TestLLM.failAfter(providerRejected({ message: "prompt too long", classification: "context-overflow" })),
      TestLLM.text("Must not compact", "text-unexpected-summary"),
      TestLLM.text("Must not retry", "text-unexpected-retry"),
    )
    yield* s.admit("Continue")
    expect((yield* s.resume.pipe(Effect.flip)).message).toBe("prompt too long")

    expect(s.requests).toHaveLength(1)
    expect(yield* s.context).toContainEqual(
      expect.objectContaining({
        type: "assistant",
        finish: "error",
        error: expect.objectContaining({ message: "prompt too long" }),
      }),
    )
    expect(yield* s.context).not.toContainEqual(expect.objectContaining({ type: "compaction" }))
    expect(yield* recordedEventTypes(sessionID)).not.toContain(
      Bus.versionedType(SessionEvent.Compaction.Started.type, 1),
    )
  })

  scenario("recovers from provider context overflow without a configured context limit", function* (s) {
    yield* setupOverflowRecovery(s)
    s.currentModel = unknownContextModel
    yield* s.llm.push(
      TestLLM.failAfter(providerRejected({ message: "prompt too long", classification: "context-overflow" })),
      TestLLM.text("## Objective\n- Recover unknown limit", "text-summary-unknown-limit"),
      TestLLM.text("Recovered", "text-final-unknown-limit"),
    )
    yield* s.runPrompt("Continue")

    expect(s.requests).toHaveLength(3)
    expect(yield* s.context).toMatchObject([
      { type: "compaction", summary: "## Objective\n- Recover unknown limit" },
      { type: "assistant", finish: "stop" },
    ])
  })

  scenario("compacts before requesting an undersized configured context limit", function* (s) {
    yield* setupOverflowRecovery(s)
    s.currentModel = undersizedContextModel
    yield* s.llm.push(
      TestLLM.text("## Objective\n- Recover undersized limit", "text-summary-undersized-limit"),
      TestLLM.text("Recovered", "text-final-undersized-limit"),
    )
    yield* s.runPrompt("Continue")

    expect(s.requests).toHaveLength(2)
    expect(yield* s.context).toMatchObject([
      { type: "compaction", summary: "## Objective\n- Recover undersized limit" },
      { type: "assistant", finish: "stop" },
    ])
  })

  scenario("persists a second context overflow after one recovery", function* (s) {
    yield* setupOverflowRecovery(s)
    const overflow = () =>
      TestLLM.failAfter(
        providerRejected({ message: "prompt too long", classification: "context-overflow" }),
        LLMEvent.stepStart({ index: 0 }),
      )
    yield* s.llm.push(overflow(), TestLLM.text("## Objective\n- Recover once", "text-summary"), overflow())
    yield* s.admit("Continue")
    expect((yield* s.resume.pipe(Effect.flip)).message).toBe("prompt too long")

    expect(s.requests).toHaveLength(3)
    expect(yield* s.context).toMatchObject([
      { type: "compaction" },
      { type: "assistant", finish: "error", error: { message: "prompt too long" } },
    ])
  })

  scenario("recovers once from a raw context overflow failure", function* (s) {
    yield* setupOverflowRecovery(s)
    yield* s.llm.push(
      Stream.fail(
        new AIError({
          reason: new InvalidRequestError({
            message: "prompt too long",
            classification: "context-overflow",
          }),
        }),
      ),
    )
    yield* s.llm.push(
      TestLLM.text("## Objective\n- Recover raw overflow", "text-summary"),
      TestLLM.text("Recovered", "text-final"),
    )
    yield* s.runPrompt("Continue")

    expect(s.requests).toHaveLength(3)
    expect(yield* s.context).toMatchObject([
      { type: "compaction", summary: "## Objective\n- Recover raw overflow" },
      { type: "assistant", finish: "stop" },
    ])
  })

  scenario("fits the output limit to the prompt size", function* (s) {
    s.currentModel = fittedOutputModel
    yield* s.llm.push(TestLLM.textWithUsage("Earlier answer", "text-fitted-first", 50_000))
    yield* s.runPrompt("Earlier question")
    yield* s.llm.push(TestLLM.text("Continued", "text-fitted-final"))
    yield* s.runPrompt("Continue")

    expect(s.requests[0]?.maxTokens).toBe(64_000)
    // 1% of the window stays unused, since strict providers reject a request that overshoots it by a few tokens.
    expect(s.requests[1]?.maxTokens).toBeLessThan(99_000 - 50_000)
    expect(s.requests[1]?.maxTokens).toBeGreaterThan(99_000 - 50_000 - 200)
  })

  scenario("caps the output limit a large model advertises", function* (s) {
    s.currentModel = largeOutputModel
    yield* s.llm.push(TestLLM.text("Answer", "text-large-output"))
    yield* s.runPrompt("Question")

    expect(s.requests[0]?.maxTokens).toBe(256_000)
  })

  scenario("gives the summary its full output limit when the conversation overshot the threshold", function* (s) {
    // The conversation overshot the threshold, so the prepared summary request exceeds the budget and `deliver`
    // shrinks it before sending. The output limit must follow the budget, not the oversized prepared request.
    yield* s.llm.push(TestLLM.textWithUsage("Earlier answer", "text-budget-first", 185_000))
    yield* s.runPrompt("Earlier question")
    s.requests.length = 0
    yield* s.llm.push(
      TestLLM.text("## Objective\n- Preserve the task", "text-budget-summary"),
      TestLLM.text("Continued", "text-budget-final"),
    )
    yield* s.runPrompt("Recent request ".repeat(400))

    expect(s.requests).toHaveLength(2)
    expect(userTexts(s.requests[0]).at(-1)).toContain("## Objective")
    // The summary may use the whole 30k reserve of a 200k window.
    expect(s.requests[0]?.maxTokens).toBe(30_000)
    expect(s.requests[1]?.maxTokens).toBe(32_000)
  })

  scenario("keeps the summary its room on a small window", function* (s) {
    // 85% of 64k would leave 9.6k for the summary, so the 16k reserve sets the ceiling at 48k instead.
    s.currentModel = smallWindowModel
    yield* s.llm.push(TestLLM.textWithUsage("Earlier answer", "text-small-first", 59_000))
    yield* s.runPrompt("Earlier question")
    s.requests.length = 0
    yield* s.llm.push(
      TestLLM.text("## Objective\n- Preserve the task", "text-small-summary"),
      TestLLM.text("Continued", "text-small-final"),
    )
    yield* s.runPrompt("Recent request ".repeat(400))

    expect(s.requests).toHaveLength(2)
    expect(userTexts(s.requests[0]).at(-1)).toContain("## Objective")
    expect(s.requests[0]?.maxTokens).toBe(16_000)
    expect(s.requests[1]?.maxTokens).toBe(16_000)
  })

  scenario("publishes the original overflow when recovery summarization fails", function* (s) {
    yield* setupOverflowRecovery(s)
    yield* s.llm.push(
      TestLLM.failAfter(providerRejected({ message: "prompt too long", classification: "context-overflow" })),
      TestLLM.failAfter(providerRejected({ message: "summary unavailable" })),
    )
    yield* s.admit("Continue")
    expect((yield* s.resume.pipe(Effect.flip)).message).toBe("prompt too long")

    expect(s.requests).toHaveLength(2)
    const context = yield* s.context
    expect(context).toContainEqual(
      expect.objectContaining({
        type: "compaction",
        status: "failed",
        reason: "auto",
        error: { type: "provider.invalid-request", message: "summary unavailable" },
      }),
    )
    expect(context.slice(-3)).toMatchObject([
      Expected.user("Continue"),
      { type: "compaction", status: "failed", reason: "auto" },
      { type: "assistant", finish: "error", error: { message: "prompt too long" } },
    ])
  })

  scenario("interrupts overflow recovery while the summary provider is running", function* (s) {
    yield* setupOverflowRecovery(s)
    yield* s.llm.push(
      TestLLM.failAfter(providerRejected({ message: "prompt too long", classification: "context-overflow" })),
      TestLLM.text("## Objective\n- Interrupted", "text-summary"),
    )
    const first = yield* s.llm.gate()
    yield* s.admit("Continue")
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* first.started

    const summary = yield* s.llm.gate()
    yield* first.release
    yield* summary.started

    yield* s.session.interrupt(sessionID)
    const exit = yield* Fiber.await(run)
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBeTrue()
    expect(yield* s.context).toContainEqual(
      expect.objectContaining({
        type: "compaction",
        status: "failed",
        reason: "auto",
        error: { type: "compaction.interrupted", message: "Compaction was interrupted" },
      }),
    )
  })

  scenario("uses epoch values after compaction while a source is unavailable", function* (s) {
    yield* s.runPrompt("First")
    s.systemBaseline = "Changed context"
    yield* s.runPrompt("Second")
    yield* s.bus.publish(SessionEvent.Compaction.Started, {
      sessionID,
      reason: "manual",
    })
    yield* s.bus.publish(SessionEvent.Compaction.Ended, {
      sessionID,
      reason: "manual",
      text: "summary",
    })
    s.systemUnavailable = true
    yield* s.runPrompt("Third")

    // Compaction already moved current values into the new epoch before the unavailable read.
    expect(s.requests.at(-1)?.system.map((part) => part.text)).toEqual([defaultSystem, fakeIdentity, "Changed context"])
    expect(systemTexts(s.requests.at(-1)!)).not.toContain("Changed context")
  })

  scenario("projects reasoning and tool events without executing or continuing tools", function* (s) {
    yield* s.admit("Use tools")

    yield* s.llm.push(
      TestLLM.complete(
        {
          reason: { normalized: "tool-calls" },
          usage: {
            inputTokens: 10,
            nonCachedInputTokens: 8,
            outputTokens: 4,
            reasoningTokens: 1,
            cacheReadInputTokens: 2,
          },
        },
        LLMEvent.reasoningStart({ id: "reasoning-1" }),
        LLMEvent.reasoningDelta({ id: "reasoning-1", text: "Think" }),
        LLMEvent.reasoningEnd({ id: "reasoning-1" }),
        LLMEvent.toolInputStart({ id: "call-error", name: "write" }),
        LLMEvent.toolInputDelta({ id: "call-error", name: "write", text: '{"path":"README.md"}' }),
        LLMEvent.toolInputEnd({ id: "call-error", name: "write" }),
        LLMEvent.toolCall({ id: "call-error", name: "write", input: { path: "README.md" }, providerExecuted: true }),
        LLMEvent.toolResult({ id: "call-error", name: "write", result: { type: "error", value: "Denied" } }),
        LLMEvent.toolCall({
          id: "call-provider",
          name: "web_search",
          input: { query: "hello" },
          providerExecuted: true,
          providerMetadata: { openai: { source: "provider" } },
        }),
        LLMEvent.toolResult({
          id: "call-provider",
          name: "web_search",
          result: {
            type: "content",
            value: [
              { type: "text", text: "Hello" },
              { type: "file", uri: "data:image/png;base64,aGVsbG8=", mime: "image/png", name: "hello.png" },
            ],
          },
          providerExecuted: true,
          providerMetadata: { openai: { source: "provider" } },
        }),
      ),
    )

    yield* s.resume

    expect(s.requests).toHaveLength(1)
    expect(s.requests[0]?.tools.map((tool) => tool.name)).toEqual(["defect", "echo", "storefail"])
    expect(yield* s.context).toMatchObject([
      Expected.user("Use tools"),
      {
        type: "assistant",
        finish: "tool-calls",
        cost: 0,
        tokens: { input: 8, output: 3, reasoning: 1, cache: { read: 2, write: 0 } },
        content: [
          Expected.reasoning("Think"),
          Expected.failedTool(
            { id: "call-error", name: "write" },
            { input: { path: "README.md" }, error: { type: "tool.execution", message: "Denied" } },
          ),
          Expected.completedTool(
            {
              id: "call-provider",
              name: "web_search",
              executed: true,
              native: { source: "provider" },
            },
            {
              input: { query: "hello" },
              content: [
                Expected.text("Hello"),
                { type: "file", mime: "image/png", uri: "data:image/png;base64,aGVsbG8=", name: "hello.png" },
              ],
            },
          ),
        ],
      },
    ])
  })

  scenario("continues with reloaded history after durably settling one local tool call", function* (s) {
    yield* s.admit("Echo this")

    yield* s.llm.push(TestLLM.toolCall("call-echo", "echo", { text: "hello" }), TestLLM.text("Done", "text-final"))

    yield* s.resume

    expect(s.requests).toHaveLength(2)
    expect(messageRoles(s.requests[1])).toEqual(["user", "assistant", "tool"])
    expect(s.authorizations).toMatchObject([{ sessionID, id: "call-echo" }])
    expect(s.executions).toEqual(["hello"])
    const context = yield* s.context
    expect(context).toMatchObject([
      Expected.user("Echo this"),
      Expected.assistant({ finish: "tool-calls" }, [
        Expected.completedTool(
          { id: "call-echo", name: "echo" },
          { input: { text: "hello" }, content: [Expected.text("hello")] },
        ),
      ]),
      Expected.assistant({ finish: "stop" }, [Expected.text("Done")]),
    ])
    const assistant = requireAssistant(context)
    expect(yield* recordedStepSettlementTypes(sessionID, assistant.id)).toEqual([
      "session.step.started.1",
      "session.tool.called.1",
      "session.tool.success.2",
      "session.step.ended.1",
    ])
  })

  scenario("reloads a model switch before a tool-driven continuation step", function* (s) {
    yield* s.admit("Echo this")

    yield* s.llm.push(TestLLM.toolCall("call-echo", "echo", { text: "hello" }), TestLLM.stop())
    const tools = yield* s.blockTools()
    const run = yield* Effect.forkChild(s.resume)
    yield* tools.started
    yield* s.bus.publish(SessionEvent.ModelSelected, {
      sessionID,
      model: { id: ID.make("replacement"), providerID: Provider.ID.make("fake") },
    })
    s.systemBaseline = "Replacement context"
    yield* tools.release
    yield* Fiber.join(run)

    expect(s.requests.map((request) => request.model)).toEqual([model, replacementModel])
    expect(s.requests.map((request) => request.system.map((part) => part.text))).toEqual([
      [defaultSystem, fakeIdentity, "Initial context"],
      [defaultSystem, replacementIdentity, "Initial context"],
    ])
    expect(systemTexts(s.requests[1])).toContain("Replacement context")
  })

  scenario("consumes the full provider stream before recording its boundary and admitting local tools", function* (s) {
    yield* s.admit("Echo this")
    const request = yield* s.llm.gate()
    const tail = yield* Deferred.make<void>()
    const complete = yield* Deferred.make<void>()
    const finished = yield* Deferred.make<void>()
    yield* s.llm.push(
      Stream.fromIterable(
        TestLLM.complete(
          { reason: { normalized: "tool-calls" }, usage: { outputTokens: 100, reasoningTokens: 80 } },
          LLMEvent.toolCall({ id: "call-streamed", name: "echo", input: { text: "hello" } }),
        ),
      ).pipe(
        Stream.concat(
          Stream.fromEffect(Deferred.succeed(tail, undefined).pipe(Effect.andThen(Deferred.await(complete)))).pipe(
            Stream.drain,
          ),
        ),
        Stream.onEnd(Deferred.succeed(finished, undefined)),
      ),
      TestLLM.stop(),
    )
    const tools = yield* s.blockTools()
    const streamed = yield* s.bus.subscribe(SessionEvent.Step.Streamed).pipe(
      Stream.filter((event) => event.data.sessionID === sessionID),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    )
    const run = yield* Effect.forkChild(s.resume)

    yield* request.started
    yield* TestClock.adjust("2 seconds")
    yield* request.release
    yield* Deferred.await(tail)
    // CP-ocp-053 gate: the call is held until the response ends and is accepted.
    expect(s.executions).toEqual([])
    expect(s.requests).toHaveLength(1)
    expect(yield* recordedEventTypes(sessionID)).not.toContain("session.step.streamed.1")
    expect(requireAssistant(yield* s.context).time.completed).toBeUndefined()
    yield* TestClock.adjust("3 seconds")
    yield* Deferred.succeed(complete, undefined)
    yield* Fiber.join(streamed)
    yield* tools.started
    expect(yield* Deferred.isDone(finished)).toBe(true)
    const assistant = requireAssistant(yield* s.context)
    expect(assistant.time.streamed).toBeDefined()
    expect(DateTime.toEpochMillis(assistant.time.streamed!) - DateTime.toEpochMillis(assistant.time.created)).toBe(
      5_000,
    )
    // The tool call was the first output, recorded two seconds after dispatch and before the stream ended.
    expect(DateTime.toEpochMillis(assistant.time.firstToken!) - DateTime.toEpochMillis(assistant.time.created)).toBe(
      2_000,
    )
    expect(assistant.time.completed).toBeUndefined()
    expect(assistant.content).toMatchObject([{ type: "tool", state: { status: "running" } }])

    yield* TestClock.adjust("10 seconds")
    yield* tools.release
    yield* Fiber.join(run)
    const events = yield* recordedEventTypes(sessionID)
    expect(events.indexOf("session.step.streamed.1")).toBeLessThan(events.indexOf("session.tool.success.2"))
    expect(events.indexOf("session.tool.success.2")).toBeLessThan(events.indexOf("session.step.ended.1"))
    expect(events.filter((type) => type === "session.step.streamed.1")).toHaveLength(2)
    yield* replaySessionProjection(sessionID)
    const replayed = (yield* s.context).find((message) => message.id === assistant.id)
    expect(replayed).toMatchObject({
      time: { created: assistant.time.created, streamed: assistant.time.streamed },
      tokens: { output: 20, reasoning: 80 },
    })
  })

  scenario("restores durable reasoning provider metadata in the next request", function* (s) {
    yield* s.admit("Think first")

    yield* s.llm.push(
      TestLLM.stop(
        LLMEvent.reasoningStart({ id: "reasoning-anthropic" }),
        LLMEvent.reasoningDelta({ id: "reasoning-anthropic", text: "Signed thought" }),
        LLMEvent.reasoningEnd({
          id: "reasoning-anthropic",
          providerMetadata: { openai: { signature: "sig_1" }, anthropic: { ignored: true } },
        }),
        LLMEvent.reasoningStart({
          id: "reasoning-openai",
          providerMetadata: {
            openai: { itemId: "rs_1", reasoningEncryptedContent: null },
            anthropic: { ignored: true },
          },
        }),
        LLMEvent.reasoningDelta({ id: "reasoning-openai", text: "Encrypted thought" }),
        LLMEvent.reasoningEnd({
          id: "reasoning-openai",
          providerMetadata: {
            openai: { itemId: "rs_1", reasoningEncryptedContent: "encrypted-state" },
            anthropic: { ignored: true },
          },
        }),
      ),
    )
    yield* s.resume
    yield* replaySessionProjection(sessionID)

    expect(yield* s.context).toMatchObject([
      Expected.user("Think first"),
      Expected.assistant({}, [
        {
          type: "reasoning",
          text: "Signed thought",
          native: { signature: "sig_1" },
        },
        {
          type: "reasoning",
          text: "Encrypted thought",
          native: { itemId: "rs_1", reasoningEncryptedContent: "encrypted-state" },
        },
      ]),
    ])

    yield* s.admit("Continue")
    yield* s.llm.push([])
    yield* s.resume

    expect(s.requests[1]?.messages[1]?.content).toEqual([
      {
        type: "reasoning",
        text: "Signed thought",
        providerMetadata: { openai: { signature: "sig_1" } },
      },
      {
        type: "reasoning",
        text: "Encrypted thought",
        providerMetadata: { openai: { itemId: "rs_1", reasoningEncryptedContent: "encrypted-state" } },
      },
    ])
  })

  scenario("keeps one durable reasoning part when reasoning closes after text", function* (s) {
    yield* s.admit("Think and answer")

    const details = [{ type: "reasoning.text", text: "thinking", signature: "signed", index: 0 }]
    yield* s.llm.push(
      TestLLM.stop(
        LLMEvent.reasoningStart({ id: "reasoning-0" }),
        LLMEvent.reasoningDelta({ id: "reasoning-0", text: "thinking" }),
        LLMEvent.textStart({ id: "text-0" }),
        LLMEvent.textDelta({ id: "text-0", text: "Hello" }),
        LLMEvent.textDelta({ id: "text-0", text: " world" }),
        LLMEvent.reasoningEnd({
          id: "reasoning-0",
          providerMetadata: { openai: { reasoningField: "reasoning", reasoningDetails: details } },
        }),
        LLMEvent.textEnd({ id: "text-0" }),
      ),
    )
    yield* s.resume
    yield* replaySessionProjection(sessionID)

    const assistant = requireAssistant(yield* s.context)
    expect(assistant.content.filter((part) => part.type === "reasoning")).toHaveLength(1)
    expect(yield* s.context).toMatchObject([
      Expected.user("Think and answer"),
      Expected.assistant({}, [
        {
          type: "reasoning",
          text: "thinking",
          native: { reasoningField: "reasoning", reasoningDetails: details },
        },
        { type: "text", text: "Hello world" },
      ]),
    ])

    yield* s.admit("Continue")
    yield* s.llm.push([])
    yield* s.resume

    expect(s.requests[1]?.messages[1]?.content.filter((part) => part.type === "reasoning")).toEqual([
      {
        type: "reasoning",
        text: "thinking",
        providerMetadata: { openai: { reasoningField: "reasoning", reasoningDetails: details } },
      },
    ])
  })

  scenario("restores durable text provider metadata in the next request", function* (s) {
    yield* s.admit("Check first")

    yield* s.llm.push(
      TestLLM.stop(
        LLMEvent.textStart({
          id: "commentary",
          providerMetadata: { openai: { itemId: "msg_commentary", phase: "commentary" } },
        }),
        LLMEvent.textDelta({ id: "commentary", text: "Checking." }),
        LLMEvent.textEnd({
          id: "commentary",
          providerMetadata: {
            openai: { itemId: "msg_commentary", phase: "commentary" },
            anthropic: { ignored: true },
          },
        }),
      ),
    )
    yield* s.resume
    yield* replaySessionProjection(sessionID)

    expect(yield* s.context).toMatchObject([
      Expected.user("Check first"),
      Expected.assistant({}, [
        { type: "text", text: "Checking.", native: { itemId: "msg_commentary", phase: "commentary" } },
      ]),
    ])

    yield* s.admit("Continue")
    yield* s.llm.push([])
    yield* s.resume

    expect(s.requests[1]?.messages[1]?.content).toEqual([
      {
        type: "text",
        text: "Checking.",
        providerMetadata: { openai: { itemId: "msg_commentary", phase: "commentary" } },
      },
    ])
  })

  scenario("replays durable provider-executed tool results inline in the next request", function* (s) {
    yield* s.admit("Search first")

    yield* s.llm.push(
      TestLLM.stop(
        LLMEvent.toolCall({
          id: "hosted-search",
          name: "web_search",
          input: { query: "Effect" },
          providerExecuted: true,
          providerMetadata: { openai: { itemId: "hosted-search" }, fake: { ignored: true } },
        }),
        LLMEvent.toolResult({
          id: "hosted-search",
          name: "web_search",
          result: { type: "json", value: [{ title: "Effect" }] },
          providerExecuted: true,
          providerMetadata: { openai: { blockType: "web_search_tool_result" }, anthropic: { ignored: true } },
        }),
      ),
    )
    yield* s.resume
    yield* replaySessionProjection(sessionID)

    yield* s.admit("Continue")
    yield* s.llm.push([])
    yield* s.resume

    expect(messageRoles(s.requests[1])).toEqual(["user", "assistant", "user"])
    expect(s.requests[1]?.messages[1]?.content).toMatchObject([
      {
        type: "tool-call",
        id: "hosted-search",
        name: "web_search",
        input: { query: "Effect" },
        providerExecuted: true,
        providerMetadata: { openai: { itemId: "hosted-search" } },
      },
      {
        type: "tool-result",
        id: "hosted-search",
        name: "web_search",
        // The generic replay result derives from canonical stored content.
        result: { type: "text", value: '[{"title":"Effect"}]' },
        providerExecuted: true,
        providerMetadata: { openai: { blockType: "web_search_tool_result" } },
      },
    ])
  })

  scenario("starts accepted local tools together after the response ends and awaits settlement", function* (s) {
    yield* s.admit("Echo five times")

    const tools = yield* s.blockTools(5)
    const providerGate = yield* Deferred.make<void>()
    const initial = Stream.fromIterable([
      LLMEvent.stepStart({ index: 0 }),
      ...Array.from({ length: 5 }, (_, index) =>
        LLMEvent.toolCall({ id: `call-echo-${index}`, name: "echo", input: { text: `${index}` } }),
      ),
    ])
    const final = Stream.fromIterable([
      LLMEvent.stepFinish({ index: 0, reason: { normalized: "tool-calls" } }),
      LLMEvent.finish({ reason: { normalized: "tool-calls" } }),
    ])
    const received = yield* s.bus.subscribe(SessionEvent.Tool.Input.Ended).pipe(
      Stream.filter((event) => event.data.sessionID === sessionID),
      Stream.take(5),
      Stream.runDrain,
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* s.llm.push(
      Stream.concat(initial, Stream.fromEffect(Deferred.await(providerGate)).pipe(Stream.flatMap(() => final))),
    )

    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* Fiber.join(received)
    expect(s.executions).toEqual([])
    expect(yield* s.context).toMatchObject([
      Expected.user("Echo five times"),
      {
        type: "assistant",
        content: Array.from({ length: 5 }, (_, index) => ({
          type: "tool",
          id: `call-echo-${index}`,
          state: { status: "streaming" },
        })),
      },
    ])

    yield* Deferred.succeed(providerGate, undefined)
    yield* tools.started
    expect(s.executions).toHaveLength(5)
    expect(yield* tools.maxActive).toBe(5)
    expect(yield* s.context).toMatchObject([
      Expected.user("Echo five times"),
      {
        type: "assistant",
        content: Array.from({ length: 5 }, (_, index) => ({
          type: "tool",
          id: `call-echo-${index}`,
          state: { status: "running", input: { text: `${index}` } },
        })),
      },
    ])
    expect(s.requests).toHaveLength(1)

    yield* tools.release
    yield* Fiber.join(run)

    expect(s.executions).toHaveLength(5)
    expect(s.requests).toHaveLength(2)
  })
  scenario("settles repeated provider-local tool call IDs against their owning assistant messages", function* (s) {
    yield* s.admit("Echo twice")

    yield* s.llm.push(
      TestLLM.toolCall("tool_0", "echo", { text: "first" }),
      TestLLM.toolCall("tool_0", "echo", { text: "second" }),
      [],
    )

    yield* s.resume

    const expected = [
      Expected.user("Echo twice"),
      Expected.assistant({}, [Expected.completedTool({ id: "tool_0" }, { content: [Expected.text("first")] })]),
      Expected.assistant({}, [Expected.completedTool({ id: "tool_0" }, { content: [Expected.text("second")] })]),
    ]
    expect(s.executions).toEqual(["first", "second"])
    expect(s.requests).toHaveLength(3)
    expect(yield* s.context).toMatchObject(expected)

    yield* replaySessionProjection(sessionID)

    expect(yield* s.context).toMatchObject(expected)
  })

  scenario("joins concurrent resume calls into one active provider run", function* (s) {
    yield* s.admit("Run once")

    yield* s.llm.push(TestLLM.text("Once", "text-once"))
    const stream = yield* s.llm.gate()

    const first = yield* s.resume.pipe(Effect.forkChild)
    yield* stream.started
    const second = yield* s.resume.pipe(Effect.forkChild)
    yield* Effect.yieldNow

    expect(s.requests).toHaveLength(1)
    yield* stream.release
    yield* Fiber.join(first)
    yield* Fiber.join(second)

    expect(s.requests).toHaveLength(1)
    expect(yield* s.context).toMatchObject([
      Expected.user("Run once"),
      Expected.assistant({ finish: "stop" }, [Expected.text("Once")]),
    ])
  })

  scenario("promotes queued input after continuation ends", function* (s) {
    yield* s.admit("Start working")

    yield* s.llm.push(TestLLM.toolCall("call-echo", "echo", { text: "hello" }), TestLLM.stop(), TestLLM.stop())

    const first = yield* s.resumePaused
    yield* s.session.prompt({
      sessionID,
      text: "Wait until continuation ends",
      delivery: "queue",
    })
    yield* first.finish

    expect(s.requests).toHaveLength(3)
    expect(userTexts(s.requests[0])).toEqual(["Start working"])
    expect(userTexts(s.requests[1])).toEqual(["Start working"])
    expect(userTexts(s.requests[2])).toEqual(["Start working", "Wait until continuation ends"])
  })

  scenario("keeps queued input parked when a steer is cancelled during preparation", function* (s) {
    const runner = yield* SessionRunner.Service
    yield* s.admit("A")
    yield* s.llm.push(TestLLM.stop(), TestLLM.stop(), TestLLM.stop())
    const stream = yield* s.llm.gate()
    const run = yield* runner.drain({ sessionID }).pipe(Effect.forkChild)
    yield* stream.started

    yield* s.session.prompt({ sessionID, text: "B", delivery: "queue", resume: false })
    const steer = yield* s.admit("S")
    s.systemLoadHook = Effect.gen(function* () {
      s.systemLoadHook = Effect.void
      yield* s.session.cancelInbox({ sessionID, inboxID: steer.id }).pipe(Effect.orDie)
    })
    yield* stream.release
    yield* Fiber.join(run)

    expect(s.requests.map(userTexts)).toEqual([["A"], ["A"], ["A", "B"]])
    expect((yield* s.messages).some((message) => message.id === steer.id)).toBe(false)
    expect(yield* s.inbox).toEqual([])
  })

  scenario("dispatches a queued move when a steer is cancelled during preparation", function* (s) {
    const runner = yield* SessionRunner.Service

    const location = Location.Ref.make({ directory: AbsolutePath.make("/moved") })
    yield* s.admit("A")
    yield* s.llm.push(TestLLM.stop(), TestLLM.stop())
    const stream = yield* s.llm.gate()
    const run = yield* runner.drain({ sessionID }).pipe(Effect.forkChild)
    yield* stream.started

    yield* s.sessionInbox.admit({
      id: SessionMessage.ID.create(),
      sessionID,
      item: {
        type: "move",
        payload: { location, projectID: Project.ID.global },
        delivery: "queue",
      },
    })
    const steer = yield* s.admit("S")
    s.systemLoadHook = Effect.gen(function* () {
      s.systemLoadHook = Effect.void
      yield* s.session.cancelInbox({ sessionID, inboxID: steer.id }).pipe(Effect.orDie)
    })
    yield* stream.release

    expect({ result: yield* Fiber.join(run), location: (yield* s.session.get(sessionID)).location }).toEqual({
      result: SessionRunner.DrainResult.Moved({ at: { _tag: "BetweenTurns" } }),
      location,
    })
    expect(s.requests.map(userTexts)).toEqual([["A"], ["A"]])
    expect(s.closedTransports).toEqual([sessionID])
    expect(yield* recordedEventTypes(sessionID)).toContain(Bus.versionedType(SessionEvent.Moved.type, 1))
    expect(yield* s.inbox).toEqual([])
  })

  scenario("preserves durable queued input for a later wake after interruption", function* (s) {
    yield* s.admit("Interrupt current work")

    yield* s.llm.push([], TestLLM.stop())
    const stream = yield* s.llm.gate()

    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* stream.started
    yield* s.session.prompt({
      sessionID,
      text: "Run after interrupt",
      delivery: "queue",
    })
    yield* s.session.interrupt(sessionID)
    expect(yield* Fiber.await(run)).toMatchObject({ _tag: "Failure" })
    expect(s.requests).toHaveLength(1)
    expect(yield* SessionInbox.has(s.db, sessionID, "queue")).toBe(true)
    const resumed = yield* s.resume.pipe(Effect.forkChild)
    yield* stream.started
    yield* stream.release
    yield* Fiber.join(resumed)

    expect(s.requests).toHaveLength(2)
    expect(userTexts(s.requests[0])).toEqual(["Interrupt current work"])
    expect(userTexts(s.requests[1])).toEqual(["Interrupt current work", "Run after interrupt"])
  })

  scenario("preserves durable steering input for a later resume after interruption", function* (s) {
    yield* s.admit("Interrupt current work")

    yield* s.llm.push([], TestLLM.stop())
    const stream = yield* s.llm.gate()

    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* stream.started
    yield* s.session.prompt({
      sessionID,
      text: "Steer after interrupt",
    })
    yield* s.session.interrupt(sessionID)
    expect(yield* Fiber.await(run)).toMatchObject({ _tag: "Failure" })
    expect(s.requests).toHaveLength(1)
    expect(yield* SessionInbox.has(s.db, sessionID, "steer")).toBe(true)

    const resumed = yield* s.resume.pipe(Effect.forkChild)
    yield* stream.started
    yield* stream.release
    yield* Fiber.join(resumed)

    expect(s.requests).toHaveLength(2)
    expect(userTexts(s.requests[0])).toEqual(["Interrupt current work"])
    expect(userTexts(s.requests[1])).toEqual(["Interrupt current work", "Steer after interrupt"])
  })

  scenario("promotes queued inputs one at a time in FIFO order", function* (s) {
    yield* s.admit("Start working")

    yield* s.llm.push(TestLLM.stop(), TestLLM.stop(), TestLLM.stop())

    const first = yield* s.resumePaused
    yield* s.session.prompt({ sessionID, text: "Queue first", delivery: "queue" })
    yield* s.session.prompt({ sessionID, text: "Queue second", delivery: "queue" })
    yield* first.finish

    expect(s.requests).toHaveLength(3)
    expect(userTexts(s.requests[0])).toEqual(["Start working"])
    expect(userTexts(s.requests[1])).toEqual(["Start working", "Queue first"])
    expect(userTexts(s.requests[2])).toEqual(["Start working", "Queue first", "Queue second"])
  })

  scenario("stops a steer-scoped drain before queued input", function* (s) {
    yield* s.session.prompt({ sessionID, text: "Queue for later", delivery: "queue", resume: false })
    yield* s.session.prompt({ sessionID, text: "Steer now", resume: false })
    yield* s.llm.push(TestLLM.stop())

    const runner = yield* SessionRunner.Service
    yield* runner.drain({ sessionID, promotable: "steer" })

    expect(s.requests).toHaveLength(1)
    expect(userTexts(s.requests[0])).toEqual(["Steer now"])
    expect(yield* SessionInbox.has(s.db, sessionID, "steer")).toBe(false)
    expect(yield* SessionInbox.has(s.db, sessionID, "queue")).toBe(true)
  })

  scenario("a steer-scoped drain runs a queued manual compaction next in line", function* (s) {
    // Admit without waking so the steer-scoped drain below is the first consumer.
    const compaction = yield* s.sessionInbox.admitCompaction({
      id: SessionMessage.ID.create(),
      sessionID,
      delivery: "queue",
    })

    const runner = yield* SessionRunner.Service
    yield* runner.drain({ sessionID, promotable: "steer" })

    // Control work is scope-independent between turns: the barrier is consumed
    // even though the drain never promotes queued input.
    expect(yield* SessionInbox.find(s.db, compaction.id)).toBeUndefined()
    expect((yield* s.messages).find((message) => message.id === compaction.id)).toMatchObject({
      type: "compaction",
      status: "failed",
      error: { type: "compaction.unavailable", message: "Nothing to compact yet" },
    })
  })

  scenario("a steer-scoped drain leaves a compaction parked behind a queued prompt", function* (s) {
    yield* s.session.prompt({ sessionID, text: "Queue for later", delivery: "queue", resume: false })
    const compaction = yield* s.sessionInbox.admitCompaction({
      id: SessionMessage.ID.create(),
      sessionID,
      delivery: "queue",
    })

    const runner = yield* SessionRunner.Service
    yield* runner.drain({ sessionID, promotable: "steer" })

    // Enqueue order holds: the queued prompt is next in line, so nothing runs.
    expect(s.requests).toHaveLength(0)
    expect(yield* SessionInbox.has(s.db, sessionID, "queue")).toBe(true)
    expect(yield* SessionInbox.find(s.db, compaction.id)).toMatchObject({ id: compaction.id })
  })

  scenario("promotes queued input after steering continuation ends", function* (s) {
    yield* s.admit("Start steering")
    yield* s.session.prompt({
      sessionID,
      text: "Queue for later",
      delivery: "queue",
      resume: false,
    })

    yield* s.llm.push(TestLLM.stop(), TestLLM.stop())

    yield* s.resume

    expect(s.requests).toHaveLength(2)
    expect(userTexts(s.requests[0])).toEqual(["Start steering"])
    expect(userTexts(s.requests[1])).toEqual(["Start steering", "Queue for later"])
  })

  scenario("promotes steers before the next queued input", function* (s) {
    yield* s.admit("Start working")

    yield* s.llm.push(TestLLM.stop(), TestLLM.stop(), TestLLM.stop(), TestLLM.stop())
    const firstStream = yield* s.llm.gate()

    const first = yield* s.resume.pipe(Effect.forkChild)
    yield* firstStream.started
    yield* s.session.prompt({ sessionID, text: "Queue first", delivery: "queue" })
    yield* s.session.prompt({ sessionID, text: "Queue second", delivery: "queue" })
    const secondStream = yield* s.llm.gate()
    yield* firstStream.release
    yield* secondStream.started
    yield* s.session.prompt({ sessionID, text: "Steer before next queued input" })
    yield* s.session.prompt({
      sessionID,
      text: "Also steer before next queued input",
    })
    yield* s.session.synthetic({ sessionID, text: "Background completion before next queued input" })
    yield* secondStream.release
    yield* Fiber.join(first)

    expect(s.requests).toHaveLength(4)
    expect(userTexts(s.requests[0])).toEqual(["Start working"])
    expect(userTexts(s.requests[1])).toEqual(["Start working", "Queue first"])
    expect(userTexts(s.requests[2])).toEqual([
      "Start working",
      "Queue first",
      "Steer before next queued input",
      "Also steer before next queued input",
      "Background completion before next queued input",
    ])
    expect(userTexts(s.requests[3])).toEqual([
      "Start working",
      "Queue first",
      "Steer before next queued input",
      "Also steer before next queued input",
      "Background completion before next queued input",
      "Queue second",
    ])
  })

  scenario("coalesces multiple active steering prompts into one continuation step", function* (s) {
    const execution = yield* SessionExecution.Service
    yield* s.admit("Start working")

    yield* s.llm.push(TestLLM.stop(), TestLLM.stop())

    const first = yield* s.resumePaused
    yield* s.session.prompt({ sessionID, text: "First steer" })
    yield* s.session.prompt({ sessionID, text: "Second steer" })
    yield* first.finish
    yield* Effect.yieldNow

    expect(s.requests).toHaveLength(2)
    expect(userTexts(s.requests[1])).toEqual(["Start working", "First steer", "Second steer"])
    yield* execution.wake(sessionID)
    yield* Effect.yieldNow
    expect(s.requests).toHaveLength(2)
  })

  scenario("runs steering input accepted while the active step fails", function* (s) {
    yield* s.admit("Start working")

    const failure = invalidRequest()
    yield* s.llm.push(Stream.fail(failure))

    const first = yield* s.resumePaused
    yield* s.session.prompt({ sessionID, text: "Recover with this" })
    expect(yield* first.finish.pipe(Effect.flip)).toBe(failure)

    yield* s.llm.push([])
    yield* s.session.wait(sessionID)

    expect(s.requests).toHaveLength(2)
    expect(userTexts(s.requests[1])).toEqual(["Start working", "Recover with this"])
  })

  scenario("settles abandoned compactions before continuing after a process crash", function* (s) {
    yield* s.runPrompt("History before the crash")
    const first = SessionMessage.ID.create()
    const completed = SessionMessage.ID.create()
    const last = SessionMessage.ID.create()
    yield* s.bus.publish(SessionEvent.Compaction.Started, {
      sessionID,
      reason: "manual",
      inputID: first,
    })
    yield* s.bus.publish(SessionEvent.Compaction.Started, {
      sessionID,
      reason: "manual",
      inputID: completed,
    })
    yield* s.bus.publish(SessionEvent.Compaction.Ended, {
      sessionID,
      reason: "manual",
      text: "## Objective\n- Earlier completed checkpoint",
    })
    yield* s.bus.publish(SessionEvent.Compaction.Started, {
      sessionID,
      reason: "auto",
      inputID: last,
    })

    // These starts have no terminal events, as after SIGKILL. The older orphan
    // is outside model-visible history; recovery must settle it as well.
    expect(
      (yield* s.messages).filter((message) => message.type === "compaction" && message.status === "running"),
    ).toHaveLength(2)
    yield* s.llm.push(TestLLM.text("Recovered response", "recovered"))
    const run = yield* s.resumePaused
    expect((yield* s.messages).filter((message) => message.type === "compaction").toReversed()).toMatchObject([
      { id: first, status: "failed", reason: "manual", error: { type: "compaction.interrupted" } },
      { id: completed, status: "completed", summary: "## Objective\n- Earlier completed checkpoint" },
      { id: last, status: "failed", reason: "auto", error: { type: "compaction.interrupted" } },
    ])
    yield* run.finish

    yield* s.llm.push(TestLLM.text("## Objective\n- New checkpoint", "new-summary"))
    const next = yield* s.session.compact({ sessionID })
    yield* s.session.wait(sessionID)
    expect((yield* s.messages).find((message) => message.id === next.id)).toMatchObject({
      status: "completed",
      summary: "## Objective\n- New checkpoint",
    })
    expect(
      (yield* s.messages).filter((message) => message.type === "compaction" && message.status === "running"),
    ).toHaveLength(0)
  })

  scenario("settles an abandoned compaction before delivering another manual compaction", function* (s) {
    yield* s.runPrompt("History before the crash")
    const previous = SessionMessage.ID.create()
    yield* s.bus.publish(SessionEvent.Compaction.Started, {
      sessionID,
      reason: "manual",
      inputID: previous,
    })
    yield* s.llm.push(TestLLM.text("## Objective\n- New checkpoint", "new-summary"))
    const gate = yield* s.llm.gate()
    const next = yield* s.session.compact({ sessionID })
    yield* gate.started
    expect((yield* s.messages).filter((message) => message.type === "compaction").toReversed()).toMatchObject([
      { id: previous, status: "failed", error: { type: "compaction.interrupted" } },
      { id: next.id, status: "running" },
    ])
    yield* gate.release
    yield* s.session.wait(sessionID)
  })

  scenario("durably fails local tools left running by a prior process before continuing", function* (s) {
    yield* s.admit("Recover interrupted tool")
    yield* SessionInbox.promote(s.db, s.bus, sessionID, "steer")
    const assistantMessageID = SessionMessage.ID.create()
    yield* s.bus.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID,
      agent: Agent.ID.make("build"),
      model: { id: ID.make("fake-model"), providerID: Provider.ID.make("fake") },
      started: 0,
    })
    yield* s.bus.publish(SessionEvent.Tool.Input.Started, {
      sessionID,
      assistantMessageID,
      id: "call-interrupted",
      name: "echo",
    })
    yield* s.bus.publish(SessionEvent.Tool.Input.Ended, {
      sessionID,
      assistantMessageID,
      id: "call-interrupted",
      text: '{"text":"stale"}',
    })
    yield* s.bus.publish(SessionEvent.Tool.Called, {
      sessionID,
      assistantMessageID,
      id: "call-interrupted",
      input: { text: "stale" },
      executed: false,
    })
    s.requests.length = 0
    yield* s.llm.push([])
    yield* s.resume

    expect(s.requests).toHaveLength(1)
    expect(messageRoles(s.requests[0])).toEqual(["user", "assistant", "tool"])
    expect(yield* s.context).toMatchObject([
      Expected.user("Recover interrupted tool"),
      Expected.assistant({}, [
        Expected.failedTool(
          { id: "call-interrupted" },
          { error: { type: "aborted", message: "Tool execution interrupted: echo" } },
        ),
      ]),
    ])
  })

  scenario("preserves a stale subagent child session in its model-visible failure", function* (s) {
    yield* s.admit("Recover interrupted subagent")
    yield* SessionInbox.promote(s.db, s.bus, sessionID, "steer")
    const assistantMessageID = SessionMessage.ID.create()
    yield* s.bus.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID,
      agent: Agent.ID.make("build"),
      model: { id: ID.make("fake-model"), providerID: Provider.ID.make("fake") },
      started: 0,
    })
    yield* s.bus.publish(SessionEvent.Tool.Input.Started, {
      sessionID,
      assistantMessageID,
      id: "call-interrupted-subagent",
      name: "subagent",
    })
    yield* s.bus.publish(SessionEvent.Tool.Input.Ended, {
      sessionID,
      assistantMessageID,
      id: "call-interrupted-subagent",
      text: '{"agent":"general"}',
    })
    yield* s.bus.publish(SessionEvent.Tool.Called, {
      sessionID,
      assistantMessageID,
      id: "call-interrupted-subagent",
      input: { agent: "general" },
      executed: false,
    })
    // ACF: part_rows is off by default; seed the persisted running call in the inline message.
    const seeded = yield* s.db
      .update(SessionMessageTable)
      .set({
        data: sql`json_set(
          ${SessionMessageTable.data},
          '$.content[0].state.metadata',
          json('{"sessionID":"ses_existing_child","status":"running","internal":"private"}')
        )`,
      })
      .where(
        and(
          eq(SessionMessageTable.id, assistantMessageID),
          sql`json_extract(${SessionMessageTable.data}, '$.content[0].id') = 'call-interrupted-subagent'`,
        ),
      )
      .returning({ id: SessionMessageTable.id })
      .get()
      .pipe(Effect.orDie)
    expect(seeded?.id).toBe(assistantMessageID)
    s.requests.length = 0
    yield* s.llm.push([])
    yield* s.resume

    expect(yield* s.context).toMatchObject([
      Expected.user("Recover interrupted subagent"),
      Expected.assistant({}, [
        Expected.failedTool(
          { id: "call-interrupted-subagent" },
          {
            error: {
              type: "aborted",
              message: "Tool execution interrupted: subagent (sessionID: ses_existing_child)",
            },
            metadata: { sessionID: "ses_existing_child", status: "running", internal: "private" },
          },
        ),
      ]),
    ])
    const modelResult = JSON.stringify(s.requests[0]?.messages.at(-1))
    expect(modelResult).toContain("ses_existing_child")
    expect(modelResult).not.toContain("private")
  })

  scenario("settles only unfinished tools after the latest compaction after a process crash", function* (s) {
    yield* s.admit("Recover after compaction")
    yield* SessionInbox.promote(s.db, s.bus, sessionID, "steer")
    const startStep = (assistantMessageID: SessionMessage.ID) =>
      s.bus.publish(SessionEvent.Step.Started, {
        sessionID,
        assistantMessageID,
        agent: Agent.ID.make("build"),
        model: { id: ID.make("fake-model"), providerID: Provider.ID.make("fake") },
        started: 0,
      })
    const callTool = Effect.fnUntraced(function* (assistantMessageID: SessionMessage.ID, id: string, name: string) {
      yield* s.bus.publish(SessionEvent.Tool.Input.Started, { sessionID, assistantMessageID, id, name })
      yield* s.bus.publish(SessionEvent.Tool.Input.Ended, { sessionID, assistantMessageID, id, text: "{}" })
      yield* s.bus.publish(SessionEvent.Tool.Called, { sessionID, assistantMessageID, id, input: {}, executed: true })
    })
    const old = SessionMessage.ID.create()
    yield* startStep(old)
    yield* callTool(old, "call-old", "echo")
    yield* s.bus.publish(SessionEvent.Compaction.Started, {
      sessionID,
      reason: "manual",
      inputID: SessionMessage.ID.create(),
    })
    yield* s.bus.publish(SessionEvent.Compaction.Ended, {
      sessionID,
      reason: "manual",
      text: "## Objective\n- Checkpoint",
    })
    const done = SessionMessage.ID.create()
    yield* startStep(done)
    yield* callTool(done, "call-done", "echo")
    yield* s.bus.publish(SessionEvent.Tool.Success, {
      sessionID,
      assistantMessageID: done,
      id: "call-done",
      content: [{ type: "text", text: "done" }],
      executed: true,
    })
    // Starting this step completes the previous assistant, as in a normal run.
    const crashed = SessionMessage.ID.create()
    yield* startStep(crashed)
    yield* s.bus.publish(SessionEvent.Tool.Input.Started, {
      sessionID,
      assistantMessageID: crashed,
      id: "call-streaming",
      name: "read",
    })
    yield* callTool(crashed, "call-running", "subagent")
    // ACF: part_rows is off by default; the running call is the second inline part.
    const seeded = yield* s.db
      .update(SessionMessageTable)
      .set({
        data: sql`json_set(${SessionMessageTable.data}, '$.content[1].state.metadata', json('{"sessionID":"ses_child"}'))`,
      })
      .where(
        and(
          eq(SessionMessageTable.id, crashed),
          sql`json_extract(${SessionMessageTable.data}, '$.content[1].id') = 'call-running'`,
        ),
      )
      .returning({ id: SessionMessageTable.id })
      .get()
      .pipe(Effect.orDie)
    expect(seeded?.id).toBe(crashed)
    // An unfinished assistant behind the checkpoint is outside the history the runner settles.
    yield* s.db
      .update(SessionMessageTable)
      .set({ data: sql`json_remove(${SessionMessageTable.data}, '$.time.completed')` })
      .where(eq(SessionMessageTable.id, old))
      .run()
      .pipe(Effect.orDie)
    yield* s.llm.push([])
    yield* s.resume

    const failed = yield* s.db
      .select({ data: EventTable.data })
      .from(EventTable)
      .where(and(eq(EventTable.aggregate_id, sessionID), eq(EventTable.type, "session.tool.failed.2")))
      .orderBy(asc(EventTable.seq))
      .all()
      .pipe(Effect.orDie)
    expect(failed.map((row) => row.data)).toEqual([
      {
        sessionID,
        assistantMessageID: crashed,
        id: "call-streaming",
        error: { type: "aborted", message: "Tool execution interrupted: read" },
        executed: false,
      },
      {
        sessionID,
        assistantMessageID: crashed,
        id: "call-running",
        error: { type: "aborted", message: "Tool execution interrupted: subagent (sessionID: ses_child)" },
        metadata: { sessionID: "ses_child" },
        executed: true,
      },
    ])
    const messages = yield* s.messages
    const tools = (id: SessionMessage.ID) => {
      const message = messages.find((message) => message.id === id)
      return message?.type === "assistant"
        ? message.content.flatMap((part) => (part.type === "tool" ? [[part.id, part.state.status]] : []))
        : []
    }
    expect(tools(old)).toEqual([["call-old", "running"]])
    expect(tools(done)).toEqual([["call-done", "completed"]])
    expect(tools(crashed)).toEqual([
      ["call-streaming", "error"],
      ["call-running", "error"],
    ])
  })

  scenario("durably fails hosted tools left running by a prior process before continuing inline", function* (s) {
    yield* s.admit("Recover interrupted hosted tool")
    yield* SessionInbox.promote(s.db, s.bus, sessionID, "steer")
    const assistantMessageID = SessionMessage.ID.create()
    yield* s.bus.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID,
      agent: Agent.ID.make("build"),
      model: { id: ID.make("fake-model"), providerID: Provider.ID.make("fake") },
      started: 0,
    })
    yield* s.bus.publish(SessionEvent.Tool.Input.Started, {
      sessionID,
      assistantMessageID,
      id: "call-hosted-interrupted",
      name: "web_search",
    })
    yield* s.bus.publish(SessionEvent.Tool.Input.Ended, {
      sessionID,
      assistantMessageID,
      id: "call-hosted-interrupted",
      text: '{"query":"stale"}',
    })
    yield* s.bus.publish(SessionEvent.Tool.Called, {
      sessionID,
      assistantMessageID,
      id: "call-hosted-interrupted",
      input: { query: "stale" },
      executed: true,
      native: { itemId: "call-hosted-interrupted" },
    })
    s.requests.length = 0
    yield* s.llm.push([])
    yield* s.resume

    expect(s.requests).toHaveLength(1)
    expect(messageRoles(s.requests[0])).toEqual(["user", "assistant"])
    expect(s.requests[0]?.messages[1]?.content).toMatchObject([
      {
        type: "tool-call",
        id: "call-hosted-interrupted",
        providerExecuted: true,
        providerMetadata: { openai: { itemId: "call-hosted-interrupted" } },
      },
      { type: "tool-result", id: "call-hosted-interrupted", providerExecuted: true, result: { type: "error" } },
    ])
  })

  scenario("durably fails pending tool input left by a prior process before continuing", function* (s) {
    yield* s.admit("Recover interrupted tool input")
    yield* SessionInbox.promote(s.db, s.bus, sessionID, "steer")
    const assistantMessageID = SessionMessage.ID.create()
    yield* s.bus.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID,
      agent: Agent.ID.make("build"),
      model: { id: ID.make("fake-model"), providerID: Provider.ID.make("fake") },
      started: 0,
    })
    yield* s.bus.publish(SessionEvent.Tool.Input.Started, {
      sessionID,
      assistantMessageID,
      id: "call-pending-interrupted",
      name: "echo",
    })
    s.requests.length = 0
    yield* s.llm.push([])
    yield* s.resume

    expect(s.requests).toHaveLength(1)
    // ACF (S3): replay the settled call and its error, not an unpaired or untruthful input fragment.
    expect(s.executions).toEqual([])
    expect(messageRoles(s.requests[0])).toEqual(["user", "assistant", "tool"])
    expect(s.requests[0]?.messages.slice(1)).toMatchObject([
      { role: "assistant", content: [{ type: "tool-call", id: "call-pending-interrupted", name: "echo", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", id: "call-pending-interrupted", result: { type: "error" } }] },
    ])
    expect(yield* s.context).toMatchObject([
      Expected.user("Recover interrupted tool input"),
      Expected.assistant({}, [Expected.failedTool({ id: "call-pending-interrupted" }, { error: { type: "aborted" } })]),
    ])
  })

  scenario("promotes the first queued input when woken while idle", function* (s) {
    const execution = yield* SessionExecution.Service
    yield* s.session.prompt({
      sessionID,
      text: "Wait in queue",
      delivery: "queue",
      resume: false,
    })

    const stream = yield* s.llm.gate()
    yield* execution.wake(sessionID)
    yield* stream.started
    yield* stream.release

    expect(s.requests).toHaveLength(1)
    expect(userTexts(s.requests[0])).toEqual(["Wait in queue"])
  })

  scenario("the locked step boundary leaves queued input unpromoted when an undo marker appears", function* (s) {
    const runner = yield* SessionRunner.Service
    const boundary = yield* s.admit("Undo boundary")
    yield* SessionInbox.promote(s.db, s.bus, sessionID, "steer")
    const queued = yield* s.session.prompt({ sessionID, text: "Remain queued", delivery: "queue", resume: false })
    const marker = { messageID: boundary.id, restoreFiles: [], files: [] }
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    // Model a stage owner publishing its known no-file selection before it releases the existing gate.
    const staging = yield* SessionInbox.serialized(
      sessionID,
      Effect.gen(function* () {
        yield* Deferred.succeed(entered, undefined)
        yield* Deferred.await(release)
        yield* s.bus.publish(SessionEvent.RevertEvent.Staged, { sessionID, revert: marker })
      }),
    ).pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(entered)
    const before = yield* s.messages
    const pending = yield* s.inbox
    expect(pending.map((item) => item.id)).toEqual([queued.id])
    yield* s.llm.push(TestLLM.stop())
    const drain = yield* runner.drain({ sessionID }).pipe(Effect.forkChild({ startImmediately: true }))
    yield* Effect.yieldNow
    expect(drain.pollUnsafe()).toBeUndefined()
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(staging)
    expect(yield* Fiber.join(drain)).toEqual(SessionRunner.DrainResult.Complete())
    expect(s.requests).toEqual([])
    expect(yield* s.messages).toEqual(before)
    expect(yield* s.inbox).toEqual(pending)
    expect((yield* s.session.get(sessionID)).revert).toEqual(marker)
  })

  scenario("retries inbox input after prompt projection rolls back", function* (s) {
    const execution = yield* SessionExecution.Service
    const defect = new Error("fail after prompt promotion")
    let fail = true
    yield* s.bus.project(SessionEvent.InboxDelivered, () => (fail ? Effect.die(defect) : Effect.void))
    yield* s.admit("Recover promoted input")

    expect(yield* s.resume.pipe(Effect.catchDefect(Effect.succeed))).toBe(defect)
    fail = false
    s.requests.length = 0
    yield* s.llm.push(TestLLM.stop())

    const stream = yield* s.llm.gate()
    yield* execution.wake(sessionID)
    yield* stream.started
    yield* stream.release

    expect(userTexts(s.requests[0])).toEqual(["Recover promoted input"])
  })

  scenario("does not strand a committed promotion when a post-commit listener defects", function* (s) {
    yield* s.bus.listen((event) =>
      event.type === SessionEvent.InboxDelivered.type ? Effect.die("fail after prompt promotion commits") : Effect.void,
    )
    yield* s.runPrompt("Run committed promotion")

    expect(s.requests).toHaveLength(1)
    expect(userTexts(s.requests[0])).toEqual(["Run committed promotion"])
  })

  scenario("adds session correlation headers to model requests", function* (s) {
    yield* s.runPrompt("Run correlated request")

    expect(s.requests[0]?.headers).toEqual({
      "x-opencode-session-id": sessionID,
      "x-session-affinity": sessionID,
      "X-Session-Id": sessionID,
      "User-Agent": App.useragent(App.make()),
      "x-opencode-project": Project.ID.global,
      "x-opencode-session": sessionID,
      "x-opencode-client": "opencode",
    })
  })

  scenario("uses parent cache affinity for child model requests", function* (s) {
    const parentID = Session.ID.make("ses_runner_parent")

    yield* s.db
      .update(SessionTable)
      .set({ parent_id: parentID })
      .where(eq(SessionTable.id, sessionID))
      .run()
      .pipe(Effect.orDie)
    yield* s.runPrompt("Run child request")

    expect(s.requests[0]?.headers).toMatchObject({
      "x-opencode-session-id": sessionID,
      "x-opencode-parent-session-id": parentID,
      "x-session-affinity": parentID,
      "X-Session-Id": parentID,
      "x-parent-session-id": parentID,
      "x-opencode-session": parentID,
    })
    expect(s.requests[0]?.promptCacheKey).toBe(parentID)
  })

  scenario("runs different sessions concurrently", function* (s) {
    yield* insertSession(otherSessionID)
    yield* s.admit("Run first")
    yield* s.session.prompt({
      sessionID: otherSessionID,
      text: "Run second",
      resume: false,
    })

    const stream = yield* s.llm.gate()

    const first = yield* s.resume.pipe(Effect.forkChild)
    yield* stream.started
    const second = yield* s.session.resume(otherSessionID).pipe(Effect.forkChild)
    yield* stream.started

    expect(s.requests).toHaveLength(2)
    expect(s.requests.map((request) => request.promptCacheKey)).toEqual([sessionID, otherSessionID])
    yield* stream.release
    yield* Fiber.join(first)
    yield* Fiber.join(second)
  })

  scenario("bounds 64-character session prompt cache keys", function* (s) {
    const longSessionID = Session.ID.make(`ses_${"a".repeat(64)}`)
    const otherLongSessionID = Session.ID.make(`ses_${"b".repeat(64)}`)
    yield* insertSession(longSessionID)
    yield* insertSession(otherLongSessionID)
    yield* s.session.prompt({
      sessionID: longSessionID,
      text: "Run long session",
      resume: false,
    })
    yield* s.session.prompt({
      sessionID: otherLongSessionID,
      text: "Run other long session",
      resume: false,
    })

    yield* s.session.resume(longSessionID)
    yield* s.session.resume(otherLongSessionID)

    const keys = s.requests.map((request) => request.promptCacheKey)
    expect(keys).toEqual([longSessionID.slice(4), otherLongSessionID.slice(4)])
    expect(keys.every((key) => typeof key === "string" && key.length === 64)).toBe(true)
    expect(keys[0]).not.toBe(keys[1])
  })

  scenario("fans out one failed run and allows a later retry", function* (s) {
    yield* s.admit("Retry after failure")

    yield* s.llm.push(Stream.fail(invalidRequest()))
    const stream = yield* s.llm.gate()

    const first = yield* s.resume.pipe(Effect.forkChild)
    yield* stream.started
    const second = yield* s.resume.pipe(Effect.forkChild)
    yield* Effect.yieldNow

    expect(s.requests).toHaveLength(1)
    yield* stream.release
    const [firstExit, secondExit] = yield* Effect.all([Fiber.await(first), Fiber.await(second)])
    expect(secondExit).toEqual(firstExit)

    yield* s.llm.push([])
    yield* s.resume
    expect(s.requests).toHaveLength(2)
  })

  scenario("runs a top-level call to a Code Mode tool and records it as the model sent it", function* (s) {
    const registry = yield* Tool.Service
    yield* transformTools(
      registry,
      {
        echo: {
          name: "echo",
          description: "Echo text",
          input: Schema.Struct({ text: Schema.String }),
          output: Schema.Struct({ text: Schema.String }),
          execute: ({ text }) => Effect.succeed({ output: { text }, content: text }),
        },
      },
      { namespace: "acme" },
    )
    yield* s.admit("Call echo directly")
    yield* s.llm.push(TestLLM.toolCall("call-echo", "acme.echo", { text: "hi" }), TestLLM.stop())
    yield* s.resume

    expect(yield* s.context).toMatchObject([
      Expected.user("Call echo directly"),
      Expected.assistant({}, [
        Expected.completedTool(
          { id: "call-echo", name: "acme.echo" },
          { input: { text: "hi" }, content: [Expected.text("hi")] },
        ),
      ]),
      { type: "assistant", finish: "stop" },
    ])
  })

  scenario("durably settles local tool failures before continuing", function* (s) {
    yield* s.admit("Call missing")

    yield* s.llm.push(TestLLM.toolCall("call-missing", "missing", {}), TestLLM.text("Recovered", "text-after-error"))
    yield* s.resume

    expect(s.requests).toHaveLength(2)
    expect(yield* s.context).toMatchObject([
      Expected.user("Call missing"),
      Expected.assistant({}, [
        Expected.failedTool(
          { id: "call-missing" },
          {
            error: {
              type: "tool.execution",
              message:
                'No tool named "missing" is currently available. Please use a tool from the available tool list.',
            },
          },
        ),
      ]),
      Expected.assistant({ finish: "stop" }, [Expected.text("Recovered")]),
    ])
  })

  scenario("returns unexpected local tool defects to the model and continues", function* (s) {
    yield* s.admit("Call defect")

    yield* s.llm.push(TestLLM.toolCall("call-defect", "defect", {}), TestLLM.text("Recovered", "text-after-defect"))

    yield* s.resume

    expect(s.requests).toHaveLength(2)
    expect(messageRoles(s.requests[1])).toEqual(["user", "assistant", "tool"])
    const context = yield* s.context
    expect(context).toMatchObject([
      Expected.user("Call defect"),
      Expected.assistant({}, [
        Expected.failedTool({ id: "call-defect" }, { error: { type: "unknown", message: "unexpected tool defect" } }),
      ]),
      Expected.assistant({ finish: "stop" }, [Expected.text("Recovered")]),
    ])
    const assistant = requireAssistant(context)
    expect(yield* recordedStepSettlementTypes(sessionID, assistant.id)).toEqual([
      "session.step.started.1",
      "session.tool.called.1",
      "session.tool.failed.2",
      "session.step.ended.1",
    ])
  })

  scenario("preserves each parallel Promise hook failure", function* (s) {
    const hooks = yield* PluginHooks.Service
    const calls: string[] = []
    yield* PluginPromise.fromPromise({
      id: "parallel-hook-errors",
      async setup(context) {
        await context.tool.hook("execute.before", (event) => {
          calls.push(event.id)
          if (event.id === "call-alpha") throw new Error("HOOK BLOCK ALPHA")
          if (event.id === "call-beta") throw new Error("HOOK BLOCK BETA")
        })
      },
    }).effect(host({ tool: { ...host().tool, hook: (name, callback) => hooks.register("tool", name, callback) } }))
    yield* s.admit("Run parallel guarded tools")
    yield* s.llm.push(
      TestLLM.toolCalls(
        LLMEvent.toolCall({ id: "call-alpha", name: "echo", input: { text: "alpha-block" } }),
        LLMEvent.toolCall({ id: "call-beta", name: "echo", input: { text: "beta-block" } }),
        LLMEvent.toolCall({ id: "call-ok", name: "echo", input: { text: "ok" } }),
      ),
      TestLLM.stop(),
    )
    yield* s.resume
    expect(calls).toEqual(["call-alpha", "call-beta", "call-ok"])
    expect(s.executions).toEqual(["ok"])
    expect(s.requests).toHaveLength(2)
    expect(yield* s.context).toMatchObject([
      Expected.user("Run parallel guarded tools"),
      Expected.assistant({}, [
        Expected.failedTool({ id: "call-alpha" }, { error: { message: "HOOK BLOCK ALPHA" } }),
        Expected.failedTool({ id: "call-beta" }, { error: { message: "HOOK BLOCK BETA" } }),
        Expected.completedTool({ id: "call-ok" }, { content: [{ type: "text", text: "ok" }] }),
      ]),
      { type: "assistant", finish: "stop" },
    ])
  })

  scenario("returns tool-wrapped policy blocks to the model and continues", function* (s) {
    const registry = yield* Tool.Service
    yield* transformTools(
      registry,
      {
        blocked: {
          name: "blocked",
          description: "Fail because policy blocked execution",
          input: Schema.Struct({}),
          output: Schema.Struct({}),
          execute: () =>
            Effect.fail(new Permission.BlockedError({ rules: [], permission: "blocked", resources: ["*"] })).pipe(
              Effect.mapError(() => new Tool.Error({ message: "Permission blocked" })),
            ),
        },
      },
      { codemode: false },
    )
    yield* s.admit("Call blocked")

    yield* s.llm.push(TestLLM.toolCall("call-blocked", "blocked", {}), TestLLM.stop())

    yield* s.resume

    expect(s.requests).toHaveLength(2)
    expect(yield* s.context).toMatchObject([
      Expected.user("Call blocked"),
      Expected.assistant({}, [
        Expected.failedTool({ id: "call-blocked" }, { error: { message: "Permission blocked" } }),
      ]),
      { type: "assistant", finish: "stop" },
    ])
  })

  scenario("interrupts runner continuation on a decline after settling an ordinary tool error", function* (s) {
    const registry = yield* Tool.Service
    yield* transformTools(
      registry,
      {
        failed: {
          name: "failed",
          description: "Fail normally before the declined call",
          input: Schema.Struct({}),
          output: Schema.Struct({}),
          execute: () => Effect.fail(new Tool.Error({ message: "Ordinary tool failure" })),
        },
        declined: {
          name: "declined",
          description: "Fail because the user declined approval",
          input: Schema.Struct({}),
          output: Schema.Struct({}),
          execute: () => Effect.die(new Permission.DeclinedError()),
        },
        wrapped: {
          name: "wrapped",
          description: "Fail with a decline attached to a tool error",
          input: Schema.Struct({}),
          output: Schema.Struct({}),
          execute: () =>
            Effect.fail(new Tool.Error({ message: "Wrapped decline", error: new Permission.DeclinedError() })),
        },
      },
      { codemode: false },
    )
    yield* s.admit("Call declined")

    yield* s.llm.push(
      TestLLM.toolCalls(
        LLMEvent.toolCall({ id: "call-failed", name: "failed", input: {} }),
        LLMEvent.toolCall({ id: "call-declined", name: "declined", input: {} }),
        LLMEvent.toolCall({ id: "call-wrapped", name: "wrapped", input: {} }),
      ),
    )

    const exit = yield* s.resume.pipe(Effect.exit)

    expect(exit._tag).toBe("Failure")
    if (exit._tag === "Failure") expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    expect(s.requests).toHaveLength(1)
    expect(yield* s.context).toMatchObject([
      Expected.user("Call declined"),
      Expected.assistant({}, [
        Expected.failedTool({ id: "call-failed" }, { error: { message: "Ordinary tool failure" } }),
        Expected.failedTool(
          { id: "call-declined" },
          { error: { type: "aborted", message: "The user declined this tool call" } },
        ),
        Expected.failedTool(
          { id: "call-wrapped" },
          { error: { type: "aborted", message: "The user declined this tool call" } },
        ),
      ]),
    ])
  })

  scenario("returns permission corrections to the model and continues", function* (s) {
    const registry = yield* Tool.Service
    yield* transformTools(
      registry,
      {
        corrected: {
          name: "corrected",
          description: "Fail with user correction feedback",
          input: Schema.Struct({}),
          output: Schema.Struct({}),
          execute: () =>
            Effect.fail(new Permission.CorrectedError({ feedback: "Use another tool" })).pipe(
              Effect.mapError(() => new Tool.Error({ message: "Use another tool" })),
            ),
        },
      },
      { codemode: false },
    )
    yield* s.admit("Call corrected")

    yield* s.llm.push(TestLLM.toolCall("call-corrected", "corrected", {}), TestLLM.stop())

    yield* s.resume

    expect(s.requests).toHaveLength(2)
    expect(yield* s.context).toMatchObject([
      Expected.user("Call corrected"),
      Expected.assistant({}, [
        Expected.failedTool({ id: "call-corrected" }, { error: { message: "Use another tool" } }),
      ]),
      { type: "assistant", finish: "stop" },
    ])
  })

  scenario("returns configured permission denials to the model and continues", function* (s) {
    const registry = yield* Tool.Service
    yield* transformTools(registry, { permissionfail: permissionFail }, { codemode: false })
    yield* s.admit("Reject permission")
    yield* s.llm.push(TestLLM.toolCall("call-permission", "permissionfail", {}), [
      LLMEvent.stepStart({ index: 0 }),
      LLMEvent.stepFinish({ index: 0, reason: { normalized: "stop" } }),
    ])

    yield* s.resume

    expect(s.requests).toHaveLength(2)
    expect(yield* s.context).toMatchObject([
      { type: "user" },
      Expected.assistant({}, [
        Expected.failedTool(
          { id: "call-permission" },
          {
            error: {
              type: "permission.rejected",
              message: "Permission denied: edit",
            },
          },
        ),
      ]),
      { type: "assistant", finish: "stop" },
    ])
    expect(yield* recordedEventTypes(sessionID)).not.toContain("session.step.failed.1")
  })

  scenario("interrupts runner continuation when a question is cancelled", function* (s) {
    const registry = yield* Tool.Service
    yield* transformTools(
      registry,
      {
        question: {
          name: "question",
          description: "Ask the user",
          input: Schema.Struct({}),
          output: Schema.Struct({}),
          execute: () => Effect.die(new QuestionTool.CancelledError()),
        },
      },
      { codemode: false },
    )
    yield* s.admit("Ask then stop")

    yield* s.llm.push(TestLLM.toolCall("call-question", "question", {}), [])

    const run = yield* s.resume.pipe(Effect.exit, Effect.forkChild)
    const exit = yield* Fiber.join(run)

    expect(exit._tag).toBe("Failure")
    if (exit._tag === "Failure") expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    expect(s.requests).toHaveLength(1)
    expect(yield* s.context).toMatchObject([
      Expected.user("Ask then stop"),
      Expected.assistant({}, [
        Expected.failedTool(
          { id: "call-question" },
          { error: { type: "aborted", message: "The user dismissed this question" } },
        ),
      ]),
    ])
  })

  scenario("runs no local call from a response whose stream fails", function* (s) {
    yield* s.admit("Settle before failing")
    // Non-retryable so the step settles terminally.
    const failure = invalidRequest()
    yield* s.llm.push(
      TestLLM.failAfter(
        failure,
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolCall({ id: "call-before-failure", name: "echo", input: { text: "settle" } }),
      ),
    )

    expect(yield* s.resume.pipe(Effect.flip)).toBe(failure)
    expect(s.executions).toEqual([])

    const context = yield* s.context
    expect(context).toMatchObject([
      Expected.user("Settle before failing"),
      Expected.assistant({}, [
        Expected.failedTool(
          { id: "call-before-failure", executed: false },
          {
            input: { text: "settle" },
            error: {
              type: "tool.not-run",
              message: "Tool not run: the response that requested it was not accepted (reason: error).",
            },
            metadata: { not_run: { reason: "error" }, received_input: { text: "settle" } },
          },
        ),
      ]),
    ])
    const assistant = requireAssistant(context)
    expect(yield* recordedStepSettlementTypes(sessionID, assistant.id)).toEqual([
      "session.step.started.1",
      "session.tool.failed.2",
      "session.step.failed.1",
    ])
  })
  scenario("settles a held local call not run when its step is interrupted", function* (s) {
    yield* s.admit("Interrupt blocked tool")
    const received = yield* s.bus.subscribe(SessionEvent.Tool.Input.Ended).pipe(
      Stream.filter((event) => event.data.sessionID === sessionID),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* s.llm.push(
      TestLLM.hangAfter(
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolCall({ id: "call-before-interrupt", name: "echo", input: { text: "blocked" } }),
      ),
    )

    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* Fiber.join(received)
    yield* s.session.interrupt(sessionID)

    expect(yield* Fiber.await(run)).toMatchObject({ _tag: "Failure" })
    expect(s.executions).toEqual([])
    const context = yield* s.context
    expect(context).toMatchObject([
      Expected.user("Interrupt blocked tool"),
      Expected.assistant({}, [
        Expected.failedTool(
          { id: "call-before-interrupt" },
          {
            input: { text: "blocked" },
            error: {
              type: "tool.not-run",
              message: "Tool not run: the response that requested it was not accepted (reason: abort).",
            },
          },
        ),
      ]),
    ])
    const assistant = requireAssistant(context)
    expect(yield* recordedStepSettlementTypes(sessionID, assistant.id)).toEqual([
      "session.step.started.1",
      "session.tool.failed.2",
      "session.step.failed.1",
    ])

    yield* replaySessionProjection(sessionID)

    expect(yield* s.context).toMatchObject([
      Expected.user("Interrupt blocked tool"),
      Expected.assistant({}, [Expected.failedTool({ id: "call-before-interrupt" }, {})]),
    ])
    s.requests.length = 0
    yield* s.llm.push([])
    yield* s.resume
    expect(messageRoles(s.requests[0])).toEqual(["user", "assistant", "tool"])
  })
  scenario("interrupts a blocked step without local tool execution", function* (s) {
    yield* s.admit("Interrupt provider")
    const stream = yield* s.llm.gate()

    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* stream.started
    yield* s.session.interrupt(sessionID)
    const exit = yield* Fiber.await(run)

    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBeTrue()
    expect(s.requests).toHaveLength(1)
    expect(yield* s.context).toMatchObject([
      Expected.user("Interrupt provider"),
      { type: "assistant", finish: "error", error: { type: "aborted", message: "Step interrupted" } },
    ])
    expect(yield* recordedEventTypes(sessionID)).toContain("session.step.failed.1")
    yield* s.session.interrupt(sessionID)
  })

  scenario("durably fails blocked local tools when interrupted while awaiting settlement", function* (s) {
    yield* s.admit("Interrupt tool settlement")
    const tools = yield* s.blockTools()
    yield* s.llm.push([
      LLMEvent.stepStart({ index: 0 }),
      LLMEvent.reasoningStart({ id: "r1" }),
      LLMEvent.reasoningDelta({ id: "r1", text: "Plan before tool" }),
      LLMEvent.reasoningEnd({ id: "r1", providerMetadata: { openai: { signature: "sig_tool_interrupt" } } }),
      LLMEvent.toolCall({
        id: "call-await-interrupt",
        name: "echo",
        input: { text: "blocked" },
        providerMetadata: { openai: { thoughtSignature: "tool_sig_1" } },
      }),
      LLMEvent.stepFinish({ index: 0, reason: { normalized: "tool-calls" } }),
      LLMEvent.finish({ reason: { normalized: "tool-calls" } }),
    ])
    const streamed = yield* s.bus.subscribe(SessionEvent.Step.Streamed).pipe(
      Stream.filter((event) => event.data.sessionID === sessionID),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    )

    const runner = yield* SessionRunner.Service
    const run = yield* runner.drain({ sessionID, at: { _tag: "Fresh", forced: true } }).pipe(Effect.forkChild)
    yield* tools.started
    yield* Fiber.join(streamed)
    yield* Fiber.interrupt(run)

    const exit = yield* Fiber.await(run)
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    expect(yield* s.context).toMatchObject([
      Expected.user("Interrupt tool settlement"),
      Expected.assistant({ finish: "error", error: { type: "aborted", message: "Step interrupted" } }, [
        Expected.reasoning("Plan before tool"),
        Expected.failedTool(
          { id: "call-await-interrupt" },
          { error: { type: "aborted", message: "Tool execution interrupted" } },
        ),
      ]),
    ])
    const eventTypes = yield* recordedEventTypes(sessionID)
    expect(eventTypes.filter((type) => type === "session.tool.failed.2")).toHaveLength(1)
    expect(eventTypes.filter((type) => type === "session.step.failed.1")).toHaveLength(1)
    expect(eventTypes).not.toContain("session.step.ended.1")
    expect(eventTypes).not.toContain("session.retry.scheduled.1")
    expect(s.requests).toHaveLength(1)

    yield* s.llm.push(TestLLM.text("Resumed with the settled tool error", "resumed"))
    yield* s.runPrompt("Continue after cancelling tool")
    // ACF (S3): the thought stays in storage, but failed-row reasoning and local provider proof are not replayed.
    expect(s.requests[1]?.messages).toMatchObject([
      { role: "user", content: [{ type: "text", text: "Interrupt tool settlement" }] },
      {
        role: "assistant",
        content: [{ type: "tool-call", id: "call-await-interrupt", name: "echo", input: { text: "blocked" } }],
      },
      {
        role: "tool",
        content: [{ type: "tool-result", id: "call-await-interrupt", result: { type: "error" } }],
      },
      { role: "user", content: [{ type: "text", text: "Continue after cancelling tool" }] },
    ])
    expect(
      s.requests[1]?.messages
        .slice(1, 3)
        .flatMap<Message["content"][number]>((message) => message.content)
        .filter((part) => part.type === "tool-call" || part.type === "tool-result")
        .map((part) => part.providerMetadata),
    ).toEqual([undefined, undefined])
  })

  // ACF (CP-ocp-053, S3): a complete call and a partial one are both held until a finish, then recorded as not run.
  scenario("keeps closed blocks in storage and settles held local calls when interrupted mid-stream", function* (s) {
    yield* s.admit("Interrupt mid-second-tool")
    const streamingSecond = yield* Deferred.make<void>()
    yield* s.llm.push(
      Stream.concat(
        Stream.fromIterable([
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.reasoningStart({ id: "r1" }),
          LLMEvent.reasoningDelta({ id: "r1", text: "Closed thought" }),
          LLMEvent.reasoningEnd({ id: "r1", providerMetadata: { openai: { signature: "sig_closed" } } }),
          LLMEvent.toolCall({
            id: "call-first",
            name: "echo",
            input: { text: "first" },
            providerMetadata: { openai: { thoughtSignature: "tool_sig_first" } },
          }),
          LLMEvent.toolInputStart({ id: "call-second-cut", name: "echo" }),
          LLMEvent.toolInputDelta({ id: "call-second-cut", name: "echo", text: '{"text":"half' }),
        ]),
        Stream.fromEffect(Deferred.succeed(streamingSecond, undefined)).pipe(Stream.flatMap(() => Stream.never)),
      ),
    )

    const runner = yield* SessionRunner.Service
    const run = yield* runner.drain({ sessionID, at: { _tag: "Fresh", forced: true } }).pipe(Effect.forkChild)
    yield* Deferred.await(streamingSecond)
    yield* Fiber.interrupt(run)
    expect(Exit.isFailure(yield* Fiber.await(run))).toBe(true)
    expect(s.executions).toEqual([])
    const stored = yield* s.context
    expect(stored).toMatchObject([
      Expected.user("Interrupt mid-second-tool"),
      Expected.assistant({ finish: "error", error: { type: "aborted" } }, [
        { type: "reasoning", text: "Closed thought", native: { signature: "sig_closed" } },
        Expected.failedTool(
          { id: "call-first" },
          {
            error: { type: "tool.not-run" },
            input: { text: "first" },
            metadata: { not_run: { reason: "abort" }, received_input: { text: "first" } },
          },
        ),
        Expected.failedTool(
          { id: "call-second-cut" },
          {
            error: { type: "tool.not-run" },
            input: {},
            metadata: { not_run: { reason: "abort" }, received_text: '{"text":"half' },
          },
        ),
      ]),
    ])
    const assistant = stored.find((message) => message.type === "assistant")
    expect(assistant?.content.flatMap((part) => (part.type === "tool" ? [part.time.ran] : []))).toEqual([
      undefined,
      undefined,
    ])

    yield* s.llm.push(TestLLM.text("Continued cleanly", "continued"))
    yield* s.runPrompt("Proceed without second tool")
    expect(s.requests[1]?.messages).toMatchObject([
      { role: "user", content: [{ type: "text", text: "Interrupt mid-second-tool" }] },
      {
        role: "assistant",
        content: [
          { type: "tool-call", id: "call-first", name: "echo", input: { text: "first" } },
          { type: "tool-call", id: "call-second-cut", name: "echo", input: {} },
        ],
      },
      { role: "tool", content: [{ type: "tool-result", id: "call-first", result: { type: "error" } }] },
      { role: "tool", content: [{ type: "tool-result", id: "call-second-cut", result: { type: "error" } }] },
      { role: "user", content: [{ type: "text", text: "Proceed without second tool" }] },
    ])
    expect(
      s.requests[1]?.messages[1]?.content
        .filter((part) => part.type === "tool-call")
        .map((part) => part.providerMetadata),
    ).toEqual([undefined, undefined])
    const encoded = yield* compileRequest({
      ...s.requests[1]!,
      model: AnthropicMessages.route.model({ id: "claude-sonnet-4-5", provider: "fake" }),
    })
    const body = yield* Schema.decodeUnknownEffect(AnthropicMessages.AnthropicMessagesBody)(encoded.body)
    expect(body.messages.find((message) => message.role === "assistant")?.content).toMatchObject([
      { type: "tool_use", id: "call-first", input: { text: "first" } },
      { type: "tool_use", id: "call-second-cut", input: {} },
    ])
  })

  for (const child of [false, true])
    for (const cache of ["auto", "manual"] as const)
      scenario(
        `B2 assembled ${child ? "child" : "root"} primary request preserves ${cache} cache with step limit and two tails`,
        function* (s) {
          // CP-ocp-108: this tests the request-only (allow) path, which a model now opts in to.
          s.notices = { requestOnly: "allow" }
          const agents = yield* Agent.Service
          const hooks = yield* PluginHooks.Service
          yield* agents.transform((editor) =>
            editor.update(Agent.ID.make("build"), (agent) => {
              agent.steps = 1
            }),
          )
          s.currentModel = AnthropicMessages.route.model({ id: "claude-sonnet-4-5", provider: "fake" })
          if (child)
            yield* s.db
              .update(SessionTable)
              .set({ parent_id: otherSessionID })
              .where(eq(SessionTable.id, sessionID))
              .run()
          yield* hooks.register("session", "context", (event) =>
            Effect.sync(() => {
              // Remove the fixture's earlier hints: exercise automatic placement, or exactly one explicit manual hint.
              const index = event.messages.findLastIndex((message) => !requestOnly(message))
              event.messages = event.messages.map((message, ordinal) => {
                // Only each part's CacheHint changes; its role-specific content type stays the same.
                return {
                  ...message,
                  content: message.content.map((part, position) => ({
                    ...part,
                    cache:
                      cache === "manual" && ordinal === index && position === message.content.length - 1
                        ? new CacheHint({ type: "ephemeral" })
                        : undefined,
                  })),
                } as typeof message
              })
              event.tail?.push(Message.user("Plugin request-only tail"))
            }),
          )
          yield* s.llm.push(TestLLM.text("Healthy answer", "healthy"))
          yield* s.runPrompt("Healthy request")
          s.snapshotEnabled = true
          s.snapshotError = true
          yield* s.llm.push(TestLLM.text("First affected answer", "affected"))
          yield* s.runPrompt("First affected request")
          const started = yield* s.bus.subscribe(SessionEvent.Step.Started).pipe(
            Stream.filter((event) => event.data.sessionID === sessionID),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          )
          yield* s.llm.push(
            Stream.unwrap(
              Fiber.join(started).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    s.snapshotError = false
                  }),
                ),
                Effect.as(Stream.fromIterable(TestLLM.text("Recovered answer", "recovered"))),
              ),
            ),
          )
          yield* s.runPrompt("Current affected request")
          yield* s.llm.push(TestLLM.text("Later answer", "later"))
          yield* s.runPrompt("Later request")
          expect(s.requests).toHaveLength(4)
          for (const [index, request] of s.requests.entries()) {
            // Native "none" disables automatic placement but retains explicit manual CacheHints.
            const encoded = yield* compileRequest({ ...request, cache: cache === "manual" ? "none" : "auto" })
            const body = yield* Schema.decodeUnknownEffect(AnthropicMessages.AnthropicMessagesBody)(encoded.body)
            const blocks = body.messages.flatMap((message) =>
              message.content
                .filter((part) => part.type === "text")
                .map((part) => ({ role: message.role, text: part.text, cached: part.cache_control !== undefined })),
            )
            const warning = blocks.filter((block) => block.text?.startsWith("[Snapshot] Capture is failing"))
            expect(warning).toHaveLength(index === 2 ? 1 : 0)
            expect(blocks.filter((block) => block.text === "[Snapshot] Capture is working again.")).toHaveLength(
              index === 3 ? 1 : 0,
            )
            const question = ["Healthy request", "First affected request", "Current affected request", "Later request"][
              index
            ]
            expect(blocks.find((block) => block.text === question)?.cached).toBe(true)
            expect(
              blocks
                .filter(
                  (block) =>
                    block.text?.includes("MAXIMUM STEPS REACHED") ||
                    block.text?.startsWith("[Snapshot] Capture is failing") ||
                    block.text === "Plugin request-only tail",
                )
                .every((block) => !block.cached),
            ).toBe(true)
            expect(blocks.at(-1)).toEqual({ role: "user", text: "Plugin request-only tail", cached: false })
            if (index === 2) {
              expect(request.messages.slice(-3).map((message) => message.role)).toEqual(["user", "user", "user"])
              expect(request.messages.slice(-3).map(requestOnly)).toEqual([true, true, true])
              expect(blocks.slice(-3).map((block) => block.role)).toEqual(["user", "user", "user"])
            }
            if (index === 3) {
              const recovery = request.messages.findIndex((message) =>
                message.content.some((part) => part.type === "text" && part.text === SessionSnapshot.RECOVERED),
              )
              const later = request.messages.findIndex((message) =>
                message.content.some((part) => part.type === "text" && part.text === "Later request"),
              )
              expect(recovery).toBeGreaterThanOrEqual(0)
              expect(recovery).toBeLessThan(later)
              expect(request.messages[recovery]).toMatchObject({ role: "user" })
              expect(requestOnly(request.messages[recovery])).toBe(false)
            }
          }
          expect(
            (yield* s.context).filter((message) => message.type === "assistant" && message.snapshotNotice?.resumed),
          ).toMatchObject([{ snapshotCoverage: { status: "uncovered" } }])
        },
      )

  scenario("forces a text response on an agent's configured final step", function* (s) {
    // CP-ocp-108: this tests the request-only (allow) path, which a model now opts in to.
    s.notices = { requestOnly: "allow" }
    const agents = yield* Agent.Service
    yield* agents.transform((editor) =>
      editor.update(Agent.ID.make("build"), (agent) => {
        agent.steps = 2
      }),
    )
    s.currentModel = LanguageModel.make({
      id: "claude-opus-5-5",
      provider: "github-copilot",
      route: AnthropicMessages.route,
    })
    yield* s.admit("Finish at the limit")

    yield* s.llm.push(
      TestLLM.toolCall("call-terminal", "echo", { text: "done" }),
      TestLLM.toolCall("call-forbidden", "echo", { text: "forbidden" }),
    )

    yield* s.resume

    expect(s.requests).toHaveLength(2)
    // No plugin or Snapshot tail can mask an assistant prefill here. Exercise the actual native lowering.
    for (const [index, request] of s.requests.entries()) {
      const compiled = yield* compileRequest(request)
      const body = yield* Schema.decodeUnknownEffect(AnthropicMessages.AnthropicMessagesBody)(compiled.body)
      const warnings = body.messages.flatMap((message) =>
        message.content.flatMap((part) =>
          part.type === "text" && part.text.includes("MAXIMUM STEPS REACHED") ? [part] : [],
        ),
      )
      expect(warnings).toHaveLength(index)
      if (index === 0) continue
      expect(body.messages.filter((message) => message.role !== "system").at(-1)?.role).toBe("user")
      expect(warnings[0]?.cache_control).toBeUndefined()
    }
    expect(s.requests[0]?.toolChoice).toBeUndefined()
    expect(s.requests[1]?.toolChoice).toMatchObject({ type: "none" })
    // Protocols with native "none" keep these definitions for prompt caching.
    expect(s.requests[1]?.tools.map((tool) => tool.name)).toContain("echo")
    expect(s.requests[1]?.messages.at(-1)).toMatchObject({
      role: "user",
      content: [{ type: "text", text: expect.stringContaining("MAXIMUM STEPS REACHED") }],
    })
    expect(String(s.requests[1]?.model.provider)).toBe("github-copilot")
    expect(s.requests[1]?.headers?.["x-initiator"]).toBe("agent")
    // CP-ocp-063: the warning is request-only, so cache placement skips it; the conversation before it is not.
    expect(requestOnly(s.requests[1]?.messages.at(-1))).toBe(true)
    expect(s.requests[1]?.messages.slice(0, -1).some(requestOnly)).toBe(false)
    expect(s.executions).toEqual(["done"])
    expect(yield* s.context).toMatchObject([
      Expected.user("Finish at the limit"),
      Expected.assistant({}, [Expected.completedTool({ id: "call-terminal" }, {})]),
      Expected.assistant({}, [Expected.failedTool({ id: "call-forbidden" }, {})]),
    ])
  })

  scenario("resets the configured step allowance when steering input promotes", function* (s) {
    const agents = yield* Agent.Service
    yield* agents.transform((editor) =>
      editor.update(Agent.ID.make("build"), (agent) => {
        agent.steps = 2
      }),
    )
    yield* s.admit("Start work")

    yield* s.llm.push(
      TestLLM.toolCall("call-before-steer", "echo", { text: "before" }),
      TestLLM.toolCall("call-after-steer", "echo", { text: "after" }),
      TestLLM.stop(),
    )

    const run = yield* s.resumePaused
    yield* s.session.prompt({ sessionID, text: "Change direction" })
    yield* run.finish

    expect(s.requests).toHaveLength(3)
    expect(s.requests[1]?.toolChoice).toBeUndefined()
    expect(s.requests[1]?.tools).not.toEqual([])
    expect(s.requests[2]?.toolChoice).toMatchObject({ type: "none" })
    expect(s.executions).toEqual(["before", "after"])
  })

  scenario("projects provider errors as terminal assistant step failures", function* (s) {
    yield* s.llm.push(
      TestLLM.failAfter(providerRejected({ message: "Provider unavailable" }), LLMEvent.stepStart({ index: 0 })),
    )

    expect((yield* s.runPrompt("Fail durably").pipe(Effect.flip)).message).toBe("Provider unavailable")

    expect(s.requests).toHaveLength(1)
    expect(yield* s.context).toMatchObject([
      Expected.user("Fail durably"),
      {
        type: "assistant",
        finish: "error",
        error: { type: "provider.invalid-request", message: "Provider unavailable" },
      },
    ])
  })

  scenario("projects provider errors emitted before assistant step start", function* (s) {
    yield* s.llm.push(TestLLM.failAfter(providerRejected({ message: "Provider unavailable" })))

    expect((yield* s.runPrompt("Fail before step").pipe(Effect.flip)).message).toBe("Provider unavailable")

    expect(s.requests).toHaveLength(1)
    expect(yield* s.context).toMatchObject([
      Expected.user("Fail before step"),
      {
        type: "assistant",
        finish: "error",
        error: { type: "provider.invalid-request", message: "Provider unavailable" },
      },
    ])
  })

  scenario("persists raw finish reasons and provider state", function* (s) {
    yield* s.llm.push(
      TestLLM.complete(
        {
          reason: { normalized: "stop", raw: "end_turn" },
          providerMetadata: { openai: { responseId: "response-1", serviceTier: "priority" } },
        },
        LLMEvent.textStart({ id: "answer" }),
        LLMEvent.textDelta({ id: "answer", text: "Complete" }),
        LLMEvent.textEnd({ id: "answer" }),
      ),
    )

    yield* s.runPrompt("Keep provider finish details")

    expect(yield* s.context).toMatchObject([
      { type: "user" },
      {
        type: "assistant",
        finish: "stop",
        rawFinish: "end_turn",
        native: { responseId: "response-1", serviceTier: "priority" },
        content: [Expected.text("Complete")],
      },
    ])
  })

  scenario("projects content-filter finishes as visible terminal failures", function* (s) {
    yield* s.llm.push(
      TestLLM.complete(
        {
          reason: { normalized: "content-filter", raw: "SAFETY" },
          providerMetadata: {
            openai: {
              responseId: "response-blocked",
              refusal: { category: "safety", explanation: "Prompt blocked" },
            },
          },
          usage: { nonCachedInputTokens: 8, outputTokens: 3, reasoningTokens: 1 },
        },
        LLMEvent.textStart({ id: "partial" }),
        LLMEvent.textDelta({ id: "partial", text: "Partial" }),
      ),
    )

    expect((yield* s.runPrompt("Blocked response").pipe(Effect.flip)).message).toBe("Provider blocked the response")
    expect(yield* s.context).toMatchObject([
      { type: "user" },
      {
        type: "assistant",
        finish: "content-filter",
        rawFinish: "SAFETY",
        native: {
          responseId: "response-blocked",
          refusal: { category: "safety", explanation: "Prompt blocked" },
        },
        error: { type: "provider.content-filter" },
        cost: 0,
        tokens: { input: 8, output: 2, reasoning: 1, cache: { read: 0, write: 0 } },
        content: [Expected.text("Partial")],
      },
    ])
    expect(yield* s.session.get(sessionID)).toMatchObject({
      cost: 0,
      tokens: { input: 8, output: 2, reasoning: 1, cache: { read: 0, write: 0 } },
    })
    expect(yield* recordedEventTypes(sessionID)).not.toContain("session.step.ended.1")
  })

  scenario("runs no local call from a content-filtered response", function* (s) {
    yield* s.admit("Tool before blocked response")
    yield* s.llm.push(
      TestLLM.complete(
        { reason: { normalized: "content-filter" } },
        LLMEvent.toolCall({ id: "call-before-content-filter", name: "echo", input: { text: "settled" } }),
      ),
    )

    expect((yield* s.resume.pipe(Effect.flip)).message).toBe("Provider blocked the response")
    expect(s.executions).toEqual([])

    const assistant = requireAssistant(yield* s.context)
    const events = yield* recordedStepSettlementEvents(sessionID, assistant.id)
    expect(events.map((event) => event.type)).toEqual([
      "session.step.started.1",
      "session.tool.failed.2",
      "session.step.failed.1",
    ])
    expect(events[1]?.data).toMatchObject({
      error: {
        type: "tool.not-run",
        message: "Tool not run: the response that requested it was not accepted (reason: content-filter).",
      },
      metadata: { not_run: { reason: "content-filter" }, received_input: { text: "settled" } },
      executed: false,
    })
  })
  scenario("does not recover context overflow after durable assistant output", function* (s) {
    yield* s.llm.push(
      TestLLM.failAfter(
        providerRejected({ message: "prompt too long", classification: "context-overflow" }),
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "text-partial" }),
        LLMEvent.textDelta({ id: "text-partial", text: "Partial" }),
        LLMEvent.textEnd({ id: "text-partial" }),
      ),
    )
    expect((yield* s.runPrompt("Fail after output").pipe(Effect.flip)).message).toBe("prompt too long")

    expect(s.requests).toHaveLength(1)
    expect(yield* s.context).toMatchObject([
      Expected.user("Fail after output"),
      Expected.assistant({ finish: "error", error: { message: "prompt too long" } }, [Expected.text("Partial")]),
    ])
  })

  scenario("projects raw provider stream failures as terminal assistant step failures", function* (s) {
    const failure = invalidRequest()
    yield* s.llm.push(Stream.fail(failure))

    expect(yield* s.runPrompt("Fail raw stream durably").pipe(Effect.flip)).toBe(failure)
    yield* replaySessionProjection(sessionID)
    expect(yield* s.context).toMatchObject([
      Expected.user("Fail raw stream durably"),
      { type: "assistant", finish: "error", error: { type: "provider.invalid-request", message: "Invalid request" } },
    ])
  })

  for (const failure of [providerUnavailable, websocketDisconnected]) {
    scenario(`bounds jittered exponential backoff before output for ${failure.name}`, function* (s) {
      yield* s.admit("Retry transport")
      yield* s.llm.push(TestLLM.failAfter(failure(), LLMEvent.stepStart({ index: 0 })))
      yield* s.llm.push(
        Stream.fromEffect(Effect.sleep(400)).pipe(
          Stream.flatMap(() => Stream.fromIterable(TestLLM.text("Recovered", "retry-success"))),
        ),
      )

      const scheduled = yield* subscribeRetries(s)
      const run = yield* s.resume.pipe(Effect.forkChild)
      yield* Queue.take(scheduled)
      yield* TestClock.adjust("1599 millis")
      expect(s.requests).toHaveLength(1)
      yield* TestClock.adjust("1201 millis")
      yield* Fiber.join(run)

      expect(s.requests).toHaveLength(2)
      expect(s.requests[1]?.messages).toEqual(s.requests[0]?.messages)
      const eventTypes = yield* recordedEventTypes(sessionID)
      expect(eventTypes).toContain("session.retry.scheduled.1")
      expect(eventTypes.filter((type) => type === "session.step.started.1")).toHaveLength(2)
      expect(yield* s.context).toMatchObject([
        { type: "user" },
        Expected.assistant({ finish: "stop" }, [Expected.text("Recovered")]),
      ])
      yield* replaySessionProjection(sessionID)
      expect((yield* s.context).filter((message) => message.type === "assistant")).toHaveLength(1)
      const assistant = requireAssistant(yield* s.context)
      expect(DateTime.toEpochMillis(assistant.time.streamed!) - DateTime.toEpochMillis(assistant.time.created)).toBe(
        400,
      )
    })
  }

  scenario("does not start another physical attempt after interruption during retry backoff", function* (s) {
    yield* s.admit("Interrupt retry backoff")
    yield* s.llm.push(Stream.fail(providerUnavailable()), TestLLM.text("Must not run", "unused-retry"))
    const scheduled = yield* subscribeRetries(s)
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* Queue.take(scheduled)
    yield* s.session.interrupt(sessionID)
    const exit = yield* Fiber.await(run)
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    yield* TestClock.adjust("1 minute")
    expect(s.requests).toHaveLength(1)
    const events = yield* recordedEventTypes(sessionID)
    expect(events.filter((type) => type === "session.retry.scheduled.1")).toHaveLength(1)
    expect(events).not.toContain("session.synthetic.1")
  })

  scenario("immediately rebuilds once after explicit continuation rejection", function* (s) {
    yield* s.llm.push(Stream.fail(continuationRejected("retry-full")))
    yield* s.llm.push(TestLLM.text("Recovered", "continuation-recovery"))

    yield* s.runPrompt("Recover continuation")

    expect(s.requests).toHaveLength(2)
    expect(yield* recordedEventTypes(sessionID)).not.toContain("session.retry.scheduled.1")
    expect(yield* s.context).toMatchObject([
      { type: "user" },
      Expected.assistant({ finish: "stop" }, [Expected.text("Recovered")]),
    ])
  })

  scenario("bounds repeated continuation rejection to one immediate recovery", function* (s) {
    const failure = continuationRejected("rotate-and-retry-full")
    yield* s.llm.push(Stream.fail(failure), Stream.fail(failure))

    expect(yield* s.runPrompt("Reject continuation twice").pipe(Effect.flip)).toBe(failure)

    expect(s.requests).toHaveLength(2)
    expect(yield* recordedEventTypes(sessionID)).not.toContain("session.retry.scheduled.1")
  })

  scenario("retries an incomplete stream before output", function* (s) {
    yield* s.admit("Retry incomplete stream")
    yield* s.llm.push(Stream.fail(incompleteStream()))
    yield* s.llm.push(TestLLM.text("Recovered", "incomplete-stream-success"))

    const scheduled = yield* subscribeRetries(s)
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* Queue.take(scheduled)
    yield* TestClock.adjust("2400 millis")
    yield* Fiber.join(run)

    expect(s.requests).toHaveLength(2)
    expect(yield* s.context).toMatchObject([
      { type: "user" },
      Expected.assistant({ finish: "stop" }, [Expected.text("Recovered")]),
    ])
  })

  for (const failed of [
    { name: "before output", stream: () => Stream.fail(providerUnavailable()) },
    {
      name: "after output",
      stream: () =>
        TestLLM.failAfter(
          providerUnavailable(),
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.textStart({ id: "traced-partial" }),
          LLMEvent.textDelta({ id: "traced-partial", text: "Partial" }),
        ),
    },
  ])
    scenario(`marks only the retried attempt span with its attempt number ${failed.name}`, function* (s) {
      yield* s.admit("Trace retried attempt")
      yield* s.llm.push(failed.stream())
      yield* s.llm.push(TestLLM.text("Recovered", "traced-retry-success"))

      const scheduled = yield* subscribeRetries(s)
      const run = yield* s.resume.pipe(Effect.forkChild)
      yield* Queue.take(scheduled)
      yield* TestClock.adjust("2400 millis")
      yield* Fiber.join(run)

      expect(s.requests).toHaveLength(2)
      expect(
        s.spans
          .filter((span) => span.name === "SessionStep.attempt")
          .map((span) => ({
            error: span.attributes.get("error.type"),
            attempt: span.attributes.get("opencode.retry.attempt"),
          })),
      ).toEqual([
        { error: "Transport", attempt: undefined },
        { error: undefined, attempt: 2 },
      ])
    })

  scenario("retries an unknown finish before output", function* (s) {
    yield* s.admit("Retry unknown finish")
    yield* s.llm.push([
      LLMEvent.stepStart({ index: 0 }),
      LLMEvent.stepFinish({ index: 0, reason: { normalized: "unknown" } }),
      LLMEvent.finish({ reason: { normalized: "unknown" } }),
    ])
    yield* s.llm.push(TestLLM.text("Recovered", "unknown-finish-success"))

    const scheduled = yield* subscribeRetries(s)
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* Queue.take(scheduled)
    yield* TestClock.adjust("2400 millis")
    yield* Fiber.join(run)

    expect(s.requests).toHaveLength(2)
    expect(yield* recordedEventTypes(sessionID)).toContain("session.retry.scheduled.1")
    expect(yield* s.context).toMatchObject([
      { type: "user" },
      Expected.assistant({ finish: "stop" }, [Expected.text("Recovered")]),
    ])
  })

  scenario("uses a larger provider retry-after delay", function* (s) {
    yield* s.admit("Retry rate limit")
    yield* s.llm.push(Stream.fail(rateLimited(5_000)))
    yield* s.llm.push(TestLLM.text("Recovered", "retry-after-success"))

    const scheduled = yield* subscribeRetries(s)
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* Queue.take(scheduled)
    yield* TestClock.adjust("4999 millis")
    expect(s.requests).toHaveLength(1)
    yield* TestClock.adjust("1 millis")
    yield* Fiber.join(run)
    expect(s.requests).toHaveLength(2)
  })

  scenario("caps an excessive provider retry-after delay at fifteen minutes", function* (s) {
    yield* s.admit("Retry capped rate limit")
    yield* s.llm.push(Stream.fail(rateLimited(3_600_000)))
    yield* s.llm.push(TestLLM.text("Recovered", "retry-cap-success"))

    const scheduled = yield* subscribeRetries(s)
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* Queue.take(scheduled)
    yield* TestClock.adjust("899999 millis")
    expect(s.requests).toHaveLength(1)
    yield* TestClock.adjust("1 millis")
    yield* Fiber.join(run)
    expect(s.requests).toHaveLength(2)
  })

  for (const type of ["text", "reasoning"] as const) {
    scenario(`continues ${type} after an output token limit`, function* (s) {
      const nudge =
        "Your last response hit the output token limit (stop reason: length). Do not apologize, recap, or repeat yourself. Break the remaining work into smaller pieces."
      const partial =
        type === "text"
          ? [
              LLMEvent.textStart({ id: "partial" }),
              LLMEvent.textDelta({ id: "partial", text: "Partial" }),
              LLMEvent.textEnd({ id: "partial" }),
            ]
          : [
              LLMEvent.reasoningStart({ id: "partial" }),
              LLMEvent.reasoningDelta({ id: "partial", text: "Partial" }),
              LLMEvent.reasoningEnd({ id: "partial" }),
            ]
      yield* s.llm.push(
        TestLLM.complete({ reason: { normalized: "length" } }, ...partial),
        TestLLM.text("Finished", "finished"),
      )

      yield* s.runPrompt("Complete the response")

      expect(s.requests).toHaveLength(2)
      expect(s.requests[1]?.messages.at(-2)).toMatchObject({
        role: "assistant",
        content: [expect.objectContaining({ text: "Partial" })],
      })
      expect(s.requests[1]?.messages.at(-1)).toMatchObject({
        role: "user",
        content: [{ type: "text", text: nudge }],
      })
      expect(yield* s.context).toMatchObject([
        { type: "user" },
        Expected.assistant({ finish: "length" }, [
          type === "text" ? Expected.text("Partial") : Expected.reasoning("Partial"),
        ]),
        { type: "synthetic", text: nudge },
        Expected.assistant({ finish: "stop" }, [Expected.text("Finished")]),
      ])
      expect(yield* recordedEventTypes(sessionID)).not.toContain("session.retry.scheduled.1")
    })
  }

  scenario("compacts when the provider cuts an oversized prompt to its window and replies with nothing", function* (s) {
    // Xiaomi MiMo answers an oversized prompt with HTTP 200, finish "length", no output, and a prompt count that fills
    // the window instead of rejecting it.
    s.currentModel = recoveryModel
    yield* s.llm.push(
      TestLLM.complete({
        reason: { normalized: "length" },
        usage: { inputTokens: 199_994, nonCachedInputTokens: 199_994, outputTokens: 0 },
      }),
      TestLLM.text("## Objective\n- summary", "summary"),
      TestLLM.text("Done", "done"),
    )

    yield* s.runPrompt("Large prompt")

    expect(s.requests).toHaveLength(3)
    expect(userTexts(s.requests[1]).at(-1)).toContain("Summarize only what the user and the assistant said and did")
    expect((yield* s.messages).filter((message) => message.type === "compaction")).toMatchObject([
      { status: "completed" },
    ])
    expect((yield* s.context).at(-1)).toMatchObject(Expected.assistant({ finish: "stop" }, [Expected.text("Done")]))
  })

  for (const tools of ["hosted", "unfinished"] as const) {
    scenario(`caps output token limit continuations and resets for new input (${tools})`, function* (s) {
      const toolEvents =
        tools === "hosted"
          ? [
              hostedCall("hosted-search", "Search"),
              LLMEvent.toolResult({
                id: "hosted-search",
                name: "web_search",
                providerExecuted: true,
                result: { type: "json", value: [] },
              }),
            ]
          : [
              LLMEvent.toolInputStart({ id: "call-incomplete", name: "echo" }),
              LLMEvent.toolInputDelta({ id: "call-incomplete", name: "echo", text: '{"text":"partial' }),
            ]
      const truncated = () =>
        TestLLM.complete(
          { reason: { normalized: "length" } },
          ...toolEvents,
          LLMEvent.textStart({ id: "partial" }),
          LLMEvent.textDelta({ id: "partial", text: "Partial" }),
          LLMEvent.textEnd({ id: "partial" }),
        )
      const syntheticCount = s.context.pipe(
        Effect.map((messages) => messages.filter((message) => message.type === "synthetic").length),
      )
      const expectedNudges = (count: number) => (tools === "hosted" ? count : 0)
      yield* s.llm.push(...Array.from({ length: 3 }, truncated))

      expect(yield* s.runPrompt("Keep going").pipe(Effect.flip)).toMatchObject({ error: { type: "output-limit" } })
      expect(s.requests).toHaveLength(3)
      expect(yield* syntheticCount).toBe(expectedNudges(2))
      expect(s.executions).toEqual([])

      yield* replaySessionProjection(sessionID)
      yield* s.llm.push(truncated())
      expect(yield* s.resume.pipe(Effect.flip)).toMatchObject({ error: { type: "output-limit" } })
      expect(s.requests).toHaveLength(4)
      expect(yield* syntheticCount).toBe(expectedNudges(2))

      yield* s.llm.push(truncated(), TestLLM.text("Finished", "finished"))
      yield* s.runPrompt("Try a new response")
      expect(s.requests).toHaveLength(6)
      expect(yield* syntheticCount).toBe(expectedNudges(3))
    })
  }

  // ACF: each started retry carries B's partial text and ends on its stored, non-prefill continuation.
  const continueIncomplete = {
    role: "user",
    content: [
      {
        type: "text",
        text: INCOMPLETE_STREAM_CONTINUATION,
      },
    ],
  }

  scenario("continues after an incomplete stream with retained partial text even when no tool ran", function* (s) {
    const failure = incompleteStream()
    s.currentModel = AnthropicMessages.route.model({ id: "claude-sonnet-4-5", provider: "fake" })
    yield* s.admit("Continue partial output")
    yield* s.llm.push(
      TestLLM.failAfter(
        failure,
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "partial-rate-limit" }),
        LLMEvent.textDelta({ id: "partial-rate-limit", text: "Partial" }),
      ),
    )
    yield* s.llm.push(TestLLM.text("Recovered", "continued-text"))

    const scheduled = yield* subscribeRetries(s)
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* Queue.take(scheduled)
    yield* TestClock.adjust("2400 millis")
    yield* Fiber.join(run)

    expect(s.requests).toHaveLength(2)
    expect(s.requests[1]?.messages).toMatchObject([
      { role: "user", content: [{ type: "text", text: "Continue partial output" }] },
      { role: "assistant", content: [{ type: "text", text: "Partial" }] },
      continueIncomplete,
    ])
    const encoded = yield* compileRequest(s.requests[1]!)
    const body = yield* Schema.decodeUnknownEffect(AnthropicMessages.AnthropicMessagesBody)(encoded.body)
    expect(body.messages.at(-1)?.role).toBe("user")
    const context = yield* s.context
    expect(context).toMatchObject([
      Expected.user("Continue partial output"),
      Expected.assistant({ finish: "error", error: { type: "provider.invalid-output" } }, [Expected.text("Partial")]),
      { type: "synthetic", text: continueIncomplete.content[0]!.text },
      Expected.assistant({ finish: "stop" }, [Expected.text("Recovered")]),
    ])
    const assistants = context.filter((message) => message.type === "assistant")
    expect(new Set(assistants.map((message) => message.id)).size).toBe(2)
    expect(context.filter((message) => message.type === "synthetic")).toMatchObject([
      { text: continueIncomplete.content[0]!.text },
    ])
    expect(yield* recordedEventTypes(sessionID)).toContain("session.retry.scheduled.1")
    yield* replaySessionProjection(sessionID)
    expect(yield* s.context).toMatchObject(context)
  })

  scenario("continues after an unknown finish with retained partial text when no tool ran", function* (s) {
    yield* s.admit("Continue unknown finish")
    yield* s.llm.push([
      LLMEvent.stepStart({ index: 0 }),
      LLMEvent.textStart({ id: "unknown-partial" }),
      LLMEvent.textDelta({ id: "unknown-partial", text: "Partial" }),
      LLMEvent.textEnd({ id: "unknown-partial" }),
      LLMEvent.stepFinish({ index: 0, reason: { normalized: "unknown" } }),
      LLMEvent.finish({ reason: { normalized: "unknown" } }),
    ])
    yield* s.llm.push(TestLLM.text("Recovered", "unknown-continuation"))

    const scheduled = yield* subscribeRetries(s)
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* Queue.take(scheduled)
    yield* TestClock.adjust("2400 millis")
    yield* Fiber.join(run)

    expect(s.requests).toHaveLength(2)
    expect(s.requests[1]?.messages).toMatchObject([
      { role: "user", content: [{ type: "text", text: "Continue unknown finish" }] },
      { role: "assistant", content: [{ type: "text", text: "Partial" }] },
      continueIncomplete,
    ])
    expect(yield* s.context).toMatchObject([
      { type: "user" },
      Expected.assistant({ finish: "error" }, [Expected.text("Partial")]),
      { type: "synthetic", text: continueIncomplete.content[0]!.text },
      Expected.assistant({ finish: "stop" }, [Expected.text("Recovered")]),
    ])
  })

  scenario("continues after a mid-stream rate limit, honoring retry-after and keeping partial text", function* (s) {
    yield* s.admit("Continue after rate limit")
    yield* s.llm.push(
      TestLLM.failAfter(
        rateLimited(5_000),
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "rate-limited-partial" }),
        LLMEvent.textDelta({ id: "rate-limited-partial", text: "Partial" }),
      ),
    )
    yield* s.llm.push(TestLLM.text("Recovered", "rate-limit-continuation"))

    const scheduled = yield* subscribeRetries(s)
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* Queue.take(scheduled)
    yield* TestClock.adjust("4999 millis")
    expect(s.requests).toHaveLength(1)
    yield* TestClock.adjust("1 millis")
    yield* Fiber.join(run)

    expect(s.requests).toHaveLength(2)
    expect(s.requests[1]?.messages).toMatchObject([
      { role: "user", content: [{ type: "text", text: "Continue after rate limit" }] },
      { role: "assistant", content: [{ type: "text", text: "Partial" }] },
      continueIncomplete,
    ])
    expect(yield* recordedEventTypes(sessionID)).toContain("session.retry.scheduled.1")
    expect(yield* s.context).toMatchObject([
      Expected.user("Continue after rate limit"),
      Expected.assistant({ finish: "error", error: { type: "provider.rate-limit" } }, [Expected.text("Partial")]),
      { type: "synthetic", text: continueIncomplete.content[0]!.text },
      Expected.assistant({ finish: "stop" }, [Expected.text("Recovered")]),
    ])
  })

  scenario("retries after an unrecognized mid-stream provider failure when no tool ran", function* (s) {
    const failure = new AIError({ reason: new UnknownProviderError({ message: "Provider returned error" }) })
    yield* s.admit("Continue after unknown failure")
    yield* s.llm.push(
      TestLLM.failAfter(
        failure,
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "unknown-failure-partial" }),
        LLMEvent.textDelta({ id: "unknown-failure-partial", text: "Partial" }),
      ),
    )
    yield* s.llm.push(TestLLM.text("Recovered", "unknown-failure-continuation"))

    const scheduled = yield* subscribeRetries(s)
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* Queue.take(scheduled)
    yield* TestClock.adjust("2400 millis")
    yield* Fiber.join(run)

    expect(s.requests).toHaveLength(2)
    expect(s.requests[1]?.messages).toMatchObject([
      { role: "user", content: [{ type: "text", text: "Continue after unknown failure" }] },
      { role: "assistant", content: [{ type: "text", text: "Partial" }] },
      continueIncomplete,
    ])
    expect(yield* s.context).toMatchObject([
      Expected.user("Continue after unknown failure"),
      Expected.assistant({ finish: "error", error: { type: "provider.unknown" } }, [Expected.text("Partial")]),
      { type: "synthetic", text: continueIncomplete.content[0]!.text },
      Expected.assistant({ finish: "stop" }, [Expected.text("Recovered")]),
    ])
  })

  scenario("drops interrupted reasoning and retries with the stored continuation prompt", function* (s) {
    yield* s.admit("Continue interrupted reasoning")
    yield* s.llm.push(
      TestLLM.failAfter(
        incompleteStream(),
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.reasoningStart({ id: "partial-reasoning" }),
        LLMEvent.reasoningDelta({ id: "partial-reasoning", text: "Partial thought" }),
      ),
    )
    yield* s.llm.push(TestLLM.text("Recovered", "reasoning-recovery"))

    const scheduled = yield* subscribeRetries(s)
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* Queue.take(scheduled)
    yield* TestClock.adjust("2400 millis")
    yield* Fiber.join(run)

    expect(s.requests[1]?.messages).toMatchObject([
      { role: "user", content: [{ type: "text", text: "Continue interrupted reasoning" }] },
      continueIncomplete,
    ])
    expect(yield* s.context).toMatchObject([
      { type: "user" },
      Expected.assistant({ finish: "error" }, [Expected.reasoning("Partial thought")]),
      { type: "synthetic", text: continueIncomplete.content[0]!.text },
      Expected.assistant({ finish: "stop" }, [Expected.text("Recovered")]),
    ])
  })

  for (const failure of [streamDisconnected, websocketDisconnected]) {
    scenario(`retries cleanly after ${failure.name} during reasoning`, function* (s) {
      yield* s.admit("Recover disconnected reasoning")
      yield* s.llm.push(
        TestLLM.failAfter(
          failure(),
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.reasoningStart({
            id: "disconnected-reasoning",
            providerMetadata: {
              openai: { itemId: "rs_disconnected", reasoningEncryptedContent: "encrypted-state" },
            },
          }),
        ),
      )
      yield* s.llm.push(TestLLM.text("Recovered", "reasoning-transport-recovery"))

      const scheduled = yield* subscribeRetries(s)
      const run = yield* s.resume.pipe(Effect.forkChild)
      yield* Queue.take(scheduled)
      yield* TestClock.adjust("2400 millis")
      yield* Fiber.join(run)

      expect(s.requests).toHaveLength(2)
      expect(yield* recordedEventTypes(sessionID)).toContain("session.retry.scheduled.1")
      expect(s.requests[1]?.messages).toMatchObject([
        { role: "user", content: [{ type: "text", text: "Recover disconnected reasoning" }] },
        continueIncomplete,
      ])
      expect(yield* s.context).toMatchObject([
        { type: "user" },
        Expected.assistant({ finish: "error" }, [
          {
            type: "reasoning",
            text: "",
            native: { itemId: "rs_disconnected", reasoningEncryptedContent: "encrypted-state" },
          },
        ]),
        { type: "synthetic", text: continueIncomplete.content[0]!.text },
        Expected.assistant({ finish: "stop" }, [Expected.text("Recovered")]),
      ])
    })
  }

  // ACF: a typed stream error cannot turn a held local call into work.
  scenario("continues an incomplete stream after settling a held local call not run", function* (s) {
    yield* s.admit("Continue after tool")
    yield* s.llm.push(
      TestLLM.failAfter(
        incompleteStream(),
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolCall({ id: "call-before-close", name: "echo", input: { text: "settled" } }),
      ),
    )
    yield* s.llm.push(TestLLM.text("Recovered", "tool-recovery"))

    const scheduled = yield* subscribeRetries(s)
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* Queue.take(scheduled)
    yield* TestClock.adjust("2400 millis")
    yield* Fiber.join(run)

    expect(s.executions).toEqual([])
    expect(s.requests).toHaveLength(2)
    expect(s.requests[1]?.messages.slice(-3)).toMatchObject([
      {
        role: "assistant",
        content: [{ type: "tool-call", id: "call-before-close", name: "echo", input: { text: "settled" } }],
      },
      { role: "tool", content: [{ type: "tool-result", id: "call-before-close" }] },
      continueIncomplete,
    ])
    const rows = yield* s.context
    expect(rows).toMatchObject([
      Expected.user("Continue after tool"),
      Expected.assistant({ finish: "error" }, [
        Expected.failedTool(
          { id: "call-before-close" },
          {
            error: { type: "tool.not-run" },
            metadata: { received_input: { text: "settled" } },
          },
        ),
      ]),
      { type: "synthetic", text: continueIncomplete.content[0]!.text },
      Expected.assistant({ finish: "stop" }, [Expected.text("Recovered")]),
    ])
    expect(rows[1]?.id).not.toBe(rows[3]?.id)
  })
  scenario("continues an incomplete stream without running a held defecting tool", function* (s) {
    yield* s.admit("Continue after tool defect")
    yield* s.llm.push(
      TestLLM.failAfter(
        incompleteStream(),
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolCall({ id: "call-defect-before-close", name: "defect", input: {} }),
      ),
    )
    yield* s.llm.push(TestLLM.text("Recovered", "tool-defect-recovery"))

    const scheduled = yield* subscribeRetries(s)
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* Queue.take(scheduled)
    yield* TestClock.adjust("2400 millis")
    yield* Fiber.join(run)

    expect(s.requests).toHaveLength(2)
    expect(yield* s.context).toMatchObject([
      { type: "user" },
      Expected.assistant({}, [
        Expected.failedTool(
          { id: "call-defect-before-close" },
          {
            error: {
              type: "tool.not-run",
              message: "Tool not run: the response that requested it was not accepted (reason: error).",
            },
          },
        ),
      ]),
      { type: "synthetic", text: continueIncomplete.content[0]!.text },
      Expected.assistant({ finish: "stop" }, [Expected.text("Recovered")]),
    ])
  })
  scenario(
    "shares retry accounting and assistant identity across transparent retries and retries after output",
    function* (s) {
      const scheduled = yield* subscribeRetries(s)
      yield* s.admit("Mix retry paths")
      const failure = incompleteStream()
      const partial = TestLLM.failAfter(
        failure,
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "mixed-partial" }),
        LLMEvent.textDelta({ id: "mixed-partial", text: "Partial" }),
      )
      // Alternate transparent failures and failures after output until the retry allowance is spent.
      const outcomes = RETRY_GAPS.map((_, index) => (index % 2 === 0 ? Stream.fail(failure) : partial))
      yield* s.llm.push(...outcomes, partial)
      const run = yield* s.resume.pipe(Effect.forkChild)
      const identities: SessionMessage.ID[] = []
      for (const delay of RETRY_GAPS_MAX) {
        identities.push(yield* Queue.take(scheduled))
        yield* TestClock.adjust(delay)
      }
      expect(yield* Fiber.join(run).pipe(Effect.flip)).toBe(failure)
      expect(s.requests).toHaveLength(RETRY_GAPS.length + 1)
      // A transparent retry keeps the assistant identity; a retry after output starts a new one.
      for (const [index, identity] of identities.entries()) {
        if (index === 0) continue
        if (index % 2 === 1) expect(identity).toBe(identities[index - 1])
        else expect(identity).not.toBe(identities[index - 1])
      }
      const partials = outcomes.filter((outcome) => outcome === partial).length
      const messages = yield* s.context
      expect(messages.filter((message) => message.type === "assistant")).toHaveLength(partials + 1)
      expect(messages.filter((message) => message.type === "synthetic")).toHaveLength(partials)
      const events = yield* recordedEventTypes(sessionID)
      expect(events.filter((type) => type === "session.retry.scheduled.1")).toHaveLength(RETRY_GAPS.length)
      expect(events.filter((type) => type === "session.step.failed.1")).toHaveLength(partials + 1)
    },
  )

  scenario("stops incomplete stream retries once the retry allowance is spent", function* (s) {
    yield* s.admit("Exhaust partial continuations")
    const failure = incompleteStream()
    yield* s.llm.always(
      TestLLM.failAfter(
        failure,
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "partial-exhaustion" }),
        LLMEvent.textDelta({ id: "partial-exhaustion", text: "Partial" }),
      ),
    )

    const scheduled = yield* subscribeRetries(s)
    const run = yield* s.resume.pipe(Effect.forkChild)
    for (const delay of RETRY_GAPS_MAX) {
      yield* Queue.take(scheduled)
      yield* TestClock.adjust(delay)
    }
    expect(yield* Fiber.join(run).pipe(Effect.flip)).toBe(failure)
    expect(s.requests).toHaveLength(RETRY_GAPS.length + 1)
    const context = yield* s.context
    expect(context.filter((message) => message.type === "assistant")).toHaveLength(RETRY_GAPS.length + 1)
    expect(context.filter((message) => message.type === "synthetic")).toHaveLength(RETRY_GAPS.length)

    yield* s.llm.always(TestLLM.text("Continued after exhaustion", "after-exhaustion"))
    yield* s.runPrompt("Continue please")
    const replay = s.requests.at(-1)?.messages ?? []
    expect(replay[0]).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "Exhaust partial continuations" }],
    })
    expect(replay.at(-2)).toMatchObject({ role: "assistant", content: [{ type: "text", text: "Partial" }] })
    expect(replay.at(-1)).toMatchObject({ role: "user", content: [{ type: "text", text: "Continue please" }] })
  })

  scenario("stops once the retry allowance is spent", function* (s) {
    // ACF: CP-ocp-117. Persistent retry is on by default; this scenario checks the standard allowance.
    yield* (yield* SessionRetrySettings.Service).transform((editor) => editor.configure({ persistent: false }))
    yield* s.admit("Exhaust retries")
    const failure = providerUnavailable()
    yield* s.llm.always(Stream.fail(failure))

    const scheduled = yield* subscribeRetries(s)
    const run = yield* s.resume.pipe(Effect.forkChild)
    for (const delay of RETRY_GAPS_MAX) {
      yield* Queue.take(scheduled)
      yield* TestClock.adjust(delay)
    }
    expect(yield* Fiber.join(run).pipe(Effect.flip)).toBe(failure)
    expect(s.requests).toHaveLength(RETRY_GAPS.length + 1)

    const retries = yield* s.db
      .select({ data: EventTable.data })
      .from(EventTable)
      .where(eq(EventTable.type, "session.retry.scheduled.1"))
      .orderBy(asc(EventTable.seq))
      .all()
      .pipe(Effect.orDie)
    // Each scheduled time falls within the jittered cumulative window for that retry.
    expect(retries).toHaveLength(RETRY_GAPS.length)
    let elapsed = 0
    for (const [index, gap] of RETRY_GAPS.entries()) {
      elapsed += gap
      expect(retries[index]?.data.at).toBeGreaterThanOrEqual(elapsed * 0.8)
      expect(retries[index]?.data.at).toBeLessThanOrEqual(elapsed * 1.2)
    }
    expect((yield* recordedEventTypes(sessionID)).filter((type) => type === "session.step.started.1")).toHaveLength(
      RETRY_GAPS.length + 1,
    )
    const assistant = requireAssistant(yield* s.context)
    expect(yield* recordedStepSettlementEvents(sessionID, assistant.id)).toMatchObject([
      ...RETRY_GAPS.map(() => ({ type: "session.step.started.1" })),
      { type: "session.step.started.1" },
      { type: "session.step.failed.1" },
    ])
  })

  scenario("retries a model call without consuming the logical agent step", function* (s) {
    const agents = yield* Agent.Service
    yield* agents.transform((editor) =>
      editor.update(Agent.ID.make("build"), (agent) => {
        agent.steps = 2
      }),
    )
    yield* s.admit("Retry without consuming a step")
    const failure = providerUnavailable()
    yield* s.llm.push(Stream.fail(failure))
    yield* s.llm.push(TestLLM.toolCall("call-after-retry", "echo", { text: "recovered" }), TestLLM.stop())

    const scheduled = yield* subscribeRetries(s)
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* Queue.take(scheduled)
    yield* TestClock.adjust("2400 millis")
    yield* Fiber.join(run)

    expect(s.requests).toHaveLength(3)
    expect(s.requests[0]?.toolChoice).toBeUndefined()
    expect(s.requests[0]?.tools.map((tool) => tool.name)).toContain("echo")
    expect(s.requests[1]?.toolChoice).toBeUndefined()
    expect(s.requests[1]?.tools.map((tool) => tool.name)).toContain("echo")
    expect(
      s.requests[1]?.messages.some((message) =>
        message.content.some((part) => part.type === "text" && part.text.includes("MAXIMUM STEPS REACHED")),
      ),
    ).toBe(false)
    expect(s.requests[2]?.toolChoice).toMatchObject({ type: "none" })
    // The final step keeps tool definitions to preserve provider prompt caching.
    expect(s.requests[2]?.tools.map((tool) => tool.name)).toContain("echo")
    expect(s.requests[2]?.messages.at(-1)).toMatchObject({
      role: "user",
      content: [{ type: "text", text: expect.stringContaining("MAXIMUM STEPS REACHED") }],
    })
    expect(s.executions).toEqual(["recovered"])
    const eventTypes = yield* recordedEventTypes(sessionID)
    expect(eventTypes.filter((type) => type === "session.step.started.1")).toHaveLength(3)
    expect(eventTypes.filter((type) => type === "session.retry.scheduled.1")).toHaveLength(1)
    expect((yield* s.context).filter((message) => message.type === "assistant")).toHaveLength(2)
  })

  scenario("does not retry non-eligible provider failures", function* (s) {
    const failure = invalidRequest()
    yield* s.llm.push(Stream.fail(failure))

    expect(yield* s.runPrompt("Do not retry").pipe(Effect.flip)).toBe(failure)
    expect(s.requests).toHaveLength(1)
    expect(yield* recordedEventTypes(sessionID)).not.toContain("session.retry.scheduled.1")
  })

  scenario("records OpenCode Console's Go usage limit 429 as a typed step failure without retrying", function* (s) {
    // The exact refusal Console sends a Go subscriber at a limit.
    const body = JSON.stringify({
      type: "error",
      error: { type: "GoUsageLimitError", message: "Go usage limit exceeded" },
      metadata: { workspace: "wrk_go_limit", limitName: "5 hour" },
    })
    const failure = RequestExecutor.httpFailure({
      message: "Go usage limit exceeded",
      url: "https://opencode.ai/inference/go/openai/v1/chat/completions",
      status: 429,
      responseHeaders: { "retry-after": "3600" },
      responseBody: body,
    })
    yield* s.llm.push(Stream.fail(failure))

    expect(yield* s.runPrompt("Hit the Go limit").pipe(Effect.flip)).toBe(failure)
    expect(s.requests).toHaveLength(1)
    expect(yield* recordedEventTypes(sessionID)).not.toContain("session.retry.scheduled.1")
    const assistant = requireAssistant(yield* s.context)
    expect(yield* recordedStepSettlementEvents(sessionID, assistant.id)).toMatchObject([
      { type: "session.step.started.1" },
      {
        type: "session.step.failed.1",
        data: {
          error: {
            type: "provider.go-limit",
            message:
              "OpenCode Go 5 hour usage limit reached. Switch to a free model, or turn on Extra Usage on the Go page in OpenCode Console to keep going.",
            status: 429,
            response: { body },
            retryAfterMs: 3_600_000,
          },
        },
      },
    ])
  })

  scenario("settles partial streamed tool input not run before the provider failure", function* (s) {
    const failure = new AIError({
      reason: new InvalidProviderOutputError({ message: "Invalid JSON input for tool call echo" }),
    })
    yield* s.llm.push(
      TestLLM.failAfter(
        failure,
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolInputStart({ id: "call-malformed", name: "echo" }),
        LLMEvent.toolInputDelta({ id: "call-malformed", name: "echo", text: '{"text":"partial' }),
      ),
    )

    expect(yield* s.runPrompt("Call a malformed tool").pipe(Effect.flip)).toBe(failure)
    const assistant = requireAssistant(yield* s.context)

    yield* s.llm.push(TestLLM.stop())
    yield* s.runPrompt("Continue")

    expect(yield* recordedStepSettlementEvents(sessionID, assistant.id)).toMatchObject([
      { type: "session.step.started.1" },
      {
        type: "session.tool.failed.2",
        data: {
          id: "call-malformed",
          error: {
            type: "tool.not-run",
            message: "Tool not run: the response that requested it was not accepted (reason: error).",
          },
          metadata: { not_run: { reason: "error" }, received_text: '{"text":"partial' },
        },
      },
      {
        type: "session.step.failed.1",
        data: { error: { type: "provider.invalid-output", message: "Invalid JSON input for tool call echo" } },
      },
    ])
  })
  scenario("settles unfinished tool input after an output limit", function* (s) {
    yield* s.llm.push(
      TestLLM.complete(
        { reason: { normalized: "length" } },
        LLMEvent.toolInputStart({ id: "call-empty", name: "echo" }),
        LLMEvent.toolInputStart({ id: "call-incomplete", name: "echo" }),
        LLMEvent.toolInputDelta({ id: "call-incomplete", name: "echo", text: '{"text":"partial' }),
      ),
      TestLLM.stop(),
    )

    yield* s.runPrompt("Recover unfinished tool input")

    expect(s.requests).toHaveLength(2)
    expect(s.executions).toEqual([])
    expect((yield* s.context).some((message) => message.type === "synthetic")).toBe(false)
    expect(requireAssistant(yield* s.context).content).toMatchObject([
      {
        type: "tool",
        id: "call-empty",
        executed: false,
        state: {
          status: "error",
          input: {},
          error: {
            type: "tool.input-incomplete",
            message:
              "The tool call was not executed because the output token limit (stop reason: length) was reached before you could complete the arguments. Break large payloads into smaller tool calls and reissue the call with complete arguments.",
          },
        },
      },
      {
        type: "tool",
        id: "call-incomplete",
        executed: false,
        state: {
          status: "error",
          input: {},
          error: {
            type: "tool.input-incomplete",
            message: expect.stringContaining('Input excerpt (first 16 of 16 characters):\n{"text":"partial'),
          },
        },
      },
    ])
  })

  for (const finish of ["tool-calls", "length"] as const) {
    scenario(`continues malformed local tool input with a bounded excerpt (${finish})`, function* (s) {
      const marker = "raw-malformed-marker"
      const raw = `{"text":"${marker}${"x".repeat(3000)}omitted-marker`
      const guidance =
        finish === "length"
          ? "The tool call was not executed because the output token limit (stop reason: length) was reached before you could complete the arguments. Break large payloads into smaller tool calls and reissue the call with complete arguments."
          : "The tool input could not be parsed as JSON, so the call was not executed. Reissue the call with valid JSON arguments."
      const message = [
        guidance,
        "",
        `Input excerpt (first 2048 of ${raw.length} characters):`,
        raw.slice(0, 2048),
        "[truncated]",
      ].join("\n")
      yield* s.llm.push(
        TestLLM.complete(
          { reason: { normalized: finish } },
          LLMEvent.toolInputStart({ id: "call-malformed", name: "echo" }),
          LLMEvent.toolInputDelta({ id: "call-malformed", name: "echo", text: raw }),
          LLMEvent.toolInputEnd({ id: "call-malformed", name: "echo" }),
          LLMEvent.toolInputError({
            id: "call-malformed",
            name: "echo",
            raw,
          }),
        ),
        TestLLM.stop(),
      )

      yield* s.runPrompt("Recover malformed tool input")

      expect(s.requests).toHaveLength(2)
      expect(s.executions).toEqual([])
      expect(JSON.stringify(s.requests[1])).toContain(marker)
      expect(JSON.stringify(s.requests[1])).not.toContain("omitted-marker")
      expect((yield* s.context).some((message) => message.type === "synthetic")).toBe(false)
      expect(s.requests[1]?.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: "assistant",
            content: expect.arrayContaining([
              expect.objectContaining({ type: "tool-call", id: "call-malformed", name: "echo", input: {} }),
            ]),
          }),
          expect.objectContaining({
            role: "tool",
            content: expect.arrayContaining([
              expect.objectContaining({
                type: "tool-result",
                id: "call-malformed",
                result: expect.objectContaining({
                  type: "error",
                  value: expect.objectContaining({
                    error: expect.objectContaining({
                      message,
                    }),
                  }),
                }),
              }),
            ]),
          }),
        ]),
      )
      const context = yield* s.context
      const failed = context.find(
        (message): message is SessionMessage.Assistant =>
          message.type === "assistant" && message.content.some((item) => item.type === "tool"),
      )
      expect(failed).toMatchObject({
        content: [
          Expected.failedTool(
            { id: "call-malformed", executed: false },
            {
              input: {},
              error: {
                type: finish === "length" ? "tool.input-incomplete" : "tool.input-json",
                message,
              },
            },
          ),
        ],
      })
      if (!failed) throw new Error("Malformed tool assistant missing")
      expect(failed.error).toBeUndefined()
      expect(yield* recordedStepSettlementTypes(sessionID, failed.id)).toEqual([
        "session.step.started.1",
        "session.tool.failed.2",
        "session.step.ended.1",
      ])

      const durable = yield* s.db
        .select({ type: EventTable.type, data: EventTable.data })
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, sessionID))
        .all()
        .pipe(Effect.orDie)
      expect(durable.find((event) => event.type === "session.tool.input.ended.1")?.data).toMatchObject({
        id: "call-malformed",
        text: raw,
      })
    })
  }

  scenario("settles a valid sibling before recovering malformed tool input", function* (s) {
    yield* s.admit("Run parallel tools")
    const tools = yield* s.blockTools()
    yield* s.llm.push(
      TestLLM.toolCalls(
        LLMEvent.toolCall({ id: "call-valid", name: "echo", input: { text: "valid" } }),
        LLMEvent.toolInputError({
          id: "call-malformed",
          name: "echo",
          raw: '{"text":"partial',
        }),
      ),
      TestLLM.stop(),
    )

    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* tools.started
    expect(s.requests).toHaveLength(1)
    yield* tools.release
    yield* Fiber.join(run)

    expect(s.requests).toHaveLength(2)
    expect(s.executions).toEqual(["valid"])
    const request = s.requests[1]
    if (!request) throw new Error("Malformed recovery request missing")
    expect(request.messages.flatMap((message) => (message.role === "tool" ? message.content : []))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "call-valid", type: "tool-result" }),
        expect.objectContaining({ id: "call-malformed", type: "tool-result" }),
      ]),
    )
  })

  scenario("does not recover malformed input after sibling execution is interrupted", function* (s) {
    yield* s.admit("Interrupt malformed recovery")
    const tools = yield* s.blockTools()
    yield* s.llm.push(
      TestLLM.toolCalls(
        LLMEvent.toolCall({ id: "call-valid", name: "echo", input: { text: "blocked" } }),
        LLMEvent.toolInputError({
          id: "call-malformed",
          name: "echo",
          raw: '{"text":"partial',
        }),
      ),
    )

    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* tools.started
    while (
      !(yield* s.context).some(
        (message) =>
          message.type === "assistant" &&
          message.content.some((item) => item.type === "tool" && item.id === "call-malformed"),
      )
    )
      yield* Effect.yieldNow
    yield* s.session.interrupt(sessionID)

    expect(yield* Fiber.await(run)).toMatchObject({ _tag: "Failure" })
    expect(s.requests).toHaveLength(1)
    expect(yield* s.context).toMatchObject([
      Expected.user("Interrupt malformed recovery"),
      Expected.assistant({ error: { type: "aborted", message: "Step interrupted" } }, [
        Expected.failedTool({ id: "call-valid" }, { error: { type: "aborted" } }),
        Expected.failedTool({ id: "call-malformed" }, {}),
      ]),
    ])
  })

  scenario("records malformed provider-executed input as executed", function* (s) {
    const failure = new AIError({
      reason: new InvalidProviderOutputError({ message: "Invalid hosted tool input" }),
    })
    yield* s.llm.push(
      TestLLM.failAfter(
        failure,
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolInputStart({ id: "call-hosted", name: "web_search", providerExecuted: true }),
        LLMEvent.toolInputDelta({ id: "call-hosted", name: "web_search", text: '{"query":"partial' }),
      ),
    )

    expect(yield* s.runPrompt("Fail malformed hosted input").pipe(Effect.flip)).toBe(failure)
    expect(requireAssistant(yield* s.context)).toMatchObject({
      error: { type: "provider.invalid-output", message: "Invalid hosted tool input" },
      content: [
        Expected.failedTool({ id: "call-hosted", executed: true }, { error: { type: "provider.invalid-output" } }),
      ],
    })
  })

  scenario("records a provider failure after malformed input", function* (s) {
    const failure = new AIError({
      reason: new InvalidProviderOutputError({ message: "Provider failed after malformed input" }),
    })
    yield* s.llm.push(
      TestLLM.failAfter(
        failure,
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolInputError({
          id: "call-malformed",
          name: "echo",
          raw: '{"text":"partial',
        }),
      ),
    )

    expect(yield* s.runPrompt("Fail after malformed input").pipe(Effect.flip)).toBe(failure)
    // The response was rejected, so its malformed call is recorded not run, with its raw text.
    expect(requireAssistant(yield* s.context)).toMatchObject({
      error: { type: "provider.invalid-output", message: "Provider failed after malformed input" },
      content: [
        Expected.failedTool(
          { id: "call-malformed", executed: false },
          { error: { type: "tool.not-run" }, metadata: { received_text: '{"text":"partial' } },
        ),
      ],
    })
    expect(s.requests).toHaveLength(1)
  })
  scenario("continues after repeated malformed tool input", function* (s) {
    const malformed = (id: string) =>
      TestLLM.toolCalls(
        LLMEvent.toolInputError({
          id,
          name: "echo",
          raw: '{"text":"partial',
        }),
      )
    yield* s.llm.push(
      malformed("call-first"),
      TestLLM.toolCall("call-valid-between", "echo", { text: "valid" }),
      malformed("call-second"),
      TestLLM.stop(),
    )

    yield* s.runPrompt("Keep producing malformed tools")

    expect(s.requests).toHaveLength(4)
    expect(s.executions).toEqual(["valid"])
    expect((yield* recordedEventTypes(sessionID)).filter((type) => type === "session.step.failed.1")).toHaveLength(0)
  })

  scenario("does not continue malformed tool input past the agent step limit", function* (s) {
    const agents = yield* Agent.Service
    yield* agents.transform((editor) =>
      editor.update(Agent.ID.make("build"), (agent) => {
        agent.steps = 2
      }),
    )
    const malformed = (id: string) =>
      TestLLM.toolCalls(
        LLMEvent.toolInputError({
          id,
          name: "echo",
          raw: '{"text":"partial',
        }),
      )
    yield* s.llm.push(malformed("call-first"), malformed("call-at-limit"))

    yield* s.runPrompt("Stop malformed tools at the step limit")

    expect(s.requests).toHaveLength(2)
    expect(s.requests[0]?.toolChoice).toBeUndefined()
    expect(s.requests[1]?.toolChoice).toMatchObject({ type: "none" })
    expect((yield* recordedEventTypes(sessionID)).filter((type) => type === "session.tool.failed.2")).toHaveLength(2)
  })

  scenario("does not continue automatically after a provider error follows a local tool call", function* (s) {
    yield* s.admit("Do not continue failed provider")
    yield* s.llm.push(
      TestLLM.failAfter(
        providerRejected({ message: "Provider unavailable" }),
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolCall({ id: "call-before-provider-error", name: "echo", input: { text: "settled" } }),
      ),
    )

    expect((yield* s.resume.pipe(Effect.flip)).message).toBe("Provider unavailable")

    expect(s.requests).toHaveLength(1)
    expect(s.executions).toEqual([])
    const context = yield* s.context
    const assistant = requireAssistant(context)
    expect(yield* recordedStepSettlementTypes(sessionID, assistant.id)).toEqual([
      "session.step.started.1",
      "session.tool.failed.2",
      "session.step.failed.1",
    ])
  })
  scenario("durably fails a hosted tool when its provider errors before returning a result", function* (s) {
    yield* s.llm.push(
      TestLLM.failAfter(
        providerRejected({ message: "Provider unavailable" }),
        LLMEvent.stepStart({ index: 0 }),
        hostedCall("call-hosted-provider-error", "effect"),
      ),
    )

    expect((yield* s.runPrompt("Fail hosted tool durably").pipe(Effect.flip)).message).toBe("Provider unavailable")

    expect(s.requests).toHaveLength(1)
    const context = yield* s.context
    expect(context).toMatchObject([
      Expected.user("Fail hosted tool durably"),
      Expected.assistant({}, [Expected.failedTool({ id: "call-hosted-provider-error" }, {})]),
    ])
    const assistant = requireAssistant(context)
    expect(yield* recordedStepSettlementTypes(sessionID, assistant.id)).toEqual([
      "session.step.started.1",
      "session.tool.called.1",
      "session.tool.failed.2",
      "session.step.failed.1",
    ])
  })

  scenario("runs no held defecting tool before provider failure settlement", function* (s) {
    yield* s.llm.push(
      TestLLM.failAfter(
        providerRejected({ message: "Provider unavailable" }),
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolCall({ id: "call-defect-provider-error", name: "defect", input: {} }),
      ),
    )

    expect((yield* s.runPrompt("Defect while provider fails").pipe(Effect.flip)).message).toBe("Provider unavailable")

    const context = yield* s.context
    const assistant = requireAssistant(context)
    const events = yield* recordedStepSettlementEvents(sessionID, assistant.id)
    expect(events.map((event) => event.type)).toEqual([
      "session.step.started.1",
      "session.tool.failed.2",
      "session.step.failed.1",
    ])
    expect(events[1]?.data.error).toMatchObject({
      type: "tool.not-run",
      message: "Tool not run: the response that requested it was not accepted (reason: error).",
    })
  })
  scenario("preserves the provider failure without running a held tool", function* (s) {
    let injected = false
    yield* s.bus.project(SessionEvent.Tool.Success, (event) => {
      if (event.data.id !== "call-store-provider-error") return Effect.void
      return Effect.sync(() => {
        injected = true
      }).pipe(Effect.andThen(Effect.die("tool output persistence failed")))
    })
    yield* s.admit("Storage fails while provider fails")
    yield* s.llm.push(
      TestLLM.failAfter(
        providerRejected({ message: "Provider unavailable" }),
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolCall({ id: "call-store-provider-error", name: "storefail", input: {} }),
      ),
    )

    expect(yield* s.resume.pipe(Effect.exit)).toMatchObject({
      _tag: "Failure",
    })

    expect(injected).toBe(false)
    expect(requireAssistant(yield* s.context)).toMatchObject({
      error: { type: "provider.invalid-request", message: "Provider unavailable" },
    })
  })
  scenario("durably fails a hosted tool left unresolved at normal provider EOF", function* (s) {
    yield* s.llm.push([LLMEvent.stepStart({ index: 0 }), hostedCall("call-hosted-eof", "effect")])

    expect((yield* s.runPrompt("Fail hosted tool at EOF").pipe(Effect.flip)).message).toBe(
      "Provider did not return a tool result",
    )
    const assistant = requireAssistant(yield* s.context)
    const events = yield* recordedStepSettlementEvents(sessionID, assistant.id)
    expect(events.map((event) => event.type)).toEqual([
      "session.step.started.1",
      "session.tool.called.1",
      "session.tool.failed.2",
      "session.step.failed.1",
    ])
    expect(
      events.filter((event) => event.type.startsWith("session.step.") && event.type !== "session.step.started.1"),
    ).toHaveLength(1)
    yield* replaySessionProjection(sessionID)

    expect(yield* s.context).toMatchObject([
      Expected.user("Fail hosted tool at EOF"),
      Expected.assistant({ finish: "error", error: { type: "tool.result-missing" } }, [
        Expected.failedTool({ id: "call-hosted-eof" }, {}),
      ]),
    ])
  })

  scenario("fails an unresolved hosted tool before one clean step end", function* (s) {
    yield* s.llm.push(TestLLM.stop(hostedCall("call-hosted-clean-end", "effect")))

    yield* s.runPrompt("Settle hosted tool before ending")

    const assistant = requireAssistant(yield* s.context)
    const events = yield* recordedStepSettlementEvents(sessionID, assistant.id)
    expect(events.map((event) => event.type)).toEqual([
      "session.step.started.1",
      "session.tool.called.1",
      "session.tool.failed.2",
      "session.step.ended.1",
    ])
    expect(
      events.filter((event) => event.type.startsWith("session.step.") && event.type !== "session.step.started.1"),
    ).toHaveLength(1)
  })

  scenario("settles unresolved local and hosted tools before one raw provider failure", function* (s) {
    yield* s.admit("Fail unresolved tools")
    const failure = invalidRequest()
    yield* s.llm.push(
      Stream.concat(
        Stream.fromIterable([
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-local-raw-failure", name: "defect", input: {} }),
          hostedCall("call-hosted-raw-failure-pair", "effect"),
        ]),
        Stream.fail(failure),
      ),
    )

    expect(yield* s.resume.pipe(Effect.flip)).toBe(failure)

    const assistant = requireAssistant(yield* s.context)
    const events = yield* recordedStepSettlementEvents(sessionID, assistant.id)
    // The held local call is settled not run by the gate first; the hosted call keeps upstream's settlement.
    expect(events.map((event) => ({ type: event.type, id: event.data.id }))).toEqual([
      { type: "session.step.started.1", id: undefined },
      { type: "session.tool.called.1", id: "call-hosted-raw-failure-pair" },
      { type: "session.tool.failed.2", id: "call-local-raw-failure" },
      { type: "session.tool.failed.2", id: "call-hosted-raw-failure-pair" },
      { type: "session.step.failed.1", id: undefined },
    ])
    expect(
      events.filter((event) => event.type.startsWith("session.step.") && event.type !== "session.step.started.1"),
    ).toHaveLength(1)
  })
  scenario("durably fails a hosted tool left unresolved by a raw provider stream failure", function* (s) {
    // Non-retryable so the step settles terminally instead of continuing after tool output.
    const failure = invalidRequest()
    yield* s.llm.push(
      Stream.concat(
        Stream.fromIterable([LLMEvent.stepStart({ index: 0 }), hostedCall("call-hosted-raw-failure", "effect")]),
        Stream.fail(failure),
      ),
    )

    expect(yield* s.runPrompt("Fail hosted tool on raw failure").pipe(Effect.flip)).toBe(failure)
    expect(s.requests).toHaveLength(1)
    const assistant = requireAssistant(yield* s.context)
    const events = yield* recordedStepSettlementEvents(sessionID, assistant.id)
    expect(events.map((event) => event.type)).toEqual([
      "session.step.started.1",
      "session.tool.called.1",
      "session.tool.failed.2",
      "session.step.failed.1",
    ])
    expect(
      events.filter((event) => event.type.startsWith("session.step.") && event.type !== "session.step.started.1"),
    ).toHaveLength(1)
    yield* replaySessionProjection(sessionID)
    expect(yield* s.context).toMatchObject([
      Expected.user("Fail hosted tool on raw failure"),
      Expected.assistant({ finish: "error", error: { type: "provider.invalid-request", message: "Invalid request" } }, [
        Expected.failedTool({ id: "call-hosted-raw-failure" }, {}),
      ]),
    ])
  })

  scenario("rejects a second text start before the open fragment ends", function* (s) {
    yield* s.llm.push([
      LLMEvent.stepStart({ index: 0 }),
      LLMEvent.textStart({ id: "text-1" }),
      LLMEvent.textStart({ id: "text-2" }),
    ])

    const defect = yield* s.runPrompt("Two blocks").pipe(Effect.catchDefect(Effect.succeed))
    expect(defect).toBeInstanceOf(Error)
    if (!(defect instanceof Error)) return
    expect(defect.message).toBe("text start before end: text-2")
  })

  scenario("projects sequential text fragments as separate content parts", function* (s) {
    yield* s.llm.push(
      TestLLM.stop(
        LLMEvent.textStart({ id: "text-1" }),
        LLMEvent.textDelta({ id: "text-1", text: "First" }),
        LLMEvent.textEnd({ id: "text-1" }),
        LLMEvent.textStart({ id: "text-2" }),
        LLMEvent.textDelta({ id: "text-2", text: "Second" }),
        LLMEvent.textEnd({ id: "text-2" }),
      ),
    )

    yield* s.runPrompt("Two blocks")

    expect(yield* s.context).toMatchObject([
      Expected.user("Two blocks"),
      Expected.assistant({}, [Expected.text("First"), Expected.text("Second")]),
    ])
  })

  scenario("broadcasts pending text while the provider stream is paused", function* (s) {
    const paused = yield* Deferred.make<void>()
    yield* s.admit("Check before running a command")
    yield* s.llm.push(
      Stream.concat(
        Stream.fromIterable([
          LLMEvent.textStart({ id: "text" }),
          LLMEvent.textDelta({ id: "text", text: "Checking the project." }),
        ]),
        Stream.fromEffect(Deferred.succeed(paused, undefined)).pipe(Stream.flatMap(() => Stream.never)),
      ),
    )
    const deltas = yield* s.bus
      .subscribe(SessionEvent.Text.Delta)
      .pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped({ startImmediately: true }))
    const running = yield* s.resume.pipe(Effect.forkScoped)
    yield* Deferred.await(paused)
    yield* TestClock.adjust("100 millis")
    expect(deltas.pollUnsafe()).toBeDefined()
    expect(Array.from(yield* Fiber.join(deltas)).map((event) => event.data.delta)).toEqual(["Checking the project."])
    yield* Fiber.interrupt(running)
  })

  for (const kind of fragmentKinds) {
    scenario(
      kind === "tool input"
        ? "does not broadcast provider tool input deltas"
        : `batches provider ${kind} deltas without storing projection rewrites`,
      (s) => verifyEphemeralDeltas(s, kind),
    )

    scenario(`durably closes partial ${kind} when the provider stream fails`, (s) =>
      verifyPartialFlushOnFailure(s, kind),
    )

    scenario(`durably closes partial ${kind} when the provider stream is interrupted`, (s) =>
      verifyPartialFlushOnInterruption(s, kind),
    )
  }

  scenario("rejects duplicate streamed text starts", function* (s) {
    yield* s.llm.push([LLMEvent.textStart({ id: "text-1" }), LLMEvent.textStart({ id: "text-1" })])

    const defect = yield* s.resume.pipe(Effect.catchDefect(Effect.succeed))
    expect(defect).toBeInstanceOf(Error)
    if (!(defect instanceof Error)) return
    expect(defect.message).toBe("Duplicate text start: text-1")
  })

  scenario("transitions streamed raw tool input to parsed called input", function* (s) {
    yield* s.llm.push(
      TestLLM.stop(
        LLMEvent.toolInputStart({ id: "call-parsed", name: "web_search" }),
        LLMEvent.toolInputDelta({ id: "call-parsed", name: "web_search", text: '{"query":"hello"}' }),
        LLMEvent.toolInputEnd({ id: "call-parsed", name: "web_search" }),
        hostedCall("call-parsed", "hello"),
      ),
    )

    yield* s.runPrompt("Call provider tool")

    expect(yield* s.context).toMatchObject([
      Expected.user("Call provider tool"),
      Expected.assistant({}, [Expected.failedTool({ id: "call-parsed" }, { input: { query: "hello" } })]),
    ])
  })

  scenario("rejects malformed streamed tool input ordering", function* (s) {
    yield* s.llm.push([LLMEvent.toolInputDelta({ id: "call-1", name: "read", text: "{}" })])

    const defect = yield* s.resume.pipe(Effect.catchDefect(Effect.succeed))
    expect(defect).toBeInstanceOf(Error)
    if (!(defect instanceof Error)) return
    expect(defect.message).toBe("Tool input delta before start: call-1")
  })
})

const vouchedLimit = (delay: number) =>
  new AIError({
    reason: new RateLimitError({
      message: "This request would exceed your account's rate limit. Please try again later.",
      retryAfterMs: delay,
      http: new HttpContext({
        url: "https://fixture.invalid/messages",
        status: 429,
        headers: { "x-opencode-retry": "limit", "retry-after-ms": String(delay), "x-should-retry": "true" },
      }),
    }),
  })
const persistentSettings = (giveUpAfter: number | false = false) =>
  Effect.gen(function* () {
    const settings = yield* SessionRetrySettings.Service
    yield* settings.transform((editor) => editor.configure({ persistent: true, giveUpAfter }))
  })

// The incomplete lane would retry a tenth time and recover; the outage ladder stops at the ninth failure.
scenario("CP-054 primary pre-output reads are outage failures that the ladder ends", function* (s) {
  yield* persistentSettings()
  const hooks = yield* PluginHooks.Service
  yield* hooks.register("session", "retry", (event) =>
    Effect.sync(() => {
      event.decision = { retry: true, delay: 0 }
    }),
  )
  const failure = streamDisconnected()
  yield* s.llm.push(...Array.from({ length: 9 }, () => Stream.fail(failure)), TestLLM.text("Recovered", "done"))
  expect(yield* s.runPrompt("Recover before output").pipe(Effect.flip)).toBe(failure)
  expect(s.requests).toHaveLength(9)
})

// ACF: the persistent outage ladder covers DNS failures too. ModelRetry's hour is only for standard mode.
scenario(
  "CP-054 persistent ENOTFOUND follows eight outage waits and stops before the ninth failure's hook",
  function* (s) {
    yield* persistentSettings()
    const hooks = yield* PluginHooks.Service
    const delays: number[] = []
    yield* hooks.register("session", "retry", (event) =>
      Effect.sync(() => {
        if (event.decision.retry) delays.push(event.decision.delay)
      }),
    )
    const failure = new AIError({
      reason: new TransportError({
        message: "Fixture DNS lookup failed",
        transport: "http",
        operation: "request",
        code: "ENOTFOUND",
      }),
    })
    const gaps = [2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000]
    yield* s.admit("An unreachable provider")
    yield* s.llm.push(...Array.from({ length: 9 }, () => Stream.fail(failure)), TestLLM.text("Must not run", "unused"))
    const scheduled = yield* subscribeRetries(s)
    const run = yield* s.resume.pipe(Effect.forkChild)
    for (const [index, gap] of gaps.entries()) {
      yield* Queue.take(scheduled)
      const maximum = Math.min(256_000, Math.ceil(gap * 1.2))
      expect(delays[index]).toBeGreaterThanOrEqual(Math.floor(gap * 0.8))
      expect(delays[index]).toBeLessThanOrEqual(maximum)
      yield* TestClock.adjust(maximum)
    }
    expect(yield* Fiber.join(run).pipe(Effect.flip)).toBe(failure)
    expect(delays).toHaveLength(8)
    expect(s.requests).toHaveLength(9)
  },
)

// ACF (CP-ocp-054 A-1): exercise the Claude add-on's actual hand-back header shape through Core's HTTP classifier.
// An ordinary 429 with the same stated wait is capped; a terminal hand-back has no voucher or wait and stays stopped.
for (const kind of ["vouched", "unmarked", "terminal"] as const)
  scenario(`CP-054 Claude ${kind} 429 hand-back keeps its retry contract`, function* (s) {
    yield* persistentSettings()
    const wait = 37 * 60_000
    const failure = RequestExecutor.httpFailure({
      message: "Fixture subscription rate limit",
      url: "https://fixture.invalid/v1/messages",
      status: 429,
      responseHeaders:
        kind === "terminal"
          ? { "x-should-retry": "false" }
          : {
              "x-should-retry": "true",
              "retry-after-ms": String(wait),
              ...(kind === "vouched" ? { "x-opencode-retry": "limit" } : {}),
            },
    })
    expect(failure.reason._tag).toBe("RateLimit")
    yield* s.llm.push(Stream.fail(failure), TestLLM.text("Recovered", "claude-vouch"))
    if (kind === "terminal") {
      expect(yield* s.runPrompt("Terminal receipt").pipe(Effect.flip)).toBe(failure)
      expect(s.requests).toHaveLength(1)
      expect(yield* recordedEventTypes(sessionID)).not.toContain("session.retry.scheduled.1")
      return
    }

    const delay = kind === "vouched" ? wait : 900_000
    yield* s.admit("Retryable receipt")
    const scheduled = yield* subscribeRetries(s)
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* Queue.take(scheduled)
    yield* TestClock.adjust(delay - 1)
    expect(s.requests).toHaveLength(1)
    yield* TestClock.adjust(1)
    yield* Fiber.join(run)
    expect(s.requests).toHaveLength(2)
  })

scenario("CP-054 primary actual output uses the incomplete timeout bound before hooks", function* (s) {
  yield* persistentSettings()
  const hooks = yield* PluginHooks.Service
  const attempts: number[] = []
  yield* hooks.register("session", "retry", (event) =>
    Effect.sync(() => {
      attempts.push(event.attempt)
      event.decision = { retry: true, delay: 0 }
    }),
  )
  const failure = new AIError({
    reason: new TransportError({ message: "timeout", transport: "http", operation: "read", code: "Timeout" }),
  })
  yield* s.llm.always(
    TestLLM.failAfter(
      failure,
      LLMEvent.stepStart({ index: 0 }),
      LLMEvent.textStart({ id: "partial" }),
      LLMEvent.textDelta({ id: "partial", text: "Partial" }),
    ),
  )
  expect(yield* s.runPrompt("Bound spent attempts").pipe(Effect.flip)).toBe(failure)
  expect(s.requests).toHaveLength(4)
  expect(attempts).toEqual([2, 3, 4])
})

scenario("CP-054 primary long waits interrupt without starting a resend", function* (s) {
  yield* persistentSettings()
  yield* s.admit("Wait without a cutoff")
  yield* s.llm.push(Stream.fail(vouchedLimit(7_200_000)), TestLLM.text("Must not run", "unused"))
  const scheduled = yield* subscribeRetries(s)
  const run = yield* s.resume.pipe(Effect.forkChild)
  yield* Queue.take(scheduled)
  expect((yield* s.messages).find((message) => message.type === "assistant")).toMatchObject({ retry: { attempt: 2 } })
  yield* s.session.interrupt(sessionID)
  const exit = yield* Fiber.await(run)
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
  yield* TestClock.adjust(7_200_000)
  expect(s.requests).toHaveLength(1)
})

scenario("CP-054 outage expiry is checked after the wait and request, before the next hook", function* (s) {
  yield* persistentSettings(100)
  const hooks = yield* PluginHooks.Service
  let hooksRun = 0
  yield* hooks.register("session", "retry", (event) =>
    Effect.sync(() => {
      hooksRun++
      event.decision = { retry: true, delay: 200 }
    }),
  )
  yield* s.admit("Outage budget")
  yield* s.llm.always(Stream.fail(providerUnavailable()))
  const scheduled = yield* subscribeRetries(s)
  const run = yield* s.resume.pipe(Effect.exit, Effect.forkChild)
  yield* Queue.take(scheduled)
  yield* TestClock.adjust(199)
  expect(s.requests).toHaveLength(1)
  yield* TestClock.adjust(1)
  expect(Exit.isFailure(yield* Fiber.join(run))).toBe(true)
  expect(s.requests).toHaveLength(2)
  expect(hooksRun).toBe(1)
})

for (const native of [false])
  for (const manual of [false, true])
    scenario(
      `CP-054 ${manual ? "manual" : "auto"} ${native ? "native" : "summary"} compaction persists and clears its long retry`,
      function* (s) {
        yield* persistentSettings()
        if (native) {
          s.currentModel = LanguageModel.make({ id: "retry-native", provider: "openai", route: OpenAIResponses.route })
          modelLimits.set("retry-native", { context: 200_000, output: 1_000 })
          s.compaction = { type: "native" }
        }
        yield* s.llm.push(TestLLM.textWithUsage("History", "history", 199_000))
        yield* s.runPrompt("Earlier question")
        s.requests.length = 0
        const finished = native
          ? CompactionCheckpointResponse.make({
              responseID: "resp_retry",
              checkpoint: { type: "compaction", provider: s.currentModel.provider, encrypted: "retry-window" },
            })
          : TestLLM.text("## Objective\n- Retained summary", "summary")
        yield* s.llm.push(Stream.fail(vouchedLimit(7_200_000)), finished, TestLLM.text("After compaction", "after"))
        if (manual) yield* s.session.compact({ sessionID })
        if (!manual) yield* s.admit("Continue after compaction")
        const scheduled = yield* Queue.unbounded<SessionEvent.Compaction.RetryScheduled>()
        yield* s.bus.subscribe(SessionEvent.Compaction.RetryScheduled).pipe(
          Stream.runForEach((event) => Queue.offer(scheduled, event)),
          Effect.forkScoped({ startImmediately: true }),
        )
        const run = yield* s.resume.pipe(Effect.forkChild)
        const event = yield* Queue.take(scheduled)
        expect(event.data.attempt).toBe(2)
        expect((yield* s.messages).filter((message) => message.type === "compaction")).toHaveLength(1)
        const waiting = (yield* s.messages).find((message) => message.type === "compaction")
        expect(waiting).toMatchObject({ status: "running", retry: { attempt: 2 } })
        yield* replaySessionProjection(sessionID)
        expect((yield* s.messages).find((message) => message.type === "compaction")).toMatchObject({
          status: "running",
          retry: { attempt: 2 },
        })
        yield* TestClock.adjust(7_199_999)
        expect(s.requests).toHaveLength(1)
        yield* TestClock.adjust(1)
        yield* Fiber.join(run)
        // ACF (CP-ocp-054): taking in the pending background summary must announce its retry exactly once.
        expect(
          (yield* recordedEventTypes(sessionID)).filter((type) =>
            type.startsWith("session.compaction.retry.scheduled"),
          ),
        ).toHaveLength(1)
        const completed = (yield* s.messages).find((message) => message.type === "compaction")
        expect(completed).toMatchObject({ status: "completed" })
        expect(completed).not.toHaveProperty("retry")
        expect(s.requests).toHaveLength(manual ? 2 : 3)
      },
    )

for (const manual of [false, true])
  scenario(`CP-054 ${manual ? "manual" : "auto"} compaction interruption clears its long retry`, function* (s) {
    yield* persistentSettings()
    yield* s.llm.push(TestLLM.textWithUsage("History", "history", 199_000))
    yield* s.runPrompt("Earlier question")
    s.requests.length = 0
    yield* s.llm.push(Stream.fail(vouchedLimit(7_200_000)))
    if (manual) yield* s.session.compact({ sessionID })
    if (!manual) yield* s.admit("Continue")
    const scheduled = yield* Queue.unbounded<void>()
    yield* s.bus.subscribe(SessionEvent.Compaction.RetryScheduled).pipe(
      Stream.runForEach(() => Queue.offer(scheduled, undefined)),
      Effect.forkScoped({ startImmediately: true }),
    )
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* Queue.take(scheduled)
    yield* s.session.interrupt(sessionID)
    const exit = yield* Fiber.await(run)
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    const failed = (yield* s.messages).find((message) => message.type === "compaction")
    expect(failed).toMatchObject({ status: "failed" })
    expect(failed).not.toHaveProperty("retry")
    yield* TestClock.adjust(7_200_000)
    expect(s.requests).toHaveLength(1)
  })

scenario("CP-054 summary pre-output reads stay outage when its selected model can compact natively", function* (s) {
  yield* persistentSettings()
  yield* s.llm.push(TestLLM.text("History", "history"))
  yield* s.runPrompt("Earlier question")
  s.requests.length = 0
  s.replacementCompaction = { type: "native" }
  const agents = yield* Agent.Service
  yield* agents.transform((editor) =>
    editor.update(Agent.ID.make("compaction"), (agent) => {
      agent.model = Model.Ref.make({ providerID: Provider.ID.make("fake"), id: Model.ID.make("replacement") })
    }),
  )
  const hooks = yield* PluginHooks.Service
  yield* hooks.register("session", "retry", (event) =>
    Effect.sync(() => {
      event.decision = { retry: true, delay: 0 }
    }),
  )
  const failure = new AIError({
    reason: new TransportError({ message: "timeout", operation: "read", transport: "http", code: "Timeout" }),
  })
  yield* s.llm.push(
    ...Array.from({ length: 5 }, () => Stream.fail(failure)),
    TestLLM.text("## Objective\n- Retained summary", "summary"),
  )
  yield* s.session.compact({ sessionID })
  yield* s.resume
  expect(s.requests).toHaveLength(6)
  expect((yield* s.messages).find((message) => message.type === "compaction")).toMatchObject({ status: "completed" })
})

for (const type of ["text", "reasoning", "nudge"] as const)
  scenario(`CP-054 summary ${type} progress is tracked per physical request`, function* (s) {
    yield* persistentSettings()
    yield* s.llm.push(TestLLM.text("History", "history"))
    yield* s.runPrompt("Earlier question")
    s.requests.length = 0
    const hooks = yield* PluginHooks.Service
    let hooked = 0
    yield* hooks.register("session", "retry", (event) =>
      Effect.sync(() => {
        hooked++
        // Bounds a regression to a clear count mismatch instead of a timeout.
        event.decision = hooked > 20 ? { retry: false } : { retry: true, delay: 0 }
      }),
    )
    const failure = new AIError({
      reason: new TransportError({ message: "timeout", operation: "read", transport: "http", code: "Timeout" }),
    })
    const progress =
      type === "reasoning"
        ? [LLMEvent.reasoningStart({ id: "reasoning" }), LLMEvent.reasoningDelta({ id: "reasoning", text: "Thinking" })]
        : [LLMEvent.textStart({ id: "text" }), LLMEvent.textDelta({ id: "text", text: "Partial" })]
    if (type === "nudge") yield* s.llm.push(TestLLM.text("No template", "invalid"))
    yield* s.llm.always(type === "nudge" ? Stream.fail(failure) : TestLLM.failAfter(failure, ...progress))
    yield* s.session.compact({ sessionID })
    yield* s.resume
    // Nudge failures carry no output, so the outage ladder ends them: eight hooked retries, a ninth failure.
    expect(s.requests).toHaveLength(type === "nudge" ? 10 : 4)
    expect(hooked).toBe(type === "nudge" ? 8 : 3)
    expect((yield* s.messages).find((message) => message.type === "compaction")).toMatchObject({ status: "failed" })
  })

describe("stored notices (CP-ocp-060)", () => {
  const notice = (key: string, producer = "test", kind?: "event" | "context") => ({
    stored_notice: kind === undefined ? { producer, key } : { producer, key, kind },
  })
  const drainIdle = Effect.gen(function* () {
    const runner = yield* SessionRunner.Service
    yield* runner.drain({ sessionID })
  })
  const syntheticRows = (s: Scenario) =>
    s.messages.pipe(Effect.map((messages) => messages.filter((message) => message.type === "synthetic")))

  scenario("a waiting notice starts no request; it is delivered with the next prompt", function* (s) {
    const admitted = yield* s.session.synthetic({
      sessionID,
      text: "Notice A",
      metadata: notice("a"),
      delivery: "queue",
      resume: true,
    })
    expect(admitted).toMatchObject({ type: "synthetic", delivery: "steer" })
    expect(admitted.payload.metadata).toEqual({ stored_notice: { producer: "test", key: "a", kind: "event" } })
    yield* drainIdle
    expect(s.requests).toHaveLength(0)
    expect((yield* s.inbox).map((item) => item.id)).toEqual([admitted.id])

    yield* s.llm.push(TestLLM.stop())
    yield* s.runPrompt("Real input")
    expect(s.requests).toHaveLength(1)
    expect(userTexts(s.requests[0])).toEqual(["Notice A", "Real input"])
    expect(yield* syntheticRows(s)).toMatchObject([
      { type: "synthetic", metadata: { stored_notice: { producer: "test", key: "a", kind: "event" } } },
    ])
  })

  scenario("a notice and a queued prompt yield one request, notice first", function* (s) {
    yield* s.session.synthetic({ sessionID, text: "Notice B", metadata: notice("b") })
    yield* s.session.prompt({ sessionID, text: "Queued prompt", delivery: "queue", resume: false })
    yield* s.llm.push(TestLLM.stop(), TestLLM.stop())
    yield* drainIdle
    expect(s.requests).toHaveLength(1)
    expect(userTexts(s.requests[0])).toEqual(["Notice B", "Queued prompt"])
  })

  scenario("an unmarked synthetic and a queued prompt keep today's two requests", function* (s) {
    yield* s.session.synthetic({ sessionID, text: "Plain synthetic", resume: false })
    yield* s.session.prompt({ sessionID, text: "Queued prompt", delivery: "queue", resume: false })
    yield* s.llm.push(TestLLM.stop(), TestLLM.stop())
    yield* drainIdle
    expect(s.requests).toHaveLength(2)
    expect(userTexts(s.requests[0])).toEqual(["Plain synthetic"])
    expect(userTexts(s.requests[1])).toEqual(["Plain synthetic", "Queued prompt"])
  })

  scenario("a notice written while the final response streams makes no further request", function* (s) {
    yield* s.admit("Start")
    yield* s.llm.push(TestLLM.stop(), TestLLM.stop())
    const gate = yield* s.llm.gate()
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* gate.started
    yield* s.session.synthetic({ sessionID, text: "Late notice", metadata: notice("late") })
    yield* gate.release
    yield* Fiber.join(run)
    expect(s.requests).toHaveLength(1)
    expect((yield* s.inbox).map((item) => item.type)).toEqual(["synthetic"])
  })

  scenario("an unmarked synthetic written while the final response streams runs the next step", function* (s) {
    yield* s.admit("Start")
    yield* s.llm.push(TestLLM.stop(), TestLLM.stop())
    const gate = yield* s.llm.gate()
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* gate.started
    yield* s.session.synthetic({ sessionID, text: "Subagent finished", metadata: { source: "subagent" } })
    yield* gate.release
    yield* Fiber.join(run)
    expect(s.requests).toHaveLength(2)
  })

  scenario("a notice saved by the context hook reaches the step's retry request", function* (s) {
    // CP-ocp-108: this tests the request-only (allow) path, which a model now opts in to.
    s.notices = { requestOnly: "allow" }
    const hooks = yield* PluginHooks.Service
    let calls = 0
    yield* hooks.register("session", "context", () =>
      Effect.gen(function* () {
        calls++
        if (calls === 1) yield* s.session.synthetic({ sessionID, text: "Context notice", metadata: notice("ctx") })
      }).pipe(Effect.orDie),
    )
    yield* s.admit("Retry with a notice")
    yield* s.llm.push(Stream.fail(incompleteStream()))
    yield* s.llm.push(TestLLM.text("Recovered", "notice-retry"))
    const scheduled = yield* subscribeRetries(s)
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* Queue.take(scheduled)
    yield* TestClock.adjust("2400 millis")
    yield* Fiber.join(run)
    expect(s.requests).toHaveLength(2)
    expect(userTexts(s.requests[0])).toEqual(["Retry with a notice"])
    expect(userTexts(s.requests[1])).toEqual(["Retry with a notice", "Context notice"])
    expect(yield* s.inbox).toEqual([])
  })

  scenario("between attempts a notice overtakes waiting real input without delivering it", function* (s) {
    // CP-ocp-108: this tests the request-only (allow) path, which a model now opts in to.
    s.notices = { requestOnly: "allow" }
    yield* s.admit("First")
    yield* s.llm.push(Stream.fail(incompleteStream()), TestLLM.stop(), TestLLM.stop())
    const gate = yield* s.llm.gate()
    const scheduled = yield* subscribeRetries(s)
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* gate.started
    yield* s.session.prompt({ sessionID, text: "Steered later" })
    yield* s.session.synthetic({ sessionID, text: "Notice between", metadata: notice("between") })
    yield* gate.release
    yield* Queue.take(scheduled)
    yield* TestClock.adjust("2400 millis")
    yield* Fiber.join(run)
    expect(s.requests).toHaveLength(3)
    expect(userTexts(s.requests[1])).toEqual(["First", "Notice between"])
    expect(userTexts(s.requests[2])).toEqual(["First", "Notice between", "Steered later"])
  })

  scenario("a notice behind a waiting compaction waits for the boundary", function* (s) {
    yield* s.session.synthetic({ sessionID, text: "Held notice", metadata: notice("held") })
    yield* s.session.compact({ sessionID })
    yield* s.session.wait(sessionID)
    expect(s.requests).toHaveLength(0)
    expect((yield* s.inbox).map((item) => item.type)).toEqual(["synthetic"])
  })

  scenario("a forced resume with only a notice makes its request", function* (s) {
    yield* s.session.synthetic({ sessionID, text: "Forced notice", metadata: notice("forced") })
    yield* s.llm.push(TestLLM.stop())
    yield* s.resume
    expect(s.requests).toHaveLength(1)
    expect(userTexts(s.requests[0])).toEqual(["Forced notice"])
  })

  // T-15: restart recovery publishes its continuation row directly, then resumes the claimed turn. A notice waiting
  // then must neither stall nor add a request; an unmarked subagent result keeps today's delivery.
  for (const marked of [true, false])
    scenario(
      `T-15${marked ? "" : " negative"}: restart recovery resumes a claimed turn with ${marked ? "a notice" : "an unmarked subagent result"} waiting`,
      function* (s) {
        yield* s.admit("Unfinished work")
        yield* SessionInbox.promote(s.db, s.bus, sessionID, "steer")
        yield* s.session.synthetic({
          sessionID,
          text: marked ? "Waiting notice" : "Subagent result",
          metadata: marked ? notice("restart-wait") : { source: "subagent" },
          resume: false,
        })
        // As `SessionRestart.prepareResume` publishes it (`execution/restart.ts:92–97`).
        yield* s.bus.publish(SessionEvent.Synthetic, {
          sessionID,
          text: "The server restarted. Continue.",
          description: "Continuing after restart",
          metadata: { notice: "restart" },
        })
        yield* s.llm.push(TestLLM.text("Resumed", "resumed"))
        yield* s.resume

        expect(s.requests).toHaveLength(1)
        expect(userTexts(s.requests[0])).toEqual([
          "Unfinished work",
          "The server restarted. Continue.",
          marked ? "Waiting notice" : "Subagent result",
        ])
        expect(yield* s.inbox).toEqual([])
        expect(requireAssistant((yield* s.context).filter((message) => message.type === "assistant"))).toMatchObject(
          Expected.assistant({ finish: "stop" }, [Expected.text("Resumed")]),
        )
      },
    )

  scenario("event writes return the existing copy of a key and refuse malformed markers", function* (s) {
    const first = yield* s.session.synthetic({ sessionID, text: "Key one", metadata: notice("one") })
    const again = yield* s.session.synthetic({
      sessionID,
      id: SessionMessage.ID.create(),
      text: "Key one again",
      metadata: notice("one"),
    })
    expect(again.id).toBe(first.id)
    const other = yield* s.session.synthetic({ sessionID, text: "Other producer", metadata: notice("one", "other") })
    expect(other.id).not.toBe(first.id)
    const malformed = yield* s.session
      .synthetic({ sessionID, text: "Bad", metadata: { stored_notice: { producer: "test", key: "x", kind: "bogus" } } })
      .pipe(Effect.flip)
    expect(malformed._tag).toBe("Session.SyntheticConflictError")
    const plain = yield* s.session.synthetic({ sessionID, text: "Plain", resume: false })
    const taken = yield* s.session
      .synthetic({ sessionID, id: plain.id, text: "Notice on a taken ID", metadata: notice("taken") })
      .pipe(Effect.flip)
    expect(taken._tag).toBe("Session.SyntheticConflictError")
    expect((yield* s.inbox).map((item) => item.id)).toEqual([first.id, other.id, plain.id])

    yield* s.llm.push(TestLLM.stop())
    yield* s.runPrompt("Deliver")
    expect((yield* syntheticRows(s)).map((message) => message.id)).toContain(first.id)
    const later = yield* s.session.synthetic({ sessionID, text: "Key one later", metadata: notice("one") })
    expect(later.id).toBe(first.id)
    expect(yield* s.inbox).toEqual([])
  })

  // CP-ocp-060 T-2 (review A15): concurrent writers of one key get one receipt; distinct keys or producers do not.
  scenario("concurrent writers of one key share one notice; other keys and producers stay distinct", function* (s) {
    const write = (text: string, key: string, producer = "test") =>
      s.session.synthetic({
        sessionID,
        text,
        metadata: { stored_notice: { producer, key, kind: "event" } },
      })
    const receipts = yield* Effect.all(
      [
        write("Same A", "same"),
        write("Same B", "same"),
        write("Other key", "other"),
        write("Same key", "same", "peer"),
      ],
      { concurrency: "unbounded" },
    )
    expect(receipts[0]!.id).toBe(receipts[1]!.id)
    expect(new Set(receipts.map((receipt) => receipt.id)).size).toBe(3)
    expect(yield* s.inbox).toHaveLength(3)

    yield* s.llm.push(TestLLM.stop())
    yield* s.runPrompt("Deliver")
    const stored = (yield* syntheticRows(s)).filter((message) => SessionNotice.is(message))
    expect(stored.map((message) => SessionNotice.marker(message.metadata)?.key).toSorted()).toEqual([
      "other",
      "same",
      "same",
    ])
    expect(stored.filter((message) => SessionNotice.marker(message.metadata)?.producer === "test")).toHaveLength(2)
  })

  scenario("a revert commit waits for the inbox lock and frees the key it removes", function* (s) {
    yield* s.session.synthetic({ sessionID, text: "Revertable", metadata: notice("rev") })
    yield* s.llm.push(TestLLM.stop())
    yield* s.runPrompt("Deliver")
    const stored = (yield* syntheticRows(s)).find((message) => SessionNotice.is(message))!
    const marker = { messageID: stored.id, restoreFiles: [], files: [] }
    yield* s.bus.publish(SessionEvent.RevertEvent.Staged, { sessionID, revert: marker })
    expect((yield* s.session.get(sessionID)).revert).toEqual(marker)
    const hold = yield* Deferred.make<void>()
    const entered = yield* Deferred.make<void>()
    const holding = yield* SessionInbox.serialized(
      sessionID,
      Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(hold))),
    ).pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(entered)
    const session = (yield* s.session.get(sessionID)) as SessionSchema.Info
    const committing = yield* SessionRevert.commit(s.bus, session).pipe(Effect.forkChild({ startImmediately: true }))
    yield* Effect.yieldNow
    expect(committing.pollUnsafe()).toBeUndefined()
    expect((yield* s.messages).some((message) => message.id === stored.id)).toBe(true)
    yield* Deferred.succeed(hold, undefined)
    yield* Fiber.join(holding)
    yield* Fiber.join(committing)
    expect((yield* s.messages).some((message) => message.id === stored.id)).toBe(false)
    const again = yield* s.session.synthetic({ sessionID, text: "Revertable again", metadata: notice("rev") })
    expect(again.id).not.toBe(stored.id)
    expect((yield* s.inbox).map((item) => item.id)).toEqual([again.id])
  })

  scenario("a notice cannot be moved to the queued slot", function* (s) {
    const marked = yield* s.session.synthetic({ sessionID, text: "Steered notice", metadata: notice("q") })
    const refused = yield* s.session.queueInbox({ sessionID, inboxID: marked.id }).pipe(Effect.flip)
    expect(refused._tag).toBe("Session.InboxConflictError")
    const plain = yield* s.session.synthetic({ sessionID, text: "Plain", resume: false })
    yield* s.session.queueInbox({ sessionID, inboxID: plain.id })
    expect((yield* s.inbox).map((item) => [item.id, item.delivery])).toEqual([
      [marked.id, "steer"],
      [plain.id, "queue"],
    ])
  })

  scenario("admission notices are stored immediately before their prompt, once per key", function* (s) {
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "prompt", (event) =>
      Effect.sync(() => {
        if (event.prompt.text !== "With start") return
        event.notices.push({
          text: "Start state",
          stored_notice: { producer: "sams", key: "start:1", kind: "context" },
        })
        event.notices.push({ text: "Duplicate", stored_notice: { producer: "sams", key: "start:1", kind: "context" } })
        event.notices.push({ text: "Malformed", stored_notice: { producer: "", key: "x" } })
      }),
    )
    yield* s.llm.push(TestLLM.stop(), TestLLM.stop())
    yield* s.session.prompt({
      sessionID,
      text: "With start",
      metadata: { admission_notices: [{ text: "Smuggled", stored_notice: { producer: "x", key: "y" } }], other: 1 },
      resume: false,
    })
    yield* s.resume
    expect(userTexts(s.requests[0])).toEqual(["Start state", "With start"])
    const context = (yield* s.context).slice(0, 2)
    expect(context).toMatchObject([
      {
        type: "synthetic",
        text: "Start state",
        metadata: { stored_notice: { producer: "sams", key: "start:1", kind: "context" } },
      },
      { type: "user", text: "With start", metadata: { other: 1 } },
    ])
    expect(context[1]?.metadata).not.toHaveProperty("admission_notices")

    // A later prompt attaching an already stored key leaves it out.
    yield* hooks.register("session", "prompt", (event) =>
      Effect.sync(() => {
        if (event.prompt.text === "Again")
          event.notices.push({ text: "Start state 2", stored_notice: { producer: "sams", key: "start:1" } })
      }),
    )
    yield* s.runPrompt("Again")
    expect(userTexts(s.requests[1])).toEqual(["Start state", "With start", "Again"])
  })

  scenario("a queued prompt's admission notice waits with the prompt", function* (s) {
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "prompt", (event) =>
      Effect.sync(() => {
        if (event.prompt.text === "Queued with notice")
          event.notices.push({ text: "Queued notice", stored_notice: { producer: "sams", key: "q:1" } })
      }),
    )
    yield* s.admit("Start working")
    yield* s.llm.push(TestLLM.stop(), TestLLM.stop())
    const first = yield* s.resumePaused
    yield* s.session.prompt({ sessionID, text: "Queued with notice", delivery: "queue" })
    yield* first.finish
    expect(s.requests).toHaveLength(2)
    expect(userTexts(s.requests[0])).toEqual(["Start working"])
    expect(userTexts(s.requests[1])).toEqual(["Start working", "Queued notice", "Queued with notice"])
  })

  scenario("a prompt that fails preparation after the hook leaves no notice", function* (s) {
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "prompt", (event) =>
      Effect.sync(() => {
        event.notices.push({ text: "Orphan", stored_notice: { producer: "sams", key: "orphan" } })
      }),
    )
    const failed = yield* s.session
      .prompt({ sessionID, text: "Bad skill", skills: [{ id: "missing-skill" as never }], resume: false })
      .pipe(Effect.exit)
    expect(Exit.isFailure(failed)).toBe(true)
    expect(yield* s.inbox).toEqual([])
    expect(yield* s.messages).toEqual([])
  })

  scenario("one stored copy per key across an event notice and an attached notice", function* (s) {
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "prompt", (event) =>
      Effect.sync(() => {
        event.notices.push({ text: "Attached copy", stored_notice: { producer: "sams", key: "same" } })
      }),
    )
    // Prompt first, event second: the prompt's copy is delivered first; the waiting event copy is cancelled.
    yield* s.session.prompt({ sessionID, text: "Prompt first", resume: false })
    yield* s.session.synthetic({
      sessionID,
      text: "Event copy",
      metadata: { stored_notice: { producer: "sams", key: "same" } },
    })
    yield* s.llm.push(TestLLM.stop())
    yield* s.resume
    expect(userTexts(s.requests[0])).toEqual(["Attached copy", "Prompt first"])
    expect(yield* s.inbox).toEqual([])
    expect((yield* syntheticRows(s)).filter((message) => SessionNotice.is(message))).toHaveLength(1)
  })

  // T-2 revert race. The revert commit and a prompt's delivery are serialized by the inbox lock (C-12, the lock-wait
  // case above), so only two orders exist; neither may leave the prompt stored without its notice.
  const revertRace = (s: Scenario) =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "prompt", (event) =>
        Effect.sync(() => {
          if (event.prompt.text === "Queued prompt")
            event.notices.push({ text: "Attached copy", stored_notice: { producer: "sams", key: "same" } })
        }),
      )
      // U waits with its attached copy of K from before the revert target B ...
      yield* s.session.prompt({ sessionID, text: "Queued prompt", delivery: "queue", resume: false })
      yield* s.session.synthetic({ sessionID, text: "Boundary", metadata: notice("b") })
      yield* s.session.synthetic({
        sessionID,
        text: "Event copy",
        metadata: { stored_notice: { producer: "sams", key: "same" } },
      })
      // ... and K is stored after B.
      yield* SessionInbox.promoteNotices(s.db, s.bus, sessionID)
      const stored = yield* s.messages
      const boundary = stored.find((message) => message.type === "synthetic" && message.text === "Boundary")!
      expect(stored.toReversed().map((message) => message.type === "synthetic" && message.text)).toEqual([
        "Boundary",
        "Event copy",
      ])
      const revert = s.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID, to: boundary.id })
      const texts = s.messages.pipe(
        Effect.map((messages) =>
          messages
            .toReversed()
            .flatMap((message) =>
              message.type === "synthetic" || message.type === "user" ? [`${message.type}:${message.text}`] : [],
            ),
        ),
      )
      return { revert, texts }
    })

  scenario("T-2 revert race: delivery first, then the revert removes the prompt together with K", function* (s) {
    const race = yield* revertRace(s)
    yield* s.llm.push(TestLLM.stop())
    yield* s.resume
    // U was delivered without its copy, because K was already stored.
    expect(yield* race.texts).toEqual(["synthetic:Boundary", "synthetic:Event copy", "user:Queued prompt"])
    yield* race.revert

    expect(yield* race.texts).toEqual([])
    expect(yield* s.inbox).toEqual([])
  })

  scenario("T-2 revert race: revert first, then the prompt is delivered with its own copy of K", function* (s) {
    const race = yield* revertRace(s)
    yield* race.revert
    expect(yield* race.texts).toEqual([])
    yield* s.llm.push(TestLLM.stop())
    yield* s.resume

    expect(yield* race.texts).toEqual(["synthetic:Attached copy", "user:Queued prompt"])
    expect(userTexts(s.requests[0])).toEqual(["Attached copy", "Queued prompt"])
  })

  // T-11 failure window: a prompt's attached notices and its delivery are one durable unit.
  scenario(
    "T-11: a projector failure inside the delivery unit stores neither the notice nor the prompt",
    function* (s) {
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "prompt", (event) =>
        Effect.sync(() => {
          if (event.prompt.text === "Boom prompt")
            event.notices.push({ text: "Attached notice", stored_notice: { producer: "sams", key: "boom" } })
        }),
      )
      const admitted = yield* s.admit("Boom prompt")
      // The user row is the unit's last write, so a non-atomic delivery would leave the notice stored.
      yield* s.db.run(
        sql`create trigger r53_fail before insert on session_message when new.type = 'user' and json_extract(new.data, '$.text') = 'Boom prompt' begin select raise(abort, 'r53 forced projector failure'); end`,
      )
      expect(Exit.isFailure(yield* SessionInbox.promote(s.db, s.bus, sessionID, "input").pipe(Effect.exit))).toBe(true)
      expect((yield* s.inbox).map((item) => item.id)).toEqual([admitted.id])
      expect(yield* s.messages).toEqual([])

      yield* s.db.run(sql`drop trigger r53_fail`)
      expect(yield* SessionInbox.promote(s.db, s.bus, sessionID, "input")).toBe(1)
      expect(yield* s.inbox).toEqual([])
      expect(
        (yield* s.messages)
          .toReversed()
          .map((message) => (message.type === "synthetic" || message.type === "user" ? message.text : message.type)),
      ).toEqual(["Attached notice", "Boom prompt"])
    },
  )

  scenario("T-11: the same prompt ID retried while waiting and after delivery stores one notice", function* (s) {
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "prompt", (event) =>
      Effect.sync(() => {
        event.notices.push({ text: "Attached notice", stored_notice: { producer: "sams", key: "retry" } })
      }),
    )
    const id = SessionMessage.ID.create()
    const first = yield* s.session.prompt({ id, sessionID, text: "Retried prompt", resume: false })
    const again = yield* s.session.prompt({ id, sessionID, text: "Retried prompt", resume: false })
    expect(again.id).toBe(first.id)
    expect(yield* s.inbox).toHaveLength(1)
    yield* s.llm.push(TestLLM.stop())
    yield* s.resume
    const after = yield* s.session.prompt({ id, sessionID, text: "Retried prompt", resume: false })

    expect(after.id).toBe(first.id)
    expect(yield* s.inbox).toEqual([])
    expect((yield* syntheticRows(s)).filter((message) => SessionNotice.is(message))).toHaveLength(1)
    expect((yield* s.messages).filter((message) => message.type === "user")).toHaveLength(1)
  })

  scenario("an event copy delivered first keeps the key; the attached copy is left out", function* (s) {
    const hooks = yield* PluginHooks.Service
    yield* s.session.synthetic({
      sessionID,
      text: "Event first",
      metadata: { stored_notice: { producer: "sams", key: "same" } },
    })
    yield* hooks.register("session", "prompt", (event) =>
      Effect.sync(() => {
        event.notices.push({ text: "Attached later", stored_notice: { producer: "sams", key: "same" } })
      }),
    )
    yield* s.llm.push(TestLLM.stop())
    yield* s.runPrompt("Prompt second")
    expect(userTexts(s.requests[0])).toEqual(["Event first", "Prompt second"])
    expect((yield* syntheticRows(s)).filter((message) => SessionNotice.is(message))).toHaveLength(1)
  })
})
describe("accepted-response tool gate (CP-ocp-053)", () => {
  const notRunMessage = (reason: string) =>
    `Tool not run: the response that requested it was not accepted (reason: ${reason}).`
  const echo = (id: string, text: string) => LLMEvent.toolCall({ id, name: "echo", input: { text } })

  scenario("G-9: an output-limit response admits its complete calls only", function* (s) {
    yield* s.llm.push(
      TestLLM.complete(
        { reason: { normalized: "length" } },
        echo("call-complete", "complete"),
        LLMEvent.toolInputStart({ id: "call-incomplete", name: "echo" }),
        LLMEvent.toolInputDelta({ id: "call-incomplete", name: "echo", text: '{"text":"par' }),
      ),
      TestLLM.stop(),
    )
    yield* s.runPrompt("Length with calls")

    expect(s.executions).toEqual(["complete"])
    const assistant = (yield* s.context).find((message) => message.type === "assistant")
    expect(assistant).toMatchObject({
      content: [
        Expected.completedTool({ id: "call-complete" }, {}),
        Expected.failedTool({ id: "call-incomplete" }, { error: { type: "tool.input-incomplete" } }),
      ],
    })
  })

  scenario("G-9 negative: a content-filtered response with the same calls runs none of them", function* (s) {
    yield* s.llm.push(
      TestLLM.complete(
        { reason: { normalized: "content-filter" } },
        echo("call-complete", "complete"),
        LLMEvent.toolInputError({ id: "call-malformed", name: "echo", raw: '{"text":"bad' }),
        LLMEvent.toolInputStart({ id: "call-incomplete", name: "echo" }),
        LLMEvent.toolInputDelta({ id: "call-incomplete", name: "echo", text: '{"text":"par' }),
      ),
    )
    expect((yield* s.runPrompt("Blocked with calls").pipe(Effect.flip)).message).toBe("Provider blocked the response")

    expect(s.executions).toEqual([])
    expect(requireAssistant(yield* s.context).content).toMatchObject([
      Expected.failedTool(
        { id: "call-complete", executed: false },
        { input: { text: "complete" }, error: { type: "tool.not-run", message: notRunMessage("content-filter") } },
      ),
      Expected.failedTool(
        { id: "call-malformed" },
        { error: { type: "tool.not-run" }, metadata: { received_text: '{"text":"bad' } },
      ),
      Expected.failedTool(
        { id: "call-incomplete" },
        { error: { type: "tool.not-run" }, metadata: { received_text: '{"text":"par' } },
      ),
    ])
  })

  scenario(
    "G-12 negative: malformed input on an accepted response keeps upstream's failure and empty input",
    function* (s) {
      yield* s.llm.push(
        TestLLM.toolCalls(LLMEvent.toolInputError({ id: "call-malformed", name: "echo", raw: '{"text":"bad' })),
        TestLLM.stop(),
      )
      yield* s.runPrompt("Accepted malformed call")

      expect(s.executions).toEqual([])
      const assistant = (yield* s.context).find((message) => message.type === "assistant")
      expect(assistant).toMatchObject({
        content: [Expected.failedTool({ id: "call-malformed" }, { input: {}, error: { type: "tool.input-json" } })],
      })
      if (assistant?.type !== "assistant") throw new Error("Expected assistant")
      const tool = assistant.content[0]
      expect(tool?.type === "tool" && tool.state.status === "error" ? tool.state.metadata : undefined).toBeUndefined()
    },
  )

  scenario("G-14: a finished stream with no finish reason runs none of its calls and continues", function* (s) {
    yield* s.admit("No finish")
    yield* s.llm.push(
      [LLMEvent.stepStart({ index: 0 }), echo("call-no-finish", "held")],
      TestLLM.text("Recovered", "text-recovered"),
    )
    const scheduled = yield* subscribeRetries(s)
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* Queue.take(scheduled)
    yield* TestClock.adjust("2400 millis")
    yield* Fiber.join(run)

    expect(s.executions).toEqual([])
    expect(s.requests).toHaveLength(2)
    expect(yield* s.context).toMatchObject([
      { type: "user" },
      Expected.assistant({}, [
        Expected.failedTool(
          { id: "call-no-finish" },
          { input: { text: "held" }, error: { type: "tool.not-run", message: notRunMessage("missing-finish") } },
        ),
      ]),
      { type: "synthetic", text: INCOMPLETE_STREAM_CONTINUATION },
      Expected.assistant({ finish: "stop" }, [Expected.text("Recovered")]),
    ])
  })

  scenario("G-14 negative: a finished stream with no finish reason and no calls is unchanged", function* (s) {
    yield* s.llm.push([
      LLMEvent.stepStart({ index: 0 }),
      LLMEvent.textStart({ id: "text-no-finish" }),
      LLMEvent.textDelta({ id: "text-no-finish", text: "Plain" }),
      LLMEvent.textEnd({ id: "text-no-finish" }),
    ])
    yield* s.runPrompt("No finish, no calls")

    expect(s.requests).toHaveLength(1)
    expect((yield* s.context).some((message) => message.type === "synthetic")).toBe(false)
  })

  scenario("G-16: an `error` finish with a complete call runs nothing and takes the bounded path", function* (s) {
    yield* s.admit("Error finish")
    yield* s.llm.push(
      TestLLM.complete({ reason: { normalized: "error" } }, echo("call-error-finish", "held")),
      TestLLM.text("Recovered", "text-recovered"),
    )
    const scheduled = yield* subscribeRetries(s)
    const run = yield* s.resume.pipe(Effect.forkChild)
    const first = yield* Queue.take(scheduled)
    yield* TestClock.adjust("2400 millis")
    yield* Fiber.join(run)

    expect(s.executions).toEqual([])
    expect(yield* recordedStepSettlementTypes(sessionID, first)).toEqual([
      "session.step.started.1",
      "session.tool.failed.2",
      "session.step.failed.1",
    ])
    expect((yield* s.context).at(-1)).toMatchObject(
      Expected.assistant({ finish: "stop" }, [Expected.text("Recovered")]),
    )
  })

  scenario("G-16: an `error` finish with only an unfinished input fragment takes the bounded path", function* (s) {
    yield* s.admit("Error finish with fragment")
    yield* s.llm.push(
      TestLLM.complete(
        { reason: { normalized: "error" } },
        LLMEvent.toolInputStart({ id: "call-fragment", name: "echo" }),
        LLMEvent.toolInputDelta({ id: "call-fragment", name: "echo", text: '{"text":"fr' }),
      ),
      TestLLM.text("Recovered", "text-recovered"),
    )
    const scheduled = yield* subscribeRetries(s)
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* Queue.take(scheduled)
    yield* TestClock.adjust("2400 millis")
    yield* Fiber.join(run)

    expect(s.executions).toEqual([])
    expect(yield* s.context).toMatchObject([
      { type: "user" },
      Expected.assistant({}, [
        Expected.failedTool(
          { id: "call-fragment" },
          {
            error: { type: "tool.not-run", message: notRunMessage("error") },
            metadata: { received_text: '{"text":"fr' },
          },
        ),
      ]),
      { type: "synthetic", text: INCOMPLETE_STREAM_CONTINUATION },
      Expected.assistant({ finish: "stop" }, [Expected.text("Recovered")]),
    ])
  })

  scenario("G-16: repeated `error` finishes with calls stop at the existing retry budget", function* (s) {
    const scheduled = yield* subscribeRetries(s)
    yield* s.admit("Always error finish")
    const outcome = TestLLM.complete({ reason: { normalized: "error" } }, echo("call-repeat", "held"))
    yield* s.llm.push(...RETRY_GAPS.map(() => outcome), outcome)
    const run = yield* s.resume.pipe(Effect.forkChild)
    for (const delay of RETRY_GAPS_MAX) {
      yield* Queue.take(scheduled)
      yield* TestClock.adjust(delay)
    }
    expect(yield* Fiber.join(run).pipe(Effect.exit)).toMatchObject({ _tag: "Failure" })
    expect(s.requests).toHaveLength(RETRY_GAPS.length + 1)
    expect(s.executions).toEqual([])
  })

  scenario("G-16 negative: an `error` finish without tool input is unchanged", function* (s) {
    yield* s.llm.push(
      TestLLM.complete(
        { reason: { normalized: "error" } },
        LLMEvent.textStart({ id: "text-error" }),
        LLMEvent.textDelta({ id: "text-error", text: "Partial" }),
        LLMEvent.textEnd({ id: "text-error" }),
      ),
    )
    yield* s.runPrompt("Error finish without tools")

    expect(s.requests).toHaveLength(1)
    expect((yield* s.context).some((message) => message.type === "synthetic")).toBe(false)
    expect(requireAssistant(yield* s.context)).toMatchObject({ finish: "error" })
  })

  scenario("G-17: a refused half-written call keeps its full raw argument text", function* (s) {
    const raw = `{"text":"${"x".repeat(3000)}`
    yield* s.llm.push(
      TestLLM.complete(
        { reason: { normalized: "content-filter" } },
        LLMEvent.toolInputStart({ id: "call-long", name: "echo" }),
        LLMEvent.toolInputDelta({ id: "call-long", name: "echo", text: raw }),
      ),
    )
    yield* s.runPrompt("Long refused arguments").pipe(Effect.flip)

    expect(requireAssistant(yield* s.context).content).toMatchObject([
      Expected.failedTool(
        { id: "call-long" },
        { error: { type: "tool.not-run", message: notRunMessage("content-filter") }, metadata: { received_text: raw } },
      ),
    ])
  })

  scenario("G-18: a duplicate tool call rejects the response and runs nothing", function* (s) {
    yield* s.llm.push(TestLLM.toolCalls(echo("call-twice", "first"), echo("call-twice", "second")))
    expect(yield* s.runPrompt("Duplicate call").pipe(Effect.exit)).toMatchObject({ _tag: "Failure" })

    expect(s.executions).toEqual([])
    expect(requireAssistant(yield* s.context).content).toMatchObject([
      Expected.failedTool({ id: "call-twice" }, { error: { type: "tool.not-run", message: notRunMessage("error") } }),
    ])
  })

  scenario("G-18 negative: distinct calls in an accepted response run in arrival order", function* (s) {
    yield* s.llm.push(TestLLM.toolCalls(echo("call-a", "a"), echo("call-b", "b")), TestLLM.stop())
    yield* s.runPrompt("Two calls")

    expect(s.executions).toEqual(["a", "b"])
  })

  scenario("G-6: an admitted call interrupted while running keeps today's record", function* (s) {
    yield* s.admit("Interrupt admitted tool")
    const tools = yield* s.blockTools()
    yield* s.llm.push(TestLLM.toolCalls(echo("call-admitted", "running")))
    const run = yield* s.resume.pipe(Effect.forkChild)
    yield* tools.started
    yield* s.session.interrupt(sessionID)

    expect(yield* Fiber.await(run)).toMatchObject({ _tag: "Failure" })
    expect(s.executions).toEqual(["running"])
    expect(requireAssistant(yield* s.context).content).toMatchObject([
      Expected.failedTool(
        { id: "call-admitted" },
        { input: { text: "running" }, error: { type: "aborted", message: "Tool execution interrupted" } },
      ),
    ])
  })

  scenario("G-19: restart keeps a held call's stored input without claiming it was not run", function* (s) {
    yield* s.admit("Recover held tool")
    yield* SessionInbox.promote(s.db, s.bus, sessionID, "steer")
    const assistantMessageID = SessionMessage.ID.create()
    yield* s.bus.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID,
      agent: Agent.ID.make("build"),
      model: { id: ID.make("fake-model"), providerID: Provider.ID.make("fake") },
      started: 0,
    })
    yield* s.bus.publish(SessionEvent.Tool.Input.Started, {
      sessionID,
      assistantMessageID,
      id: "call-held",
      name: "echo",
    })
    yield* s.bus.publish(SessionEvent.Tool.Input.Ended, {
      sessionID,
      assistantMessageID,
      id: "call-held",
      text: '{"text":"held"}',
    })
    yield* s.llm.push([])
    yield* s.resume

    expect(s.executions).toEqual([])
    expect((yield* s.context).find((message) => message.type === "assistant")).toMatchObject(
      Expected.assistant({}, [
        Expected.failedTool(
          { id: "call-held" },
          {
            input: { text: "held" },
            error: { type: "aborted", message: "Tool execution interrupted: echo" },
            metadata: { received_input: { text: "held" } },
          },
        ),
      ]),
    )
  })

  const stale = (s: Scenario, called: boolean) =>
    Effect.gen(function* () {
      yield* s.admit("Recover after a crash")
      yield* SessionInbox.promote(s.db, s.bus, sessionID, "steer")
      const assistantMessageID = SessionMessage.ID.create()
      yield* s.bus.publish(SessionEvent.Step.Started, {
        sessionID,
        assistantMessageID,
        agent: Agent.ID.make("build"),
        model: { id: ID.make("fake-model"), providerID: Provider.ID.make("fake") },
        started: 0,
      })
      yield* s.bus.publish(SessionEvent.Tool.Input.Started, {
        sessionID,
        assistantMessageID,
        id: "call-stale",
        name: "echo",
      })
      if (called) {
        yield* s.bus.publish(SessionEvent.Tool.Input.Ended, {
          sessionID,
          assistantMessageID,
          id: "call-stale",
          text: '{"text":"ran"}',
        })
        yield* s.bus.publish(SessionEvent.Tool.Called, {
          sessionID,
          assistantMessageID,
          id: "call-stale",
          input: { text: "ran" },
          executed: false,
        })
      }
      yield* s.llm.push([])
      yield* s.resume
      const assistant = requireAssistant(yield* s.context)
      const tool = assistant.content[0]
      if (tool?.type !== "tool") throw new Error("Expected a tool")
      const state = tool.state
      if (state.status !== "error") throw new Error("Expected a failed tool")
      return { executed: tool.executed, state }
    })

  scenario("G-13 negative: restart keeps today's record for a call that was running", function* (s) {
    const tool = yield* stale(s, true)

    expect(s.executions).toEqual([])
    expect(tool.state).toMatchObject({
      input: { text: "ran" },
      error: { type: "aborted", message: "Tool execution interrupted: echo" },
    })
    expect(tool.state.metadata).toBeUndefined()
  })

  scenario("G-19 negative: restart after an input start alone makes no not-run claim", function* (s) {
    // A hosted `server_tool_use` start is stored exactly like this; the row cannot say which kind it was (F22).
    const tool = yield* stale(s, false)

    expect(tool.executed).toBe(false)
    expect(tool.state.error).toEqual({ type: "aborted", message: "Tool execution interrupted: echo" })
    expect(tool.state.metadata).toBeUndefined()
  })

  for (const accepted of [true, false])
    scenario(
      `G-3${accepted ? " negative" : ""}: ${accepted ? "an accepted" : "a refused"} response ${accepted ? "fires" : "fires no"} tool hooks`,
      function* (s) {
        const hooks = yield* PluginHooks.Service
        const log: string[] = []
        yield* hooks.register("tool", "execute.before", () =>
          Effect.sync(() => log.push(`before(${s.executions.length})`)),
        )
        yield* hooks.register("tool", "execute.after", () =>
          Effect.sync(() => log.push(`after(${s.executions.length})`)),
        )
        yield* s.llm.push(
          TestLLM.complete(
            { reason: { normalized: accepted ? "tool-calls" : "content-filter" } },
            echo("call-hooked", "hooked"),
          ),
          TestLLM.stop(),
        )
        const run = s.runPrompt("Hooked call")
        if (accepted) yield* run
        else yield* run.pipe(Effect.flip)

        // The dispatcher (hooks, permission, question, subagent launch) is reached only through an admitted call.
        expect(log).toEqual(accepted ? ["before(0)", "after(1)"] : [])
        expect(s.executions).toEqual(accepted ? ["hooked"] : [])
      },
    )

  for (const accepted of [true, false])
    scenario(
      `G-5${accepted ? "" : " negative"}: a hosted call in ${accepted ? "an accepted" : "a refused"} response keeps today's record`,
      function* (s) {
        yield* s.llm.push(
          TestLLM.complete(
            { reason: { normalized: accepted ? "tool-calls" : "content-filter" } },
            hostedCall("call-hosted", "query"),
            LLMEvent.toolResult({
              id: "call-hosted",
              name: "web_search",
              result: { type: "text", value: "found" },
              providerExecuted: true,
            }),
            echo("call-local", "local"),
            // A hosted call still streaming its input when the response ends is upstream's to settle, never "not run".
            ...(accepted
              ? []
              : [
                  LLMEvent.toolInputStart({ id: "call-hosted-partial", name: "web_search", providerExecuted: true }),
                  LLMEvent.toolInputDelta({ id: "call-hosted-partial", name: "web_search", text: '{"query":"par' }),
                ]),
          ),
          TestLLM.stop(),
        )
        const run = s.runPrompt("Hosted and local")
        if (accepted) yield* run
        else yield* run.pipe(Effect.flip)

        const assistant = (yield* s.context).find((message) => message.type === "assistant")
        const states =
          assistant?.type === "assistant"
            ? assistant.content.flatMap((part) =>
                part.type === "tool"
                  ? [[part.id, part.state.status, part.state.status === "error" ? part.state.error.type : undefined]]
                  : [],
              )
            : []
        expect(states.slice(0, 2)).toEqual([
          ["call-hosted", "completed", undefined],
          accepted ? ["call-local", "completed", undefined] : ["call-local", "error", "tool.not-run"],
        ])
        if (!accepted) {
          expect(states).toHaveLength(3)
          // Settled by upstream's refusal path as an ordinary error, not left streaming and not "not run".
          expect(states[2]).toEqual(["call-hosted-partial", "error", "provider.content-filter"])
        }
        // The hosted call's record is today's in both cases: executed by the provider, with its input and result.
        const hosted =
          assistant?.type === "assistant"
            ? assistant.content.find((part) => part.type === "tool" && part.id === "call-hosted")
            : undefined
        expect(hosted).toMatchObject({ executed: true, state: { status: "completed", input: { query: "query" } } })
        expect(JSON.stringify(hosted)).toContain("found")
        expect(s.executions).toEqual(accepted ? ["local"] : [])
        if (!assistant) throw new Error("Expected assistant")
        // The hosted call is called at receipt, mid-stream; the local call only after the stream ends.
        const types = (yield* s.db
          .select({ type: EventTable.type, data: EventTable.data })
          .from(EventTable)
          .where(eq(EventTable.aggregate_id, sessionID))
          .orderBy(asc(EventTable.seq))
          .all()
          .pipe(Effect.orDie))
          .filter((event) => event.data.assistantMessageID === assistant.id)
          .map((event) =>
            event.type === "session.tool.called.1" ? `called:${(event.data as { id: string }).id}` : event.type,
          )
        expect(types.indexOf("called:call-hosted")).toBeLessThan(types.indexOf("session.step.streamed.1"))
        if (accepted)
          expect(types.indexOf("called:call-local")).toBeGreaterThan(types.indexOf("session.step.streamed.1"))
        else expect(types).not.toContain("called:call-local")
      },
    )

  scenario(
    "G-5 negative: a hosted call still streaming when a response ends without a finish keeps upstream's record",
    function* (s) {
      yield* s.llm.push([
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolInputStart({ id: "call-hosted-partial", name: "web_search", providerExecuted: true }),
        LLMEvent.toolInputDelta({ id: "call-hosted-partial", name: "web_search", text: '{"query":"par' }),
      ])
      // Upstream ends the turn with its missing-result failure; under the gate it is not retried as a rejected call.
      expect((yield* s.runPrompt("Hosted without a finish").pipe(Effect.flip)).message).toBe(
        "Provider did not return a tool result",
      )

      expect(s.requests).toHaveLength(1)
      expect(requireAssistant(yield* s.context).content).toMatchObject([
        Expected.failedTool({ id: "call-hosted-partial" }, { error: { type: "tool.result-missing" } }),
      ])
    },
  )

  scenario(
    "G-8: a transport failure after a call settles it, continues on a new assistant, and never runs it",
    function* (s) {
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "retry", (event) =>
        Effect.sync(() => {
          event.decision = { retry: true, delay: 0 }
        }),
      )
      const failure = new AIError({
        reason: new TransportError({ message: "timeout", operation: "read", transport: "http", code: "Timeout" }),
      })
      yield* s.llm.push(
        TestLLM.toolCall("call-first", "echo", { text: "first" }),
        TestLLM.failAfter(failure, LLMEvent.stepStart({ index: 0 }), echo("call-held", "never")),
        TestLLM.text("Continued", "text-continued"),
      )
      yield* s.runPrompt("Fail after a call")

      // Control: the completed earlier step's call ran and keeps its result.
      expect(s.executions).toEqual(["first"])
      const assistants = (yield* s.context).filter((message) => message.type === "assistant")
      expect(assistants).toHaveLength(3)
      expect(new Set(assistants.map((message) => message.id)).size).toBe(3)
      expect(assistants[0]).toMatchObject(Expected.assistant({}, [Expected.completedTool({ id: "call-first" }, {})]))
      expect(assistants[1]).toMatchObject(
        Expected.assistant({}, [
          Expected.failedTool(
            { id: "call-held", executed: false },
            { input: { text: "never" }, error: { type: "tool.not-run", message: notRunMessage("error") } },
          ),
        ]),
      )
      expect(assistants[2]).toMatchObject(Expected.assistant({ finish: "stop" }, [Expected.text("Continued")]))
      // Upstream's incomplete-stream continuation sits between the failed attempt and the new assistant.
      const context = yield* s.context
      const continuation = context.findIndex(
        (message) =>
          message.type === "synthetic" &&
          message.text ===
            "The previous response was interrupted. Continue from where you left off without repeating completed content.",
      )
      const position = (id: string) => context.findIndex((message) => message.id === id)
      expect(continuation).toBeGreaterThan(position(assistants[1]!.id))
      expect(continuation).toBeLessThan(position(assistants[2]!.id))
    },
  )
})
describe("content-filter recovery (CP-ocp-053)", () => {
  const PAIR = { models: { "fake/fake-model": "fake/replacement" } }
  const configure = (setting: SessionContentFilter.Setting) =>
    Effect.gen(function* () {
      const filter = yield* SessionContentFilter.Service
      yield* filter.transform((editor) => editor.configure(setting))
    })
  let refusals = 0
  const refusal = (text = "Refused text") => {
    const id = `text-refused-${++refusals}`
    return TestLLM.complete(
      { reason: { normalized: "content-filter", category: "cyber" } },
      LLMEvent.textStart({ id }),
      LLMEvent.textDelta({ id, text }),
      LLMEvent.textEnd({ id }),
    )
  }
  const blocked = (action: string) =>
    `The response was blocked by the provider's content filter. ${action} Category: cyber.`
  const NOTICE =
    "Anthropic's content filter blocked your last response (category: cyber), so it was discarded. Continue working, using your discretion to stay productive while avoiding further blocks."
  const records = (s: Scenario) =>
    s.context.pipe(
      Effect.map((messages) =>
        messages.flatMap((message) =>
          message.type === "synthetic" && message.metadata?.content_filter !== undefined ? [message] : [],
        ),
      ),
    )
  const assistantErrors = (s: Scenario) =>
    s.context.pipe(
      Effect.map((messages) =>
        messages.flatMap((message) => (message.type === "assistant" ? [message.error?.message] : [])),
      ),
    )
  const requestedModels = (s: Scenario) => s.requests.map((request) => String(request.model.id))
  const requestTexts = (request: LLMRequest | undefined) => JSON.stringify(request?.messages ?? [])

  scenario(
    "CP097 M1b: the actual owners node enrolls on the serving fallback rather than the selected model",
    function* (s) {
      yield* configure({ ...PAIR, repeat: 1 })
      const owners = yield* ContextOwners.Service
      const seen: Array<{ sessionID: Session.ID; agent: Agent.ID; model: Model.Ref }> = []
      yield* owners.register(
        "icm",
        ContextFixture.registration({
          labels: contextTemplate,
          owns: (id, agent, model) =>
            Effect.sync(() => {
              seen.push({ sessionID: id, agent, model })
              return model.id === "replacement"
            }),
        }),
      )
      const selected = (yield* s.session.get(sessionID))?.model
      yield* s.admit("CP097 enroll only when the fallback actually serves")
      yield* s.llm.push(refusal(), TestLLM.text("Recovered through the actual owner node", "cp097-owner"))
      yield* s.resume
      expect(requestedModels(s)).toEqual(["fake-model", "replacement"])
      expect(seen.map((entry) => String(entry.model.id))).toEqual(["fake-model", "replacement"])
      expect(seen.every((entry) => entry.sessionID === sessionID && entry.agent === "build")).toBe(true)
      expect((yield* s.session.get(sessionID))?.model).toEqual(selected)
      const state = yield* ContextStore.session(s.db, sessionID)
      expect(state?.owner).toBe("icm")
      expect(state?.template).toEqual(contextTemplate)
      const tag = contextTemplate.open + contextTemplate.prefix
      expect(requestTexts(s.requests[0]).includes(tag)).toBe(false)
      expect(requestTexts(s.requests[1]).includes(tag)).toBe(true)
    },
  )

  scenario("T-23 content-filter recovery's new response admits waiting notices under refuse", function* (s) {
    yield* configure({ ...PAIR, repeat: 1 })
    s.notices = { default: "refuse" }
    s.replacementNotices = { default: "refuse" }
    const hooks = yield* PluginHooks.Service
    const seen: Array<SessionMessage.ID | undefined> = []
    yield* hooks.register("session", "context", (event) =>
      Effect.gen(function* () {
        seen.push(event.assistantMessageID)
        if (seen.length !== 1) return
        s.systemBaseline = "Instruction changed at content-filter recovery"
        yield* s.session.synthetic({
          sessionID,
          text: "Notice waiting at content-filter recovery",
          metadata: { stored_notice: { producer: "fixture", key: "filter-recovery", kind: "event" } },
        })
      }).pipe(Effect.orDie),
    )
    yield* s.llm.push(refusal(), TestLLM.text("Fallback recovered", "new-response"))
    yield* s.runPrompt("Recover on another refusing model")
    expect(seen).toHaveLength(2)
    expect(seen[0]).toBeDefined()
    expect(seen[1]).not.toBe(seen[0])
    expect(requestTexts(s.requests[0])).not.toContain("Notice waiting at content-filter recovery")
    expect(requestTexts(s.requests[1])).toContain("Notice waiting at content-filter recovery")
    expect(requestTexts(s.requests[1])).toContain("Instruction changed at content-filter recovery")
    expect(requestTexts(s.requests[1])).not.toContain("Refused text")
  })

  for (const [selected, served] of [
    ["refuse", "allow"],
    ["allow", "refuse"],
  ] as const)
    scenario(`CP075 T-1 fallback changes notice policy from ${selected} to ${served}`, function* (s) {
      s.notices = { requestOnly: selected }
      // CP-ocp-108: a plugin default can only tighten, so the fallback's allow is the user's opt-in.
      s.replacementNotices = served === "allow" ? { requestOnly: "allow" } : { default: "refuse" }
      yield* configure({ ...PAIR, repeat: 1 })
      const policies: unknown[] = []
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "context", (event) =>
        Effect.sync(() => {
          policies.push(event.notices)
          event.tail?.push(Message.user("fallback policy tail"))
        }),
      )
      yield* s.llm.push(refusal(), TestLLM.text("Fallback policy response", "policy-fallback"))
      yield* s.runPrompt("Use the actual serving model policy")
      expect(requestedModels(s)).toEqual(["fake-model", "replacement"])
      expect(policies).toEqual([
        { requestOnly: selected, source: "user" },
        { requestOnly: served, source: served === "allow" ? "user" : "plugin" },
      ])
      expect(s.requests.map((request) => request.messages.some(requestOnly))).toEqual([
        selected === "allow",
        served === "allow",
      ])
    })

  scenario("R-1: three retries, then the fourth refusal switches to the fallback, which answers", function* (s) {
    yield* configure(PAIR)
    const toasts = yield* s.bus
      .subscribe(TuiEvent.ToastShow)
      .pipe(Stream.take(4), Stream.runCollect, Effect.forkScoped({ startImmediately: true }))
    yield* s.llm.push(refusal(), refusal(), refusal(), refusal(), TestLLM.text("Fallback answer", "text-fallback"))
    yield* s.runPrompt("Do the work")

    expect(requestedModels(s)).toEqual(["fake-model", "fake-model", "fake-model", "fake-model", "replacement"])
    expect(yield* assistantErrors(s)).toEqual([
      blocked("Retrying automatically (1 of 3)."),
      blocked("Retrying automatically (2 of 3)."),
      blocked("Retrying automatically (3 of 3)."),
      blocked("Continuing this turn on replacement."),
      undefined,
    ])
    const stored = yield* records(s)
    expect(stored.map((row) => (row.metadata?.content_filter as { action: string }).action)).toEqual([
      "retry",
      "retry",
      "retry",
      "switch",
    ])
    expect(stored.every((row) => row.text === NOTICE)).toBe(true)
    expect(stored.every((row) => SessionNotice.is(row))).toBe(true)
    // Refused content is never sent again; the notice is.
    for (const request of s.requests.slice(1)) expect(requestTexts(request)).not.toContain("Refused text")
    expect(requestTexts(s.requests[1])).toContain("Anthropic's content filter blocked your last response")
    expect(Array.from(yield* Fiber.join(toasts)).map((event) => event.data.message)).toEqual([
      "build: Anthropic's content filter blocked fake-model. Retrying (1 of 3).",
      "build: Anthropic's content filter blocked fake-model. Retrying (2 of 3).",
      "build: Anthropic's content filter blocked fake-model. Retrying (3 of 3).",
      "build: Anthropic's content filter blocked fake-model. Continuing on replacement.",
    ])
    // The user's selection is unchanged: the fallback serves by a load-time override (P-5).
    expect((yield* s.context).some((message) => message.type === "model-switched")).toBe(false)
  })

  scenario("R-1 negative: three refusals then a success stay on the selected model", function* (s) {
    yield* configure(PAIR)
    yield* s.llm.push(refusal(), refusal(), refusal(), TestLLM.text("Recovered", "text-recovered"))
    yield* s.runPrompt("Do the work")

    expect(requestedModels(s)).toEqual(["fake-model", "fake-model", "fake-model", "fake-model"])
    expect((yield* records(s)).map((row) => (row.metadata?.content_filter as { action: string }).action)).toEqual([
      "retry",
      "retry",
      "retry",
    ])
  })

  // ACF: CP-ocp-097 C1. A refused response is never sent again, so a reading taken from it anchors no row of the next
  // request. An owner that adds what follows its reading then counts the whole request on top of the refused
  // attempt's own size, and Core fits the output limit to that figure (ICM trace 2026-11-21, max_tokens 1024 on
  // 1M-window retries).
  for (const next of ["retry", "fallback"] as const)
    scenario(
      `C1 the ${next} after a refusal reads the last kept response, so its output limit follows the real context`,
      function* (s) {
        yield* configure(next === "retry" ? PAIR : { ...PAIR, repeat: 1 })
        const owners = yield* ContextOwners.Service
        const readings: Array<Reading | undefined> = []
        const anchored: boolean[] = []
        const GROWTH = 160_000
        yield* owners.register(
          "icm",
          ContextFixture.registration({
            hooks: {
              ...ContextFixture.hooks,
              preRender: (facts) => Effect.sync(() => void readings.push(facts.reading)),
              // An owner's arithmetic: its reading's measured size plus what was added after that row.
              project: (input) =>
                Effect.sync(() => {
                  const reading = readings.at(-1)
                  if (reading)
                    anchored.push([...input.sources.values()].some((item) => item.row === reading.assistantMessageID))
                  const tokens = reading?.tokens
                  const measured = tokens ? tokens.input + tokens.cache.read + tokens.cache.write + tokens.output : 0
                  return { figure: measured + GROWTH, overTrigger: false }
                }),
            },
          }),
        )
        const id = "text-refused-measured"
        yield* s.llm.push(
          TestLLM.textWithUsage("Kept answer", "text-kept", 20_000),
          // The refused attempt measured a near-full window: 190,000 of the 200,000-token context.
          TestLLM.complete(
            {
              reason: { normalized: "content-filter", category: "cyber" },
              usage: { inputTokens: 190_000, nonCachedInputTokens: 190_000 },
            },
            LLMEvent.textStart({ id }),
            LLMEvent.textDelta({ id, text: "Refused text" }),
            LLMEvent.textEnd({ id }),
          ),
          TestLLM.text("Recovered", "text-recovered"),
        )
        yield* s.runPrompt("First")
        yield* s.runPrompt("Second")

        expect(requestedModels(s)).toEqual([
          "fake-model",
          "fake-model",
          next === "retry" ? "fake-model" : "replacement",
        ])
        const assistants = (yield* s.context).filter((message) => message.type === "assistant")
        expect(assistants).toHaveLength(3)
        const [kept, refused] = assistants
        // The stimulus took effect: the refused row is stored with its own usage, and the retry request leaves it out.
        expect(SessionRecentText.refused(refused!)).toBe(true)
        expect(refused!.tokens?.input).toBe(190_000)
        expect(s.requests[2]!.messages.some((message) => message.id === refused!.id)).toBe(false)
        expect(readings.map((reading) => reading?.assistantMessageID)).toEqual([undefined, kept!.id, kept!.id])
        // Each reading's row is in the request the owner projected.
        expect(anchored).toEqual([true, true])
        // 200,000 × 0.99 − (20,000 + 160,000) = 18,000, under the 32,000 default; with no reading yet the first
        // request keeps 32,000. The refused reading gave 190,000 + 160,000, past the window: 1,024.
        expect(s.requests.map((request) => request.maxTokens)).toEqual([32_000, 18_000, 18_000])
      },
    )

  scenario("R-2: the next real prompt returns a first fallback to the selected model", function* (s) {
    yield* configure({ ...PAIR, repeat: 1 })
    yield* s.llm.push(
      refusal(),
      TestLLM.text("Fallback answer", "text-fallback"),
      TestLLM.text("Primary", "text-primary"),
    )
    yield* s.runPrompt("First")
    yield* s.runPrompt("Second")

    expect(requestedModels(s)).toEqual(["fake-model", "replacement", "fake-model"])
  })

  scenario("R-5: a retry-only model ends the turn at the fourth refusal", function* (s) {
    yield* configure({ models: {}, retry_only: ["fake/fake-model"] })
    yield* s.llm.push(refusal(), refusal(), refusal(), refusal())
    const error = yield* s.runPrompt("Do the work").pipe(Effect.flip)

    expect(error.message).toBe(
      "The response was blocked by the provider's content filter. fake-model has no fallback model, so the turn ends: it was blocked 4 times and its automatic retries are used up. Assess how to proceed. Category: cyber.",
    )
    expect(requestedModels(s)).toEqual(["fake-model", "fake-model", "fake-model", "fake-model"])
    expect((yield* records(s)).length).toBe(3)
  })

  scenario("R-6: a refusal of the serving fallback ends the turn", function* (s) {
    yield* configure({ ...PAIR, repeat: 1 })
    yield* s.llm.push(refusal(), refusal())
    const error = yield* s.runPrompt("Do the work").pipe(Effect.flip)

    expect(error.message).toBe(
      "The response was blocked by the provider's content filter. replacement was already the fallback for fake-model, so the turn ends. Category: cyber.",
    )
    expect(requestedModels(s)).toEqual(["fake-model", "replacement"])
  })

  scenario(
    "R-9 and R-13: with no plan, upstream's text ends the turn and the refused text is not replayed",
    function* (s) {
      yield* s.llm.push(refusal())
      expect((yield* s.runPrompt("Blocked").pipe(Effect.flip)).message).toBe("Provider blocked the response (cyber)")
      yield* s.llm.push(TestLLM.text("Next", "text-next"))
      yield* s.runPrompt("Again")

      expect((yield* records(s)).length).toBe(0)
      expect(requestTexts(s.requests[1])).not.toContain("Refused text")
      expect(requestTexts(s.requests[1])).toContain("Again")
    },
  )

  // A provider can refuse by failing the stream with its typed content-policy error after text has streamed (for
  // example the OpenAI-compatible error event, `ai/src/protocols/openai-chat.ts:1015-1025`). The step then stores
  // finish `error` with error `provider.content-filter`; that text is refused content too and is never sent again
  // (CP-053 §3.7; CP-065 slice-3 audit M1). Paired with an ordinary error and an accepted answer.
  const failedAfterText = (reason: AIError["reason"], text: string) =>
    TestLLM.failAfter(
      new AIError({ reason }),
      LLMEvent.stepStart({ index: 0 }),
      LLMEvent.textStart({ id: `text-${text}` }),
      LLMEvent.textDelta({ id: `text-${text}`, text }),
    )
  for (const variant of ["typed refusal", "ordinary failure"] as const) {
    const refusedForm = variant === "typed refusal"
    scenario(
      `a stream that fails with ${refusedForm ? "the typed content-filter error" : "an ordinary provider error"} after text ${refusedForm ? "is not" : "is still"} replayed`,
      function* (s) {
        yield* s.llm.push(
          failedAfterText(
            refusedForm
              ? new ContentPolicyError({ message: "Request declined by the content policy" })
              : new InvalidProviderOutputError({ message: "Malformed provider output" }),
            "Streamed before the failure",
          ),
        )
        yield* s.runPrompt("Blocked").pipe(Effect.flip)
        const failed = (yield* s.context).find((message) => message.type === "assistant")
        expect(failed).toMatchObject({
          type: "assistant",
          finish: "error",
          error: { type: refusedForm ? "provider.content-filter" : "provider.invalid-output" },
          content: [Expected.text("Streamed before the failure")],
        })
        expect(SessionRecentText.refused(failed!)).toBe(refusedForm)
        yield* s.llm.push(TestLLM.text("Next", "text-next"))
        yield* s.runPrompt("Again")

        if (refusedForm) expect(requestTexts(s.requests[1])).not.toContain("Streamed before the failure")
        else expect(requestTexts(s.requests[1])).toContain("Streamed before the failure")
        expect(requestTexts(s.requests[1])).toContain("Again")
        // The kept text a summary compaction stores, and title context, read the same predicate.
        expect(SessionRecentText.messageToText(failed!)).toBe(
          refusedForm ? "" : "[Assistant]: Streamed before the failure",
        )
      },
    )
  }

  // The recorded boundary (CP-053 §3.7, revision row 0.11): recovery answers only the content-filter finish. A typed
  // content-policy failure ends the turn as upstream does, even on a model with a configured fallback and even after
  // output, because the error does not tell a rejected request from a blocked reply. Its content is still not replayed.
  for (const output of [false, true]) {
    scenario(
      `a typed content-filter failure ${output ? "after" : "before"} output on a configured model ends the turn without recovery`,
      function* (s) {
        yield* configure(PAIR)
        const failure = new AIError({
          reason: new ContentPolicyError({ message: "Request declined by the content policy" }),
        })
        yield* s.llm.push(
          output
            ? failedAfterText(failure.reason, "Streamed before the block")
            : TestLLM.failAfter(failure, LLMEvent.stepStart({ index: 0 })),
        )
        expect((yield* s.runPrompt("Blocked").pipe(Effect.flip)).message).toContain(
          "Request declined by the content policy",
        )

        // No retry (ContentPolicy is not retryable by default), no recovery record, no switch to the fallback.
        expect(requestedModels(s)).toEqual(["fake-model"])
        expect((yield* records(s)).length).toBe(0)
        expect((yield* s.context).some((message) => message.type === "model-switched")).toBe(false)

        // The next prompt is served by the selection with its content left out.
        yield* s.llm.push(TestLLM.text("Next", "text-next"))
        yield* s.runPrompt("Again")
        expect(requestedModels(s)).toEqual(["fake-model", "fake-model"])
        expect(requestTexts(s.requests[1])).not.toContain("Streamed before the block")
        expect(userTexts(s.requests[1]!)).toEqual(["Blocked", "Again"])
      },
    )
  }

  scenario("an accepted answer's text is replayed beside an excluded typed refusal", function* (s) {
    yield* s.llm.push(TestLLM.text("Accepted answer", "text-accepted"))
    yield* s.runPrompt("First")
    yield* s.llm.push(
      failedAfterText(new ContentPolicyError({ message: "Request declined by the content policy" }), "Refused part"),
    )
    yield* s.runPrompt("Blocked").pipe(Effect.flip)
    yield* s.llm.push(TestLLM.text("Next", "text-next"))
    yield* s.runPrompt("Again")

    expect(requestTexts(s.requests[2])).toContain("Accepted answer")
    expect(requestTexts(s.requests[2])).not.toContain("Refused part")
    const accepted = (yield* s.context).find((message) => message.type === "assistant")
    expect(SessionRecentText.refused(accepted!)).toBe(false)
  })

  scenario("R-15: a steered prompt that arrives during a refused attempt is answered instead", function* (s) {
    yield* configure(PAIR)
    yield* s.admit("First")
    const late = Stream.fromEffect(
      s.session.prompt({ sessionID, text: "Newer", resume: false }).pipe(Effect.orDie),
    ).pipe(Stream.drain)
    yield* s.llm.push(Stream.concat(late, Stream.fromIterable(refusal())), TestLLM.text("Answered", "text-answered"))
    yield* s.resume

    expect(yield* assistantErrors(s)).toEqual([blocked("Continuing with the newer message."), undefined])
    expect((yield* records(s)).length).toBe(0)
    expect(requestedModels(s)).toEqual(["fake-model", "fake-model"])
    expect(userTexts(s.requests[1]!)).toEqual(["First", "Newer"])
  })

  scenario("R-15 negative: a stored notice waiting during a refused attempt is not newer input", function* (s) {
    yield* configure(PAIR)
    yield* s.admit("First")
    const late = Stream.fromEffect(
      s.session
        .synthetic({
          sessionID,
          text: "A plugin notice",
          metadata: { stored_notice: { producer: "sams", key: "changes:1", kind: "event" } },
        })
        .pipe(Effect.orDie),
    ).pipe(Stream.drain)
    yield* s.llm.push(Stream.concat(late, Stream.fromIterable(refusal())), TestLLM.text("Retried", "text-retried"))
    yield* s.resume

    expect(yield* assistantErrors(s)).toEqual([blocked("Retrying automatically (1 of 3)."), undefined])
    expect((yield* records(s)).length).toBe(1)
    // The waiting notice reaches the retry request (CP-ocp-060 in-step delivery).
    expect(requestTexts(s.requests[1])).toContain("A plugin notice")
  })

  // Audit I4: the provider's content-filter finish decides the step even if reading the stream fails afterwards.
  scenario("a refusal finished before a read failure still recovers", function* (s) {
    yield* configure(PAIR)
    yield* s.llm.push(TestLLM.failAfter(providerUnavailable(), ...refusal()), TestLLM.text("Retried", "text-retried"))
    yield* s.runPrompt("Do the work")

    expect(yield* assistantErrors(s)).toEqual([blocked("Retrying automatically (1 of 3)."), undefined])
    expect((yield* records(s)).length).toBe(1)
    expect(requestedModels(s)).toEqual(["fake-model", "fake-model"])
    expect(requestTexts(s.requests[1])).not.toContain("Refused text")
  })

  scenario(
    "with no plan, a refusal before a read failure ends the turn as upstream and is not replayed",
    function* (s) {
      yield* s.llm.push(TestLLM.failAfter(providerUnavailable(), ...refusal()))
      yield* s.runPrompt("Blocked").pipe(Effect.flip)
      yield* s.llm.push(TestLLM.text("Next", "text-next"))
      yield* s.runPrompt("Again")

      expect((yield* records(s)).length).toBe(0)
      expect(requestedModels(s)).toEqual(["fake-model", "fake-model"])
      expect(requestTexts(s.requests[1])).not.toContain("Refused text")
    },
  )
  scenario("R-22: the retry hook names the serving fallback while the selection stays", function* (s) {
    yield* configure({ ...PAIR, repeat: 1 })
    const hooks = yield* PluginHooks.Service
    const models: string[] = []
    yield* hooks.register("session", "retry", (event) =>
      Effect.sync(() => {
        models.push(String(event.model.id))
        event.decision = { retry: true, delay: 0 }
      }),
    )
    yield* s.llm.push(refusal(), Stream.fail(providerUnavailable()), TestLLM.text("Fallback", "text-fallback"))
    yield* s.runPrompt("Do the work")

    expect(models).toEqual(["replacement"])
    expect(requestedModels(s)).toEqual(["fake-model", "replacement", "replacement"])
  })

  // R-21: history is read for the serving model, so a primary's native window never replays to its fallback.
  scenario("R-21: a fallback reads the original transcript, not the primary's native window", function* (s) {
    s.currentModel = LanguageModel.make({ id: "native-primary", provider: "openai", route: OpenAIResponses.route })
    modelLimits.set("native-primary", { context: 11_000, output: 1_000 })
    s.compaction = { type: "native" }
    s.replacementCompaction = { type: "summary" }
    yield* configure({ models: { "openai/native-primary": "fake/replacement" }, repeat: 1 })
    yield* s.llm.push(TestLLM.textWithUsage("Earlier answer", "before-native", 10_000))
    yield* s.runPrompt("First real request")
    yield* s.llm.push(
      CompactionCheckpointResponse.make({
        responseID: "resp_primary_window",
        checkpoint: { type: "compaction", provider: s.currentModel.provider, encrypted: "primary-window" },
      }),
      TestLLM.text("After native", "after-native"),
    )
    yield* s.runPrompt("Second real request")
    expect((yield* s.messages).filter(SessionHistory.isNativeCompaction)).toHaveLength(1)
    s.requests.length = 0

    yield* s.llm.push(refusal(), TestLLM.text("Fallback answer", "text-fallback"))
    yield* s.runPrompt("Third real request")

    expect(requestedModels(s)).toEqual(["native-primary", "replacement"])
    // Control: the primary still replays its own window in place of the assistant output it stands for.
    expect(requestTexts(s.requests[0])).toContain('"encrypted":"primary-window"')
    expect(requestTexts(s.requests[0])).not.toContain("Earlier answer")
    // The fallback cannot replay that window, so it reads the transcript the window stood for.
    expect(requestTexts(s.requests[1])).not.toContain("primary-window")
    expect(userTexts(s.requests[1]!)).toEqual(
      expect.arrayContaining(["First real request", "Second real request", "Third real request"]),
    )
    expect(requestTexts(s.requests[1])).toContain("Earlier answer")
    expect(requestTexts(s.requests[1])).not.toContain("Refused text")
  })

  const nativeModel = (id: string) => LanguageModel.make({ id, provider: "openai", route: OpenAIResponses.route })
  const compactionRows = (s: Scenario) =>
    s.messages.pipe(Effect.map((messages) => messages.filter((message) => message.type === "compaction")))

  // Review A2: a native window is bound to its model ID as well as its provider.
  scenario(
    "R-21: a same-provider fallback with another model ID reads the transcript, not the primary's window",
    function* (s) {
      s.currentModel = nativeModel("native-primary")
      s.fallbackModel = nativeModel("native-fallback")
      modelLimits.set("native-primary", { context: 11_000, output: 1_000 })
      s.compaction = { type: "native" }
      s.replacementCompaction = { type: "native" }
      yield* configure({ models: { "openai/native-primary": "openai/native-fallback" }, repeat: 1 })
      yield* s.llm.push(TestLLM.textWithUsage("Earlier answer", "before-native", 10_000))
      yield* s.runPrompt("First real request")
      yield* s.llm.push(
        CompactionCheckpointResponse.make({
          responseID: "resp_primary_window",
          checkpoint: { type: "compaction", provider: s.currentModel.provider, encrypted: "primary-window" },
        }),
        TestLLM.text("After native", "after-native"),
      )
      yield* s.runPrompt("Second real request")
      expect((yield* s.messages).filter(SessionHistory.isNativeCompaction)).toHaveLength(1)
      s.requests.length = 0

      yield* s.llm.push(refusal(), TestLLM.text("Fallback answer", "text-fallback"))
      yield* s.runPrompt("Third real request")

      expect(requestedModels(s)).toEqual(["native-primary", "native-fallback"])
      expect(requestTexts(s.requests[0])).toContain('"encrypted":"primary-window"')
      expect(requestTexts(s.requests[0])).not.toContain("Earlier answer")
      // Same provider, both native-capable: only the model ID keeps the window from replaying.
      expect(requestTexts(s.requests[1])).not.toContain("primary-window")
      expect(requestTexts(s.requests[1])).toContain("Earlier answer")
      expect(requestTexts(s.requests[1])).not.toContain("Refused text")
    },
  )

  // Review A2: a native-capable fallback compacts natively under its own name, replays that window itself,
  // and a primary returned by the next real prompt reads the transcript the window stood for.
  scenario(
    "R-21/R-12: a native fallback writes its own window, replays it, and a returned primary expands it",
    function* (s) {
      s.fallbackModel = nativeModel("native-fallback")
      s.replacementCompaction = { type: "native" }
      // Upstream ignores a compaction agent's model in native mode; the serving model writes the window.
      const agents = yield* Agent.Service
      yield* agents.transform((editor) =>
        editor.update(Agent.ID.make("compaction"), (agent) => {
          agent.model = Model.Ref.make({ providerID: Provider.ID.make("fake"), id: Model.ID.make("fake-model") })
        }),
      )
      yield* configure({ models: { "fake/fake-model": "openai/native-fallback" }, repeat: 1 })
      yield* s.llm.push(refusal(), TestLLM.text("Fallback one", "fallback-one"))
      yield* s.runPrompt("First real request")

      // Manual compaction while the first episode's fallback still serves (a control item does not return a root).
      yield* s.session.compact({ sessionID })
      yield* s.llm.push(
        CompactionCheckpointResponse.make({
          responseID: "resp_fallback_window",
          checkpoint: { type: "compaction", provider: s.fallbackModel!.provider, encrypted: "fallback-window" },
        }),
      )
      yield* s.resume
      const rows = yield* compactionRows(s)
      expect(rows).toMatchObject([
        { status: "completed", reason: "manual", model: { providerID: "openai", id: "native-fallback" } },
      ])
      expect(rows.filter(SessionHistory.isNativeCompaction)).toHaveLength(1)

      // A continuation that is not a real prompt keeps the fallback, which replays its own window.
      s.requests.length = 0
      yield* s.llm.push(TestLLM.text("Fallback two", "fallback-two"))
      yield* s.session.synthetic({ sessionID, text: "Continue the task.", resume: false })
      yield* s.resume
      yield* s.llm.push(TestLLM.text("Primary three", "primary-three"))
      yield* s.runPrompt("Second real request")

      expect(requestedModels(s)).toEqual(["native-fallback", "fake-model"])
      expect(requestTexts(s.requests[0])).toContain('"encrypted":"fallback-window"')
      expect(requestTexts(s.requests[0])).not.toContain("Fallback one")
      // The returned primary cannot replay the fallback's window; it reads the original conversation instead.
      expect(requestTexts(s.requests[1])).not.toContain("fallback-window")
      expect(userTexts(s.requests[1]!)).toEqual(
        expect.arrayContaining(["First real request", "Continue the task.", "Second real request"]),
      )
      expect(requestTexts(s.requests[1])).toContain("Fallback one")
      expect(requestTexts(s.requests[1])).toContain("Fallback two")
      expect(requestTexts(s.requests[1])).not.toContain("Refused text")
    },
  )

  // R-12: compaction while the fallback serves follows the fallback's window and is written by it (DD-1 B),
  // unless a compaction agent names its own model.
  const bigPrimary = testModel("big-primary", { context: 1_000_000, output: 32_000 })
  const BIG_PAIR = { models: { "fake/big-primary": "fake/replacement" }, repeat: 1 }
  const SUMMARY = "## Objective\n- Retained summary"
  const compactions = (s: Scenario) =>
    s.messages.pipe(Effect.map((messages) => messages.filter((message) => message.type === "compaction")))

  scenario(
    "R-12: automatic compaction triggers on the serving fallback's window and the fallback writes it",
    function* (s) {
      s.currentModel = bigPrimary
      yield* configure(BIG_PAIR)
      yield* s.llm.push(TestLLM.textWithUsage("History", "history", 199_000))
      yield* s.runPrompt("Earlier question")
      s.requests.length = 0

      yield* s.llm.push(refusal(), TestLLM.text(SUMMARY, "summary"), TestLLM.text("After compaction", "after"))
      yield* s.runPrompt("Next")

      // The primary's 1M window does not trigger; once the fallback serves, its 200K window does.
      expect(requestedModels(s)).toEqual(["big-primary", "replacement", "replacement"])
      expect(userTexts(s.requests[1]!).at(-1)).toBe(SessionCompaction.buildPrompt(false))
      expect(yield* compactions(s)).toMatchObject([{ status: "completed", reason: "auto" }])
      // A completed compaction is not a return: the first fallback still serves the rest of the turn.
      expect(requestTexts(s.requests[2])).toContain("Retained summary")

      // Review A4: the next real prompt returns this first-episode root, and the primary reads the fallback's summary.
      yield* s.llm.push(TestLLM.text("Primary again", "primary-again"))
      yield* s.runPrompt("Back to work")
      expect(requestedModels(s)).toEqual(["big-primary", "replacement", "replacement", "big-primary"])
      expect(yield* compactions(s)).toMatchObject([
        { status: "completed", reason: "auto", model: { providerID: "fake", id: "replacement" } },
      ])
      expect(requestTexts(s.requests[3])).toContain("Retained summary")
      expect(requestTexts(s.requests[3])).toContain("After compaction")
      expect(userTexts(s.requests[3]!).at(-1)).toBe("Back to work")
      expect(requestTexts(s.requests[3])).not.toContain("Refused text")
    },
  )

  scenario("R-12 negative: the same history on the primary does not compact", function* (s) {
    s.currentModel = bigPrimary
    yield* configure(BIG_PAIR)
    yield* s.llm.push(TestLLM.textWithUsage("History", "history", 199_000))
    yield* s.runPrompt("Earlier question")
    s.requests.length = 0

    yield* s.llm.push(TestLLM.text("Answered", "answered"))
    yield* s.runPrompt("Next")

    expect(requestedModels(s)).toEqual(["big-primary"])
    expect(yield* compactions(s)).toEqual([])
  })

  scenario("R-12: a configured compaction agent model writes the summary while the fallback serves", function* (s) {
    s.currentModel = bigPrimary
    yield* configure(BIG_PAIR)
    const agents = yield* Agent.Service
    yield* agents.transform((editor) =>
      editor.update(Agent.ID.make("compaction"), (agent) => {
        agent.model = Model.Ref.make({ providerID: Provider.ID.make("fake"), id: Model.ID.make("big-primary") })
      }),
    )
    yield* s.llm.push(TestLLM.textWithUsage("History", "history", 199_000))
    yield* s.runPrompt("Earlier question")
    s.requests.length = 0

    yield* s.llm.push(refusal(), TestLLM.text(SUMMARY, "summary"), TestLLM.text("After compaction", "after"))
    yield* s.runPrompt("Next")

    // The trigger is still the fallback's window; the author is the configured agent's model (upstream precedence).
    expect(requestedModels(s)).toEqual(["big-primary", "big-primary", "replacement"])
    expect(userTexts(s.requests[1]!).at(-1)).toBe(SessionCompaction.buildPrompt(false))
    expect(yield* compactions(s)).toMatchObject([{ status: "completed", reason: "auto" }])
  })

  scenario("R-12: a sticky fallback writes a manual compaction and keeps serving after it", function* (s) {
    yield* configure({ ...PAIR, repeat: 1 })
    yield* s.llm.push(refusal(), TestLLM.text("Fallback one", "fallback-one"))
    yield* s.runPrompt("First")
    yield* s.llm.push(refusal(), TestLLM.text("Fallback two", "fallback-two"))
    yield* s.runPrompt("Second")
    yield* s.session.compact({ sessionID })
    yield* s.llm.push(TestLLM.text(SUMMARY, "summary"))
    yield* s.resume
    yield* s.llm.push(TestLLM.text("Still fallback", "still-fallback"))
    yield* s.runPrompt("Third")

    expect(requestedModels(s)).toEqual([
      "fake-model",
      "replacement",
      "fake-model",
      "replacement",
      "replacement",
      "replacement",
    ])
    expect(yield* compactions(s)).toMatchObject([{ status: "completed", reason: "manual" }])
  })

  scenario("R-12 negative: a returned root compacts and continues on its selected model", function* (s) {
    yield* configure({ ...PAIR, repeat: 1 })
    yield* s.llm.push(refusal(), TestLLM.text("Fallback one", "fallback-one"))
    yield* s.runPrompt("First")
    yield* s.llm.push(TestLLM.text("Primary two", "primary-two"))
    yield* s.runPrompt("Second")
    yield* s.session.compact({ sessionID })
    yield* s.llm.push(TestLLM.text(SUMMARY, "summary"))
    yield* s.resume
    yield* s.llm.push(TestLLM.text("Primary three", "primary-three"))
    yield* s.runPrompt("Third")

    expect(requestedModels(s)).toEqual(["fake-model", "replacement", "fake-model", "fake-model", "fake-model"])
    expect(yield* compactions(s)).toMatchObject([{ status: "completed", reason: "manual" }])
  })

  const parentID = Session.ID.make("ses_runner_parent")
  const makeChild = (s: Scenario) =>
    s.db
      .update(SessionTable)
      .set({ parent_id: parentID })
      .where(eq(SessionTable.id, sessionID))
      .run()
      .pipe(Effect.orDie)

  scenario("R-12: a child keeps its fallback across a prompt and a completed compaction", function* (s) {
    yield* makeChild(s)
    yield* configure({ ...PAIR, repeat: 1 })
    yield* s.llm.push(refusal(), TestLLM.text("Fallback one", "fallback-one"))
    yield* s.runPrompt("First")
    yield* s.llm.push(TestLLM.text("Fallback two", "fallback-two"))
    yield* s.runPrompt("Second")
    yield* s.session.compact({ sessionID })
    yield* s.llm.push(TestLLM.text(SUMMARY, "summary"))
    yield* s.resume
    yield* s.llm.push(TestLLM.text("Fallback three", "fallback-three"))
    yield* s.runPrompt("Third")

    // The same sequence on a root returns at the second prompt (R-12 negative above).
    expect(requestedModels(s)).toEqual(["fake-model", "replacement", "replacement", "replacement", "replacement"])
    // Review A6: the compaction completed, the fallback wrote it, and its summary reached the next request.
    expect(yield* compactions(s)).toMatchObject([
      { status: "completed", reason: "manual", model: { providerID: "fake", id: "replacement" } },
    ])
    expect(userTexts(s.requests[3]!).at(-1)).toBe(SessionCompaction.buildPrompt(false))
    expect(requestTexts(s.requests[4])).toContain("Retained summary")
  })

  // Review A5: a provider overflow while the fallback serves goes through the attempt's overflow recovery on the
  // fallback: the fallback writes the summary and answers, and the selection never changes.
  scenario("R-12: a context overflow on the serving fallback is compacted and retried there", function* (s) {
    yield* configure({ ...PAIR, repeat: 1 })
    yield* s.llm.push(TestLLM.text("Earlier answer", "text-earlier"))
    yield* s.runPrompt("Earlier question ".repeat(700))
    s.requests.length = 0

    yield* s.llm.push(
      refusal(),
      TestLLM.failAfter(
        providerRejected({ message: "prompt too long", classification: "context-overflow" }),
        LLMEvent.stepStart({ index: 0 }),
      ),
      TestLLM.text(SUMMARY, "summary"),
      TestLLM.text("Recovered on fallback", "recovered"),
    )
    yield* s.runPrompt("Next")

    expect(requestedModels(s)).toEqual(["fake-model", "replacement", "replacement", "replacement"])
    expect(userTexts(s.requests[2]!).at(-1)).toBe(SessionCompaction.buildPrompt(false))
    // Overflow compactions are stored with reason "auto" (compaction.ts publishes no separate overflow reason).
    expect(yield* compactions(s)).toMatchObject([
      { status: "completed", reason: "auto", model: { providerID: "fake", id: "replacement" } },
    ])
    expect(requestTexts(s.requests[3])).toContain("Retained summary")
    expect(requestTexts(s.requests[3])).not.toContain("Refused text")
    expect((yield* s.context).some((message) => message.type === "model-switched")).toBe(false)
  })

  // R-8 (runner part): a child's plan, phase and count come from its own history, not its parent's.
  scenario("R-8: a child of a sticky parent requests its own model with its own count", function* (s) {
    yield* insertSession(parentID)
    const record = (basis: null) => ({
      sessionID: parentID,
      text: NOTICE,
      metadata: {
        content_filter: { action: "switch", selected: { providerID: "fake", id: "fake-model" }, basis },
        stored_notice: { producer: "opencode", key: `content-filter:${SessionMessage.ID.create()}`, kind: "event" },
      },
    })
    yield* s.bus.publish(SessionEvent.Synthetic, record(null))
    yield* s.bus.publish(SessionEvent.Synthetic, record(null))
    // The setup is meaningful: the parent's own history is sticky on its fallback.
    expect(
      SessionContentFilter.episode({
        rows: yield* SessionContentFilter.rows(s.db, parentID),
        child: false,
        selected: Model.Ref.make({ providerID: Provider.ID.make("fake"), id: ID.make("fake-model") }),
        apiID: "fake-model",
      }),
    ).toMatchObject({ phase: "sticky", serving: true })
    yield* makeChild(s)
    yield* configure(PAIR)
    yield* s.llm.push(refusal(), TestLLM.text("Child answer", "child-answer"))
    yield* s.runPrompt("Child work")

    expect(requestedModels(s)).toEqual(["fake-model", "fake-model"])
    expect(yield* assistantErrors(s)).toEqual([blocked("Retrying automatically (1 of 3)."), undefined])
  })

  scenario("R-11: the phase is rebuilt from stored history, not remembered", function* (s) {
    yield* configure({ ...PAIR, repeat: 1 })
    yield* s.llm.push(refusal(), TestLLM.text("Fallback one", "fallback-one"))
    yield* s.runPrompt("First")
    yield* s.llm.push(refusal(), TestLLM.text("Fallback two", "fallback-two"))
    yield* s.runPrompt("Second")
    // Replaying the durable events rebuilds the same sticky phase.
    yield* replaySessionProjection(sessionID)
    yield* s.llm.push(TestLLM.text("Still fallback", "still-fallback"))
    yield* s.runPrompt("Third")
    // A direct change to stored history is read on the next load: without its records the session is on its selection.
    yield* s.db
      .delete(SessionMessageTable)
      .where(
        and(
          eq(SessionMessageTable.session_id, sessionID),
          sql`json_extract(${SessionMessageTable.data}, '$.metadata.content_filter') is not null`,
        ),
      )
      .run()
      .pipe(Effect.orDie)
    yield* s.llm.push(TestLLM.text("Primary again", "primary-again"))
    yield* s.runPrompt("Fourth")

    expect(requestedModels(s)).toEqual([
      "fake-model",
      "replacement",
      "fake-model",
      "replacement",
      "replacement",
      "fake-model",
    ])
  })

  for (const planned of [true, false])
    scenario(
      `R-24${planned ? "" : " negative"}: a session with no model of its own uses its resolved default's ${planned ? "plan" : "absence of a plan"}`,
      function* (s) {
        expect((yield* s.session.get(sessionID)).model).toBeUndefined()
        yield* configure(planned ? { ...PAIR, repeat: 1 } : { models: { "fake/other": "fake/replacement" }, repeat: 1 })
        yield* s.llm.push(refusal(), TestLLM.text("Answer", "answer"))
        const run = s.runPrompt("Default model")
        if (planned) yield* run
        else expect((yield* run.pipe(Effect.flip)).message).toBe("Provider blocked the response (cyber)")

        expect(requestedModels(s)).toEqual(planned ? ["fake-model", "replacement"] : ["fake-model"])
      },
    )

  // R-27 (fold and undo): the child's selection is its marked resume prompt, so undoing the prompt undoes it.
  const marked = (s: Scenario, text: string) =>
    Effect.gen(function* () {
      const message = yield* s.session.prompt({
        sessionID,
        text,
        resume: false,
        metadata: { task_model_selection: true },
      })
      yield* s.resume
      return message
    })

  scenario("R-27: undoing a child's selecting prompt leaves it on its fallback", function* (s) {
    yield* makeChild(s)
    yield* configure({ ...PAIR, repeat: 1 })
    yield* s.llm.push(refusal(), TestLLM.text("Fallback", "fallback"))
    yield* s.runPrompt("First")
    yield* s.llm.push(TestLLM.text("Primary", "primary"))
    const selecting = yield* marked(s, "Resume on the primary")
    yield* s.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID, to: selecting.id })
    yield* s.llm.push(TestLLM.text("Fallback again", "fallback-again"))
    yield* s.runPrompt("Resume without naming a model")

    expect(requestedModels(s)).toEqual(["fake-model", "replacement", "fake-model", "replacement"])
  })

  scenario("R-27: undoing the second of two selections keeps the first", function* (s) {
    yield* makeChild(s)
    yield* configure({ ...PAIR, repeat: 1 })
    yield* s.llm.push(refusal(), TestLLM.text("Fallback", "fallback"))
    yield* s.runPrompt("First")
    yield* s.llm.push(TestLLM.text("Primary one", "primary-one"))
    yield* marked(s, "Select once")
    yield* s.llm.push(TestLLM.text("Primary two", "primary-two"))
    const second = yield* marked(s, "Select again")
    yield* s.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID, to: second.id })
    yield* s.llm.push(TestLLM.text("Still primary", "still-primary"))
    yield* s.runPrompt("Resume without naming a model")

    expect(requestedModels(s)).toEqual(["fake-model", "replacement", "fake-model", "fake-model", "fake-model"])
  })

  for (const completed of [true, false])
    scenario(
      `R-12: a ${completed ? "completed compaction floors" : "failed compaction does not floor"} the refusal count`,
      function* (s) {
        yield* configure(PAIR)
        yield* s.llm.push(refusal(), refusal(), TestLLM.text("Recovered", "recovered-one"))
        yield* s.runPrompt("First")
        yield* s.session.compact({ sessionID })
        yield* s.llm.push(completed ? TestLLM.text(SUMMARY, "summary") : refusal("Refused summary"))
        yield* s.resume
        s.requests.length = 0

        yield* s.llm.push(refusal(), refusal(), TestLLM.text("Answered", "answered"))
        yield* s.runPrompt("Second")

        expect(yield* compactions(s)).toMatchObject([{ status: completed ? "completed" : "failed", reason: "manual" }])
        // Two refusals before and two after: the fourth switches only when nothing floored the count.
        expect(requestedModels(s)).toEqual(
          completed ? ["fake-model", "fake-model", "fake-model"] : ["fake-model", "fake-model", "replacement"],
        )
        expect(
          // `messages` lists the newest first.
          (yield* s.messages)
            .toReversed()
            .flatMap((row) =>
              row.type === "synthetic" && row.metadata?.content_filter !== undefined
                ? [(row.metadata.content_filter as { action: string }).action]
                : [],
            ),
        ).toEqual(completed ? ["retry", "retry", "retry", "retry"] : ["retry", "retry", "retry", "switch"])
      },
    )
})

for (const probe of ["control", "read", "write"] as const)
  it.live(`CP097 M1 audit: enrollment permits a root-fiber ${probe} before the history transaction`, () =>
    Effect.gen(function* () {
      const s = yield* setup
      const context = yield* SessionContext.Service
      const owners = yield* ContextOwners.Service
      const captured = yield* Effect.context<never>()
      const started = yield* Deferred.make<void>()
      const published = yield* Deferred.make<void>()
      // Fork from the test root, not owns: an owns child would inherit a misplaced transaction connection.
      const writer =
        probe === "write"
          ? yield* Effect.gen(function* () {
              yield* Deferred.await(started)
              yield* s.bus.publish(SessionEvent.Renamed, { sessionID, title: "write during owns" })
              yield* Deferred.succeed(published, undefined)
            }).pipe(Effect.forkChild)
          : undefined
      const registration = yield* owners.register(
        "icm",
        ContextFixture.registration({
          labels: contextTemplate,
          owns: () =>
            Effect.gen(function* () {
              if (probe === "read")
                yield* Effect.promise(() => Effect.runPromiseWith(captured)(ContextStore.session(s.db, sessionID)))
              if (probe === "write") {
                yield* Deferred.succeed(started, undefined)
                // The root-context publish must finish before owns answers. No wall-clock scheduling assumption.
                yield* Deferred.await(published)
              }
              return true
            }),
        }),
      )
      const selection = yield* context.select(sessionID)
      yield* InstructionState.prepare(s.db, s.bus, selection.instructions, sessionID)
      const incomplete = { complete: false, requested: new Set<string>(), loaded: new Set<string>() }
      const database = yield* Database.Service
      const ownership = ContextOwnership.make({
        db: s.db,
        owners,
        store: yield* ContextStore.Service,
        inventory: () => incomplete,
        handover: (id, input) =>
          ContextHandover.handover(id, input).pipe(
            Effect.provideService(Database.Service, database),
            Effect.provideService(Bus.Service, s.bus),
          ),
      })
      const loaded = yield* Effect.gen(function* () {
        if (probe === "write") {
          // Exercise the production runner's ordering, not just a test's copy of resolve-then-load.
          yield* s.llm.push(TestLLM.text("Enrollment ordered", "enrollment-ordered"))
          yield* s.runPrompt("Check enrollment before loading history")
          return yield* context.load(selection)
        }
        const serving = yield* context.serving(selection.session)
        yield* ownership.resolve({
          sessionID,
          parentID: selection.session.parentID,
          agent: selection.agent.id,
          model: serving.served.ref,
        })
        return yield* context.load(selection)
      }).pipe(Effect.timeoutOption("2 seconds"))
      if (writer) yield* Fiber.join(writer)
      expect(Option.isSome(loaded)).toBe(true)
      if (Option.isNone(loaded)) return
      expect(loaded.value.presentation?.revision).toBe((yield* ContextStore.session(s.db, sessionID))?.revision)
      expect((yield* ContextStore.session(s.db, sessionID))?.owner).toBe("icm")
      if (probe === "write") expect((yield* s.session.get(sessionID))?.title).toBe("write during owns")
      if (probe === "control") {
        yield* registration.dispose()
        const absent = yield* context.load(selection)
        expect(absent.presentation?.revision).toBe(loaded.value.presentation?.revision)
      }
    }),
  )

// CP-ocp-124: a plugin withdraws its own waiting stored notice, on this file's fixture.
registerWithdrawTests({
  scenario,
  sessionID,
  requestText,
  userTexts,
  incompleteStream,
  providerUnavailable,
  continuationRejected,
})

registerCacheAnchorTests({ scenario, sessionID })
