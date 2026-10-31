export * as CacheHoldReplay from "./replay.js"

import { LLMRequest, type Usage } from "@opencode/ai/effect"
import { AnthropicMessages } from "@opencode/ai/protocols"
import { RequestExecutor } from "@opencode/ai/route"
import { Clock, Context, Effect, Layer, Option, Schema, Scope, Stream } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import type { Capture } from "./service.js"

export const Replay = Context.Reference<boolean>("@opencode/CacheHold/Replay", { defaultValue: () => false })
export const ping = {
  role: "user",
  content: [
    {
      type: "text",
      text: "This message is a ping meant to keepalive session cache — request you supply an immediate trivial response.",
    },
  ],
} as const
export type Outcome =
  | {
      readonly type: "full"
      readonly dispatched: number
      readonly read: number
      readonly creation: 0
      readonly output: number
    }
  | {
      readonly type: "miss"
      readonly reason: string
      readonly read?: number
      readonly creation?: number
      readonly output?: number
    }

export const classify = (
  usage: Usage | undefined,
  finished: boolean,
  expected: number,
  dispatched: number,
): Outcome => {
  const read = usage?.cacheReadInputTokens
  const creation = usage?.cacheWriteInputTokens
  const output = usage?.outputTokens
  if (
    !finished ||
    read === undefined ||
    creation === undefined ||
    output === undefined ||
    ![read, creation, output].every((value) => Number.isFinite(value) && value >= 0)
  )
    return { type: "miss", reason: "usage", read, creation, output }
  if (creation === 0 && read === expected) return { type: "full", dispatched, read, creation, output }
  return { type: "miss", reason: creation > 0 ? (read > 0 ? "partial" : "cold") : "mismatch", read, creation, output }
}

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))
// This request initializes only the native response decoder. Its body is never compiled or sent.
const decoding = new LLMRequest({
  model: AnthropicMessages.route.model({ provider: "anthropic", id: "cache-hold" }),
  system: [],
  messages: [],
  tools: [],
})

export const send = (capture: Capture) =>
  Effect.gen(function* () {
    if (capture.request.body._tag !== "Uint8Array") return { type: "miss", reason: "body" } as const
    const parsed = decode(new TextDecoder().decode(capture.request.body.body))
    if (
      Option.isNone(parsed) ||
      !Array.isArray(parsed.value.messages) ||
      !parsed.value.messages.some(
        (item) => item !== null && typeof item === "object" && "role" in item && item.role === "user",
      )
    )
      return { type: "miss", reason: "body" } as const
    const request = HttpClientRequest.removeHeader(capture.request, "content-length").pipe(
      HttpClientRequest.bodyText(
        JSON.stringify({ ...parsed.value, messages: [...parsed.value.messages, ping] }),
        "application/json",
      ),
    )
    const scope = yield* Scope.Scope
    const client = yield* HttpClient.HttpClient
    // withScope explicitly aborts/closes the HTTP resource on every hold exit, including before body parsing.
    const scoped = HttpClient.transformResponse(HttpClient.withScope(client), (effect) =>
      effect.pipe(Effect.provideService(Scope.Scope, scope)),
    )
    const executor = yield* RequestExecutor.Service.pipe(
      Effect.provide(
        Layer.fresh(RequestExecutor.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, scoped)))),
      ),
    )
    const dispatched = yield* Clock.currentTimeMillis
    const response = yield* executor.execute(request, capture.middleware)
    const parser: {
      state: ReturnType<typeof AnthropicMessages.protocol.stream.initial>
      usage?: Usage
      finished: boolean
    } = {
      state: AnthropicMessages.protocol.stream.initial(decoding),
      finished: false,
    }
    yield* AnthropicMessages.framing.frame(RequestExecutor.responseStream(response)).pipe(
      Stream.runForEach((frame) =>
        Effect.gen(function* () {
          const event = yield* Schema.decodeUnknownEffect(AnthropicMessages.protocol.stream.event)(frame)
          const next = yield* AnthropicMessages.protocol.stream.step(parser.state, event)
          parser.state = next[0]
          for (const item of next[1]) {
            if (item.type !== "step-finish") continue
            parser.usage = item.usage
            parser.finished =
              item.reason.normalized === "stop" ||
              item.reason.normalized === "length" ||
              item.reason.normalized === "tool-calls"
          }
        }),
      ),
    )
    return classify(parser.usage, parser.finished, capture.expected, dispatched)
  }).pipe(
    Effect.scoped,
    Effect.timeoutOption("120 seconds"),
    Effect.map((result): Outcome => (Option.isSome(result) ? result.value : { type: "miss", reason: "timeout" })),
    Effect.catchCause(() => Effect.succeed<Outcome>({ type: "miss", reason: "failure" })),
    Effect.provideService(Replay, true),
  )
