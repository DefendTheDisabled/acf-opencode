// ACF: CP-ocp-126 section 3.9 items 2, 4 and 10 (carrier and compaction), plus the native compiled body-override
// control. Every case sends through the real compiler, lowerer and HTTP transport into a local handler: nothing
// leaves the process. Each decline is paired with a witness that the declined arm still had something to move.
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import {
  ai,
  AssistantMessage,
  CacheHint,
  CompactionCheckpointResponse,
  CompactionResponse,
  LanguageModel,
  type LLMRequest,
  Media,
  Message,
  ProviderID,
  ToolCallPart,
  UserMessage,
} from "../src/effect.js"
import { Auth, LLMClient, type TransportExecuteOptions, type WebSocketChannelExecutor } from "../src/route.js"
import type {
  AnyRoute,
  CompactOperation,
  CompiledRequest,
  EndpointCompactOptions,
  StreamOptions,
  TriggerCompactOperation,
} from "../src/route/client.js"
import type { HttpMiddleware, Transport } from "../src/route/transport/index.js"
import { AnthropicMessages } from "../src/protocols/anthropic-messages.js"
import { Anthropic, GoogleVertexMessages, MiniMax } from "../src/providers/index.js"
import { normalizeToolHistory } from "../src/tool-history.js"
import { it } from "./lib/effect.js"
import { dynamicResponse } from "./lib/http.js"
import { sseEvents } from "./lib/sse.js"

type Key = NonNullable<StreamOptions["cacheAnchor"]>

/** The shape the real ResponsesCheckpoint returns, for capturing trigger operations that make no request. */
const checkpointResponse = () =>
  new CompactionCheckpointResponse({
    checkpoint: { type: "compaction", provider: ProviderID.make("anthropic"), encrypted: "opaque" },
    responseID: "resp_fixture",
  })

interface Block {
  readonly type: string
  readonly text?: string
  readonly tool?: { readonly definition?: { readonly name: string; readonly cache_control?: unknown } }
  readonly tool_use_id?: string
  readonly is_error?: boolean
  readonly cache_control?: unknown
}

interface Body {
  readonly tools?: ReadonlyArray<{ readonly name: string; readonly cache_control?: unknown }>
  readonly system?: ReadonlyArray<Block>
  readonly messages: ReadonlyArray<{ readonly role: string; readonly content: ReadonlyArray<Block> }>
  readonly metadata?: unknown
  readonly cache_control?: unknown
}

interface Sent {
  readonly url: string
  readonly text: string
  readonly body: Body
}

const reply = sseEvents(
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 0 } },
  { type: "message_stop" },
)

/** Send one request through the real client and return the bytes the transport produced. */
const send = (request: LLMRequest, options?: StreamOptions) =>
  Effect.gen(function* () {
    const sent: Sent[] = []
    yield* LLMClient.generate(request, options).pipe(
      Effect.provide(
        dynamicResponse((input) =>
          Effect.sync(() => {
            sent.push({ url: input.request.url, text: input.text, body: JSON.parse(input.text) })
            return input.respond(reply, { headers: { "content-type": "text/event-stream" } })
          }),
        ),
      ),
    )
    expect(sent).toHaveLength(1)
    return sent[0]!
  })

/** Every inline marker on the wire, keyed by its JSON path. */
const markers = (body: Body) =>
  Object.fromEntries([
    ...(body.tools ?? []).flatMap((tool, i) => (tool.cache_control ? [[`tools.${i}`, tool.cache_control]] : [])),
    ...(body.system ?? []).flatMap((part, i) => (part.cache_control ? [[`system.${i}`, part.cache_control]] : [])),
    ...body.messages.flatMap((message, i) =>
      message.content.flatMap((block, j) => {
        const path = `messages.${i}.content.${j}`
        return [
          ...(block.cache_control ? [[path, block.cache_control]] : []),
          ...(block.tool?.definition?.cache_control
            ? [[`${path}.tool.definition`, block.tool.definition.cache_control]]
            : []),
        ]
      }),
    ),
  ])

const child = (node: unknown, key: string): unknown => {
  if (Array.isArray(node)) return node[Number(key)]
  if (typeof node === "object" && node !== null) return (node as Record<string, unknown>)[key]
  return undefined
}

/** A copy of the body without the markers at `paths`. */
const strip = (body: Body, paths: ReadonlyArray<string>) => {
  const copy: unknown = structuredClone(body)
  for (const path of paths) {
    const target = path.split(".").reduce(child, copy)
    if (typeof target === "object" && target !== null) delete (target as Record<string, unknown>).cache_control
  }
  return copy
}

/** The wire path of the one block a predicate selects. */
const pathOf = (body: Body, pick: (block: Block, role: string) => boolean) => {
  const paths = body.messages.flatMap((message, i) =>
    message.content.flatMap((block, j) => (pick(block, message.role) ? [`messages.${i}.content.${j}`] : [])),
  )
  expect(paths).toHaveLength(1)
  return paths[0]!
}

const textPath = (body: Body, text: string) => pathOf(body, (block) => block.type === "text" && block.text === text)

/**
 * The anchor moved AUTO's first-system marker to `endpoint`: the donor lost its mark, the endpoint gained the same
 * control, every other mark and its value stayed, and the body is otherwise identical to the undeclared one.
 */
const expectMoved = (plain: Sent, anchored: Sent, endpoint: string) => {
  const before = markers(plain.body)
  const after = markers(anchored.body)
  expect(before["system.0"]).toBeDefined()
  expect(before[endpoint]).toBeUndefined()
  const expected = Object.fromEntries(
    Object.entries(before).map(([path, control]) => (path === "system.0" ? [endpoint, control] : [path, control])),
  )
  expect(after).toEqual(expected)
  expect(Object.keys(after)).toHaveLength(Object.keys(before).length)
  expect(JSON.stringify(strip(anchored.body, [endpoint]))).toBe(JSON.stringify(strip(plain.body, ["system.0"])))
  expect(anchored.url).toBe(plain.url)
}

/** The anchor declined: the transport bytes are those of the undeclared request. */
const expectDeclined = (plain: Sent, anchored: Sent) => {
  expect(anchored.text).toBe(plain.text)
  expect(anchored.url).toBe(plain.url)
}

const pair = (request: LLMRequest, key: Key, extra?: StreamOptions) =>
  Effect.gen(function* () {
    const plain = yield* send(request, extra)
    const anchored = yield* send(request, { ...extra, cacheAnchor: key })
    return { plain, anchored }
  })

const auth = Auth.header("x-api-key", "test")
const MODEL = "claude-opus-5-5"
/** The native route exactly as the route module defines it; the one-factor variants below each change one thing. */
const native = AnthropicMessages.route.with({ auth }).model({ id: MODEL })
/** The same route as the provider package configures it, which is what Core's Claude sessions use. */
const configured = Anthropic.configure({ apiKey: "test" }).model(MODEL)

const tool = { name: "lookup", description: "Look up a value", inputSchema: { type: "object", properties: {} } }
const system = [
  { type: "text" as const, text: "Base agent" },
  { type: "text" as const, text: "Project instructions" },
]
const row = (id: string, role: "user" | "assistant", text: string) =>
  role === "user"
    ? new UserMessage({ id, role, content: [Message.text(text)] })
    : new AssistantMessage({ id, role, content: [Message.text(text)] })
const conversation = [
  row("msg_u1", "user", "First question"),
  row("msg_a1", "assistant", "First answer"),
  row("msg_u2", "user", "Latest question"),
]
const ANCHOR: Key = { message: "msg_a1" }
const ENDPOINT = "messages.1.content.0"

const history = (model: LanguageModel, input: Partial<Omit<Parameters<typeof ai.request>[0], "prompt">> = {}) =>
  ai.request({ model, system, tools: [tool], messages: conversation, ...input })

/** AUTO's layout on the native route: last tool, first and last system part, conversation tail. */
const expectAutoLayout = (sent: Sent) =>
  expect(Object.keys(markers(sent.body))).toEqual(["tools.0", "system.0", "system.1", "messages.2.content.0"])

describe("CP-ocp-126 cache anchor: route and policy (3.9 item 2)", () => {
  for (const [name, model] of [
    ["the route module's native route", native],
    ["the provider package's native route", configured],
  ] as const) {
    for (const cache of [undefined, "auto"] as const) {
      it.effect(`moves the first-system marker on ${name} with cache ${cache ?? "absent"}`, () =>
        Effect.gen(function* () {
          const result = yield* pair(history(model, { cache }), ANCHOR)
          expectAutoLayout(result.plain)
          expectMoved(result.plain, result.anchored, ENDPOINT)
          expect(Object.keys(markers(result.anchored.body))).toHaveLength(4)
        }),
      )
    }
  }

  it.effect("keeps a { ttl } policy's lifetime on the moved marker and on every other marker", () =>
    Effect.gen(function* () {
      const result = yield* pair(history(native, { cache: { ttl: "1h" } }), ANCHOR)
      expectMoved(result.plain, result.anchored, ENDPOINT)
      expect(Object.values(markers(result.anchored.body))).toEqual(
        Array.from({ length: 4 }, () => ({ type: "ephemeral", ttl: "1h" })),
      )
    }),
  )

  it.effect("treats a trailing slash on the first-party base URL as the first-party URL", () =>
    Effect.gen(function* () {
      const model = Anthropic.configure({ apiKey: "test", baseURL: `${AnthropicMessages.DEFAULT_BASE_URL}/` }).model(
        MODEL,
      )
      expect(model.route.endpoint.baseURL).toBe("https://api.anthropic.com/v1/")
      const result = yield* pair(history(model), ANCHOR)
      expectMoved(result.plain, result.anchored, ENDPOINT)
    }),
  )

  it.effect("moves one of three inline markers on a tool-less request and keeps the free top-level control", () =>
    Effect.gen(function* () {
      const result = yield* pair(
        history(native, { tools: [], providerOptions: { cacheControl: { type: "ephemeral", ttl: "1h" } } }),
        ANCHOR,
      )
      expect(Object.keys(markers(result.plain.body))).toEqual(["system.0", "system.1", "messages.2.content.0"])
      expect(result.plain.body.cache_control).toEqual({ type: "ephemeral", ttl: "1h" })
      expectMoved(result.plain, result.anchored, ENDPOINT)
      expect(result.anchored.body.cache_control).toEqual(result.plain.body.cache_control)
    }),
  )

  // Real shared-lowerer routes: same Anthropic body and AUTO markers, different route ID, provider and URL.
  for (const [name, model] of [
    ["MiniMax", MiniMax.configure({ apiKey: "test" }).model("MiniMax-M3")],
    [
      "Vertex",
      GoogleVertexMessages.configure({ accessToken: "test", location: "global", project: "test" }).model(
        "claude-opus-4-8",
      ),
    ],
  ] as const) {
    it.effect(`declines on ${name} although AUTO marks it`, () =>
      Effect.gen(function* () {
        const result = yield* pair(history(model), ANCHOR)
        expect(markers(result.plain.body)["system.0"]).toBeDefined()
        expect(markers(result.plain.body)[ENDPOINT]).toBeUndefined()
        expectDeclined(result.plain, result.anchored)
      }),
    )
  }

  // Each confusable differs from `native` in one factor only; the witnesses show that factor is the only difference.
  const confusables = [
    {
      name: "only route.id changed (protocol, provider and URL still first-party)",
      model: AnthropicMessages.route.with({ id: "anthropic-compatible-messages", auth }).model({ id: MODEL }),
      witness: (model: LanguageModel) => {
        expect(model.route.id).toBe("anthropic-compatible-messages")
        expect(model.route.protocol).toBe("anthropic-messages")
        expect(String(model.provider)).toBe("anthropic")
        expect(model.route.endpoint.baseURL).toBe(AnthropicMessages.DEFAULT_BASE_URL)
      },
    },
    {
      name: "only the provider changed",
      model: AnthropicMessages.route.with({ provider: "anthropic-proxy", auth }).model({ id: MODEL }),
      witness: (model: LanguageModel) => {
        expect(model.route.id).toBe("anthropic-messages")
        expect(String(model.provider)).toBe("anthropic-proxy")
        expect(model.route.endpoint.baseURL).toBe(AnthropicMessages.DEFAULT_BASE_URL)
      },
    },
    {
      name: "only the cache format changed",
      model: AnthropicMessages.route.with({ auth }).model({ id: MODEL, compatibility: { cacheFormat: "anthropic" } }),
      witness: (model: LanguageModel) => {
        expect(model.route.id).toBe("anthropic-messages")
        expect(String(model.provider)).toBe("anthropic")
        expect(model.route.endpoint.baseURL).toBe(AnthropicMessages.DEFAULT_BASE_URL)
        expect(model.compatibility?.cacheFormat).toBe("anthropic")
      },
    },
  ]
  for (const confusable of confusables) {
    it.effect(`declines when ${confusable.name}`, () =>
      Effect.gen(function* () {
        confusable.witness(confusable.model)
        const result = yield* pair(history(confusable.model), ANCHOR)
        expectAutoLayout(result.plain)
        expectDeclined(result.plain, result.anchored)
      }),
    )
  }

  it.effect("declines when only the base URL changed, applied to the final request as Core's model.request does", () =>
    Effect.gen(function* () {
      const request = history(native)
      // Core's model.request hook rebinds the route endpoint after the request is built (model-request.ts).
      const moved = {
        ...request,
        model: LanguageModel.update(request.model, {
          route: request.model.route.with({ endpoint: { baseURL: "https://anthropic-proxy.example.test/v1" } }),
        }),
      }
      expect(moved.model.route.id).toBe("anthropic-messages")
      expect(String(moved.model.provider)).toBe("anthropic")
      const result = yield* pair(moved, ANCHOR)
      expect(result.plain.url.startsWith("https://anthropic-proxy.example.test/v1/messages")).toBe(true)
      expectAutoLayout(result.plain)
      expectDeclined(result.plain, result.anchored)
    }),
  )

  it.effect("declines under the none policy, where there is no marker to move", () =>
    Effect.gen(function* () {
      const result = yield* pair(history(native, { cache: "none" }), ANCHOR)
      expect(markers(result.plain.body)).toEqual({})
      expectDeclined(result.plain, result.anchored)
    }),
  )

  it.effect("declines under explicit placement even when it produces AUTO's exact layout", () =>
    Effect.gen(function* () {
      const explicit = history(native, { cache: { tools: true, system: true, messages: { tail: 1 } } })
      const result = yield* pair(explicit, ANCHOR)
      // Witness: the explicit layout is byte-identical to AUTO's, so only the policy form can explain a decline.
      expect(result.plain.text).toBe((yield* send(history(native))).text)
      expectDeclined(result.plain, result.anchored)
    }),
  )
})

describe("CP-ocp-126 cache anchor: configured body overrides (M1, native compiled HTTP)", () => {
  const overlaid = (body: Record<string, unknown>) =>
    Anthropic.configure({ apiKey: "test", http: { body } }).model(MODEL)

  it.effect("declines when an overlay replaces system, which would otherwise put five markers on the wire", () =>
    Effect.gen(function* () {
      // The overlay carries the system blocks with their own markers, as a copied body would.
      const overlay = [
        { type: "text", text: "Base agent", cache_control: { type: "ephemeral" } },
        { type: "text", text: "Project instructions", cache_control: { type: "ephemeral" } },
      ]
      const result = yield* pair(history(overlaid({ system: overlay })), ANCHOR)
      // Witnesses: the overlay replaced the whole array after lowering, and the wire carries four markers.
      expect(result.plain.body.system).toEqual(overlay)
      expect(Object.keys(markers(result.plain.body))).toEqual([
        "tools.0",
        "system.0",
        "system.1",
        "messages.2.content.0",
      ])
      expectDeclined(result.plain, result.anchored)
      expect(Object.keys(markers(result.anchored.body))).toHaveLength(4)
    }),
  )

  it.effect("declines for any nonempty overlay, not only one that names system", () =>
    Effect.gen(function* () {
      const result = yield* pair(history(overlaid({ metadata: { user_id: "fixture-user" } })), ANCHOR)
      expect(result.plain.body.metadata).toEqual({ user_id: "fixture-user" })
      expectAutoLayout(result.plain)
      expectDeclined(result.plain, result.anchored)
    }),
  )

  for (const origin of ["route", "model"] as const)
    it.effect(`R11: a system override from ${origin} defaults alone declines byte-identically`, () =>
      Effect.gen(function* () {
        const control = yield* pair(history(native), ANCHOR)
        const overlay = (control.plain.body.system ?? []).map((block) => ({ ...block, text: `Default: ${block.text}` }))
        expect(overlay).toHaveLength(2)
        const http = { body: { system: overlay } }
        const model =
          origin === "route"
            ? LanguageModel.update(native, { route: native.route.with({ http }) })
            : LanguageModel.update(native, { options: { http } })
        const request = history(model)
        expect(request.http?.body).toBeUndefined()
        expect(model.route.options?.http?.body).toEqual(origin === "route" ? http.body : undefined)
        // v2.4.3 folds route defaults into model.options at model construction.
        expect(model.options?.http?.body).toEqual(http.body)

        const seen: CompiledRequest[] = []
        const trial = yield* pair(request, ANCHOR, { observe: (compiled) => void seen.push(compiled) })
        expect(seen.map((entry) => entry.request.http?.body)).toEqual([http.body, http.body])
        expect(trial.plain.body.system).toEqual(overlay)
        expectAutoLayout(trial.plain)
        expectDeclined(trial.plain, trial.anchored)
        expectMoved(control.plain, control.anchored, ENDPOINT)
      }),
    )

  it.effect("a request-body override wins over the model default, and both effective bodies decline", () =>
    Effect.gen(function* () {
      const control = yield* pair(history(native), ANCHOR)
      expectMoved(control.plain, control.anchored, ENDPOINT)
      const overlay = (label: string) =>
        (control.plain.body.system ?? []).map((block) => ({ ...block, text: `${label}: ${block.text}` }))
      const modelBody = { system: overlay("Model"), metadata: { user_id: "fixture-model-user" } }
      const requestBody = { system: overlay("Request") }
      const model = LanguageModel.update(native, { options: { http: { body: modelBody } } })
      for (const [selected, input, system, metadata] of [
        [model, {}, modelBody.system, modelBody.metadata],
        [native, { http: { body: requestBody } }, requestBody.system, undefined],
        [model, { http: { body: requestBody } }, requestBody.system, modelBody.metadata],
      ] as const) {
        const result = yield* pair(history(selected, input), ANCHOR)
        expect(system).toHaveLength(2)
        expect(result.plain.body.system).toEqual(system)
        expect(result.plain.body.metadata).toEqual(metadata)
        expectAutoLayout(result.plain)
        expectDeclined(result.plain, result.anchored)
      }
    }),
  )

  // Section 3.4: only a nonempty body declines, so an empty overlay keeps the anchor.
  it.effect("still moves under an empty overlay, whose wire is the no-overlay wire", () =>
    Effect.gen(function* () {
      const result = yield* pair(history(overlaid({})), ANCHOR)
      expect(result.plain.text).toBe((yield* send(history(configured))).text)
      expectMoved(result.plain, result.anchored, ENDPOINT)
    }),
  )
})

describe("CP-ocp-126 cache anchor: normalization shifts the endpoint (3.9 item 4)", () => {
  const call = (id: string) => ToolCallPart.make({ id, name: "lookup", input: {} })
  const indexOf = (messages: ReadonlyArray<Message>, pick: (message: Message) => boolean) => messages.findIndex(pick)

  it.effect("marks the keyed message after a manufactured missing result shifts it", () =>
    Effect.gen(function* () {
      const raw = [
        row("msg_u1", "user", "Start"),
        new AssistantMessage({ id: "msg_a1", role: "assistant", content: [call("call_open")] }),
        row("msg_u2", "user", "Interrupted, continue"),
        row("msg_a2", "assistant", "Second answer"),
        row("msg_u3", "user", "Latest question"),
      ]
      // Witness: the client's own normalizer inserts a result before the endpoint, shifting it by one.
      const normalized = normalizeToolHistory(raw)
      const rawIndex = indexOf(raw, (message) => message.id === "msg_a2")
      expect(indexOf(normalized, (message) => message.id === "msg_a2")).toBe(rawIndex + 1)
      expect(normalized[2]?.content[0]).toMatchObject({
        type: "tool-result",
        id: "call_open",
        result: { type: "error", value: "Tool result missing" },
      })
      // An index carried from the raw history would now select this message instead.
      expect(normalized[rawIndex]?.id).toBe("msg_u2")

      const result = yield* pair(history(native, { messages: raw }), { message: "msg_a2" })
      const endpoint = textPath(result.plain.body, "Second answer")
      expectMoved(result.plain, result.anchored, endpoint)
      expect(markers(result.anchored.body)[textPath(result.anchored.body, "Interrupted, continue")]).toBeUndefined()
      const missing = pathOf(result.anchored.body, (block) => block.type === "tool_result")
      expect(markers(result.anchored.body)[missing]).toBeUndefined()
    }),
  )

  it.effect("marks the keyed tool result after a system update is held past it and its message is rebuilt", () =>
    Effect.gen(function* () {
      const first = Message.tool({ id: "call_1", name: "stale-name", result: "one", resultType: "text" })
      const raw = [
        row("msg_u1", "user", "Start"),
        new AssistantMessage({ id: "msg_a1", role: "assistant", content: [call("call_1"), call("call_2")] }),
        Message.system("Mid-tool update."),
        first,
        Message.tool({ id: "call_2", name: "lookup", result: "two", resultType: "text" }),
        row("msg_a2", "assistant", "After the tools"),
        row("msg_u2", "user", "Latest question"),
      ]
      // Witnesses: the update moves from before the endpoint to after both results, the endpoint's index shifts,
      // and the endpoint's message is rebuilt, so neither an index nor object identity survives.
      const normalized = normalizeToolHistory(raw)
      const isFirst = (message: Message) =>
        message.role === "tool" && message.content.some((part) => part.type === "tool-result" && part.id === "call_1")
      const rawIndex = indexOf(raw, isFirst)
      const endpointIndex = indexOf(normalized, isFirst)
      expect(endpointIndex).toBe(rawIndex - 1)
      expect(indexOf(raw, (message) => message.role === "system")).toBeLessThan(rawIndex)
      expect(indexOf(normalized, (message) => message.role === "system")).toBeGreaterThan(endpointIndex)
      expect(normalized[endpointIndex]).not.toBe(first)
      expect(normalized[rawIndex]?.content[0]).toMatchObject({ type: "tool-result", id: "call_2" })

      const result = yield* pair(history(native, { messages: raw }), { toolResult: "call_1" })
      const endpoint = pathOf(
        result.plain.body,
        (block) => block.type === "tool_result" && block.tool_use_id === "call_1",
      )
      const sibling = pathOf(
        result.plain.body,
        (block) => block.type === "tool_result" && block.tool_use_id === "call_2",
      )
      expectMoved(result.plain, result.anchored, endpoint)
      expect(markers(result.anchored.body)[sibling]).toBeUndefined()
    }),
  )

  it.effect("declines a tool-result key that matches a real result and a manufactured one", () =>
    Effect.gen(function* () {
      const raw = [
        row("msg_u1", "user", "Start"),
        new AssistantMessage({ id: "msg_a1", role: "assistant", content: [call("call_reused")] }),
        Message.tool({ id: "call_reused", name: "lookup", result: "real", resultType: "text" }),
        row("msg_u2", "user", "Again"),
        new AssistantMessage({ id: "msg_a2", role: "assistant", content: [call("call_reused")] }),
        row("msg_u3", "user", "Latest question"),
      ]
      const request = history(native, { messages: raw })
      const result = yield* pair(request, { toolResult: "call_reused" })
      // Witness: the wire really carries two results for that call ID, one of them manufactured.
      const results = result.plain.body.messages.flatMap((message) =>
        message.content.filter((block) => block.type === "tool_result" && block.tool_use_id === "call_reused"),
      )
      expect(results).toHaveLength(2)
      expect(results.filter((block) => block.is_error === true)).toHaveLength(1)
      expectDeclined(result.plain, result.anchored)

      // Companion: the same history is otherwise eligible, so the duplicate is the only reason for the decline.
      const control = yield* pair(request, { message: "msg_u2" })
      expectMoved(control.plain, control.anchored, textPath(control.plain.body, "Again"))
    }),
  )

  it.effect("declines a message key that matches both a user and an assistant message", () =>
    Effect.gen(function* () {
      const raw = [
        row("msg_duplicate", "user", "First occurrence"),
        row("msg_duplicate", "assistant", "Second occurrence"),
        row("msg_unique", "user", "Unique candidate"),
        row("msg_tail", "assistant", "Latest answer"),
      ]
      const request = history(native, { messages: raw })
      const ambiguous = yield* pair(request, { message: "msg_duplicate" })
      expect(textPath(ambiguous.plain.body, "First occurrence")).not.toBe(
        textPath(ambiguous.plain.body, "Second occurrence"),
      )
      expectDeclined(ambiguous.plain, ambiguous.anchored)

      const control = yield* pair(request, { message: "msg_unique" })
      expectMoved(control.plain, control.anchored, textPath(control.plain.body, "Unique candidate"))
    }),
  )
})

describe("CP-ocp-126 cache anchor: v2.4.3 tool changes and media", () => {
  const toolUpdates = LanguageModel.update(native, {
    capabilities: { systemUpdates: true, tools: { updates: ["add"] } },
  })
  const toolUpdate = (name: string, cache?: CacheHint) => Message.tools({ add: [{ ...tool, name, cache }] })

  it.effect("skips retained tool changes beside the anchor and at the canonical tail", () =>
    Effect.gen(function* () {
      const messages = [
        conversation[0]!,
        toolUpdate("candidate_neighbor"),
        ...conversation.slice(1),
        toolUpdate("after_tail"),
      ]
      const result = yield* pair(history(toolUpdates, { messages }), ANCHOR)
      const additions = result.plain.body.messages.flatMap((message) =>
        message.content.filter((block) => block.type === "tool_addition"),
      )
      // Neither update folded into the initial tool list. The trailing one is not a usable AUTO tail.
      expect(additions.map((block) => block.tool?.definition?.name)).toEqual(["candidate_neighbor", "after_tail"])
      expect(result.plain.body.messages.at(-1)?.content).toEqual([additions[1]!])
      expect(result.plain.body.tools?.map((tool) => tool.name)).toEqual(["lookup"])
      expect(markers(result.plain.body)[textPath(result.plain.body, "Latest question")]).toBeDefined()
      expectMoved(result.plain, result.anchored, textPath(result.plain.body, "First answer"))
    }),
  )

  it.effect("declines a manual hint nested in a retained tool addition", () =>
    Effect.gen(function* () {
      const request = (cache?: CacheHint) =>
        history(toolUpdates, {
          tools: [],
          messages: [conversation[0]!, toolUpdate("added", cache), ...conversation.slice(1)],
        })
      const control = yield* pair(request(), ANCHOR)
      expectMoved(control.plain, control.anchored, textPath(control.plain.body, "First answer"))

      const result = yield* pair(request(new CacheHint({ type: "ephemeral", ttl: "1h" })), ANCHOR)
      const added = result.plain.body.messages
        .flatMap((message) => message.content)
        .find((block) => block.type === "tool_addition")
      expect(added?.tool?.definition).toMatchObject({ name: "added", cache_control: { type: "ephemeral", ttl: "1h" } })
      expect(Object.keys(markers(result.plain.body))).toHaveLength(4)
      expectDeclined(result.plain, result.anchored)
    }),
  )

  it.effect("moves the marker to the video block emitted after a caption by the new lowerer", () =>
    Effect.gen(function* () {
      const clip = new UserMessage({
        id: "msg_clip",
        role: "user",
        content: [Message.text("Video caption"), Message.media(Media.base64("AAECAw==", "video/mp4"))],
      })
      const result = yield* pair(
        history(native, {
          providerOptions: { cacheControl: { type: "ephemeral", ttl: "1h" } },
          messages: [clip, ...conversation.slice(1)],
        }),
        { message: "msg_clip" },
      )
      expectAutoLayout(result.plain)
      const endpoint = pathOf(result.plain.body, (block, role) => role === "user" && block.type === "video")
      expect(result.plain.body.messages[0]?.content[1]).toMatchObject({
        type: "video",
        source: { type: "base64", media_type: "video/mp4", data: "AAECAw==" },
      })
      expectMoved(result.plain, result.anchored, endpoint)
      expect(Object.values(markers(result.anchored.body))).toEqual(
        Array.from({ length: 4 }, () => ({ type: "ephemeral", ttl: "1h" })),
      )
      expect(result.anchored.body.cache_control).toBeUndefined()
    }),
  )
})

describe("CP-ocp-126 cache anchor: the carrier stays compile-only (3.9 item 10)", () => {
  const spied = (base: LanguageModel) => {
    const seen: { prepare: Array<StreamOptions | undefined>; execute: Array<StreamOptions | undefined> } = {
      prepare: [],
      execute: [],
    }
    const route = base.route
    const spy: AnyRoute = {
      ...route,
      prepareTransport: (body, request, options) => {
        seen.prepare.push(options)
        return route.prepareTransport(body, request, options)
      },
      streamPrepared: (prepared, request, runtime, options) => {
        seen.execute.push(options)
        return route.streamPrepared(prepared, request, runtime, options)
      },
    }
    return { model: LanguageModel.update(base, { route: spy }), seen }
  }

  it.effect("strips the key at both transport handoffs and keeps every other option", () =>
    Effect.gen(function* () {
      const target = spied(native)
      let middlewareCalls = 0
      const middleware: HttpMiddleware = (request, next) => {
        middlewareCalls += 1
        return next(request)
      }
      const compiled: CompiledRequest[] = []
      const observe = (input: CompiledRequest) => {
        compiled.push(input)
      }
      // Frozen, so an implementation that deletes the key in place throws instead of passing.
      const options: StreamOptions = Object.freeze({ cacheAnchor: ANCHOR, http: middleware, observe })

      const control: CompiledRequest[] = []
      const plain = yield* send(history(native), {
        observe: (input) => {
          control.push(input)
        },
      })
      const anchored = yield* send(history(target.model), options)

      // Positive: the carrier reached the compiler.
      expectMoved(plain, anchored, ENDPOINT)
      expect(target.seen.prepare).toHaveLength(1)
      expect(target.seen.execute).toHaveLength(1)
      for (const handed of [target.seen.prepare[0], target.seen.execute[0]]) {
        expect(handed).toBeDefined()
        expect(handed !== undefined && "cacheAnchor" in handed).toBe(false)
        expect(handed?.http).toBe(middleware)
        expect(handed?.observe).toBe(observe)
      }
      expect(middlewareCalls).toBe(1)
      expect(options.cacheAnchor).toEqual(ANCHOR)
      // The compiled request carries no key of its own and no new provider or HTTP option.
      expect(compiled).toHaveLength(1)
      expect(control).toHaveLength(1)
      const request = compiled[0]!.request
      expect("cacheAnchor" in request).toBe(false)
      expect(request.providerOptions).toEqual(control[0]!.request.providerOptions)
      expect(request.http).toEqual(control[0]!.request.http)
      expect(request.headers).toEqual(control[0]!.request.headers)
      // The observer saw the anchored layout, so the observed request is the one the compiler marked.
      expect(compiled[0]!.body).toEqual(anchored.body)
    }),
  )

  it.effect("hands options without a key to both handoffs in their original shape", () =>
    Effect.gen(function* () {
      const middleware: HttpMiddleware = (request, next) => next(request)
      const withOptions = spied(native)
      const options = Object.freeze({ http: middleware })
      yield* send(history(withOptions.model), options)
      expect(withOptions.seen.prepare).toHaveLength(1)
      expect(withOptions.seen.execute).toHaveLength(1)
      for (const handed of [withOptions.seen.prepare[0], withOptions.seen.execute[0]]) expect(handed).toBe(options)

      const without = spied(native)
      yield* send(history(without.model))
      expect(without.seen.prepare).toEqual([undefined])
      expect(without.seen.execute).toEqual([undefined])
    }),
  )

  it.effect(
    "never applies a supplied key on either compaction call, while normal compile of the same request does",
    () =>
      Effect.gen(function* () {
        const captured: { trigger: LLMRequest[]; endpoint: LLMRequest[] } = { trigger: [], endpoint: [] }
        const trigger: TriggerCompactOperation = (request) =>
          Effect.sync(() => {
            captured.trigger.push(request)
            return checkpointResponse()
          })
        const endpoint: CompactOperation = (request) =>
          Effect.sync(() => {
            captured.endpoint.push(request)
            return new CompactionResponse({ replacement: [] })
          })
        // The native route with compaction operations attached: route ID, provider and URL stay first-party, so the
        // route predicate would accept the key and only the compaction path can explain its absence.
        const model = AnthropicMessages.route.with({ auth, compact: { trigger, endpoint } }).model({ id: MODEL })
        const request = history(model)
        const runtime = dynamicResponse(() => Effect.die("compaction operations here make no HTTP request"))

        if (!ai.canCompact(request, { mechanism: "trigger" })) return yield* Effect.die("expected trigger compaction")
        yield* ai.compact(request, { mechanism: "trigger", cacheAnchor: ANCHOR }).pipe(Effect.provide(runtime))
        if (!ai.canCompact(request)) return yield* Effect.die("expected endpoint compaction")
        // Endpoint options do not type the key; Core never sends one there. Supply it anyway to pin the compiler.
        // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- deliberately out-of-type input
        const endpointOptions = { cacheAnchor: ANCHOR } as unknown as EndpointCompactOptions
        yield* ai.compact(request, endpointOptions).pipe(Effect.provide(runtime))

        for (const prepared of [...captured.trigger, ...captured.endpoint]) {
          expect(prepared.system[0]?.cache).toBeDefined()
          const target = prepared.messages.find((message) => message.id === "msg_a1")
          expect(target?.content.every((part) => !("cache" in part) || part.cache === undefined)).toBe(true)
        }
        expect(captured.trigger).toHaveLength(1)
        expect(captured.endpoint).toHaveLength(1)

        // Companion: the same request and key through the stream compiler move the marker.
        const plain = yield* send(request)
        const anchored = yield* send(request, { cacheAnchor: ANCHOR })
        expectMoved(plain, anchored, ENDPOINT)
      }),
  )

  /** Wraps a route's own transport and records the options its `execute` receives, the transport-level handoff. */
  const executeSpy = <Body, Prepared>(transport: Transport<Body, Prepared, unknown>) => {
    const seen: Array<TransportExecuteOptions | undefined> = []
    const spy: Transport<Body, Prepared, unknown> = {
      ...transport,
      execute: (prepared, request, runtime, options) => {
        seen.push(options)
        return transport.execute(prepared, request, runtime, options)
      },
    }
    return { spy, seen }
  }
  // A legitimate transport option the HTTP routes here ignore, so its presence proves the instrument saw real options.
  const unusedSocket: WebSocketChannelExecutor = { execute: () => Effect.die("this route never opens a socket") }

  it.effect("keeps the key out of the transport's own execute options on a regular stream", () =>
    Effect.gen(function* () {
      const transport = executeSpy(AnthropicMessages.route.transport)
      const model = AnthropicMessages.route.with({ auth, transport: transport.spy }).model({ id: MODEL })
      const plain = yield* send(history(native))
      const anchored = yield* send(history(model), Object.freeze({ cacheAnchor: ANCHOR, webSocket: unusedSocket }))
      expectMoved(plain, anchored, ENDPOINT)
      expect(transport.seen).toHaveLength(1)
      expect(transport.seen[0]?.webSocket).toBe(unusedSocket)
      expect(transport.seen[0] !== undefined && "cacheAnchor" in transport.seen[0]).toBe(false)
    }),
  )

  // A third handoff: TriggerCompactOptions extends StreamOptions and ResponsesCheckpoint forwards its options
  // to both transport calls, so the key is stripped before compact.trigger. prepareRequest stays option-less there.
  it.effect("keeps the key out of the options a trigger compaction operation receives", () =>
    Effect.gen(function* () {
      const received: Array<Parameters<TriggerCompactOperation>[2]> = []
      const trigger: TriggerCompactOperation = (_request, _executor, options) =>
        Effect.sync(() => {
          received.push(options)
          return checkpointResponse()
        })
      const model = AnthropicMessages.route.with({ auth, compact: { trigger } }).model({ id: MODEL })
      const request = history(model)
      if (!ai.canCompact(request, { mechanism: "trigger" })) return yield* Effect.die("expected trigger compaction")
      yield* ai
        .compact(
          request,
          Object.freeze({ mechanism: "trigger" as const, cacheAnchor: ANCHOR, webSocket: unusedSocket }),
        )
        .pipe(Effect.provide(dynamicResponse(() => Effect.die("no HTTP request expected"))))
      expect(received[0]?.mechanism).toBe("trigger")
      expect(received[0]?.webSocket).toBe(unusedSocket)
      expect("cacheAnchor" in received[0]!).toBe(false)

      // Without a key the operation receives the caller's options object itself.
      const unkeyed = Object.freeze({ mechanism: "trigger" as const, webSocket: unusedSocket })
      yield* ai
        .compact(request, unkeyed)
        .pipe(Effect.provide(dynamicResponse(() => Effect.die("no HTTP request expected"))))
      expect(received).toHaveLength(2)
      expect(received[1]).toBe(unkeyed)
    }),
  )
})

// These overlap section 3.9 items 3 and 10's emits and distinct-system mutants at the policy level. Each decline has
// a witness that the confusable shape is real on the wire.
describe("CP-ocp-126 cache anchor: donor, tail and endpoint guards", () => {
  it.effect("the shared predicate matches native wire emission at the whitespace boundary", () =>
    Effect.gen(function* () {
      const cache = new CacheHint({ type: "ephemeral" })
      const empty = { type: "text", text: "", cache } as const
      const space = { ...empty, text: "  " }
      const answer = { ...empty, text: "Visible answer" }
      const sent = yield* send(
        history(native, {
          cache: "none",
          tools: [],
          system: [empty, space],
          messages: [conversation[0]!, Message.assistant([space, answer])],
        }),
      )
      const marker = { type: "ephemeral" }
      expect(sent.body.system).toEqual([{ type: "text", text: space.text, cache_control: marker }])
      expect(sent.body.messages[1]?.content).toEqual([{ type: "text", text: answer.text, cache_control: marker }])
      // The ordinary wire witnesses must hold even on the old compiler before it exposes the predicate.
      expect(typeof AnthropicMessages.emits).toBe("function")
      expect([
        AnthropicMessages.emits(empty, "system-prompt"),
        AnthropicMessages.emits(space, "system-prompt"),
        AnthropicMessages.emits(space, "assistant"),
        AnthropicMessages.emits(answer, "assistant"),
      ]).toEqual([false, true, false, true])
    }),
  )

  it.effect("declines with a single system part, whose one marker is both first and last", () =>
    Effect.gen(function* () {
      const result = yield* pair(history(native, { system: "Only system" }), ANCHOR)
      expect(Object.keys(markers(result.plain.body))).toEqual(["tools.0", "system.0", "messages.2.content.0"])
      expectDeclined(result.plain, result.anchored)
    }),
  )

  it.effect("declines when the first system part is empty, so AUTO's donor mark never reaches the wire", () =>
    Effect.gen(function* () {
      const result = yield* pair(
        history(native, {
          system: [
            { type: "text", text: "" },
            { type: "text", text: "Project instructions" },
          ],
        }),
        ANCHOR,
      )
      expect(result.plain.body.system).toEqual([
        { type: "text", text: "Project instructions", cache_control: { type: "ephemeral" } },
      ])
      expect(Object.keys(markers(result.plain.body))).toHaveLength(3)
      expectDeclined(result.plain, result.anchored)
    }),
  )

  it.effect("R11: declines if the last system marker does not survive lowering", () =>
    Effect.gen(function* () {
      const emptyLast = [system[0]!, { ...system[1]!, text: "" }]
      const trial = yield* pair(history(native, { system: emptyLast }), ANCHOR)
      expect(trial.plain.body.system).toEqual([{ ...system[0], cache_control: { type: "ephemeral" } }])
      expect(Object.keys(markers(trial.plain.body))).toEqual(["tools.0", "system.0", "messages.2.content.0"])
      expectDeclined(trial.plain, trial.anchored)

      const control = yield* pair(history(native, { system }), ANCHOR)
      expectAutoLayout(control.plain)
      expectMoved(control.plain, control.anchored, ENDPOINT)
    }),
  )

  it.effect("declines a keyed message whose only text is blank, which the lowerer drops", () =>
    Effect.gen(function* () {
      const messages = [
        row("msg_u1", "user", "First question"),
        row("msg_blank", "assistant", "   "),
        row("msg_u2", "user", "Latest question"),
      ]
      const result = yield* pair(history(native, { messages }), { message: "msg_blank" })
      expect(result.plain.body.messages.map((message) => message.role)).toEqual(["user", "user"])
      expectDeclined(result.plain, result.anchored)
    }),
  )

  it.effect("declines when AUTO's tail mark sits on blank text that never reaches the wire", () =>
    Effect.gen(function* () {
      const messages = [...conversation.slice(0, 2), row("msg_u2", "user", "  ")]
      const result = yield* pair(history(native, { messages }), ANCHOR)
      expect(Object.keys(markers(result.plain.body))).toEqual(["tools.0", "system.0", "system.1"])
      expectDeclined(result.plain, result.anchored)
    }),
  )

  it.effect("declines when AUTO's tail mark sits on a conversation system update", () =>
    Effect.gen(function* () {
      const messages = [...conversation, Message.system("Late update.")]
      const result = yield* pair(history(native, { messages }), ANCHOR)
      const tail = pathOf(
        result.plain.body,
        (block) => block.type === "text" && (block.text ?? "").includes("Late update."),
      )
      expect(markers(result.plain.body)[tail]).toBeDefined()
      expectDeclined(result.plain, result.anchored)
    }),
  )

  it.effect("declines a key on the tail itself, which already holds AUTO's mark", () =>
    Effect.gen(function* () {
      const result = yield* pair(history(native), { message: "msg_u2" })
      expect(markers(result.plain.body)["messages.2.content.0"]).toBeDefined()
      expectDeclined(result.plain, result.anchored)
    }),
  )

  it.effect("declines a key after the tail, on a request-only message", () =>
    Effect.gen(function* () {
      const messages = [
        ...conversation,
        new UserMessage({
          id: "msg_ro",
          role: "user",
          content: [Message.text("Step limit reached.")],
          requestOnly: true,
        }),
      ]
      const result = yield* pair(history(native, { messages }), { message: "msg_ro" })
      // Witness: the request-only message is emitted, unmarked, after AUTO's tail.
      const later = textPath(result.plain.body, "Step limit reached.")
      expect(markers(result.plain.body)[later]).toBeUndefined()
      expect(markers(result.plain.body)[textPath(result.plain.body, "Latest question")]).toBeDefined()
      expectDeclined(result.plain, result.anchored)
    }),
  )

  it.effect("declines with a manual hint in the request", () =>
    Effect.gen(function* () {
      const manual = { ...tool, cache: new CacheHint({ type: "ephemeral" }) }
      const result = yield* pair(history(native, { tools: [manual] }), ANCHOR)
      expectAutoLayout(result.plain)
      expectDeclined(result.plain, result.anchored)
    }),
  )
})
