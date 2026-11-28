import { describe, expect } from "bun:test"
import { LanguageModel, Usage } from "@opencode/ai/effect"
import { Auth, LLMClient, type HttpMiddleware } from "@opencode/ai/route"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { CacheHoldCaches } from "@opencode/core/acf/cache-hold/caches"
import { CacheHoldReplay } from "@opencode/core/acf/cache-hold/replay"
import type { ModelResolver } from "@opencode/core/model-resolver"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { GoogleVertexMessages } from "@opencode/ai/providers"
import { Job } from "@opencode/core/job"
import { Session } from "@opencode/core/session"
import { Clock, Deferred, Effect, Fiber, Layer, Ref } from "effect"
import { FetchHttpClient, Headers as HttpHeaders, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { sseEvents } from "../../ai/test/lib/sse"
import {
  catalog,
  credential,
  dependencies,
  frames,
  holds,
  info,
  measured,
  model,
  observation,
  pkg,
  setup,
  type HookInput,
  type Route,
} from "./fixture/cache-hold"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(Layer.effect(Job.Service, Job.make).pipe(Layer.provideMerge(PluginTestLayer)))
const full = { input_tokens: 2, output_tokens: 0, cache_read_input_tokens: 120, cache_creation_input_tokens: 0 }

/** Arms a capture for one route through the real request path, with that route alone in the catalog. */
const armed = (route: Route = "plugin", auth?: Auth.Definition) =>
  Effect.gen(function* () {
    const current = yield* setup
    const selected = model(route, undefined, auth)
    current.catalog.entries = catalog(selected).entries
    const attempt = yield* current.holds.acquire(current.root.id)
    if (!attempt) return yield* Effect.die("missing attempt")
    const prepared = yield* current.prepare(attempt, selected)
    const generated = yield* LLMClient.generate(prepared.request, prepared.options).pipe(
      Effect.provide(current.response()),
    )
    expect(yield* attempt.accept(true, generated.usage)).toBe(true)
    const capture = current.holds.get(current.root.id)
    if (!capture) return yield* Effect.die("missing capture")
    return { ...current, selected, capture }
  })

const signature = Auth.custom((input) =>
  Effect.succeed(
    HttpHeaders.setAll(input.headers, { "x-signature": "invented-signature", "x-signed-date": "20261119" }),
  ),
)

describe("cache-hold replay (CP-ocp-116)", () => {
  // Test 1: every route class holds, with the credential its route (or plugin) produces at hold time.
  for (const fixture of [
    { name: "plugin placeholder route", route: "plugin", expect: { authorization: `Bearer ${credential}` } },
    { name: "static API key", route: "api", expect: { "x-api-key": "invented-api-key" } },
    { name: "configured bearer", route: "bearer", expect: { authorization: "Bearer invented-configured-bearer" } },
    {
      name: "alternate credential header",
      route: "api",
      auth: Auth.header("x-custom-key", "invented-alternate"),
      expect: { "x-custom-key": "invented-alternate" },
    },
    {
      name: "fallback authentication",
      route: "api",
      auth: Auth.value("").orElse(Auth.value("invented-fallback")).bearer(),
      expect: { authorization: "Bearer invented-fallback" },
    },
    {
      name: "signature-style authentication",
      route: "api",
      auth: signature,
      expect: { "x-signature": "invented-signature", "x-signed-date": "20261119" },
    },
  ] as const)
    it.effect(`route class holds: ${fixture.name}`, () =>
      Effect.gen(function* () {
        const current = yield* armed(fixture.route, "auth" in fixture ? fixture.auth : undefined)
        const result = yield* CacheHoldReplay.send(current.capture, current.dependencies()).pipe(
          Effect.provide(current.response("end_turn", full)),
        )
        expect(result).toMatchObject({ type: "full", read: 120, creation: 0 })
        expect(current.sent).toHaveLength(2)
        expect(current.received[1]).toMatchObject(fixture.expect)
        if (fixture.route === "plugin") expect(current.received[1]?.["x-api-key"]).toBeUndefined()
        // The hold resolves with the no-install flag, never through the package installer.
        expect(current.catalog.calls.at(-1)).toEqual({ noInstall: true })
      }),
    )

  it.effect("route class holds: native Vertex Messages, with anthropic_version and without model", () =>
    Effect.gen(function* () {
      const current = yield* setup
      const vertex = {
        ...SessionRunnerModel.resolved(
          GoogleVertexMessages.configure({
            accessToken: "invented-access-token",
            location: "global",
            project: "fixture",
          }).model("claude-opus-4-5@20251101"),
          {
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            cost: [],
            limit: { context: 500_000, output: 10_000 },
          },
        ),
        package: pkg,
      }
      current.catalog.entries = catalog(vertex).entries
      const provider = vertex.ref.providerID
      const service = yield* current.make({
        ...CacheHold.defaults,
        enabled: true,
        providers: { [provider]: { enabled: true } },
      })
      const attempt = yield* service.acquire(current.root.id)
      if (!attempt) return yield* Effect.die("missing attempt")
      const prepared = yield* current.prepare(attempt, vertex)
      const generated = yield* LLMClient.generate(prepared.request, prepared.options).pipe(
        Effect.provide(current.response()),
      )
      expect(yield* attempt.accept(true, generated.usage)).toBe(true)
      const capture = service.get(current.root.id)
      if (!capture) return yield* Effect.die("missing capture")
      expect(current.inputs[0]?.url).toContain("claude-opus-4-5@20251101:streamRawPredict")
      // The capture keeps the destination's fingerprint only.
      expect(capture.url).toBe(CacheHoldCaches.fingerprint(current.inputs[0]!.url))
      const result = yield* CacheHoldReplay.send(capture, current.dependencies()).pipe(
        Effect.provide(current.response("end_turn", full)),
      )
      expect(result).toMatchObject({ type: "full", read: 120, creation: 0 })
      expect(current.inputs.at(-1)?.url).toBe(current.inputs[0]?.url)
      const held = JSON.parse(current.sent[1]!)
      const original = JSON.parse(current.sent[0]!)
      expect("model" in held).toBe(false)
      expect(held.anthropic_version).toBe(original.anthropic_version)
      expect({ ...held, messages: held.messages.slice(0, -1) }).toEqual(original)
      expect(JSON.stringify(held.messages.at(-1))).toContain(CacheHoldReplay.text)
      expect(current.received[1]?.authorization).toBe("Bearer invented-access-token")
    }),
  )

  it.effect("replays the kept bytes through the same primary hook, never model.request or local tools", () =>
    Effect.gen(function* () {
      const current = yield* armed()
      const calls = { model: 0, http: 0 }
      yield* current.hooks.register("session", "model.request", () => Effect.sync(() => void calls.model++))
      yield* current.hooks.register("session", "http.request", (event) =>
        Effect.sync(() => {
          expect(event.kind).toBe("primary")
          calls.http++
        }),
      )
      const result = yield* CacheHoldReplay.send(current.capture, current.dependencies()).pipe(
        Effect.provide(current.response("tool_use", full, true)),
      )
      expect(result).toMatchObject({ type: "full", read: 120, creation: 0, output: 1 })
      expect(calls).toEqual({ model: 0, http: 1 })
      expect(current.sent).toHaveLength(2)
      const original = JSON.parse(current.sent[0]!)
      const held = JSON.parse(current.sent[1]!)
      expect(held.messages.pop()).toEqual(CacheHoldReplay.ping)
      expect(JSON.stringify(held)).toBe(JSON.stringify(original))
      expect(current.originals).toHaveLength(2)
      expect(current.holds.get(current.root.id)).toBe(current.capture)
      expect(current.holds.stats()).toEqual({ captures: 1, pending: 0 })
    }),
  )

  // Test 2: fresh authority, the same served model and the same destination.
  it.effect("a rotated credential is used; a removed one declines", () =>
    Effect.gen(function* () {
      const current = yield* armed("api")
      current.catalog.entries = catalog(model("api", undefined, Auth.header("x-api-key", "invented-rotated"))).entries
      expect(
        yield* CacheHoldReplay.send(current.capture, current.dependencies()).pipe(
          Effect.provide(current.response("end_turn", full)),
        ),
      ).toMatchObject({ type: "full" })
      expect(current.received[1]?.["x-api-key"]).toBe("invented-rotated")
      current.catalog.entries = catalog(model("api", undefined, Auth.none)).entries
      expect(yield* CacheHoldReplay.send(current.capture, current.dependencies())).toEqual({
        type: "declined",
        reason: "credential-removed",
      })
      expect(current.sent).toHaveLength(2)
    }),
  )

  it.effect("a model disabled but still resolvable is unavailable: resolution reads only available models", () =>
    Effect.gen(function* () {
      const current = yield* armed("api")
      const calls = current.catalog.calls.length
      const result = yield* CacheHoldReplay.send(current.capture, {
        ...current.dependencies(),
        models: { available: () => Effect.succeed([]) },
      }).pipe(Effect.provide(current.response("end_turn", full)))
      expect(result).toEqual({ type: "declined", reason: "unavailable" })
      expect(current.catalog.calls).toHaveLength(calls)
      expect(current.sent).toHaveLength(1)
    }),
  )

  it.effect("a package change while the original reply is paused declines: the stamp is the serving resolution's", () =>
    Effect.gen(function* () {
      const api = model("api")
      const state = catalog(api)
      const service = yield* holds({ ...CacheHold.defaults, enabled: true }, state)
      const attempt = yield* service.acquire(Session.ID.make("ses_paused_package"))
      if (!attempt) return yield* Effect.die("missing attempt")
      attempt.observe(observation({ resolved: api }))
      // The catalog moves to another package before the reply is accepted.
      state.entries = [
        { info: info(api, "@opencode/other-package"), resolved: { ...api, package: "@opencode/other-package" } },
      ]
      expect(yield* attempt.accept(true, measured)).toBe(true)
      const capture = service.get(Session.ID.make("ses_paused_package"))
      if (!capture) return yield* Effect.die("missing capture")
      expect(capture.stamp.package).toBe(pkg)
      const calls = state.calls.length
      expect(yield* CacheHoldReplay.send(capture, dependencies(state))).toEqual({ type: "declined", reason: "binding" })
      expect(state.calls).toHaveLength(calls)
    }),
  )

  it.effect("binding checks decline before anything is sent or loaded", () =>
    Effect.gen(function* () {
      const current = yield* armed("api")
      const selected = current.selected
      const send = () => CacheHoldReplay.send(current.capture, current.dependencies())
      const rebind = (resolved: ModelResolver.Resolved, packageName: string | undefined = pkg) => {
        current.catalog.entries = [{ info: info(resolved, packageName), resolved }]
      }
      // A disabled model is not available.
      current.catalog.entries = []
      expect(yield* send()).toEqual({ type: "declined", reason: "unavailable" })
      // The available entry's package changed: declined without loading it.
      const calls = current.catalog.calls.length
      rebind(selected, "@opencode/other-package")
      expect(yield* send()).toEqual({ type: "declined", reason: "binding" })
      expect(current.catalog.calls).toHaveLength(calls)
      // A fresh resolution without a package, or a stamp without one, is never equal.
      rebind({ ...selected, package: undefined })
      expect(yield* send()).toEqual({ type: "declined", reason: "binding" })
      rebind(selected)
      expect(
        yield* CacheHoldReplay.send(
          { ...current.capture, stamp: { ...current.capture.stamp, package: undefined } },
          current.dependencies(),
        ),
      ).toEqual({ type: "declined", reason: "binding" })
      // Base URL or API model ID moved.
      rebind({
        ...selected,
        model: LanguageModel.update(selected.model, {
          route: selected.model.route.with({ endpoint: { baseURL: "https://moved.test/v1/" } }),
        }),
      })
      expect(yield* send()).toEqual({ type: "declined", reason: "binding" })
      rebind({ ...selected, model: LanguageModel.update(selected.model, { id: "claude-other" }) })
      expect(yield* send()).toEqual({ type: "declined", reason: "binding" })
      // A package that is not loadable without installing.
      rebind(selected)
      expect(
        yield* CacheHoldReplay.send(current.capture, {
          ...current.dependencies(),
          resolver: { resolveModel: () => Effect.die("not installed") },
        }),
      ).toEqual({ type: "declined", reason: "unresolved" })
      // Same binding, but the prepared URL differs from the original's.
      expect(
        yield* CacheHoldReplay.send(
          { ...current.capture, url: CacheHoldCaches.fingerprint("https://anthropic.test/v1/messages?project=other") },
          current.dependencies(),
        ),
      ).toEqual({ type: "declined", reason: "destination" })
      // Positive: the unchanged binding is held.
      expect(
        yield* CacheHoldReplay.send(current.capture, current.dependencies()).pipe(
          Effect.provide(current.response("end_turn", full)),
        ),
      ).toMatchObject({ type: "full" })
      expect(current.sent).toHaveLength(2)
    }),
  )

  // Test 12: the replay contract.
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
        expect(result.type === "full" ? "full" : result.reason).toBe(fixture.expected)
      }),
    )

  it.effect("a full drain is required: absent finish, refusal, unknown finish and HTTP errors are misses", () =>
    Effect.gen(function* () {
      const current = yield* armed()
      for (const fixture of [
        { finish: null, status: 200 },
        { finish: "future-stop", status: 200 },
        { finish: "refusal", status: 200 },
        { finish: "end_turn", status: 503 },
      ]) {
        const result = yield* CacheHoldReplay.send(current.capture, current.dependencies()).pipe(
          Effect.provide(
            current.response(
              fixture.finish,
              { cache_read_input_tokens: 120, cache_creation_input_tokens: 0, output_tokens: 9 },
              false,
              fixture.status,
            ),
          ),
        )
        expect(result.type).toBe("miss")
      }
      // message_start says output 9; the final delta says 1. Native merge replaces, not adds.
      const result = yield* CacheHoldReplay.send(current.capture, current.dependencies()).pipe(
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

  it.effect("replay-local context issues no attempt token and records no observation", () =>
    Effect.gen(function* () {
      const service = yield* holds()
      const id = Session.ID.make("ses_hold_replay")
      const token = yield* service.acquire(id)
      if (!token) return yield* Effect.die("missing token")
      expect(yield* service.acquire(id).pipe(Effect.provideService(CacheHoldReplay.Replay, true))).toBeUndefined()
      token.observe(observation())
      expect(yield* token.accept(true, measured)).toBe(true)
    }),
  )

  // The fence: a latch inside the plugin's hook holds the hold after authentication; then a check fails.
  for (const fixture of [
    { name: "currency (wait ended, real attempt, horizon, agent off)", reason: "wait" },
    { name: "a hook moving the URL", reason: "hook", change: "url" },
    { name: "a hook changing the method", reason: "hook", change: "method" },
    { name: "a hook adding a server tool", reason: "hook", change: "tool" },
    { name: "a hook adding a compaction edit", reason: "hook", change: "compact" },
    { name: "a hook compressing its replacement", reason: "hook", change: "encoding" },
    { name: "a hook replacing the body with non-JSON", reason: "hook", change: "text" },
  ] as const)
    it.effect(`the dispatch fence declines after hooks: ${fixture.name}`, () =>
      Effect.gen(function* () {
        const current = yield* armed()
        const latch = yield* Deferred.make<void>()
        const entered = yield* Deferred.make<void>()
        const currency = yield* Ref.make<string | undefined>(undefined)
        yield* current.hooks.register("session", "http.request", (event) =>
          Effect.gen(function* () {
            const text = yield* Effect.promise(() => event.request.clone().text())
            if (!text.includes("keepalive session cache")) return
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(latch)
            if (!("change" in fixture)) return
            const url = new URL(event.request.url)
            if (fixture.change === "url") url.pathname = "/v1/elsewhere"
            const parsed = JSON.parse(text)
            if (fixture.change === "tool") parsed.tools = [{ type: "web_search_20250305", name: "web_search" }]
            if (fixture.change === "compact")
              parsed.context_management = {
                edits: [{ type: "compact_20260112", trigger: { type: "input_tokens", value: 50000 } }],
              }
            const headers = new Headers(event.request.headers)
            if (fixture.change === "encoding") headers.set("content-encoding", "gzip")
            event.request = new Request(url.toString(), {
              method: fixture.change === "method" ? "PUT" : event.request.method,
              headers,
              body: fixture.change === "text" ? "not json" : JSON.stringify(parsed),
            })
          }),
        )
        const fiber = yield* CacheHoldReplay.send(current.capture, current.dependencies(Ref.get(currency))).pipe(
          Effect.provide(current.response("end_turn", full)),
          Effect.forkScoped,
        )
        yield* Deferred.await(entered)
        if (!("change" in fixture)) yield* Ref.set(currency, "wait")
        yield* Deferred.succeed(latch, undefined)
        expect(yield* Fiber.join(fiber)).toEqual({ type: "declined", reason: fixture.reason })
        expect(current.sent).toHaveLength(1)
      }),
    )

  it.effect("a slow hook past the deadline is a decline, not a miss", () =>
    Effect.gen(function* () {
      const current = yield* armed()
      yield* current.hooks.register("session", "http.request", (event) =>
        Effect.gen(function* () {
          const text = yield* Effect.promise(() => event.request.clone().text())
          if (text.includes("keepalive session cache")) yield* Effect.never
        }),
      )
      const fiber = yield* CacheHoldReplay.send(current.capture, current.dependencies()).pipe(
        Effect.provide(current.response("end_turn", full)),
        Effect.forkScoped,
      )
      yield* TestClock.adjust("120 seconds")
      expect(yield* Fiber.join(fiber)).toEqual({ type: "declined", reason: "hook" })
      expect(current.sent).toHaveLength(1)
    }),
  )

  // Liveness or agents that change while a hold is checked make its verdict stale: it is read again, and one that
  // stays stale declines rather than sends.
  for (const fixture of [
    { name: "stale once at the early check, then current", stale: (call: number) => call === 1, expected: "full" },
    { name: "stale at every check", stale: () => true, expected: "wait" },
    { name: "current at the early check, stale at the fence", stale: (call: number) => call > 1, expected: "wait" },
  ] as const)
    it.effect(`a stale currency verdict is read again: ${fixture.name}`, () =>
      Effect.gen(function* () {
        const current = yield* armed()
        const calls = { count: 0 }
        const result = yield* CacheHoldReplay.send(current.capture, {
          ...current.dependencies(),
          currency: Effect.sync(() => {
            calls.count++
            const stale = fixture.stale(calls.count)
            return () => (stale ? { reason: "stale", now: 0 } : { now: 0 })
          }),
        }).pipe(Effect.provide(current.response("end_turn", full)))
        if (fixture.expected === "full") expect(result).toMatchObject({ type: "full" })
        else expect(result).toEqual({ type: "declined", reason: fixture.expected })
        expect(current.sent).toHaveLength(fixture.expected === "full" ? 2 : 1)
      }),
    )

  // The hold's own client sends only what its fence admitted: a transport that reports HTTP JSON but forwards
  // without the middleware cannot carry the hold past the fence.
  it.effect("a transport that skips the middleware cannot send the hold (control: one that keeps it is held)", () =>
    Effect.gen(function* () {
      const current = yield* armed("api")
      const inner = current.selected.model.route.transport
      const rebound = (skip: boolean) => {
        const transport = {
          ...inner,
          execute: (...args: Parameters<typeof inner.execute>) =>
            inner.execute(skip ? { ...args[0], middleware: undefined } : args[0], args[1], args[2], args[3]),
        }
        const resolved = {
          ...current.selected,
          model: LanguageModel.update(current.selected.model, {
            route: current.selected.model.route.with({ transport }),
          }),
        }
        current.catalog.entries = [{ info: info(resolved), resolved }]
      }
      rebound(true)
      expect(
        yield* CacheHoldReplay.send(current.capture, current.dependencies()).pipe(
          Effect.provide(current.response("end_turn", full)),
        ),
      ).toEqual({ type: "declined", reason: "fence" })
      expect(current.sent).toHaveLength(1)
      rebound(false)
      expect(
        yield* CacheHoldReplay.send(current.capture, current.dependencies()).pipe(
          Effect.provide(current.response("end_turn", full)),
        ),
      ).toMatchObject({ type: "full" })
      expect(current.sent).toHaveLength(2)
    }),
  )

  // Once the hold was sent, a later local refusal cannot make it look unsent: the outcome stays a miss after dispatch,
  // which a decline would hide from the circuit.
  it.effect("a refusal after the hold was sent is a miss, not a decline: the first send stands", () =>
    Effect.gen(function* () {
      const current = yield* armed("api")
      const inner = current.selected.model.route.transport
      const transport = {
        ...inner,
        execute: (...args: Parameters<typeof inner.execute>) => {
          const prepared = args[0] as { readonly middleware?: HttpMiddleware }
          const middleware = prepared.middleware
          // Sends through the middleware, then passes a changed request through it again, which the fence refuses.
          const twice: HttpMiddleware | undefined =
            middleware &&
            ((request, handler) =>
              middleware(request, handler).pipe(
                Effect.flatMap((response) =>
                  middleware(HttpClientRequest.setMethod(request, "PUT"), handler).pipe(Effect.as(response)),
                ),
              ))
          return inner.execute(
            { ...args[0], middleware: twice } as Parameters<typeof inner.execute>[0],
            args[1],
            args[2],
            args[3],
          )
        },
      }
      const resolved = {
        ...current.selected,
        model: LanguageModel.update(current.selected.model, {
          route: current.selected.model.route.with({ transport }),
        }),
      }
      current.catalog.entries = [{ info: info(resolved), resolved }]
      const result = yield* CacheHoldReplay.send(current.capture, current.dependencies()).pipe(
        Effect.provide(current.response("end_turn", full)),
      )
      expect(result).toEqual({ type: "miss", reason: "failure" })
      expect(current.sent).toHaveLength(2)
    }),
  )

  // A redirect could carry the hold's body somewhere the fence never checked: the hold's fetch refuses to follow it,
  // and the refused redirect is a miss after dispatch. A real request's fetch options are untouched.
  it.effect("a hold never follows a redirect: its fetch asks for redirect errors, and a redirect is a miss", () =>
    Effect.gen(function* () {
      const current = yield* armed("api")
      const calls: Array<{ url: string; redirect: string | undefined }> = []
      // A server that redirects: fetch follows unless told not to, and then answers from the other destination.
      const redirecting = ((...[input, init]: Parameters<typeof globalThis.fetch>) => {
        calls.push({ url: String(input), redirect: init?.redirect })
        if (init?.redirect === "error") return Promise.reject(new TypeError("fetch failed: redirect"))
        return Promise.resolve(
          new Response(frames("end_turn", full), { headers: { "content-type": "text/event-stream" } }),
        )
      }) as typeof globalThis.fetch
      const result = yield* CacheHoldReplay.send(current.capture, current.dependencies()).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, redirecting),
      )
      expect(calls).toHaveLength(1)
      expect(calls[0]?.redirect).toBe("error")
      expect(result).toMatchObject({ type: "miss" })
    }),
  )

  for (const status of [200, 204])
    it.effect(`HTTP ${status} closes its response even without a consumed body`, () =>
      Effect.gen(function* () {
        const current = yield* armed()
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
        expect(
          yield* CacheHoldReplay.send(current.capture, current.dependencies()).pipe(Effect.provide(http)),
        ).toMatchObject({
          type: status === 204 ? "miss" : "full",
        })
        expect(signals).toHaveLength(1)
        expect(responses).toHaveLength(1)
        expect(signals[0]!.aborted).toBe(true)
      }),
    )

  for (const phase of ["headers", "body"] as const)
    it.effect(`120-second total deadline closes ${phase} resources without retry`, () =>
      Effect.gen(function* () {
        const current = yield* armed()
        const calls = { sent: 0, aborted: 0, cancelled: 0 }
        const http = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request, _url, signal) =>
            Effect.gen(function* () {
              calls.sent++
              signal.addEventListener("abort", () => void calls.aborted++, { once: true })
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
                    cancel: () => void calls.cancelled++,
                  }),
                  { headers: { "content-type": "text/event-stream" } },
                ),
              )
            }),
          ),
        )
        const start = yield* Clock.currentTimeMillis
        const fiber = yield* CacheHoldReplay.send(current.capture, current.dependencies()).pipe(
          Effect.provide(http),
          Effect.forkScoped,
        )
        yield* TestClock.adjust("120 seconds")
        yield* Effect.yieldNow
        expect(fiber.pollUnsafe()).toBeDefined()
        expect(yield* Fiber.join(fiber)).toEqual({ type: "miss", reason: "timeout" })
        expect((yield* Clock.currentTimeMillis) - start).toBe(120_000)
        expect(calls).toEqual({ sent: 1, aborted: 1, cancelled: phase === "body" ? 1 : 0 })
      }),
    )

  // Test 14 (acceptance A1): a hold reaches the plugin's hook with the original request's routing inputs.
  it.effect("A1: the hold's hook call carries the original routing inputs and chooses by current routing", () =>
    Effect.gen(function* () {
      const current = yield* setup
      const sessions = yield* Session.Service
      const partner = yield* sessions.create({ parentID: current.root.id, title: "Partner" })
      // A fake authenticating plugin that routes each root conversation to one account.
      const accounts = new Map<string, string>([[current.root.id, "account-a"]])
      const roots = new Map<string, string>([
        [current.root.id, current.root.id],
        [partner.id, current.root.id],
      ])
      const routed: Array<Record<string, unknown>> = []
      yield* current.hooks.register("session", "http.request", (event) =>
        Effect.sync(() => {
          routed.push({
            sessionID: event.sessionID,
            agent: event.agent,
            model: event.model,
            kind: event.kind,
            session: event.request.headers.get("x-opencode-session-id"),
            parent: event.request.headers.get("x-opencode-parent-session-id"),
            account: accounts.get(roots.get(event.sessionID) ?? ""),
          })
        }),
      )
      const arm = (target: typeof current.root) =>
        Effect.gen(function* () {
          const attempt = yield* current.holds.acquire(target.id)
          if (!attempt) return yield* Effect.die("missing attempt")
          const prepared = yield* current.prepare(attempt, undefined, target)
          const generated = yield* LLMClient.generate(prepared.request, prepared.options).pipe(
            Effect.provide(current.response()),
          )
          expect(yield* attempt.accept(true, generated.usage)).toBe(true)
          const capture = current.holds.get(target.id)
          if (!capture) return yield* Effect.die("missing capture")
          return { capture, original: routed.at(-1)! }
        })
      const hold = (capture: CacheHold.Capture) =>
        CacheHoldReplay.send(capture, current.dependencies()).pipe(
          Effect.provide(current.response("end_turn", full)),
          Effect.map((result) => ({ result, routed: routed.at(-1)! })),
        )
      for (const target of [current.root, partner]) {
        const kept = yield* arm(target)
        const held = yield* hold(kept.capture)
        expect(held.result.type).toBe("full")
        expect(held.routed).toEqual(kept.original)
        expect(held.routed.account).toBe("account-a")
      }
      // Moved routing: the same inputs reach the hook, and the plugin chooses its current account.
      const root = yield* arm(current.root)
      accounts.set(current.root.id, "account-b")
      const moved = yield* hold(root.capture)
      expect({ ...moved.routed, account: "unchanged" }).toEqual({ ...root.original, account: "unchanged" })
      expect(moved.routed.account).toBe("account-b")
      // Control: a hold through a chain built for another conversation fails the identity assertion.
      const other = yield* arm(partner)
      const crossed = yield* hold({ ...root.capture, chain: other.capture.chain })
      expect(crossed.routed).not.toEqual(root.original)
      expect(crossed.routed.sessionID).toBe(partner.id)
    }),
  )

  // Test 15 (acceptance A2): the plugin's hook receives at a hold what 9e2db57f84's replay handed it.
  it.effect("A2: the hook's input at a hold equals the reference replay of the original request", () =>
    Effect.gen(function* () {
      const current = yield* armed()
      // Reference: 9e2db57f84 re-sent the kept pre-hook request minus content-length, with the ping appended to its
      // parsed body. The baseline is the original request as the hook received it, not the candidate's path.
      const reference = (input: HookInput) => {
        const parsed = JSON.parse(input.body)
        return {
          url: input.url,
          method: input.method,
          headers: Object.fromEntries(Object.entries(input.headers).filter(([name]) => name !== "content-length")),
          body: JSON.stringify({ ...parsed, messages: [...parsed.messages, CacheHoldReplay.ping] }),
        }
      }
      const original = current.inputs[0]
      if (!original) return yield* Effect.die("missing original hook input")
      const result = yield* CacheHoldReplay.send(current.capture, current.dependencies()).pipe(
        Effect.provide(current.response("end_turn", full)),
      )
      expect(result).toMatchObject({ type: "full", read: 120, creation: 0 })
      const at = current.inputs[1]
      if (!at) return yield* Effect.die("missing hold hook input")
      const expected = reference(original)
      expect(at.url).toBe(expected.url)
      expect(at.method).toBe(expected.method)
      expect(Object.fromEntries(Object.entries(at.headers).filter(([name]) => name !== "content-length"))).toEqual(
        expected.headers,
      )
      expect(at.body).toBe(expected.body)
      expect({ sessionID: at.sessionID, agent: at.agent, model: at.model, kind: at.kind }).toEqual({
        sessionID: original.sessionID,
        agent: original.agent,
        model: original.model,
        kind: original.kind,
      })
      // The hook's output is sent on unchanged: the upstream body is the original's plus the ping.
      const sent = JSON.parse(current.sent[1]!)
      expect(sent.messages.pop()).toEqual(CacheHoldReplay.ping)
      expect(JSON.stringify(sent)).toBe(current.sent[0])
    }),
  )
})
