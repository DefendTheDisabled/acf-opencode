// ACF: CP-ocp-126 section 3.9 item 5. A declared anchor on the excluded GPT routes changes nothing: the ChatGPT
// sign-in Responses route over HTTP, over WebSocket and on a WebSocket continuation that really takes the
// incremental path, and OpenAI Chat under an Anthropic cache format. Nothing leaves the process.
import { describe, expect } from "bun:test"
import { Effect, Layer, Stream } from "effect"
import { ai, AssistantMessage, Message, UserMessage, type LLMRequest } from "../../src/effect.js"
import {
  Auth,
  LLMClient,
  RequestExecutor,
  type ChannelCheckpoint,
  type ChannelCreate,
  type ChannelObservation,
  type WebSocketChannelExecutor,
} from "../../src/route.js"
import { compileRequest, type StreamOptions } from "../../src/route/client.js"
import * as OpenAI from "../../src/providers/openai.js"
import * as OpenAIChat from "../../src/protocols/openai-chat.js"
import * as ProviderShared from "../../src/protocols/shared.js"
import { it } from "../lib/effect.js"
import { dynamicResponse } from "../lib/http.js"
import { sseEvents } from "../lib/sse.js"

type Key = NonNullable<StreamOptions["cacheAnchor"]>

const CODEX = "https://chatgpt.com/backend-api/codex"
const codex = OpenAI.configure({ apiKey: "test", baseURL: CODEX }).responses("gpt-5.5")

const row = (id: string, role: "user" | "assistant", text: string) =>
  role === "user"
    ? new UserMessage({ id, role, content: [Message.text(text)] })
    : new AssistantMessage({ id, role, content: [Message.text(text)] })

// The same history and request TTL in every arm. On the native Anthropic route `msg_a0` would be a movable endpoint.
const first = ai.request({
  model: codex,
  system: "You are terse.",
  messages: [row("msg_u0", "user", "Start"), row("msg_a0", "assistant", "Ready"), row("msg_u1", "user", "First")],
  cache: { ttl: "30m" },
})
const KEYS: ReadonlyArray<Key> = [{ message: "msg_a0" }, { message: "msg_u1" }]

/** No inline or Responses breakpoint, no breakpoint mode; a request-level TTL, where sent, is the request's own. */
const expectNoMarkers = (text: string) => {
  expect(text).not.toContain("prompt_cache_breakpoint")
  expect(text).not.toContain("cache_control")
  const body = ProviderShared.decodeJson(text)
  if (!ProviderShared.isRecord(body)) throw new Error("Expected a Responses request object")
  expect(body).not.toHaveProperty("cacheAnchor")
  expect(body).not.toHaveProperty("prompt_cache_options.mode")
  if (body.prompt_cache_options !== undefined) expect(body.prompt_cache_options).toEqual({ ttl: "30m" })
}

const responsesReply = sseEvents(
  { type: "response.created", response: { id: "resp_http" } },
  { type: "response.completed", response: { id: "resp_http" } },
)

const sendHttp = (request: LLMRequest, options?: StreamOptions) =>
  Effect.gen(function* () {
    const sent: Array<{ readonly url: string; readonly text: string }> = []
    yield* LLMClient.generate(request, options).pipe(
      Effect.provide(
        dynamicResponse((input) =>
          Effect.sync(() => {
            sent.push({ url: input.request.url, text: input.text })
            return input.respond(responsesReply, { headers: { "content-type": "text/event-stream" } })
          }),
        ),
      ),
    )
    expect(sent).toHaveLength(1)
    return sent[0]!
  })

const completed = (id: string, text: string) => {
  const item = {
    type: "message",
    id: `item_${id}`,
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [], logprobs: [] }],
  }
  return [
    { type: "response.created", response: { id } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.output_text.delta", output_index: 0, item_id: item.id, delta: text },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id } },
  ]
}

/**
 * One fake socket that keeps the continuation checkpoint between sends, as a session-bound channel does. It opens
 * once and records each send's mode and exact message. Adapted from the recorded WebSocket test's channel.
 */
const channel = (scripts: ReadonlyArray<ReadonlyArray<unknown>>) => {
  let checkpoint: ChannelCheckpoint | undefined
  let pending: ChannelCheckpoint | undefined
  let opens = 0
  const sent: ChannelCreate[] = []
  const frame = (observation: ChannelObservation) =>
    observation.type === "frame" || observation.type === "completed" || observation.type === "incomplete"
      ? Effect.succeed(observation.frame)
      : Effect.fail(observation.error)
  const executor: WebSocketChannelExecutor = {
    execute: (exchange) =>
      Effect.gen(function* () {
        if (opens === 0) opens += 1
        const create = yield* exchange.driver.create(checkpoint)
        if (create.mode === "full") checkpoint = undefined
        pending = undefined
        const frames = scripts[sent.length] ?? []
        sent.push(create)
        return {
          frames: Stream.fromIterable(frames.map((item) => JSON.stringify(item))).pipe(
            Stream.mapEffect((text) => exchange.driver.observe(create, text)),
            Stream.tap((observation) =>
              Effect.sync(() => {
                if (observation.type === "frame") return
                pending = observation.type === "completed" ? observation.checkpoint : undefined
                if (observation.type !== "completed") checkpoint = undefined
              }),
            ),
            Stream.takeUntil((observation) => observation.type !== "frame"),
            Stream.mapEffect(frame),
          ),
          complete: Effect.sync(() => {
            checkpoint = pending
            pending = undefined
          }),
        }
      }),
  }
  return { executor, sent, opens: () => opens }
}

const noHttp = LLMClient.layer.pipe(
  Layer.provide(
    Layer.succeed(
      RequestExecutor.Service,
      RequestExecutor.Service.of({ execute: () => Effect.die("unexpected HTTP request") }),
    ),
  ),
)

/** Two turns on one socket; the second is the first's history plus its reply and a new user message. */
const twoTurns = (keys?: ReadonlyArray<Key>) =>
  Effect.gen(function* () {
    const socket = channel([completed("resp_1", "Hello"), completed("resp_2", "Bye")])
    const options = (turn: number): StreamOptions =>
      keys === undefined ? { webSocket: socket.executor } : { webSocket: socket.executor, cacheAnchor: keys[turn] }
    const one = yield* LLMClient.generate(first, options(0)).pipe(Effect.provide(noHttp))
    const second = {
      ...first,
      messages: [...first.messages, one.message, row("msg_u2", "user", "Second")],
    }
    yield* LLMClient.generate(second, options(1)).pipe(Effect.provide(noHttp))
    return { socket, second }
  })

describe("CP-ocp-126 cache anchor: excluded GPT routes (3.9 item 5)", () => {
  it.effect("changes nothing on the ChatGPT sign-in Responses route over HTTP", () =>
    Effect.gen(function* () {
      const plain = yield* sendHttp(first)
      const anchored = yield* sendHttp(first, { cacheAnchor: KEYS[0] })
      // Witnesses: the named route, with the request's TTL actually sent.
      expect(plain.url).toBe(`${CODEX}/responses`)
      expect(ProviderShared.decodeJson(plain.text)).toMatchObject({ prompt_cache_options: { ttl: "30m" } })
      expect(anchored.text).toBe(plain.text)
      expect(anchored.url).toBe(plain.url)
      expectNoMarkers(anchored.text)
    }),
  )

  it.effect("changes nothing on a first WebSocket send or its same-socket incremental continuation", () =>
    Effect.gen(function* () {
      const plain = yield* twoTurns()
      const anchored = yield* twoTurns(KEYS)

      for (const run of [plain, anchored]) {
        expect(run.socket.opens()).toBe(1)
        expect(run.socket.sent.map((create) => create.mode)).toEqual(["full", "incremental"])
      }
      // Witness that the continuation is a true prefix: the second request's full input starts with the first
      // send's input and the first reply, and the incremental send carries exactly the rest.
      const full = ProviderShared.decodeJson(plain.socket.sent[0]!.message)
      const incremental = ProviderShared.decodeJson(plain.socket.sent[1]!.message)
      const whole = (yield* compileRequest(plain.second)).body
      if (!ProviderShared.isRecord(full) || !ProviderShared.isRecord(incremental) || !ProviderShared.isRecord(whole))
        return yield* Effect.die("expected JSON objects")
      const sentInput = full.input as ReadonlyArray<unknown>
      const wholeInput = whole.input as ReadonlyArray<unknown>
      expect(full).toMatchObject({ type: "response.create", prompt_cache_options: { ttl: "30m" } })
      expect(full).not.toHaveProperty("previous_response_id")
      expect(wholeInput.slice(0, sentInput.length)).toEqual([...sentInput])
      expect(incremental.previous_response_id).toBe("resp_1")
      expect(incremental.input).toEqual(wholeInput.slice(sentInput.length + 1))

      for (const [index, create] of anchored.socket.sent.entries()) {
        expect(create.message).toBe(plain.socket.sent[index]!.message)
        expectNoMarkers(create.message)
      }
    }),
  )

  it.effect("changes nothing on OpenAI Chat under an Anthropic cache format, which AUTO marks", () =>
    Effect.gen(function* () {
      const model = OpenAIChat.route
        .with({ endpoint: { baseURL: "https://api.openai.test/v1/" }, auth: Auth.bearer("test") })
        .model({ id: "claude-sonnet-5", compatibility: { cacheFormat: "anthropic" } })
      const request = ai.request({
        model,
        system: [
          { type: "text", text: "Base agent" },
          { type: "text", text: "Project instructions" },
        ],
        tools: [{ name: "lookup", description: "Look up a value", inputSchema: { type: "object", properties: {} } }],
        messages: [
          row("msg_u1", "user", "First question"),
          row("msg_a1", "assistant", "First answer"),
          row("msg_u2", "user", "Latest question"),
        ],
      })
      const send = (options?: StreamOptions) =>
        Effect.gen(function* () {
          const sent: string[] = []
          yield* LLMClient.generate(request, options).pipe(
            Effect.provide(
              dynamicResponse((input) =>
                Effect.sync(() => {
                  sent.push(input.text)
                  return input.respond(
                    sseEvents(
                      { choices: [{ delta: { content: "ok" } }] },
                      { choices: [{ delta: {}, finish_reason: "stop" }] },
                    ),
                    { headers: { "content-type": "text/event-stream" } },
                  )
                }),
              ),
            ),
          )
          expect(sent).toHaveLength(1)
          return sent[0]!
        })
      const plain = yield* send()
      const anchored = yield* send({ cacheAnchor: { message: "msg_a1" } })
      // Witness: AUTO's markers are on the wire in this format, so there was a donor a mutant could move.
      expect(plain.match(/"cache_control"/g)?.length).toBe(4)
      expect(anchored).toBe(plain)
    }),
  )
})
