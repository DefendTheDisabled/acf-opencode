// ACF: CP-ocp-116. The stream-options observer: what a compiled request shows it, and that it cannot change or
// fail the request.
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { ai, HttpOptions, LLMRequest } from "../src/effect.js"
import { Auth, LLMClient, type StreamOptions } from "../src/route.js"
import * as AnthropicMessages from "../src/protocols/anthropic-messages.js"
import { it } from "./lib/effect.js"
import { dynamicResponse } from "./lib/http.js"
import { sseEvents } from "./lib/sse.js"

type Compiled = Parameters<NonNullable<StreamOptions["observe"]>>[0]
const secret = "invented-secret-key"
const model = AnthropicMessages.route
  .with({ endpoint: { baseURL: "https://anthropic.test/v1/" }, auth: Auth.header("x-api-key", secret) })
  .model({ id: "claude-opus-5-5" })
const frames = sseEvents(
  {
    type: "message_start",
    message: {
      id: "msg_observer",
      role: "assistant",
      type: "message",
      model: "claude-opus-5-5",
      content: [],
      usage: { input_tokens: 2, output_tokens: 0 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
)
const request = LLMRequest.update(ai.request({ model, prompt: "hi" }), {
  http: new HttpOptions({ query: { trace: "on" }, body: { temperature: 0.5 } }),
})
const upstream = () => {
  const sent: Array<{ url: string; body: string }> = []
  const layer = dynamicResponse((input) =>
    Effect.sync(() => {
      sent.push({ url: input.request.url, body: input.text })
      return input.respond(frames, { headers: { "content-type": "text/event-stream" } })
    }),
  )
  return { sent, layer }
}

describe("stream-options observer", () => {
  it.effect("sees the resolved request, route, pre-overlay body, full URL and clock time; never authentication", () =>
    Effect.gen(function* () {
      yield* TestClock.adjust("5 seconds")
      const seen: Compiled[] = []
      const remote = upstream()
      const response = yield* LLMClient.generate(request, { observe: (compiled) => void seen.push(compiled) }).pipe(
        Effect.provide(remote.layer),
      )
      expect(response.text).toBe("ok")
      expect(seen).toHaveLength(1)
      const compiled = seen[0]!
      expect(Object.keys(compiled).sort()).toEqual(["body", "now", "request", "route", "url"])
      expect(compiled.now).toBe(5_000)
      expect(compiled.route.protocol).toBe("anthropic-messages")
      // The full URL the request was prepared for, the route's own query and the configured one included.
      const url = new URL(compiled.url!)
      expect(`${url.origin}${url.pathname}`).toBe("https://anthropic.test/v1/messages")
      expect(url.searchParams.get("trace")).toBe("on")
      expect(url.searchParams.get("beta")).toBe("true")
      // The overlay stays on the request's HTTP options; the observed body is the encoder's own.
      expect((compiled.body as Record<string, unknown>).temperature).toBeUndefined()
      expect(compiled.request.http?.body).toEqual({ temperature: 0.5 })
      expect(JSON.parse(remote.sent[0]!.body).temperature).toBe(0.5)
      // The authenticated request is never passed: the key is in no observed field but the route's own definition.
      expect(JSON.stringify({ body: compiled.body, url: compiled.url, http: compiled.request.http })).not.toContain(
        secret,
      )
    }),
  )

  it.effect("a throwing observer leaves the request and its outcome unchanged (control: no observer)", () =>
    Effect.gen(function* () {
      const plain = upstream()
      const control = yield* LLMClient.generate(request).pipe(Effect.provide(plain.layer))
      const thrown = upstream()
      const calls = { count: 0 }
      const response = yield* LLMClient.generate(request, {
        observe: () => {
          calls.count++
          throw new Error("observer fault")
        },
      }).pipe(Effect.provide(thrown.layer))
      expect(calls.count).toBe(1)
      expect(response.text).toBe(control.text)
      expect(thrown.sent).toEqual(plain.sent)
    }),
  )

  // A route's prepared value is opaque: reading it only for the observer must not be able to fail the request.
  it.effect("an opaque prepared value that faults when read for the observer leaves the request unchanged", () =>
    Effect.gen(function* () {
      const inner = model.route.transport
      const opaque = model.route
        .with({
          transport: {
            id: inner.id,
            prepare: (input) =>
              inner.prepare(input).pipe(
                Effect.map((prepared) =>
                  Object.defineProperty({ hidden: prepared }, "request", {
                    enumerable: true,
                    get: () => {
                      throw new Error("not readable by observers")
                    },
                  }),
                ),
              ),
            execute: (prepared, request, runtime, options) =>
              inner.execute((prepared as unknown as { hidden: never }).hidden, request, runtime, options),
          } as never,
        })
        .model({ id: "claude-opus-5-5" })
      const faulting = LLMRequest.update(request, { model: opaque })
      const plain = upstream()
      const control = yield* LLMClient.generate(faulting).pipe(Effect.provide(plain.layer))
      const observed = upstream()
      const calls = { count: 0 }
      const response = yield* LLMClient.generate(faulting, { observe: () => void calls.count++ }).pipe(
        Effect.provide(observed.layer),
      )
      expect(control.text).toBe("ok")
      expect(response.text).toBe(control.text)
      expect(observed.sent).toEqual(plain.sent)
      // The projection faulted before the callback, inside the boundary.
      expect(calls.count).toBe(0)
    }),
  )
})
