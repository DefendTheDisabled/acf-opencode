export * as SessionContext from "./context.js"

import { Model } from "../model.js"
import { Provider } from "@opencode/schema/provider"
import { TokenUsage } from "@opencode/schema/token-usage"
import { Permission } from "../permission.js"
import { Context, Effect, Layer } from "effect"
import { Agent } from "../agent.js"
import type { SessionRequestKind } from "@opencode/plugin/effect/session"
import { CodeModeAgents } from "../codemode/agents.js"
import { CodeModeApi } from "../codemode/api.js"
import { CodeModeInstructions } from "../codemode/instructions.js"
import { CodeModeTool } from "../codemode/tool.js"
import { Database } from "../database/database.js"
import { Environment } from "../environment/index.js"
import { FileAccess } from "../file-access.js"
import { FileMutation } from "../file-mutation.js"
import { FileWrite } from "../file-write.js"
import { Flag } from "../flag.js"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { InstructionDiscovery } from "../instruction-discovery.js"
import { Instructions } from "../instructions/index.js"
import { AgentInstructions } from "../instructions/agent.js"
import { InstructionBuiltIns } from "../instructions/builtins.js"
import { Location } from "../location.js"
import { MachineInstructions } from "../machine/instructions.js"
import { Environments } from "../environment/environments.js"
import { McpInstructions } from "../mcp/instructions.js"
import { McpTool } from "../tool/mcp.js"
import { ReferenceInstructions } from "../reference/instructions.js"
import { SkillInstructions } from "../skill/instructions.js"
import { Tool } from "../tool.js"
import { modelTools } from "../tool/model-policy.js"
import { WebSearch } from "../websearch.js"
import { SessionCwd } from "./cwd.js"
import { SessionCwdInstructions } from "./cwd-instructions.js"
import { AgentNotFoundError } from "./error.js"
import { SessionContentFilter } from "./content-filter.js"
import { SessionHistory } from "./history.js"
import { InstructionEntry } from "./instruction-entry.js"
import { SessionModelRequest } from "./model-request.js"
import { SessionRunnerModel } from "./runner/model.js"
import { SessionSchema } from "./schema.js"
import { SessionStore } from "./store.js"
import type { PresentedMessage } from "@opencode/plugin/effect/acf-context"
import type { ContextLoad } from "../acf/context/load.js"
import { ProfileAgent } from "../acf/profiles/agent.js"
import { ProfileIdentity } from "../acf/profiles/identity.js"

type ToolsForModel = (model: Model.Ref, providerModelID?: string) => Effect.Effect<Tool.Snapshot>

export interface Selection {
  readonly session: SessionSchema.Info
  readonly agent: Agent.Selection & { readonly info: Agent.Info }
  readonly instructions: Instructions.List
  readonly tools: Tool.Snapshot
  /** Refresh serving-model callables without rebuilding instructions. Pass the actual API ID when resolved. */
  readonly toolsFor: ToolsForModel
  /** Read-only baseline for the primary runner's ordinary transition; never applied by select or auxiliaries. */
  readonly transition?: { readonly agent: SessionSchema.Info["agent"]; readonly model: SessionSchema.Info["model"] }
  /** Selected-model key for the feature's initial callables, without resolving serving or constructing an SDK. */
  readonly profileModel?: Model.Ref
}

/** A configured content-filter plan whose fallback, if any, has resolved (CP-ocp-053 §3.3). */
export interface FilterPlan extends SessionContentFilter.Configured {
  readonly resolved?: SessionRunnerModel.Resolved
}

export interface Serving {
  readonly selected: SessionRunnerModel.Resolved
  readonly served: SessionRunnerModel.Resolved
  readonly plan?: FilterPlan
}

export interface Loaded {
  readonly session: SessionSchema.Info
  readonly agent: Agent.Selection & { readonly info: Agent.Info }
  /** The serving model: the user's selection, or its content-filter fallback while one serves (CP-ocp-053 §3.2). */
  readonly model: SessionRunnerModel.Resolved
  /** The user's resolved selection; equal to `model` unless a fallback serves. */
  readonly selected?: SessionRunnerModel.Resolved
  /** The selected model's content-filter plan, when configured. */
  readonly plan?: FilterPlan
  /** Stored tail seq, including a row hidden by context records. */
  readonly watermark?: number
  readonly initial: ReadonlyArray<Instructions.Rendered>
  readonly messages: ReadonlyArray<PresentedMessage>
  readonly presentation?: ContextLoad.Presentation
  readonly tools: Tool.Snapshot
  /** ACF: CP-ocp-102. Auxiliary models can refresh callables using the original snapshot options. */
  readonly toolsFor?: ToolsForModel
}

type ModelOperation = { readonly kind: SessionRequestKind; readonly agent: Agent.ID }

/**
 * Resolves model-request state in two phases: `select` fixes the Session,
 * agent, instruction sources, and tool snapshot; `load` adds the model and
 * active history for that selection. Auxiliary operations resolve only the
 * capabilities they need; request preparation stays separate from selection.
 */
export interface Interface {
  /** Selects the Session, agent, instructions, and tools used by subsequent work. */
  readonly select: (
    sessionID: SessionSchema.ID,
    options?: { readonly extendMcpBootWait?: boolean },
  ) => Effect.Effect<Selection, AgentNotFoundError>
  /** Resolves the model and active history for that selection. */
  readonly load: (selection: Selection, serving?: Serving) => Effect.Effect<Loaded, SessionRunnerModel.Error>
  readonly serving: (session: SessionSchema.Info, agent?: Agent.ID) => Effect.Effect<Serving, SessionRunnerModel.Error>
  readonly resolveModel: (
    session: SessionSchema.Info,
    request: ModelOperation,
  ) => Effect.Effect<SessionRunnerModel.Resolved, SessionRunnerModel.Error>
  /** The model that serves the session's next request: its selection, or a content-filter fallback (CP-ocp-053). */
  readonly resolveServing: (
    session: SessionSchema.Info,
  ) => Effect.Effect<SessionRunnerModel.Resolved, SessionRunnerModel.Error>
  /** ACF: CP-ocp-053. Resolve manual compaction on the active fallback, without rekeying the primary episode. */
  readonly resolveCompaction: (
    session: SessionSchema.Info,
    agent: Agent.ID,
  ) => Effect.Effect<SessionRunnerModel.Resolved, SessionRunnerModel.Error>
  /** Selects auxiliary title capabilities without instruction or tool preflight. */
  readonly selectTitle: (session: SessionSchema.Info) => Effect.Effect<
    | {
        readonly agent: Agent.Info
        readonly primary: SessionRunnerModel.Resolved | undefined
        readonly selected: SessionRunnerModel.Resolved
      }
    | undefined
  >
  readonly request: SessionModelRequest.Interface
}

/** Location-scoped model-context loader for durable Session Steps. */
export class Service extends Context.Service<Service, Interface>()("@opencode/SessionContext") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    const builtins = yield* InstructionBuiltIns.Service
    const model = yield* Model.Service
    const db = (yield* Database.Service).db
    const discovery = yield* InstructionDiscovery.Service
    const entries = yield* InstructionEntry.Service
    const flags = yield* Flag.Service
    const environment = yield* Environment.Service
    const location = yield* Location.Service
    const sessionCwd = yield* SessionCwd.make
    const cwdInstructions = yield* SessionCwdInstructions.Service
    const machineInstructions = yield* MachineInstructions.Service
    const mcpInstructions = yield* McpInstructions.Service
    const mcpTools = yield* McpTool.Service
    const models = yield* SessionRunnerModel.Service
    const request = yield* SessionModelRequest.Service
    const referenceInstructions = yield* ReferenceInstructions.Service
    const skillInstructions = yield* SkillInstructions.Service
    const store = yield* SessionStore.Service
    const registry = yield* Tool.Service
    const filter = yield* SessionContentFilter.Service
    const services = yield* CodeModeTool.services
    const api = yield* CodeModeApi.Service
    const agentRunner = yield* CodeModeAgents.Service
    const websearch = yield* WebSearch.Service

    const resolveModel = (session: SessionSchema.Info, request: ModelOperation) =>
      models.resolve(session, model.available, request)

    const resolveFallback = Effect.fnUntraced(function* (
      session: SessionSchema.Info,
      selected: SessionRunnerModel.Resolved,
      target: SessionContentFilter.Ref,
      request: ModelOperation,
    ) {
      const info = (yield* model.available()).find(
        (item) => item.providerID === target.providerID && item.id === target.id,
      )
      // P-6: the fallback keeps the selection's variant when it lists it, else its own default.
      const variant =
        selected.ref.variant !== undefined && info?.variants?.some((item) => item.id === selected.ref.variant)
          ? selected.ref.variant
          : undefined
      // Resolved exactly as a session selecting the fallback would be; an unavailable fallback does not resolve.
      return yield* resolveModel(
        {
          ...session,
          model: Model.Ref.make({
            providerID: Provider.ID.make(target.providerID),
            id: Model.ID.make(target.id),
            ...(variant === undefined ? {} : { variant }),
          }),
        },
        request,
      )
    })

    // CP-ocp-053 §3.3: for primary turns, an unresolvable fallback is logged once per process and its pair ignored.
    const ignored = new Set<string>()
    const plan = Effect.fn("SessionContext.contentFilterPlan")(function* (
      session: SessionSchema.Info,
      selected: SessionRunnerModel.Resolved,
      configured: SessionContentFilter.Configured | undefined,
      request: ModelOperation,
    ): Effect.fn.Return<FilterPlan | undefined> {
      if (!configured?.fallback) return configured
      const target = configured.fallback
      const resolved = yield* resolveFallback(session, selected, target, request).pipe(
        Effect.orElseSucceed(() => undefined),
      )
      if (resolved) return { ...configured, resolved }
      const key = `${selected.ref.providerID}/${selected.ref.id}=${target.providerID}/${target.id}`
      if (!ignored.has(key)) {
        ignored.add(key)
        yield* Effect.logWarning("content-filter fallback does not resolve; the pair is ignored", { pair: key })
      }
      return undefined
    })

    const fallbackActive = Effect.fn("SessionContext.fallbackActive")(function* (
      session: SessionSchema.Info,
      selected: SessionRunnerModel.Resolved,
    ) {
      return SessionContentFilter.episode({
        rows: yield* SessionContentFilter.rows(db, session.id),
        child: session.parentID !== undefined,
        selected: selected.ref,
        apiID: selected.model.id,
      }).serving
    })

    // CP-ocp-053 §3.2: which model serves is known before history is read, so history is selected for it.
    const serving = Effect.fn("SessionContext.serving")(function* (session: SessionSchema.Info, agent?: Agent.ID) {
      const request = { kind: "primary", agent: agent ?? (yield* agents.select(session.agent)).id } as const
      const selected = yield* resolveModel(session, request)
      const configured = SessionContentFilter.configured(filter.get().setting, selected.ref)
      const filterPlan = yield* plan(session, selected, configured, request)
      const served = filterPlan?.resolved && (yield* fallbackActive(session, selected)) ? filterPlan.resolved : selected
      return { selected, served, plan: filterPlan }
    })

    const resolveServing = (session: SessionSchema.Info) => serving(session).pipe(Effect.map((result) => result.served))

    const resolveCompaction = Effect.fn("SessionContext.resolveCompaction")(function* (
      session: SessionSchema.Info,
      agent: Agent.ID,
    ) {
      const request = { kind: "compaction", agent } as const
      const setting = filter.get().setting
      if (setting && Object.keys(setting.models).length > 0) {
        // The durable episode belongs to the primary model's identity, not to a model routed for compaction.
        const selected = yield* resolveModel(session, { kind: "primary", agent }).pipe(
          Effect.orElseSucceed(() => undefined),
        )
        const configured = selected && SessionContentFilter.configured(setting, selected.ref)
        if (selected && configured?.fallback && (yield* fallbackActive(session, selected))) {
          // A failed compaction route must not send the summary to the primary that refused this episode.
          return yield* resolveFallback(session, selected, configured.fallback, request)
        }
      }
      return yield* resolveModel(session, request)
    })

    const selectTitle = Effect.fn("SessionContext.selectTitle")(function* (session: SessionSchema.Info) {
      const agent = yield* agents.resolve("title", { unfiltered: true })
      if (!agent) return
      const primary = yield* resolveModel(session, { kind: "title", agent: agent.id }).pipe(
        Effect.orElseSucceed(() => undefined),
      )
      const candidate = yield* Effect.gen(function* () {
        if (agent.model) {
          const info = yield* model.get(agent.model.providerID, agent.model.id)
          return info && { info, variant: agent.model.variant ?? minimalVariant(info) }
        }
        if (!primary) return
        const small = yield* model.small(primary.ref.providerID)
        if (small) return { info: small, variant: minimalVariant(small) }
        // Without a lower variant, the primary model at its selected variant is already the fallback.
        const info = yield* model.get(primary.ref.providerID, primary.ref.id)
        const variant = info && lowerVariant(info, primary.ref.variant)
        return variant && { info, variant }
      })
      const preferred =
        candidate &&
        (yield* resolveModel(
          {
            ...session,
            model: Model.Ref.make({
              providerID: candidate.info.providerID,
              id: candidate.info.id,
              ...(candidate.variant ? { variant: candidate.variant } : {}),
            }),
          },
          { kind: "title", agent: agent.id },
        ).pipe(Effect.orElseSucceed(() => undefined)))
      const selected = preferred ?? primary
      if (!selected) return
      // Title may retry on primary. Keep the definition unfiltered until each attempt knows its actual model.
      return { agent, primary, selected }
    })

    const select = Effect.fn("SessionContext.select")(function* (
      sessionID: SessionSchema.ID,
      options?: { readonly extendMcpBootWait?: boolean },
    ) {
      const session = yield* store.get(sessionID)
      if (!session) return yield* Effect.die(new Error(`Session not found: ${sessionID}`))
      if (session.location.directory !== location.directory || session.location.workspaceID !== location.workspaceID)
        return yield* Effect.interrupt

      // ACF: A session with recorded usage can have cached input or preserved thinking to protect.
      const eligible = options?.extendMcpBootWait !== false && TokenUsage.total(session.tokens) > 0
      yield* eligible ? mcpTools.flushWithBootGrace : mcpTools.flush
      const agent = yield* agents.select(session.agent)
      const definition = agent.info
      if (!definition)
        return yield* new AgentNotFoundError({
          sessionID: session.id,
          agent: session.agent ?? agent.id,
          ...(agent.reason === undefined ? {} : { reason: agent.reason }),
        })
      // ACF: CP-ocp-102. The supersession is a read-only selection here, not a durable switch.
      const selectedRef = session.model ?? agent.profile?.model
      const transition =
        agent.requested !== undefined &&
        (session.agent !== agent.id || (session.model === undefined && selectedRef !== undefined))
      const effective = transition
        ? { ...session, agent: agent.id, ...(selectedRef ? { model: selectedRef } : {}) }
        : session
      const policy = Permission.Policy.fromRules(definition.permissions, session.permissions ?? [])
      const profiled =
        definition.roleProfiles === true &&
        Object.values(definition.modelPermissions ?? {}).some((rules) => rules.length > 0)
      const profileModel = profiled
        ? (effective.model ?? (yield* ProfileIdentity.selected(definition, model)))
        : undefined
      const callablePolicy = (ref: Model.Ref) =>
        Permission.Policy.fromRules(ProfileAgent.permissions(definition, ref, session.permissions))
      const [selected, hasWebSearch, fullCodeMode, opencodeApi, codeModeAgents] = yield* Effect.all(
        [
          models.select(effective, model.available).pipe(Effect.orElseSucceed(() => undefined)),
          websearch.available(),
          flags.enabled("full_codemode"),
          flags.enabled("opencode_api"),
          flags.enabled("codemode_agents"),
        ],
        { concurrency: "unbounded" },
      )
      const fallbackRef = effective.model ?? definition.model
      const policyModel = selected?.info ?? (fallbackRef && Model.Info.default(fallbackRef.providerID, fallbackRef.id))
      const visibility = (policy: Permission.Policy.Policy, info: Model.Info | undefined) =>
        modelTools({
          model: info,
          websearch: hasWebSearch,
          // An agent that can't run `execute` (such as explore) keeps every tool direct, so give it the flag-off policy.
          fullCodeMode: fullCodeMode && Tool.codeModeAvailable(policy),
        })
      const snapshot = (policy: Permission.Policy.Policy, tools: ReturnType<typeof modelTools>) =>
        registry.snapshot(policy, {
          services,
          api: Context.make(CodeModeApi.Service, opencodeApi ? api : CodeModeApi.disabled).pipe(
            Context.add(Location.Service, location),
          ),
          ...(codeModeAgents ? { agents: Context.make(CodeModeAgents.Service, agentRunner) } : {}),
          tools,
        })
      const initialPolicy = profileModel ? callablePolicy(profileModel) : policy
      const initialVisibility = visibility(initialPolicy, policyModel)
      const tools = yield* snapshot(initialPolicy, initialVisibility)
      const toolsFor: ToolsForModel = (ref, providerModelID) => {
        const profileChanged = profiled && ProfileAgent.refresh(definition, profileModel, ref)
        const sameModel =
          policyModel?.providerID === ref.providerID &&
          policyModel.id === ref.id &&
          (providerModelID === undefined || providerModelID === policyModel.modelID)
        if (!profileChanged && sameModel) return Effect.succeed(tools)
        const nextPolicy = profileChanged ? callablePolicy(ref) : initialPolicy
        const info = sameModel
          ? policyModel
          : { ...Model.Info.default(ref.providerID, ref.id), modelID: Model.ID.make(providerModelID ?? ref.id) }
        const next = visibility(nextPolicy, info)
        // A route change between equivalent editing policies needs no second snapshot.
        if (
          !profileChanged &&
          next.hidden.size === initialVisibility.hidden.size &&
          next.hidden.isSubsetOf(initialVisibility.hidden) &&
          next.direct.size === initialVisibility.direct.size &&
          next.direct.isSubsetOf(initialVisibility.direct)
        )
          return Effect.succeed(tools)
        return snapshot(nextPolicy, next)
      }
      const cwd = yield* sessionCwd.current(session.id)
      const loaded = yield* Effect.all(
        {
          builtins: builtins.load({ cwd: cwd && SessionCwd.describe(cwd, environment.id) }),
          cwd: cwdInstructions.load(cwd, session.id),
          discovery: discovery.load(),
          skills: skillInstructions.load(policy),
          references: referenceInstructions.load(),
          // ACF: model rules govern callables, not the shared guidance that survives a model switch.
          mcp: mcpInstructions.load(profiled ? { base: policy } : tools),
          machines: machineInstructions.load(),
          entries: entries.load(sessionID),
        },
        { concurrency: "unbounded" },
      )
      return {
        session: effective,
        agent: { ...agent, info: definition },
        // Ordered from most to least shared across sessions so the baseline stays a reusable
        // prompt-cache prefix: user-level catalog and guidance, then project instructions, then
        // the date and environment, which vary by day and directory.
        instructions: Instructions.combine([
          CodeModeInstructions.make(tools.codeModeCatalog),
          CodeModeAgents.instructions(codeModeAgents && tools.codeModeCatalog !== undefined),
          loaded.mcp,
          loaded.references,
          loaded.skills,
          loaded.machines,
          loaded.discovery,
          loaded.builtins,
          loaded.cwd,
          loaded.entries,
          // Last: it changes whenever the user switches agents, so the sources above stay cached.
          AgentInstructions.make(definition),
        ]),
        tools,
        toolsFor,
        ...(profileModel ? { profileModel } : {}),
        ...(transition ? { transition: { agent: session.agent, model: session.model } } : {}),
      }
    })

    const load = Effect.fn("SessionContext.load")(function* (selection: Selection, prepared?: Serving) {
      const resolved = prepared ?? (yield* serving(selection.session, selection.agent.id))
      const definition = selection.agent.info
      const effective =
        definition.roleProfiles === true ? ProfileAgent.resolve(definition, resolved.served.ref).agent : definition
      // Skill/MCP/catalog instruction text stays selection-independent. Only callable definitions refresh here.
      const tools = yield* selection.toolsFor(resolved.served.ref, resolved.served.model.id)
      const history = yield* SessionHistory.entriesForRunner(
        db,
        selection.session.id,
        selection.instructions,
        resolved.served.ref,
      )
      return {
        session: selection.session,
        agent: effective === definition ? selection.agent : { ...selection.agent, info: effective },
        model: resolved.served,
        selected: resolved.selected,
        plan: resolved.plan,
        watermark:
          history.presentation?.watermark ?? history.entries.reduce((high, entry) => Math.max(high, entry.seq), 0),
        initial: history.initial,
        messages: history.entries.map((entry) => entry.message),
        ...(history.presentation ? { presentation: history.presentation } : {}),
        tools,
        toolsFor: selection.toolsFor,
      }
    })

    return Service.of({ select, load, serving, resolveModel, resolveServing, resolveCompaction, selectTitle, request })
  }),
)

/** Variant IDs that minimize reasoning output, in preference order. */
const MINIMAL_REASONING_VARIANTS = ["none", "minimal", "low"].map((id) => Model.VariantID.make(id))

const minimalVariant = (info: Model.Info) =>
  MINIMAL_REASONING_VARIANTS.find((id) => info.variants.some((item) => item.id === id))

/**
 * `none` and `minimal` always reduce reasoning. `low` can enable reasoning on a model whose default
 * does not reason, so it is only used when it ranks below the variant the session selected.
 */
const lowerVariant = (info: Model.Info, selected: Model.VariantID | undefined) => {
  const rank = (id: Model.VariantID | undefined) => info.variants.findIndex((item) => item.id === id)
  return MINIMAL_REASONING_VARIANTS.find((id) => rank(id) !== -1 && (id !== "low" || rank(id) < rank(selected)))
}

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Agent.node,
    CodeModeAgents.node,
    CodeModeApi.node,
    Model.node,
    Database.node,
    Environment.node,
    FileAccess.node,
    FileMutation.node,
    FileWrite.node,
    Flag.node,
    InstructionBuiltIns.node,
    InstructionDiscovery.node,
    InstructionEntry.node,
    Location.node,
    MachineInstructions.node,
    Environments.node,
    McpInstructions.node,
    McpTool.node,
    ReferenceInstructions.node,
    SessionCwdInstructions.node,
    SessionRunnerModel.node,
    SessionContentFilter.node,
    SessionModelRequest.node,
    SessionStore.node,
    SkillInstructions.node,
    Tool.node,
    WebSearch.node,
  ],
})
