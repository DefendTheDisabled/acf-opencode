import { describe, expect } from "bun:test"
import { Usage } from "@opencode/ai"
import { LLMClient } from "@opencode/ai/route"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { CacheHoldReplay } from "@opencode/core/acf/cache-hold/replay"
import { Job } from "@opencode/core/job"
import { Session } from "@opencode/core/session"
import { Clock, Effect, Fiber, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { sseEvents } from "../../ai/test/lib/sse"
import { authenticated, measured, middleware, raw, setup } from "./fixture/cache-hold"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(Layer.effect(Job.Service, Job.make).pipe(Layer.provideMerge(PluginTestLayer)))
const cached = Effect.gen(function* () {
  const current = yield* setup
  const attempt = yield* current.holds.acquire(current.root.id)
  if (!attempt) return yield* Effect.die("missing attempt")
  const prepared = yield* current.prepare(attempt)
  const generated = yield* LLMClient.generate(prepared.request, prepared.options).pipe(
    Effect.provide(current.response()),
  )
  expect(yield* attempt.accept(true, generated.usage)).toBe(true)
  const capture = current.holds.get(current.root.id)
  if (!capture) return yield* Effect.die("missing capture")
  return { ...current, capture }
})

describe("cache-hold encoded replay and classification", () => {
  it.effect("replays the captured bytes through the same primary hook, never model.request or local tools", () =>
    Effect.gen(function* () {
      const current = yield* cached
      const calls = { model: 0, http: 0 }
      yield* current.hooks.register("session", "model.request", () =>
        Effect.sync(() => {
          calls.model++
        }),
      )
      yield* current.hooks.register("session", "http.request", (event) =>
        Effect.sync(() => {
          expect(event.kind).toBe("primary")
          calls.http++
        }),
      )
      const result = yield* CacheHoldReplay.send(current.capture).pipe(
        Effect.provide(
          current.response(
            "tool_use",
            {
              input_tokens: 2,
              output_tokens: 0,
              cache_read_input_tokens: 120,
              cache_creation_input_tokens: 0,
            },
            true,
          ),
        ),
      )
      expect(result).toMatchObject({ type: "full", read: 120, creation: 0, output: 1 })
      expect(calls).toEqual({ model: 0, http: 1 })
      expect(current.sent).toHaveLength(2)
      const original = JSON.parse(current.sent[0])
      const held = JSON.parse(current.sent[1])
      expect(held.messages.pop()).toEqual(CacheHoldReplay.ping)
      expect(JSON.stringify(held)).toBe(JSON.stringify(original))
      expect(current.originals).toHaveLength(2)
      expect(current.holds.get(current.root.id)).toBe(current.capture)
      expect(current.holds.stats()).toEqual({ captures: 1, pending: 0 })
      expect(current.holds.outstanding(current.root.id)).toBe(0)
    }),
  )

  for (const fixture of [
    { read: 120, creation: 0, output: 1, expected: "full" },
    { read: 120, creation: 1, output: 1, expected: "partial" },
    { read: 100, creation: 20, output: 1, expected: "partial" },
    { read: 0, creation: 120, output: 1, expected: "cold" },
    { read: 119, creation: 0, output: 1, expected: "mismatch" },
    { read: 120, creation: undefined, output: 1, expected: "usage" },
    { read: undefined, creation: 0, output: 1, expected: "usage" },
    { read: 120, creation: 0, output: undefined, expected: "usage" },
    { read: -1, creation: 0, output: 1, expected: "usage" },
  ])
    it.effect(`classifies ${fixture.expected}: ${fixture.read}/${fixture.creation}/${fixture.output}`, () =>
      Effect.sync(() => {
        const result = CacheHoldReplay.classify(
          new Usage({
            cacheReadInputTokens: fixture.read,
            cacheWriteInputTokens: fixture.creation,
            outputTokens: fixture.output,
          }),
          true,
          120,
          10,
        )
        expect(result.type === "full" ? result.type : result.reason).toBe(fixture.expected)
      }),
    )

  it.effect("native decoding merges start/delta usage right-biased; absent finish and HTTP errors fail closed", () =>
    Effect.gen(function* () {
      const current = yield* cached
      for (const fixture of [
        { finish: null, status: 200 },
        { finish: "future-stop", status: 200 },
        { finish: "end_turn", status: 503 },
      ]) {
        const result = yield* CacheHoldReplay.send(current.capture).pipe(
          Effect.provide(
            current.response(
              fixture.finish,
              {
                cache_read_input_tokens: 120,
                cache_creation_input_tokens: 0,
                output_tokens: 9,
              },
              false,
              fixture.status,
            ),
          ),
        )
        expect(result.type).toBe("miss")
      }
      // message_start says output 9; the final delta says 1. Native merge replaces, not adds.
      const result = yield* CacheHoldReplay.send(current.capture).pipe(
        Effect.provide(
          current.response("end_turn", {
            cache_read_input_tokens: 120,
            cache_creation_input_tokens: 0,
            output_tokens: 9,
          }),
        ),
      )
      expect(result).toMatchObject({ type: "full", output: 1 })
    }),
  )

  it.effect("replay-local context issues no attempt token and retains no pending request", () =>
    Effect.gen(function* () {
      const holds = yield* CacheHold.make({ ...CacheHold.defaults, enabled: true })
      const id = Session.ID.make("ses_hold_replay")
      const token = yield* holds.acquire(id)
      if (!token) return yield* Effect.die("missing token")
      expect(yield* holds.acquire(id).pipe(Effect.provideService(CacheHoldReplay.Replay, true))).toBeUndefined()
      yield* token.capture(raw, authenticated, middleware, 0).pipe(Effect.provideService(CacheHoldReplay.Replay, true))
      expect(holds.stats().pending).toBe(0)
      yield* token.capture(raw, authenticated, middleware, 0)
      expect(yield* token.accept(true, measured)).toBe(true)
    }),
  )

  for (const status of [200, 204])
    it.effect(`HTTP ${status} closes its response even without a consumed body`, () =>
      Effect.gen(function* () {
        const current = yield* cached
        const signals: AbortSignal[] = []
        // Keep responses alive: eventual GC must not masquerade as explicit scope closure.
        const responses: HttpClientResponse.HttpClientResponse[] = []
        const http = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request, _url, signal) => {
            signals.push(signal)
            const response = HttpClientResponse.fromWeb(
              request,
              new Response(
                status === 204
                  ? null
                  : sseEvents(
                      {
                        type: "message_start",
                        message: {
                          id: "msg_closed",
                          type: "message",
                          role: "assistant",
                          model: "claude-opus-5-5",
                          content: [],
                          usage: { cache_read_input_tokens: 120, cache_creation_input_tokens: 0, output_tokens: 0 },
                        },
                      },
                      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
                      { type: "message_stop" },
                    ),
                { status, headers: { "content-type": "text/event-stream" } },
              ),
            )
            responses.push(response)
            return Effect.succeed(response)
          }),
        )
        expect(yield* CacheHoldReplay.send(current.capture).pipe(Effect.provide(http))).toMatchObject({
          type: status === 204 ? "miss" : "full",
        })
        expect(signals).toHaveLength(1)
        expect(responses).toHaveLength(1)
        expect(signals[0].aborted).toBe(true)
      }),
    )

  for (const phase of ["headers", "body"] as const)
    it.effect(`120-second total deadline closes ${phase} resources without retry`, () =>
      Effect.gen(function* () {
        const current = yield* cached
        const calls = { sent: 0, aborted: 0, cancelled: 0 }
        const http = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request, _url, signal) =>
            Effect.gen(function* () {
              calls.sent++
              signal.addEventListener(
                "abort",
                () => {
                  calls.aborted++
                },
                { once: true },
              )
              if (phase === "headers") return yield* Effect.never
              return HttpClientResponse.fromWeb(
                request,
                new Response(
                  new ReadableStream<Uint8Array>({
                    start: (controller) =>
                      controller.enqueue(
                        new TextEncoder().encode(
                          sseEvents({
                            type: "message_start",
                            message: {
                              id: "msg_slow",
                              type: "message",
                              role: "assistant",
                              model: "claude-opus-5-5",
                              content: [],
                              usage: { cache_read_input_tokens: 120, cache_creation_input_tokens: 0, output_tokens: 0 },
                            },
                          }),
                        ),
                      ),
                    cancel: () => {
                      calls.cancelled++
                    },
                  }),
                  { headers: { "content-type": "text/event-stream" } },
                ),
              )
            }),
          ),
        )
        const start = yield* Clock.currentTimeMillis
        const fiber = yield* CacheHoldReplay.send(current.capture).pipe(Effect.provide(http), Effect.forkScoped)
        yield* TestClock.adjust("120 seconds")
        yield* Effect.yieldNow
        expect(fiber.pollUnsafe()).toBeDefined()
        expect(yield* Fiber.join(fiber)).toEqual({ type: "miss", reason: "timeout" })
        expect((yield* Clock.currentTimeMillis) - start).toBe(120_000)
        expect(calls).toEqual({ sent: 1, aborted: 1, cancelled: phase === "body" ? 1 : 0 })
      }),
    )
})
