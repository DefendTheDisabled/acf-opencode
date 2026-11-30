export * as SessionModelRequest from "./model-request.js"

import {
  ai,
  AssistantMessage,
  type ContentPart,
  GENERATION_KEYS,
  type GenerationOptionsFields,
  LanguageModel,
  type LLM,
  type LLMRequest,
  type Media,
  type MediaPart,
  Message,
  SystemPart,
  ToolMessage,
  type ToolResultPart,
  UserMessage,
} from "@opencode/ai/effect"
import type { HttpMiddleware, StreamOptions } from "@opencode/ai/route"
import type {
  SessionCompaction,
  SessionCompactionSummary,
  SessionContext,
  SessionGenerate,
  SessionRequest,
  SessionRequestKind,
  SessionRequestMessage,
  SessionTitle,
  NoticePolicy,
} from "@opencode/plugin/effect/session"
import type { Agent } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import type { Content } from "@opencode/schema/tool"
import { Cause, Context, Effect, Layer, Option, Result, Stream } from "effect"
import { HttpClientRequest, HttpClientResponse } from "effect/http"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { App } from "../app.js"
import { Bus } from "../bus.js"
import { Instructions } from "../instructions/index.js"
import { Permission } from "../permission.js"
import { PluginHooks } from "../plugin/hooks.js"
import { QuestionTool } from "../tool/plugin/question.js"
import { Tool } from "../tool.js"
import { SessionAffinity } from "./affinity.js"
import { SessionModelTransport } from "./model-transport.js"
import { SessionRunnerModel } from "./runner/model.js"
import { MAX_STEPS_PROMPT } from "./runner/max-steps.js"
import { SessionSchema } from "./schema.js"
import { SessionSystemPrompt } from "./system-prompt.js"
import { toLLMMessagesWithSources } from "./runner/to-llm-message.js"
import { SessionNotice } from "./notice.js"
import { SessionRefusal } from "./refusal.js"
import type { SessionMessage } from "./message.js"
import type { CacheHold } from "../acf/cache-hold/service.js"
import { CacheHoldCaches } from "../acf/cache-hold/caches.js"
import type { FloorOutcome, PresentedMessage, Source, Sources } from "@opencode/plugin/effect/acf-context"
import type { LabelPlan } from "../acf/context/labels.js"
import { ContextIdentity } from "../acf/context/identity.js"
import { ContextPrepare } from "../acf/context/prepare.js"

const IMAGE_BYTES_TRIGGER = 25 * 1024 * 1024 // 25 MiB
const IMAGE_BYTES_TARGET = 15 * 1024 * 1024 // 15 MiB
const IMAGE_REMOVED =
  "[This image was removed to reduce the request size and is no longer visible. Do not make claims about its contents from memory. If needed, retrieve it again with an available tool or ask the user to attach it again.]"
// Used when the catalog has no output limit for the model.
const OUTPUT_TOKEN_FALLBACK = 32_000
// No reply needs more, however much the model allows.
const OUTPUT_TOKEN_MAX = 256_000
// Prompt text is estimated at about 4 characters per token, which can run low on dense text such as code.
const ESTIMATE_ERROR = 0.15
// Share of the window a turn leaves unused when its output limit is fitted to the room left. Providers count a few
// tokens more than we do (chat template, tool schemas), and strict ones reject input plus output past the window.
// Compaction sizes its summary against its own reserve instead.
const WINDOW_HEADROOM = 0.01
// Never ask for less; only reachable with automatic compaction off, since it keeps the window from filling this far.
const OUTPUT_TOKEN_MIN = 1_024

type HookScope = {
  readonly sessionID: SessionSchema.ID
  readonly agent: Agent.ID
  readonly model: Model.Ref
  readonly kind: SessionRequestKind
}

const url = (request: HttpClientRequest.HttpClientRequest) =>
  Option.getOrUndefined(HttpClientRequest.toUrl(request))?.toString()

/**
 * A provider plugin's HTTP hooks around one request. ACF: CP-ocp-116 shares this between real requests and delegation
 * cache holds; `after` runs on the request the hooks produced, immediately before it is sent.
 */
const hookChain =
  (
    hooks: PluginHooks.Interface,
    scope: HookScope,
    after?: (sent: HttpClientRequest.HttpClientRequest, replaced: boolean) => Effect.Effect<void, Error>,
  ): HttpMiddleware =>
  (req, handler) =>
    Effect.gen(function* () {
      const request = yield* HttpClientRequest.toWeb(req)
      const before = yield* hooks.trigger("session", "http.request", { ...scope, request })
      // A hook that kept the request object cannot have replaced its body, so the original body is sent as is.
      // Reading it back would hold a second full copy of the request, screenshots included, for the whole call.
      const sent =
        before.request === request
          ? HttpClientRequest.setBody(HttpClientRequest.fromWeb(request), req.body)
          : before.request.body
            ? HttpClientRequest.bodyUint8Array(
                HttpClientRequest.fromWeb(before.request),
                new Uint8Array(yield* Effect.promise(() => before.request.clone().arrayBuffer())),
                before.request.headers.get("content-type") ?? undefined,
              )
            : HttpClientRequest.fromWeb(before.request)
      if (after) yield* after(sent, before.request !== request)
      const res = yield* handler(sent)
      const response = yield* hooks.trigger("session", "http.response", {
        ...scope,
        request: before.request,
        response: new Response(
          [204, 205, 304].includes(res.status) ? null : yield* Stream.toReadableStreamEffect(res.stream),
          { status: res.status, headers: res.headers },
        ),
      })
      return HttpClientResponse.fromWeb(sent, response.response)
    })

/** ACF: CP-ocp-116. A hold's hook chain: it keeps only the hooks service and the routing scope. */
const replayChain =
  (hooks: PluginHooks.Interface, scope: HookScope): CacheHold.Chain =>
  (check) =>
    hookChain(hooks, scope, check)

/** Tool errors, plus the user declining a permission or dismissing a question. */
export type ExecuteError = Tool.Error | Permission.DeclinedError | QuestionTool.CancelledError

export interface Prepared<Event = SessionRequest> {
  readonly event: Event
  readonly request: LLMRequest
  readonly options: StreamOptions
  readonly retry: (event: PluginHooks.Domains["session"]["retry"]) => Effect.Effect<void>
  readonly cacheHold?: CacheHold.Attempt
  readonly sources?: Sources
  /** Accepted floor commit: the durable runner reloads once, on the same attempt and assistant ID. */
  readonly rerender?: { readonly floor: FloorOutcome; readonly fit?: { readonly maxTokens: number | undefined } }
  /** Runs a tool call against the tools this request advertised. */
  readonly executeTool: (
    input: Parameters<Tool.Snapshot["execute"]>[0],
  ) => Effect.Effect<Tool.NormalizedResult, ExecuteError>
}

export interface Input {
  readonly session: SessionSchema.Info
  readonly agent: Agent.ID
  readonly model: SessionRunnerModel.Resolved
  readonly tools?: Tool.Snapshot
  readonly system: Array<SystemPart>
  readonly messages: Array<SessionRequestMessage>
  readonly toolChoice?: LLM.LLMRequestInput["toolChoice"]
  /** Only the durable runner may use a stateful WebSocket. */
  readonly webSocket?: "session"
  /** Prompt size, measured by the provider or estimated. The default output limit leaves room for it. */
  readonly inputTokens?: { readonly measured: number; readonly estimated: number }
  /** Private Core producer input, appended before plugin request-only tail producers. */
  readonly tail?: Array<Message>
  readonly compaction?: SessionContext["compaction"]
  readonly assistantMessageID?: SessionMessage.ID
  readonly summary?: SessionCompactionSummary
  readonly sources?: ReadonlyArray<string | undefined>
  readonly identities?: Sources
  readonly labels?: readonly LabelPlan[]
  readonly notices?: NoticePolicy
  readonly reused?: boolean
  readonly cacheHold?: CacheHold.Attempt
  readonly context?: ContextPrepare.Attempt
  /** Preserve a hook's override; only an unchanged default is fitted again after a floor commit. */
  readonly fit?: { readonly maxTokens: number | undefined }
}

/** The default output limit: the catalog limit, fitted to the room the prompt leaves in the context window. */
export const outputLimit = (limit: Model.Info["limit"], inputTokens?: Input["inputTokens"], headroom = 0) => {
  const requested = Math.min(limit.output > 0 ? limit.output : OUTPUT_TOKEN_FALLBACK, OUTPUT_TOKEN_MAX)
  if (inputTokens === undefined || limit.context <= 0) return requested
  const room =
    Math.floor(limit.context * (1 - headroom)) -
    inputTokens.measured -
    Math.ceil(inputTokens.estimated * (1 + ESTIMATE_ERROR))
  return Math.min(requested, Math.max(OUTPUT_TOKEN_MIN, room))
}

export const baseTranscript = (input: {
  readonly agent: Agent.Info
  readonly model: SessionRunnerModel.Resolved
  readonly tools: Tool.Snapshot
  readonly initial: ReadonlyArray<Instructions.Rendered>
  readonly messages: ReadonlyArray<PresentedMessage>
  readonly identities?: boolean
  readonly items?: ContextIdentity.ItemPositions
  readonly labels?: readonly LabelPlan[]
}) => {
  const providerMetadataKey = input.model.model.route.providerMetadataKey ?? input.model.model.provider
  return {
    providerMetadataKey,
    system: [
      SystemPart.make(
        input.agent.system
          ? input.agent.system
          : SessionSystemPrompt.make(input.tools.definitions.map((tool) => tool.name)),
      ),
      {
        ...SystemPart.make(Instructions.join(input.initial)),
        metadata: { experimental: { instructions: input.initial } },
      },
    ].filter((part) => part.text.length > 0),
    ...withMetadata(
      input.messages,
      toLLMMessagesWithSources(
        input.messages,
        input.model.ref,
        providerMetadataKey,
        input.identities ?? false,
        input.items,
        input.labels,
      ),
    ),
  }
}

/**
 * Hooks read each stored message's metadata on the messages built from it; `prepare` strips it before the request
 * (upstream #63590). ACF: CP-ocp-097. The attach copies an item, so the copy takes its source. Exported for the
 * handover oracle, which compares what hooks see before and after a handover.
 */
export const withMetadata = (
  rows: ReadonlyArray<PresentedMessage>,
  converted: ReturnType<typeof toLLMMessagesWithSources>,
) => {
  const metadata = new Map(rows.flatMap((row) => (row.metadata === undefined ? [] : [[row.id, row.metadata] as const])))
  const messages = converted.messages.map((item, index): SessionRequestMessage => {
    const value = item.id === converted.sources[index] ? metadata.get(item.id) : undefined
    return value === undefined ? item : ContextIdentity.carry(item, { ...item, metadata: value }, converted.identities)
  })
  return { ...converted, messages }
}

/**
 * Strips the stored metadata hooks could read, so it never reaches the provider (upstream #63590). ACF: CP-ocp-097.
 * It also normalizes a hook's plain record to its role class here, as `ai.request` would later, so a certified plain
 * replacement keeps its source; a class instance passes through and an unsourced record stays unsourced.
 */
const withoutMetadata = (message: SessionRequestMessage, sources: Map<Message, Source>): Message => {
  const { metadata, ...rest } = message
  return ContextIdentity.carry(message, Message.make(metadata === undefined ? message : rest), sources)
}

const mimeToModality = (mime: string) => {
  if (mime.startsWith("image/")) return "image"
  if (mime.startsWith("audio/")) return "audio"
  if (mime.startsWith("video/")) return "video"
  if (mime === "application/pdf") return "pdf"
}

// xAI rejects any other image type (e.g. GIF) with invalid_image, and the stored image would fail every later turn.
const XAI_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"])

const unsupportedMedia = (
  mime: string,
  name: string | undefined,
  capabilities: Model.Capabilities,
  provider: string | undefined,
) => {
  const modality = mimeToModality(mime)
  if (!modality) return
  const unsupported = !capabilities.input.some((item) => item.startsWith(modality))
    ? modality
    : provider === "xai" && modality === "image" && !XAI_IMAGE_MIMES.has(mime.toLowerCase())
      ? mime
      : undefined
  if (!unsupported) return
  return `ERROR: Cannot read ${name ? `"${name}"` : modality} (this model does not support ${unsupported} input). Inform the user.`
}

// The inline budget counts base64 characters, which are ASCII, so a string's length is its size without scanning it.
// Remote and provider-referenced media carry no local payload and never count toward the inline budget.
const mediaBytes = (media: Media.Asset) => {
  if (media.source.type === "base64") return media.source.data.length
  if (media.source.type === "bytes") return Math.ceil(media.source.data.byteLength / 3) * 4
  return 0
}

/** Replaces media with the returned text; messages without replacements are returned unchanged. */
const replaceMedia = (
  messages: LLMRequest["messages"],
  replace: (media: { mime: string; name: string | undefined; bytes: () => number }) => string | undefined,
  sources?: Map<Message, Source>,
) => {
  const media = (part: MediaPart) => {
    const text = replace({ mime: part.media.mediaType, name: part.filename, bytes: () => mediaBytes(part.media) })
    return text === undefined ? part : Message.text(text)
  }
  const toolResult = (part: ToolResultPart) => {
    if (part.result.type !== "content") return part
    const result = part.result
    const value = result.value.map((item): Content => {
      if (item.type !== "file") return item
      const text = replace({ mime: item.mime, name: item.name, bytes: () => item.uri.length })
      return text === undefined ? item : { type: "text", text }
    })
    return value.every((item, index) => item === result.value[index]) ? part : { ...part, result: { ...result, value } }
  }
  const rewrite = (message: Message): Message => {
    switch (message.role) {
      case "system":
        return message
      case "user": {
        const content = message.content.map((part) => (part.type === "media" ? media(part) : part))
        return sameParts(content, message.content) ? message : new UserMessage({ ...message, content })
      }
      case "assistant": {
        const content = message.content.map((part) => {
          if (part.type === "media") return media(part)
          return part.type === "tool-result" ? toolResult(part) : part
        })
        return sameParts(content, message.content) ? message : new AssistantMessage({ ...message, content })
      }
      case "tool": {
        const content = message.content.map(toolResult)
        return sameParts(content, message.content) ? message : new ToolMessage({ ...message, content })
      }
    }
  }
  // ACF: CP-ocp-097. A rewritten message keeps its source.
  return messages.map((message) => ContextIdentity.carry(message, rewrite(message), sources))
}

const sameParts = (next: ReadonlyArray<ContentPart>, previous: ReadonlyArray<ContentPart>) =>
  next.every((part, index) => part === previous[index])

export const unsupportedParts = (
  messages: LLMRequest["messages"],
  capabilities: Model.Capabilities,
  provider?: string,
  sources?: Map<Message, Source>,
) => replaceMedia(messages, (media) => unsupportedMedia(media.mime, media.name, capabilities, provider), sources)

export const boundImages = (messages: LLMRequest["messages"], sources?: Map<Message, Source>) => {
  const isImage = (mime: string) => mime.toLowerCase().startsWith("image/")
  const sizes = messages.flatMap((message) =>
    message.content.flatMap((part) => {
      if (part.type === "media") return isImage(part.media.mediaType) ? [mediaBytes(part.media)] : []
      if (part.type !== "tool-result" || part.result.type !== "content") return []
      return part.result.value.flatMap((item: Content) =>
        item.type === "file" && isImage(item.mime) ? [item.uri.length] : [],
      )
    }),
  )
  // Replay the images in order, dropping the oldest down to the target whenever the kept payload passes the trigger.
  // A new image then moves the cut only every (trigger - target) bytes instead of on every request, so the replaced
  // prefix, and with it the provider's prompt cache, stays the same between cuts.
  let cut = 0
  let kept = 0
  for (const size of sizes) {
    kept += size
    if (kept <= IMAGE_BYTES_TRIGGER) continue
    while (kept > IMAGE_BYTES_TARGET) kept -= sizes[cut++]!
  }
  if (cut === 0) return messages

  let index = 0
  return replaceMedia(
    messages,
    (media) => {
      if (!isImage(media.mime)) return
      return index++ < cut ? IMAGE_REMOVED : undefined
    },
    sources,
  )
}

type Definitions = PluginHooks.Domains["session"]["context"]["tools"]

/** Builds the model request for each session flow. Each entry runs its own plugin hook. */
export interface Interface {
  readonly primary: (input: Input) => Effect.Effect<Prepared<SessionContext>>
  readonly compaction: (input: Input) => Effect.Effect<Prepared<SessionCompaction>>
  readonly generate: (input: Input) => Effect.Effect<Prepared<SessionGenerate>>
  readonly title: (input: Input) => Effect.Effect<Prepared<SessionTitle>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionModelRequest") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const hooks = yield* PluginHooks.Service
    const transport = yield* SessionModelTransport.Service
    const app = yield* App.Service
    const bus = yield* Bus.Service
    const contextPreparation = yield* Effect.serviceOption(ContextPrepare.Service)
    const prepare = Effect.fn("SessionModelRequest.prepare")(function* <
      S extends SessionRequest & { tools?: Definitions },
    >(
      kind: SessionRequestKind,
      input: Input,
      shape: (draft: SessionRequest, tools: Definitions, identities: Map<Message, Source>) => Effect.Effect<S>,
    ) {
      const session = input.session
      const model = input.model
      const refusing = kind === "primary" && (input.notices ?? SessionNotice.policy(model)).requestOnly === "refuse"
      const scope = { sessionID: session.id, agent: input.agent, model: model.ref, kind }
      const identities = new Map(input.identities)
      const tools = input.tools ?? {
        definitions: [],
        execute: () => new Tool.Error({ message: "Tools are not available for this request" }),
      }
      // Remember which tool each definition object came from. Hooks rename a tool by moving
      // its definition to a new key, so after the hook we find the tool by object identity.
      // Definitions are shared across steps and sessions, and hooks may edit schemas in place,
      // so each hook gets a deep copy.
      const given = new Map(
        tools.definitions.map(
          (t) => [{ description: t.description, input: JSON.parse(JSON.stringify(t.inputSchema)) }, t] as const,
        ),
      )
      // Hooks see the default output limit and may change or remove it. Titles and generate keep the provider default,
      // because their reasoning is hard to budget.
      const fitted = outputLimit(model.limit, input.inputTokens, kind === "primary" ? WINDOW_HEADROOM : 0)
      const shaped = yield* shape(
        {
          sessionID: session.id,
          model: model.ref,
          system: input.system,
          messages: input.messages,
          tail: kind === "primary" && !refusing ? (input.tail ?? []) : [],
          options:
            kind === "primary"
              ? { maxTokens: input.fit ? input.fit.maxTokens : fitted }
              : kind === "compaction"
                ? { maxTokens: fitted }
                : {},
        },
        Object.fromEntries(Array.from(given, ([d, t]) => [t.name, d])),
        identities,
      )
      // Match by identity first, then by key. Entries matching neither were invented by a
      // hook and are dropped. `t.name` stays the real name so execution can map renames back.
      const byName = new Map(tools.definitions.map((t) => [t.name, t]))
      const hooked = new Map(
        Object.entries(shaped.tools ?? {}).flatMap(([name, d]) => {
          const t = given.get(d) ?? byName.get(name)
          return t ? [[name, { ...t, description: d.description, inputSchema: d.input }] as const] : []
        }),
      )
      const entries = Object.entries(shaped.options)
      const generation = Object.fromEntries(entries.filter(([k]) => GENERATION_KEYS.has(k))) as GenerationOptionsFields
      const providerOptions = Object.fromEntries(entries.filter(([k]) => !GENERATION_KEYS.has(k)))
      const affinity = SessionAffinity.get(session)
      // Plugins' request-only messages go last, after every hook, flagged so automatic cache placement skips them
      // and the conversation's cached prefix keeps advancing (CP-ocp-063). Tail messages are new and unsourced, even
      // when a caller passes a stored message's object.
      const messages = ContextIdentity.apply(
        [
          ...shaped.messages.map((message) => withoutMetadata(message, identities)),
          ...(shaped.tail ?? []).map((message) => Message.make({ ...Message.make(message), requestOnly: true })),
        ],
        input.labels ?? [],
        identities,
      )
      const base = ai.request({
        model: model.model,
        headers: {
          "x-opencode-session-id": session.id,
          ...(session.parentID ? { "x-opencode-parent-session-id": session.parentID } : {}),
          "x-session-affinity": affinity,
          "X-Session-Id": affinity,
          ...(session.parentID ? { "x-parent-session-id": session.parentID } : {}),
          "User-Agent": App.useragent(app),
          "x-opencode-project": session.projectID,
          "x-opencode-session": affinity,
          "x-opencode-client": app.name,
        },
        // TODO: Persist cache lineage so nested forks reuse the root session's cache key.
        promptCacheKey: /^ses_[0-9a-f]{64}$/.test(affinity) ? affinity.slice(4) : affinity,
        cache: model.cache?.ttl === undefined ? undefined : { ttl: model.cache.ttl },
        system: shaped.system,
        // Upstream strips the stored metadata hooks could read here. ACF strips it with the tail above, before labels,
        // so each rebuilt message keeps its source (CP-ocp-097); it still never reaches the provider.
        messages: boundImages(
          unsupportedParts(messages, model.capabilities, model.model.provider, identities),
          identities,
        ),
        tools: Array.from(hooked, ([name, t]) => ({ ...t, name })),
        toolChoice: input.toolChoice,
        ...generation,
        providerOptions: Object.keys(providerOptions).length === 0 ? undefined : providerOptions,
      })

      const baseURL = base.model.route.endpoint.baseURL
      const modelHook = yield* hooks.trigger("session", "model.request", {
        ...scope,
        baseURL,
        headers: { ...base.headers },
      })
      const route =
        modelHook.baseURL !== undefined && modelHook.baseURL !== baseURL
          ? base.model.route.with({ endpoint: { baseURL: modelHook.baseURL } })
          : base.model.route
      // ACF: CP-ocp-063. The warning used to end assistant. Preserve Copilot initiation without changing its general
      // tail policy.
      const last = base.messages.at(-1)
      const warning =
        model.ref.providerID === "github-copilot" &&
        last?.role === "user" &&
        last.requestOnly === true &&
        last.content.length === 1 &&
        last.content[0]?.type === "text" &&
        last.content[0].text === MAX_STEPS_PROMPT
      const headers = warning ? { ...modelHook.headers } : modelHook.headers
      if (warning) {
        for (const key of Object.keys(headers)) if (key.toLowerCase() === "x-initiator") delete headers[key]
        headers["x-initiator"] = "agent"
      }
      // The spread keeps `base.messages`: context owners match their `project` captures by that array (ACF: CP-ocp-097).
      const request = {
        ...base,
        model: route === base.model.route ? base.model : LanguageModel.update(base.model, { route }),
        headers: Object.keys(headers).length === 0 ? undefined : headers,
      }
      const sources = ContextIdentity.current(request.messages, identities)
      const observation =
        kind === "primary" && input.context
          ? yield* Option.isSome(contextPreparation)
              ? contextPreparation.value.observe(
                  input.context,
                  request,
                  sources,
                  (measured, separate) =>
                    outputLimit(model.limit, separate ? undefined : { measured, estimated: 0 }, WINDOW_HEADROOM),
                  fitted,
                  input.fit !== undefined,
                )
              : Effect.die("Managed request requires ContextPrepare.Service")
          : undefined
      const hasHttpHooks =
        (yield* hooks.has("session", "http.request", model.ref.providerID)) ||
        (yield* hooks.has("session", "http.response", model.ref.providerID))
      // ACF: CP-ocp-116. Holds observe eligible primaries as they compile and replay outside context preparation;
      // their discarded replies never enter history. WebSocket-bound sessions, transports other than HTTP JSON and
      // requests whose model.request hook moved the endpoint are not held, so they are not observed.
      const bound = input.webSocket === "session" && model.transport === "websocket"
      const cacheHold =
        kind === "primary" && !bound && route === base.model.route && route.transport.id === "http-json"
          ? input.cacheHold
          : undefined
      const observed: { post?: CacheHoldCaches.Post } = {}
      const http: StreamOptions["http"] = hasHttpHooks
        ? hookChain(
            hooks,
            scope,
            cacheHold
              ? (sent) => {
                  // The tap belongs to the observation this request compiled with.
                  const post = observed.post
                  return post
                    ? Effect.sync(() => CacheHoldCaches.tap(post, url(sent))).pipe(
                        Effect.catchDefect(() =>
                          Effect.sync(() => {
                            post.failed = true
                          }),
                        ),
                      )
                    : Effect.void
                }
              : undefined,
          )
        : undefined
      const observe: StreamOptions["observe"] = cacheHold
        ? (compiled) => {
            const post: CacheHoldCaches.Post | undefined = hasHttpHooks ? { failed: false } : undefined
            observed.post = post
            cacheHold.observe({
              compiled,
              stamp: {
                ref: model.ref,
                package: model.package,
                model: model.model.id,
                route: model.model.route.id,
                protocol: model.model.route.protocol,
                transport: model.model.route.transport.id,
                baseURL: model.model.route.endpoint.baseURL,
              },
              agent: input.agent,
              ...(post ? { hooks: { chain: replayChain(hooks, scope), post } } : {}),
            })
          }
        : undefined
      // HTTP hooks wrap every HTTP request, including the WebSocket fallback path. The route decides
      // which transport actually carries the request, so both hook families are always offered.
      const webSocket = bound
        ? transport.bind(
            session.id,
            {
              handshake: (connect) =>
                hooks
                  .trigger("session", "experimental.ws.handshake", {
                    ...scope,
                    url: connect.url,
                    headers: connect.headers,
                  })
                  .pipe(Effect.map((event) => ({ url: event.url, headers: event.headers }))),
              send: (frame) =>
                hooks
                  .trigger("session", "experimental.ws.send", { ...scope, frame })
                  .pipe(Effect.map((event) => event.frame)),
              receive: (frame) =>
                hooks
                  .trigger("session", "experimental.ws.receive", { ...scope, frame })
                  .pipe(Effect.map((event) => event.frame)),
            },
            model.chunkTimeout,
          )
        : undefined

      return {
        event: shaped,
        request: observation?.request ?? request,
        cacheHold: input.cacheHold,
        sources,
        ...(observation?.rerender
          ? {
              rerender: {
                floor: observation.rerender,
                ...(shaped.options.maxTokens !== fitted ? { fit: { maxTokens: shaped.options.maxTokens } } : {}),
              },
            }
          : {}),
        options: {
          ...(http ? { http } : {}),
          ...(webSocket ? { webSocket } : {}),
          ...(observe ? { observe } : {}),
          // ACF: CP-ocp-126. The Claude add-on can rewrite the destination after compile.
          ...(observation?.cacheAnchor && !process.env.ANTHROPIC_BASE_URL?.trim()
            ? { cacheAnchor: observation.cacheAnchor }
            : {}),
        },
        retry: (event: Parameters<Prepared["retry"]>[0]) =>
          hooks.trigger("session", "retry", event).pipe(Effect.asVoid),
        // Permission.assert and the question tool throw declines as defects so tools cannot
        // catch them and turn a "no" into model-visible output. Recover them here as failures,
        // including declines a tool rethrew and its wrapper attached to a Tool.Error, as Promise
        // plugin tools do.
        executeTool: (call: Parameters<Prepared["executeTool"]>[0]) =>
          tools.execute({ ...call, definitions: hooked }).pipe(
            Effect.catchCauseFilter(
              (cause) => {
                const decline = cause.reasons
                  .map((r) => (Cause.isDieReason(r) ? r.defect : Cause.isFailReason(r) ? r.error.error : undefined))
                  .find(
                    (
                      value,
                    ): value is
                      | Permission.DeclinedError
                      | QuestionTool.CancelledError
                      | Permission.NoReplyError
                      | Permission.ResponseError =>
                      value instanceof Permission.DeclinedError ||
                      value instanceof QuestionTool.CancelledError ||
                      value instanceof Permission.NoReplyError ||
                      value instanceof Permission.ResponseError,
                  )
                return decline ? Result.succeed(decline) : Result.fail(cause)
              },
              (decline) =>
                Effect.fail(
                  decline instanceof Permission.NoReplyError || decline instanceof Permission.ResponseError
                    ? new Tool.Error({ message: decline.message })
                    : decline,
                ),
            ),
          ),
      }
    })

    const agentHook =
      (name: "context" | "compaction" | "generate", input: Input) =>
      (draft: SessionRequest, tools: Definitions, identities: Map<Message, Source>) =>
        Effect.gen(function* () {
          const event = {
            ...draft,
            agent: input.agent,
            tools,
            ...(name === "compaction" && input.summary ? { summary: structuredClone(input.summary) } : {}),
            ...(name === "context"
              ? {
                  compaction: input.compaction,
                  assistantMessageID: input.assistantMessageID,
                  apiModelID: input.model.model.id,
                  notices: input.notices ?? SessionNotice.policy(input.model),
                  declare: (_ids: ReadonlyArray<string>) => {},
                }
              : {}),
          }
          if (name !== "context" || event.notices?.requestOnly !== "refuse")
            return yield* hooks.trigger("session", name, event)
          const barrier = SessionRefusal.guard(event, input.sources, bus, undefined, identities)
          yield* hooks.triggerGuarded("session", "context", event, barrier.run)
          const sources = yield* barrier.finish
          for (const [message, source] of sources) identities.set(message, source)
          return event
        })

    return Service.of({
      primary: (input) => prepare("primary", input, agentHook("context", input)),
      compaction: (input) => prepare("compaction", input, agentHook("compaction", input)),
      generate: (input) => prepare("generate", input, agentHook("generate", input)),
      title: (input) => prepare("title", input, (draft) => hooks.trigger("session", "title", draft)),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [PluginHooks.node, SessionModelTransport.node, App.node, Bus.node, ContextPrepare.node],
})
