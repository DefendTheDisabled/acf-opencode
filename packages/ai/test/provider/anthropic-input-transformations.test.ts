import { expect } from "bun:test"
import { Effect, Stream } from "effect"
import { ai, LLMEvent } from "../../src/effect.js"
import { Anthropic, AmazonBedrockMantle, GoogleVertexMessages } from "../../src/providers.js"
import { it } from "../lib/effect.js"
import { fixedResponse } from "../lib/http.js"
import { sseEvents } from "../lib/sse.js"

const anthropic = Anthropic.configure({ apiKey: "fixture" }).model("claude-opus-5-5")
const start = [
  { type: "thinking_dropped", path: "messages.1.content.0", reason: "prefix_binding_mismatch" },
  { type: "thinking_dropped", path: "messages.3.content.2", reason: "model_binding_mismatch" },
  { type: "future_transformation", path: "messages.5.content.1", reason: "future_reason", extra: { count: 1 } },
]
const fallback = [
  { type: "thinking_mismatch_allowed", path: "messages.1.content.0", reason: "prefix_binding_mismatch" },
]
const unfamiliar = { details: [false, null, { index: 3 }] }
const mixed = [start[0], null, unfamiliar, [1], {}, "not an object", start[1]]

const response = (initial?: unknown, final?: unknown, stopSequence?: string) =>
  fixedResponse(
    sseEvents(
      {
        type: "message_start",
        message: { content: [], usage: { input_tokens: 5, output_tokens: 0 }, input_transformations: initial },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "Answer" } },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: stopSequence ? "stop_sequence" : "end_turn", stop_sequence: stopSequence },
        usage: { output_tokens: 1 },
        input_transformations: final,
      },
      { type: "message_stop" },
    ),
  )

it.effect("streams Anthropic input transformations as step metadata alongside the stop sequence", () =>
  Effect.gen(function* () {
    const events = yield* ai.stream({ model: anthropic, prompt: "Fixture" }).pipe(
      Stream.runCollect,
      Effect.provide(response(start, undefined, "END")),
    )
    expect(
      Array.from(events)
        .filter(LLMEvent.is.stepFinish)
        .map((event) => event.providerMetadata),
    ).toEqual([{ anthropic: { stopSequence: "END", inputTransformations: start } }])
  }),
)

for (const [key, model] of [
  ["anthropic", anthropic],
  [
    "vertex",
    GoogleVertexMessages.configure({ accessToken: "fixture", location: "global", project: "fixture" }).model(
      "claude-opus-5-5",
    ),
  ],
  ["mantle", AmazonBedrockMantle.configure({ apiKey: "fixture" }).messages("anthropic.claude-opus-5-5")],
] as const) {
  it.effect(`collects ${key} Messages input transformations under the route's metadata key`, () =>
    Effect.gen(function* () {
      const result = yield* ai.generate({ model, prompt: "Fixture" }).pipe(Effect.provide(response(start)))
      expect(result.events.find(LLMEvent.is.stepFinish)?.providerMetadata).toEqual({
        [key]: { inputTransformations: start },
      })
      expect(result.message.content).toEqual([{ type: "text", text: "Answer" }])
    }),
  )
}

for (const [name, initial, final, expected] of [
  ["replaces the initial list on a fallback delta", start, fallback, fallback],
  ["clears the initial list on an empty fallback delta", start, [], undefined],
  ["clears the initial list on a malformed fallback field", start, { entries: fallback }, undefined],
  ["keeps the initial list on a null delta field", start, null, start],
  ["omits absent metadata", undefined, undefined, undefined],
  ["omits an empty initial list", [], undefined, undefined],
  ["passes every object in a mixed list through in order", mixed, undefined, [start[0], unfamiliar, {}, start[1]]],
] as const) {
  it.effect(`Anthropic input transformations: ${name}`, () =>
    Effect.gen(function* () {
      const result = yield* ai
        .generate({ model: anthropic, prompt: "Fixture" })
        .pipe(Effect.provide(response(initial, final)))
      expect(result.text).toBe("Answer")
      expect(result.events.find(LLMEvent.is.stepFinish)?.providerMetadata).toEqual(
        expected ? { anthropic: { inputTransformations: expected } } : undefined,
      )
    }),
  )
}
