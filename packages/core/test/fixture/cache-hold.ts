import { LLMRequest, Message, SystemPart, ToolDefinition, Usage } from "@opencode/ai"
import { AnthropicMessages } from "@opencode/ai/protocols"
import { Auth, type HttpMiddleware } from "@opencode/ai/route"
import { Agent as AgentService } from "@opencode/core/agent"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import type { CacheHoldPool } from "@opencode/core/acf/cache-hold/pool"
import { CacheHoldReplay } from "@opencode/core/acf/cache-hold/replay"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Session } from "@opencode/core/session"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { ToolOutput } from "@opencode/core/tool-output"
import { Agent } from "@opencode/schema/agent"
import { Clock, Effect, Layer } from "effect"
import { handlerLayer, runtimeLayer } from "../../../ai/test/lib/http"
import { sseEvents } from "../../../ai/test/lib/sse"

export const placeholder = "not-a-secret-plugin-placeholder"
export const credential = "invented-oauth-token"
/** The package stamp of every fixture model: holds compare it, nothing loads it. */
export const pkg = "@opencode/test-anthropic"
export const measured = new Usage({ cacheReadInputTokens: 100, cacheWriteInputTokens: 20 })
export const middleware: HttpMiddleware = (request, handler) => handler(request)
export const hour = { type: "ephemeral", ttl: "1h" } as const
/** An Anthropic Messages body with one marker on its only content block. */
export const body = (control: unknown = hour, text = "original") => ({
  model: "claude-opus-5-5",
  max_tokens: 10,
  stream: true,
  messages: [{ role: "user", content: [{ type: "text", text, cache_control: control }] }],
})
const transport = SessionModelTransport.Service.of({
  bind: () => ({ execute: () => Effect.die("unused socket") }),
  close: () => Effect.void,
  closeAll: Effect.void,
})
export const outputs = Layer.mock(ToolOutput.Service, { truncate: (result) => Effect.succeed(result) })
export type Route = "plugin" | "api" | "bearer" | "foreign"
export const model = (route: Route = "plugin", id = "claude-opus-5-5", auth?: Auth.Definition) => ({
  ...SessionRunnerModel.resolved(
    AnthropicMessages.route
      .with({
        provider: route === "foreign" ? "foreign" : "anthropic",
        endpoint: { baseURL: "https://anthropic.test/v1/" },
        auth:
          auth ??
          (route === "bearer"
            ? Auth.bearer("invented-configured-bearer")
            : Auth.header("x-api-key", route === "plugin" || route === "foreign" ? placeholder : "invented-api-key")),
      })
      .model({ provider: route === "foreign" ? "foreign" : "anthropic", id }),
    {
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      cost: [],
      limit: { context: 500_000, output: 10_000 },
    },
  ),
  package: pkg,
})
export type Resolved = ReturnType<typeof model>

export const stamp = (resolved: ModelResolver.Resolved = model()): CacheHold.Stamp => ({
  ref: resolved.ref,
  package: resolved.package,
  model: resolved.model.id,
  route: resolved.model.route.id,
  protocol: resolved.model.route.protocol,
  transport: resolved.model.route.transport.id,
  baseURL: resolved.model.route.endpoint.baseURL,
})

/** A catalog entry for a resolved fixture model. */
export const info = (resolved: ModelResolver.Resolved, packageName = resolved.package) =>
  Model.Info.make({
    ...Model.Info.default(resolved.ref.providerID, resolved.ref.id),
    ...(packageName === undefined ? {} : { package: packageName }),
    limit: { context: 500_000, output: 10_000 },
  })

/** The available catalog and its resolutions, mutable so a test can rotate, remove or rebind a model mid-wait. */
export interface Catalog {
  entries: Array<{ info: Model.Info; resolved: ModelResolver.Resolved }>
  readonly calls: Array<ModelResolver.ResolveOptions | undefined>
}
export const catalog = (...models: ModelResolver.Resolved[]): Catalog => ({
  entries: models.map((resolved) => ({ info: info(resolved), resolved })),
  calls: [],
})
const resolve =
  (state: Catalog) => (selected: Model.Info, _variant?: Model.VariantID, options?: ModelResolver.ResolveOptions) => {
    state.calls.push(options)
    const found = state.entries.find(
      (entry) => entry.info.providerID === selected.providerID && entry.info.id === selected.id,
    )
    return found
      ? Effect.succeed<ModelResolver.Resolved>(found.resolved)
      : Effect.fail<ModelResolver.Error>(
          new ModelResolver.UnsupportedPackageError({
            providerID: selected.providerID,
            modelID: selected.id,
            package: selected.package ?? "none",
          }),
        )
  }
export const catalogLayer = (state: Catalog) =>
  Layer.mergeAll(
    Layer.mock(Model.Service, { available: () => Effect.sync(() => state.entries.map((entry) => entry.info)) }),
    Layer.mock(ModelResolver.Service, { resolveModel: resolve(state) }),
  )
/** What `CacheHoldReplay.send` needs, for driving one replay directly; `currency` yields a decline reason or none. */
export const dependencies = (
  state: Catalog,
  currency: Effect.Effect<string | undefined> = Effect.succeed(undefined),
): CacheHoldReplay.Dependencies => ({
  models: { available: () => Effect.sync(() => state.entries.map((entry) => entry.info)) },
  resolver: { resolveModel: resolve(state) },
  currency: Effect.gen(function* () {
    const reason = yield* currency
    const clock = yield* Clock.Clock
    return () => {
      const now = clock.currentTimeMillisUnsafe()
      return reason === undefined ? { now } : { reason, now }
    }
  }),
})

/** An Agent service for suites without one: agents by ID with their cache_hold setting, selected as listed. */
export const agentsLayer = (settings: Readonly<Record<string, boolean | undefined>> = { build: undefined }) => {
  const entry = (id: string) => {
    const setting = settings[id]
    return { ...Agent.Info.default(Agent.ID.make(id)), ...(setting === undefined ? {} : { cacheHold: setting }) }
  }
  return Layer.mock(AgentService.Service, {
    list: () => Effect.succeed(Object.keys(settings).map(entry)),
    select: (id) =>
      Effect.succeed({
        id: id ?? Agent.ID.make("build"),
        info: id !== undefined && id in settings ? entry(id) : undefined,
      }),
    revision: () => 0,
  })
}

/** Registers agents (default: build) with an optional cache_hold setting. */
export const enroll = (id = "build", cacheHold?: boolean) =>
  Effect.gen(function* () {
    const agents = yield* AgentService.Service
    yield* agents.transform((editor) =>
      editor.update(Agent.ID.make(id), (agent) => {
        if (cacheHold === undefined) delete agent.cacheHold
        else agent.cacheHold = cacheHold
      }),
    )
  })

/** A hold service with build enrolled and a fixture catalog. */
export const holds = (
  policy: CacheHold.Policy = { ...CacheHold.defaults, enabled: true },
  state: Catalog = catalog(model("api")),
  pool?: CacheHoldPool.Pool,
) =>
  Effect.gen(function* () {
    yield* enroll()
    return yield* (pool ? CacheHold.make(policy, pool) : CacheHold.make(policy)).pipe(
      Effect.provide(catalogLayer(state)),
    )
  })

/** A synthetic compiled-request observation, for service-level tests that do not send the request. */
export const observation = (
  options: {
    readonly body?: unknown
    readonly now?: number
    readonly agent?: string
    readonly resolved?: ModelResolver.Resolved
    readonly url?: string
    readonly hooks?: CacheHold.Observation["hooks"]
    readonly request?: LLMRequest
  } = {},
): CacheHold.Observation => {
  const resolved = options.resolved ?? model("api")
  return {
    compiled: {
      request: options.request ?? new LLMRequest({ model: resolved.model, system: [], messages: [], tools: [] }),
      route: resolved.model.route,
      body: options.body ?? body(),
      url: options.url ?? "https://anthropic.test/v1/messages",
      now: options.now ?? 0,
    },
    stamp: stamp(resolved),
    agent: options.agent ?? "build",
    ...(options.hooks ? { hooks: options.hooks } : {}),
  }
}

export const frames = (finish: string | null, usage: Record<string, number | undefined>, tool = false, output = 1) =>
  sseEvents(
    {
      type: "message_start",
      message: { id: "msg_fixture", role: "assistant", type: "message", model: "claude-opus-5-5", content: [], usage },
    },
    ...(tool
      ? [
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "call_child", name: "child", input: {} },
          },
          { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
          { type: "content_block_stop", index: 0 },
        ]
      : []),
    ...(finish === null
      ? []
      : [
          { type: "message_delta", delta: { stop_reason: finish }, usage: { output_tokens: output } },
          { type: "message_stop" },
        ]),
  )

/** What a plugin's `http.request` hook received: its routing inputs and the request before the hook changed it. */
export interface HookInput {
  readonly sessionID: string
  readonly agent: string
  readonly model: unknown
  readonly kind: string
  readonly url: string
  readonly method: string
  readonly headers: Record<string, string>
  readonly body: string
}

export const setup = Effect.gen(function* () {
  yield* enroll()
  // One entry per catalog ref: a test that switches route classes replaces the entries.
  const state = catalog(model())
  const make = (policy: CacheHold.Policy = { ...CacheHold.defaults, enabled: true }) =>
    CacheHold.make(policy).pipe(Effect.provide(catalogLayer(state)))
  const holds = yield* make()
  const sessions = yield* Session.Service
  const location = yield* Location.Service
  const root = yield* sessions.create({
    title: "cache-hold fixture",
    location: Location.Ref.make({ directory: location.directory, workspaceID: location.workspaceID }),
  })
  const hooks = yield* PluginHooks.Service
  const originals: string[] = []
  const inputs: HookInput[] = []
  const sent: string[] = []
  /** Headers of each request that reached the fake upstream, after every hook. */
  const received: Array<Readonly<Record<string, string>>> = []
  yield* hooks.register("session", "context", (event) =>
    Effect.sync(() => {
      event.options.cacheControl = { type: "ephemeral", ttl: "1h" }
    }),
  )
  // A provider plugin that authenticates requests: it swaps its placeholder for a token and adapts the body.
  const httpHook = yield* hooks.register("session", "http.request", (event) =>
    Effect.gen(function* () {
      const text = yield* Effect.promise(() => event.request.clone().text())
      inputs.push({
        sessionID: event.sessionID,
        agent: event.agent,
        model: event.model,
        kind: event.kind,
        url: event.request.url,
        method: event.request.method,
        headers: Object.fromEntries(event.request.headers),
        body: text,
      })
      if (event.request.headers.get("x-api-key") !== placeholder) return
      originals.push(text)
      const body = JSON.parse(text)
      body.system = [{ type: "text", text: `billing:${body.messages[0].content[0].text}` }, ...(body.system ?? [])]
      const headers = new Headers(event.request.headers)
      headers.delete("x-api-key")
      headers.set("authorization", `Bearer ${credential}`)
      event.request = new Request(event.request, { headers, body: JSON.stringify(body) })
    }),
  )
  const requests = yield* SessionModelRequest.Service.pipe(
    Effect.provide(SessionModelRequest.layer),
    Effect.provideService(SessionModelTransport.Service, transport),
  )
  const prepare = (attempt: CacheHold.Attempt | undefined, selected: ModelResolver.Resolved = model(), target = root) =>
    requests.primary({
      session: target,
      agent: Agent.ID.make("build"),
      model: selected,
      system: [SystemPart.make("stable agent"), SystemPart.make("stable instructions")],
      messages: [Message.user("first user")],
      cacheHold: attempt,
      tools: {
        definitions: [
          new ToolDefinition({
            name: "child",
            description: "fixture child",
            inputSchema: { type: "object", properties: {} },
          }),
        ],
        execute: () => Effect.succeed({ content: [{ type: "text" as const, text: "done" }] }),
      },
    })
  const response = (
    finish: string | null = "end_turn",
    usage: Record<string, number | undefined> = {
      input_tokens: 2,
      output_tokens: 0,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 20,
    },
    tool = false,
    status = 200,
    output = 1,
  ) => {
    const http = handlerLayer((input) =>
      Effect.sync(() => {
        sent.push(input.text)
        received.push(input.request.headers)
        return input.respond(frames(finish, usage, tool, output), {
          status,
          headers: { "content-type": "text/event-stream" },
        })
      }),
    )
    return Layer.fresh(runtimeLayer(http).pipe(Layer.provideMerge(http)))
  }
  return {
    holds,
    make,
    catalog: state,
    dependencies: (currency?: Effect.Effect<string | undefined>) => dependencies(state, currency),
    root,
    hooks,
    httpHook,
    requests,
    originals,
    inputs,
    sent,
    received,
    prepare,
    response,
  }
})
