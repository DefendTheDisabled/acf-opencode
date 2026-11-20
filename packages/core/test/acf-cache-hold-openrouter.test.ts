// ACF: CP-ocp-116. The OpenRouter Chat row end to end: an observed real request, its acceptance, and replays through
// the conversation's hooks against an OpenAI-Chat-format upstream.
import { describe, expect } from "bun:test"
import { LanguageModel } from "@opencode/ai"
import { OpenRouter } from "@opencode/ai/providers"
import { LLMClient } from "@opencode/ai/route"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { CacheHoldReplay } from "@opencode/core/acf/cache-hold/replay"
import { Job } from "@opencode/core/job"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Effect, Layer } from "effect"
import { handlerLayer, runtimeLayer } from "../../ai/test/lib/http"
import { catalog, pkg, setup } from "./fixture/cache-hold"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(Layer.effect(Job.Service, Job.make).pipe(Layer.provideMerge(PluginTestLayer)))
const ID = "anthropic/claude-opus-4.5"
const selected = {
  ...SessionRunnerModel.resolved(
    OpenRouter.model(ID, { apiKey: "invented-router-key", baseURL: "https://openrouter.test/api/v1" } as never),
    {
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      cost: [],
      limit: { context: 500_000, output: 10_000 },
    },
  ),
  package: pkg,
  cache: { ttl: "1h" as const },
}
const chunk = (fields: Record<string, unknown>) =>
  `data: ${JSON.stringify({ id: "chat_fixture", object: "chat.completion.chunk", created: 0, model: ID, ...fields })}\n\n`
type Answer = { readonly text?: string; readonly finish?: string | null; readonly usage?: Record<string, unknown> }
const usage = (cached: number, write: number | undefined) => ({
  prompt_tokens: 122,
  completion_tokens: 1,
  total_tokens: 123,
  prompt_tokens_details: { cached_tokens: cached, ...(write === undefined ? {} : { cache_write_tokens: write }) },
})
const stream = (answer: Answer) =>
  [
    chunk({ choices: [{ index: 0, delta: { role: "assistant", content: answer.text ?? "ok" }, finish_reason: null }] }),
    ...(answer.finish === null
      ? []
      : [chunk({ choices: [{ index: 0, delta: {}, finish_reason: answer.finish ?? "stop" }] })]),
    ...(answer.usage === undefined ? [] : [chunk({ choices: [], usage: answer.usage })]),
    "data: [DONE]\n\n",
  ].join("")
const upstream = (original: Answer, ping: Answer = { usage: usage(120, 0) }) => {
  const sent: string[] = []
  const http = handlerLayer((input) =>
    Effect.sync(() => {
      sent.push(input.text)
      const held = input.text.includes("keepalive session cache")
      return input.respond(stream(held ? ping : original), { headers: { "content-type": "text/event-stream" } })
    }),
  )
  return { sent, layer: Layer.fresh(runtimeLayer(http).pipe(Layer.provideMerge(http))) }
}
const arm = (original: Answer, ping?: Answer) =>
  Effect.gen(function* () {
    const current = yield* setup
    // The fixture's context hook sets an Anthropic-only option; on this route it would be an unknown body field
    // (which the allowed-field rule declines). The route's own one-hour setting marks it instead.
    yield* current.hooks.register("session", "context", (event) =>
      Effect.sync(() => {
        delete event.options.cacheControl
      }),
    )
    current.catalog.entries = catalog(selected).entries
    const remote = upstream(original, ping)
    const service = yield* current.make({
      ...CacheHold.defaults,
      enabled: true,
      providers: { [selected.ref.providerID]: { enabled: true } },
    })
    const attempt = yield* service.acquire(current.root.id)
    if (!attempt) return yield* Effect.die("missing attempt")
    const prepared = yield* current.prepare(attempt, selected)
    const result = yield* LLMClient.generate(prepared.request, prepared.options).pipe(Effect.provide(remote.layer))
    const accepted = yield* attempt.accept(true, result.usage)
    return { current, service, remote, accepted, capture: service.get(current.root.id) }
  })

describe("OpenRouter Chat row", () => {
  it.effect(
    "an observed request with both counters arms; its hold is a full read with the ping as the last message",
    () =>
      Effect.gen(function* () {
        const armed = yield* arm({ usage: usage(120, 0) })
        expect(armed.accepted).toBe(true)
        if (!armed.capture) return yield* Effect.die("missing capture")
        expect(armed.capture.protocol).toBe("openrouter-chat")
        const result = yield* CacheHoldReplay.send(armed.capture, armed.current.dependencies()).pipe(
          Effect.provide(armed.remote.layer),
        )
        expect(result).toMatchObject({ type: "full", read: 120, creation: 0 })
        const held = JSON.parse(armed.remote.sent[1]!)
        const original = JSON.parse(armed.remote.sent[0]!)
        expect(held.messages.at(-1)).toEqual({ role: "user", content: CacheHoldReplay.text })
        expect({ ...held, messages: held.messages.slice(0, -1) }).toEqual(original)
      }),
  )

  it.effect("an original reply without a cache-write counter is not installed", () =>
    Effect.gen(function* () {
      const armed = yield* arm({ usage: usage(120, undefined) })
      expect(armed.accepted).toBe(false)
      expect(armed.capture).toBeUndefined()
    }),
  )

  it.effect("a Chat text refusal that stops normally is classified by its counters", () =>
    Effect.gen(function* () {
      const full = yield* arm({ usage: usage(120, 0) }, { text: "I can't help with that.", usage: usage(120, 0) })
      const read = yield* CacheHoldReplay.send(full.capture!, full.current.dependencies()).pipe(
        Effect.provide(full.remote.layer),
      )
      expect(read.type).toBe("full")
      const cold = yield* arm({ usage: usage(120, 0) }, { text: "I can't help with that.", usage: usage(0, 120) })
      const miss = yield* CacheHoldReplay.send(cold.capture!, cold.current.dependencies()).pipe(
        Effect.provide(cold.remote.layer),
      )
      expect(miss).toMatchObject({ type: "miss", reason: "cold" })
    }),
  )

  it.effect("a reply that ends without a finish reason is a miss", () =>
    Effect.gen(function* () {
      const armed = yield* arm({ usage: usage(120, 0) }, { finish: null, usage: usage(120, 0) })
      const result = yield* CacheHoldReplay.send(armed.capture!, armed.current.dependencies()).pipe(
        Effect.provide(armed.remote.layer),
      )
      expect(result.type).toBe("miss")
    }),
  )

  // The row's model rules are checked on the model resolved at the hold: a catalog change can relax the finish-reason
  // requirement under the same stamp, and its decoder would then synthesize the finish a truncated reply lacks.
  it.effect("compatibility relaxed under the same stamp declines before sending; unchanged, it is a miss", () =>
    Effect.gen(function* () {
      const armed = yield* arm({ usage: usage(120, 0) }, { finish: null, usage: usage(120, 0) })
      const relaxed = {
        ...selected,
        model: LanguageModel.update(selected.model, {
          compatibility: { ...selected.model.compatibility, requireFinishReason: false },
        }),
      }
      armed.current.catalog.entries = catalog(relaxed).entries
      const declined = yield* CacheHoldReplay.send(armed.capture!, armed.current.dependencies()).pipe(
        Effect.provide(armed.remote.layer),
      )
      expect(declined).toEqual({ type: "declined", reason: "binding" })
      expect(armed.remote.sent).toHaveLength(1)
      armed.current.catalog.entries = catalog(selected).entries
      const missed = yield* CacheHoldReplay.send(armed.capture!, armed.current.dependencies()).pipe(
        Effect.provide(armed.remote.layer),
      )
      expect(missed.type).toBe("miss")
      expect(armed.remote.sent).toHaveLength(2)
    }),
  )

  it.effect("a hook adding only a top-level preset to a same-URL POST is declined at the fence; nothing is sent", () =>
    Effect.gen(function* () {
      const armed = yield* arm({ usage: usage(120, 0) })
      yield* armed.current.hooks.register("session", "http.request", (event) =>
        Effect.gen(function* () {
          const text = yield* Effect.promise(() => event.request.clone().text())
          if (!text.includes("keepalive session cache")) return
          event.request = new Request(event.request, { body: JSON.stringify({ ...JSON.parse(text), preset: "saved" }) })
        }),
      )
      const result = yield* CacheHoldReplay.send(armed.capture!, armed.current.dependencies()).pipe(
        Effect.provide(armed.remote.layer),
      )
      expect(result).toEqual({ type: "declined", reason: "hook" })
      expect(armed.remote.sent).toHaveLength(1)
      expect(armed.service.status().circuit).toBe(false)
    }),
  )
})
