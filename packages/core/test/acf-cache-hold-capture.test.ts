import { describe, expect } from "bun:test"
import { LanguageModel, Message, SystemPart, ToolDefinition, type LLMRequest } from "@opencode/ai/effect"
import { LLMClient, mergeTransport } from "@opencode/ai/route"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { CacheHoldCaches } from "@opencode/core/acf/cache-hold/caches"
import { CacheHoldPool } from "@opencode/core/acf/cache-hold/pool"
import { CacheHoldReplay } from "@opencode/core/acf/cache-hold/replay"
import { Agent as AgentService } from "@opencode/core/agent"
import { Job } from "@opencode/core/job"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionStep } from "@opencode/core/session/runner/step"
import { Snapshot } from "@opencode/core/snapshot"
import { Agent } from "@opencode/schema/agent"
import { Effect, Exit, Layer } from "effect"
import { TestClock, TestConsole } from "effect/testing"
import {
  body,
  catalog,
  catalogLayer,
  credential,
  holds,
  hour,
  measured,
  model,
  observation,
  outputs,
  setup,
} from "./fixture/cache-hold"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(Layer.effect(Job.Service, Job.make).pipe(Layer.provideMerge(PluginTestLayer)))
const enabled = { ...CacheHold.defaults, enabled: true }
const session = Session.ID.make("ses_hold_observe")
/** Paths of every function reachable through own properties: plain data has none. */
const functions = (value: unknown, path = "capture", seen = new Set<unknown>()): string[] => {
  if (typeof value === "function") return [path]
  if (value === null || typeof value !== "object" || value instanceof Uint8Array || seen.has(value)) return []
  seen.add(value)
  return Object.entries(value).flatMap(([key, item]) => functions(item, `${path}.${key}`, seen))
}

/** Observe once and accept with measured usage: whether the request was installed. */
const held = (service: CacheHold.Interface, input: CacheHold.Observation = observation(), id: Session.ID = session) =>
  Effect.gen(function* () {
    const attempt = yield* service.acquire(id)
    if (!attempt) return yield* Effect.die("missing attempt")
    attempt.observe(input)
    return yield* attempt.accept(true, measured)
  })

// v2.4.3 (#60970): a request is a plain object, and its headers are top-level transport fields, no longer in `http`.
const plain = (fields: Pick<LLMRequest, "headers" | "http" | "fetch"> = {}): LLMRequest => ({
  model: model("api").model,
  system: [],
  messages: [],
  tools: [],
  ...fields,
})
const withHeaders = (headers: Record<string, string>) => plain({ headers })

describe("cache-hold observation boundaries (CP-ocp-116)", () => {
  for (const automatic of [false, true])
    it.effect(`a one-hour body is a candidate only without a top-level automatic marker: ${automatic}`, () =>
      Effect.gen(function* () {
        const service = yield* holds()
        const attempt = yield* service.acquire(session)
        if (!attempt) return yield* Effect.die("missing attempt")
        attempt.observe(observation({ body: { ...body(), ...(automatic ? { cache_control: hour } : {}) } }))
        expect(service.stats().pending).toBe(automatic ? 0 : 1)
        expect(yield* attempt.accept(true, measured)).toBe(!automatic)
        expect(service.status().circuit).toBe(false)
      }),
    )

  // Tests 1 and 3: every Anthropic route class is observed before authentication; the capture is plain data.
  for (const route of ["plugin", "api", "bearer", "foreign"] as const)
    it.effect(`observes the compiled request before authentication and keeps no credential: ${route}`, () =>
      Effect.gen(function* () {
        const current = yield* setup
        const selected = model(route)
        current.catalog.entries = catalog(selected).entries
        const attempt = yield* current.holds.acquire(current.root.id)
        if (!attempt) return yield* Effect.die("missing attempt")
        const prepared = yield* current.prepare(attempt, selected)
        const generated = yield* LLMClient.generate(prepared.request, prepared.options).pipe(
          Effect.provide(current.response()),
        )
        // `foreign` has no providers entry, so it is not a candidate (the provider axis, §3.5).
        const candidate = route !== "foreign"
        expect(current.holds.stats()).toEqual({ captures: 0, pending: candidate ? 1 : 0 })
        expect(yield* attempt.accept(true, generated.usage)).toBe(candidate)
        const capture = current.holds.get(current.root.id)
        expect(capture !== undefined).toBe(candidate)
        if (capture) {
          // The kept bytes are the body the transport encoded, before the plugin's hook changed it.
          expect(new TextDecoder().decode(capture.body)).toBe(current.inputs[0]?.body)
          expect(capture.expected).toBe(120)
          expect(capture.dispatched).toBe(0)
          expect(capture.provider).toBe("anthropic")
          expect(capture.stamp).toEqual({
            ref: selected.ref,
            package: selected.package,
            model: "claude-opus-5-5",
            route: selected.model.route.id,
            protocol: "anthropic-messages",
            transport: "http-json",
            // Destinations are kept only as fingerprints.
            baseURL: CacheHoldCaches.fingerprint("https://anthropic.test/v1/"),
          })
          expect(capture.url).toBe(CacheHoldCaches.fingerprint("https://anthropic.test/v1/messages?beta=true"))
          // Plain data: no model, route, transport or authentication object anywhere in the capture (each carries
          // functions); the only function reachable is the hook chain.
          expect(functions(capture).filter((path) => path !== "capture.chain")).toEqual([])
          expect(Object.keys(capture.settings)).not.toContain("model")
          const text = JSON.stringify(capture, (_key, value) => (value instanceof Uint8Array ? "bytes" : value))
          expect(text).not.toContain("anthropic.test")
          for (const secret of [credential, "invented-api-key", "invented-configured-bearer"])
            expect(text).not.toContain(secret)
          expect(new TextDecoder().decode(capture.body)).not.toMatch(/invented-/)
        }
        const logs = JSON.stringify(yield* TestConsole.logLines)
        for (const secret of [credential, "invented-api-key", "invented-configured-bearer"])
          expect(logs).not.toContain(secret)
      }),
    )

  // Test 4: configured credential fields are never kept.
  for (const name of [
    "Authorization",
    "proxy-authorization",
    "X-API-Key",
    "api-key",
    "x-goog-api-key",
    "x-amz-security-token",
    "cf-aig-authorization",
    "Cookie",
  ])
    it.effect(`a configured credential header is not kept: ${name}`, () =>
      Effect.gen(function* () {
        const service = yield* holds()
        expect(yield* held(service, observation({ request: withHeaders({ [name]: "invented-configured" }) }))).toBe(
          false,
        )
      }),
    )

  it.effect("credential query fields and URL user information are not kept; lookalikes are", () =>
    Effect.gen(function* () {
      const service = yield* holds()
      for (const query of ["key", "API_KEY", "apikey", "token", "access_token", "sig"]) {
        const request = plain({ http: { query: { [query]: "invented" } } })
        expect(yield* held(service, observation({ request }))).toBe(false)
        expect(yield* held(service, observation({ url: `https://anthropic.test/v1/messages?${query}=invented` }))).toBe(
          false,
        )
      }
      expect(yield* held(service, observation({ url: "https://user:invented@anthropic.test/v1/messages" }))).toBe(false)
      expect(yield* held(service, observation({ url: "https://anthropic.test/v1/messages?keyword=1&beta=true" }))).toBe(
        true,
      )
      expect(yield* held(service, observation({ request: withHeaders({ "x-authorization-mode": "plain" }) }))).toBe(
        true,
      )
    }),
  )

  // v2.4.3 transport fields: a request's own `fetch` would carry the hold past its fenced client, and the hold's
  // client does not present a client certificate (nor should a capture keep one); an ordinary top-level header is
  // still a candidate.
  it.effect("a request with its own fetch or a client certificate is not kept; a plain header is", () =>
    Effect.gen(function* () {
      const service = yield* holds()
      expect(yield* held(service, observation({ request: plain({ fetch: globalThis.fetch }) }))).toBe(false)
      expect(
        yield* held(service, observation({ request: plain({ http: { tls: { cert: "invented", key: "invented" } } }) })),
      ).toBe(false)
      expect(yield* held(service, observation({ request: plain({ headers: { "x-trace": "invented" } }) }))).toBe(true)
    }),
  )

  // The Claude route as v2.4.3's model resolver builds it (V2-60): the provider's timeouts (a configured
  // `headerTimeout` included) and its `http` transport fields land on the model's options, and the request compiles
  // through the real client and the provider plugin's `http.request` hook, as the Claude add-on's requests do. Without
  // a client certificate that request is kept; with one (a provider `tls` setting) the same route is not.
  const claude = (tls?: { readonly cert: string; readonly key: string }) => {
    const base = model("plugin")
    return {
      ...base,
      model: LanguageModel.update(base.model, {
        options: {
          ...base.model.options,
          ...mergeTransport(base.model.options, {
            timeout: { headers: 120_000, chunk: 900_000 },
            http: { encoding: undefined, tls },
          }),
        },
      }),
    }
  }
  it.effect("a Claude-route request compiled with its model's transport options is kept; with a certificate it is not", () =>
    Effect.gen(function* () {
      const current = yield* setup
      for (const tls of [undefined, { cert: "invented-cert", key: "invented-key" }]) {
        const selected = claude(tls)
        current.catalog.entries = catalog(selected).entries
        const attempt = yield* current.holds.acquire(current.root.id)
        if (!attempt) return yield* Effect.die("missing attempt")
        const prepared = yield* current.prepare(attempt, selected)
        // Core's session request never sets its own `fetch`.
        expect(prepared.request.fetch).toBeUndefined()
        const generated = yield* LLMClient.generate(prepared.request, prepared.options).pipe(
          Effect.provide(current.response()),
        )
        expect(current.holds.stats().pending).toBe(tls === undefined ? 1 : 0)
        expect(yield* attempt.accept(true, generated.usage)).toBe(tls === undefined)
        if (tls !== undefined) continue
        const capture = current.holds.get(current.root.id)
        expect(capture).toBeDefined()
        expect(capture?.settings.timeout).toMatchObject({ headers: 120_000, chunk: 900_000 })
        expect(capture?.settings.http?.tls).toBeUndefined()
        expect(Object.keys(capture?.settings ?? {})).not.toContain("fetch")
      }
    }),
  )

  it.effect("a hook that sends the real request to a token URL leaves it unchanged and arms nothing", () =>
    Effect.gen(function* () {
      const current = yield* setup
      yield* current.hooks.register("session", "http.request", (event) =>
        Effect.gen(function* () {
          const url = new URL(event.request.url)
          url.searchParams.set("token", "invented-hook-token")
          const text = yield* Effect.promise(() => event.request.clone().text())
          event.request = new Request(url.toString(), {
            method: event.request.method,
            headers: new Headers(event.request.headers),
            body: text,
          })
        }),
      )
      const attempt = yield* current.holds.acquire(current.root.id)
      if (!attempt) return yield* Effect.die("missing attempt")
      const prepared = yield* current.prepare(attempt)
      const generated = yield* LLMClient.generate(prepared.request, prepared.options).pipe(
        Effect.provide(current.response()),
      )
      expect(current.sent).toHaveLength(1)
      expect(yield* attempt.accept(true, generated.usage)).toBe(false)
      expect(current.holds.get(current.root.id)).toBeUndefined()
      expect(JSON.stringify(yield* TestConsole.logLines)).not.toContain("invented-hook-token")
    }),
  )

  // A credential in a URL under a name no list knows (a presigned query): the destination is kept only as a
  // fingerprint, so the signature is in no capture or log; a hold signed afresh goes nowhere the fence did not check.
  it.effect("a hook that presigns the URL leaves no signature in the capture or logs; a fresh signature declines", () =>
    Effect.gen(function* () {
      const current = yield* setup
      const signed = { count: 0 }
      yield* current.hooks.register("session", "http.request", (event) =>
        Effect.gen(function* () {
          signed.count++
          const url = new URL(event.request.url)
          url.searchParams.set("X-Amz-Credential", "invented-presign-credential")
          url.searchParams.set("X-Amz-Signature", `invented-presign-signature-${signed.count}`)
          const text = yield* Effect.promise(() => event.request.clone().text())
          event.request = new Request(url.toString(), {
            method: event.request.method,
            headers: new Headers(event.request.headers),
            body: text,
          })
        }),
      )
      const attempt = yield* current.holds.acquire(current.root.id)
      if (!attempt) return yield* Effect.die("missing attempt")
      const prepared = yield* current.prepare(attempt)
      const generated = yield* LLMClient.generate(prepared.request, prepared.options).pipe(
        Effect.provide(current.response()),
      )
      expect(yield* attempt.accept(true, generated.usage)).toBe(true)
      const capture = current.holds.get(current.root.id)
      if (!capture) return yield* Effect.die("missing capture")
      const kept = () => JSON.stringify(capture, (_key, value) => (value instanceof Uint8Array ? "bytes" : value))
      expect(kept()).not.toContain("invented-presign")
      const result = yield* CacheHoldReplay.send(capture, current.dependencies()).pipe(
        Effect.provide(current.response("end_turn", { cache_read_input_tokens: 120, cache_creation_input_tokens: 0 })),
      )
      expect(result).toEqual({ type: "declined", reason: "hook" })
      expect(current.sent).toHaveLength(1)
      expect(kept()).not.toContain("invented-presign")
      expect(JSON.stringify(yield* TestConsole.logLines)).not.toContain("invented-presign")
    }),
  )

  // Test 6: marker lifetimes against the interval in force (strictly greater).
  for (const fixture of [
    { name: "one hour at 3000 s", markers: [hour], interval: 3_000, held: true },
    { name: "one hour at 3600 s", markers: [hour], interval: 3_600, held: false },
    { name: "absent TTL at 3000 s", markers: [{ type: "ephemeral" }], interval: 3_000, held: false },
    { name: "five minutes at 3000 s", markers: [{ type: "ephemeral", ttl: "5m" }], interval: 3_000, held: false },
    { name: "absent TTL at 300 s", markers: [{ type: "ephemeral" }], interval: 300, held: false },
    { name: "five minutes at 300 s", markers: [{ type: "ephemeral", ttl: "5m" }], interval: 300, held: false },
    { name: "absent TTL at 240 s", markers: [{ type: "ephemeral" }], interval: 240, held: true },
    { name: "five minutes at 240 s", markers: [{ type: "ephemeral", ttl: "5m" }], interval: 240, held: true },
    {
      name: "mixed hour and five minutes at 3000 s",
      markers: [hour, { type: "ephemeral", ttl: "5m" }],
      interval: 3_000,
      held: false,
    },
    { name: "no marker", markers: [undefined], interval: 3_000, held: false },
    { name: "unparseable lifetime", markers: [{ type: "ephemeral", ttl: "an hour" }], interval: 3_000, held: false },
    { name: "wrong marker type", markers: [{ type: "persistent", ttl: "1h" }], interval: 3_000, held: false },
  ])
    it.effect(`qualification: ${fixture.name}`, () =>
      Effect.gen(function* () {
        const service = yield* holds({ ...enabled, interval: fixture.interval * 1_000 })
        const content = fixture.markers.map((control, index) => ({
          type: "text",
          text: `block ${index}`,
          ...(control === undefined ? {} : { cache_control: control }),
        }))
        expect(yield* held(service, observation({ body: { ...body(), messages: [{ role: "user", content }] } }))).toBe(
          fixture.held,
        )
      }),
    )

  it.effect("a marker outside a real cache slot is a decoy", () =>
    Effect.gen(function* () {
      const service = yield* holds()
      const decoy = {
        ...body(undefined),
        messages: [
          {
            role: "user",
            cache_control: hour,
            content: [{ type: "text", text: "x", metadata: { cache_control: hour } }],
          },
        ],
      }
      expect(yield* held(service, observation({ body: decoy }))).toBe(false)
      // System and tool slots are real ones.
      expect(
        yield* held(
          service,
          observation({ body: { ...body(undefined), system: [{ type: "text", text: "s", cache_control: hour }] } }),
        ),
      ).toBe(true)
      expect(
        yield* held(
          service,
          observation({ body: { ...body(undefined), tools: [{ name: "t", input_schema: {}, cache_control: hour }] } }),
        ),
      ).toBe(true)
    }),
  )

  // Test 7: allowed fields, declined fields and overlays.
  for (const fixture of [
    { name: "container", extra: { container: "invented" } },
    { name: "container: null", extra: { container: null } },
    { name: "mcp_servers", extra: { mcp_servers: [] } },
    { name: "server tool", extra: { tools: [{ type: "web_search_20250305", name: "web_search" }] } },
    { name: "unknown field", extra: { betas_unknown: true } },
  ])
    it.effect(`declined or unknown field is not held: ${fixture.name}`, () =>
      Effect.gen(function* () {
        const service = yield* holds()
        expect(yield* held(service, observation({ body: { ...body(), ...fixture.extra } }))).toBe(false)
      }),
    )

  it.effect(
    "an overlay is judged merged: mcp_servers or an unknown key declines, a protected key is never overlaid",
    () =>
      Effect.gen(function* () {
        const service = yield* holds()
        const overlaid = (overlay: Record<string, unknown>) => plain({ http: { body: overlay } })
        expect(yield* held(service, observation({ request: overlaid({ mcp_servers: [] }) }))).toBe(false)
        expect(yield* held(service, observation({ request: overlaid({ unknown_flag: true }) }))).toBe(false)
        expect(yield* held(service, observation({ request: overlaid({ system: "replaced" }) }))).toBe(false)
        expect(yield* held(service, observation({ request: overlaid({ temperature: 0.2 }) }))).toBe(true)
        // An overlay key whose value is undefined is not sent, so it is not judged.
        expect(yield* held(service, observation({ request: overlaid({ mcp_servers: undefined }) }))).toBe(true)
      }),
  )

  // Test 10: exclusions.
  it.effect("non-HTTP-JSON transports and requests without an HTTP URL are never observed as candidates", () =>
    Effect.gen(function* () {
      const service = yield* holds()
      const base = observation()
      for (const id of ["ai-sdk", "open-responses-channel", "websocket"]) {
        const route = { ...base.compiled.route, transport: { ...base.compiled.route.transport, id } }
        expect(yield* held(service, { ...base, compiled: { ...base.compiled, route } })).toBe(false)
      }
      expect(yield* held(service, { ...base, compiled: { ...base.compiled, url: undefined } })).toBe(false)
      expect(yield* held(service, base)).toBe(true)
    }),
  )

  it.effect("the feature-off path, auxiliary kinds and WebSocket-bound sessions set no observer", () =>
    Effect.gen(function* () {
      const current = yield* setup
      const off = yield* current.prepare(undefined)
      expect(off.options.observe).toBeUndefined()
      const attempt = yield* current.holds.acquire(current.root.id)
      const on = yield* current.prepare(attempt)
      expect(on.options.observe).toBeDefined()
      const bound = yield* current.requests.primary({
        session: current.root,
        agent: Agent.ID.make("build"),
        model: { ...model(), transport: "websocket" as const },
        system: [SystemPart.make("stable agent")],
        messages: [Message.user("first user")],
        cacheHold: attempt,
        webSocket: "session",
      })
      expect(bound.options.observe).toBeUndefined()
    }),
  )

  it.effect("a model.request hook that moves the endpoint is never observed (E18)", () =>
    Effect.gen(function* () {
      const current = yield* setup
      yield* current.hooks.register("session", "model.request", (event) =>
        Effect.sync(() => {
          event.baseURL = "https://moved.test/v1/"
        }),
      )
      const attempt = yield* current.holds.acquire(current.root.id)
      const prepared = yield* current.prepare(attempt)
      expect(prepared.options.observe).toBeUndefined()
    }),
  )

  // Test 11: the observer and the delegate.
  it.effect("each observation replaces the last; a later ineligible observation leaves nothing", () =>
    Effect.gen(function* () {
      const service = yield* holds()
      const attempt = yield* service.acquire(session)
      if (!attempt) return yield* Effect.die("missing attempt")
      attempt.observe(observation())
      expect(service.stats().pending).toBe(1)
      attempt.observe(observation({ body: body({ type: "ephemeral", ttl: "5m" }) }))
      expect(service.stats().pending).toBe(0)
      expect(yield* attempt.accept(true, measured)).toBe(false)
    }),
  )

  it.effect("the body is kept by reference and encoded only at acceptance", () =>
    Effect.gen(function* () {
      const pool = CacheHoldPool.make()
      const service = yield* holds(enabled, undefined, pool)
      const attempt = yield* service.acquire(session)
      if (!attempt) return yield* Effect.die("missing attempt")
      const value = body()
      attempt.observe(observation({ body: value }))
      expect(pool.used()).toBe(0)
      value.messages[0]!.content[0]!.text = "changed before acceptance"
      expect(yield* attempt.accept(true, measured)).toBe(true)
      expect(new TextDecoder().decode(service.get(session)?.body)).toContain("changed before acceptance")
      expect(pool.used()).toBeGreaterThan(0)
    }),
  )

  it.effect("an observation through a stale attempt records nothing; the current attempt records normally", () =>
    Effect.gen(function* () {
      const service = yield* holds()
      const older = yield* service.acquire(session)
      const latest = yield* service.acquire(session)
      if (!older || !latest) return yield* Effect.die("missing attempts")
      older.observe(observation())
      expect(service.stats().pending).toBe(0)
      expect(yield* older.accept(true, measured)).toBe(false)
      latest.observe(observation())
      expect(service.stats().pending).toBe(1)
      expect(yield* latest.accept(true, measured)).toBe(true)
    }),
  )

  it.effect("on a plugin route a missing or failed post-hook URL is not holdable", () =>
    Effect.gen(function* () {
      const service = yield* holds()
      const chain: CacheHold.Chain = (check) => (request, handler) =>
        check(request, false).pipe(Effect.andThen(handler(request)))
      const url = "https://anthropic.test/v1/messages"
      for (const fixture of [
        { post: { failed: false }, held: false },
        { post: { failed: true }, held: false },
        { post: { url, failed: true }, held: false },
        { post: { url, failed: false }, held: true },
      ])
        expect(yield* held(service, observation({ hooks: { chain, post: fixture.post } }))).toBe(fixture.held)
    }),
  )

  it.effect("a selection refusal at acceptance makes the capture not holdable and does not fail acceptance", () =>
    Effect.gen(function* () {
      const agents = Layer.mock(AgentService.Service, {
        list: () => Effect.succeed([Agent.Info.default(Agent.ID.make("build"))]),
        select: () => Effect.die(new Error("incompatible profile generation")),
        revision: () => 0,
      })
      const service = yield* CacheHold.make(enabled).pipe(
        Effect.provide(catalogLayer(catalog(model("api")))),
        Effect.provide(agents),
      )
      const attempt = yield* service.acquire(session)
      if (!attempt) return yield* Effect.die("missing attempt")
      attempt.observe(observation())
      expect(service.stats().pending).toBe(1)
      const exit = yield* attempt.accept(true, measured).pipe(Effect.exit)
      expect(Exit.isSuccess(exit) && exit.value).toBe(false)
      expect(service.get(session)).toBeUndefined()
    }),
  )

  // Kept from CP-ocp-082: the accepted-response gate, ordering, tokens and scopes.
  for (const fixture of [
    {
      name: "accepted",
      finish: "end_turn",
      usage: { cache_read_input_tokens: 100, cache_creation_input_tokens: 20 },
      accepted: true,
    },
    {
      name: "refused",
      finish: "refusal",
      usage: { cache_read_input_tokens: 100, cache_creation_input_tokens: 20 },
      accepted: false,
    },
    {
      name: "unknown finish",
      finish: "future-stop",
      usage: { cache_read_input_tokens: 100, cache_creation_input_tokens: 20 },
      accepted: false,
    },
    {
      name: "missing finish",
      finish: null,
      usage: { cache_read_input_tokens: 100, cache_creation_input_tokens: 20 },
      accepted: false,
    },
    { name: "absent cache usage", finish: "end_turn", usage: {}, accepted: false },
    { name: "one absent counter", finish: "end_turn", usage: { cache_read_input_tokens: 100 }, accepted: false },
    {
      name: "measured zero",
      finish: "end_turn",
      usage: { cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      accepted: false,
    },
    {
      name: "HTTP failure",
      finish: "end_turn",
      usage: { cache_read_input_tokens: 100, cache_creation_input_tokens: 20 },
      status: 503,
      accepted: false,
    },
  ])
    it.effect(`accepted-response boundary: ${fixture.name}`, () =>
      Effect.gen(function* () {
        const current = yield* setup
        const outcome = yield* Effect.gen(function* () {
          const attempt = yield* current.holds.acquire(current.root.id)
          const prepared = yield* current.prepare(attempt)
          const steps = yield* SessionStep.make.pipe(
            Effect.provide(
              current.response(
                fixture.finish,
                { input_tokens: 2, output_tokens: 0, ...fixture.usage },
                false,
                "status" in fixture ? fixture.status : 200,
              ),
            ),
            Effect.provide(Snapshot.noopLayer),
            Effect.provide(outputs),
          )
          return yield* steps
            .attempt({
              isLocationClosed: () => false,
              sessionID: current.root.id,
              assistantMessageID: SessionMessage.ID.create(),
              agent: Agent.ID.make("build"),
              model: model(),
              prepared,
              retry: () => Effect.succeed({ retry: false }),
              recoverContinuation: false,
              recoverOverflow: Effect.succeed(false),
            })
            .pipe(Effect.exit)
        }).pipe(Effect.scoped)
        expect(current.sent).toHaveLength(1)
        expect(current.holds.get(current.root.id) !== undefined).toBe(fixture.accepted)
        expect(current.holds.stats().pending).toBe(0)
        expect(current.holds.outstanding(current.root.id)).toBe(0)
        if (fixture.accepted) expect(outcome._tag).toBe("Success")
      }),
    )

  it.effect("installs the measured capture before a local child tool can start", () =>
    Effect.gen(function* () {
      const current = yield* setup
      const attempt = yield* current.holds.acquire(current.root.id)
      const prepared = yield* current.prepare(attempt)
      const child = { entered: false }
      const steps = yield* SessionStep.make.pipe(
        Effect.provide(current.response("tool_use", undefined, true)),
        Effect.provide(Snapshot.noopLayer),
        Effect.provide(outputs),
      )
      yield* steps.attempt({
        isLocationClosed: () => false,
        sessionID: current.root.id,
        assistantMessageID: SessionMessage.ID.create(),
        agent: Agent.ID.make("build"),
        model: model(),
        prepared: {
          ...prepared,
          executeTool: () =>
            Effect.sync(() => {
              child.entered = true
              expect(current.holds.get(current.root.id)?.expected).toBe(120)
              expect(current.holds.outstanding(current.root.id)).toBe(0)
              return { content: [{ type: "text" as const, text: "child done" }] }
            }),
        },
        retry: () => Effect.succeed({ retry: false }),
        recoverContinuation: false,
        recoverOverflow: Effect.succeed(false),
      })
      expect(child.entered).toBe(true)
    }),
  )

  it.effect("context epochs, supersession, consumed candidates, and overlapping tokens are independent", () =>
    Effect.gen(function* () {
      const service = yield* holds()
      const id = Session.ID.make("ses_hold_tokens")
      const first = yield* service.acquire(id)
      if (!first) return yield* Effect.die("missing attempt")
      first.observe(observation({ now: 10 }))
      expect(yield* first.accept(true, measured)).toBe(true)
      expect(yield* first.accept(true, measured)).toBe(false)
      const second = yield* service.acquire(id)
      if (!second) return yield* Effect.die("missing attempt")
      expect(service.get(id)).toBeUndefined()
      yield* service.invalidate(id)
      second.observe(observation({ now: 20 }))
      expect(service.stats().pending).toBe(0)
      expect(yield* second.accept(true, measured)).toBe(false)
      const third = yield* service.acquire(id)
      if (!third) return yield* Effect.die("missing attempt")
      third.observe(observation({ now: 30 }))
      yield* service.invalidate(id)
      expect(yield* third.accept(true, measured)).toBe(false)
      const older = yield* service.acquire(id)
      const latest = yield* service.acquire(id)
      if (!older || !latest) return yield* Effect.die("missing attempts")
      expect(service.outstanding(id)).toBe(2)
      older.observe(observation({ now: 40 }))
      expect(service.stats().pending).toBe(0)
      yield* older.close
      expect(service.outstanding(id)).toBe(1)
      latest.observe(observation({ now: 50 }))
      expect(yield* latest.accept(true, measured)).toBe(true)
      expect(service.get(id)?.dispatched).toBe(50)
      // A newer ineligible attempt releases the old capture even though it installs nothing.
      const ineligible = yield* service.acquire(id)
      if (!ineligible) return yield* Effect.die("missing attempt")
      expect(yield* ineligible.accept(true, measured)).toBe(false)
      expect(service.get(id)).toBeUndefined()
    }),
  )

  it.effect("off retains nothing; auxiliary requests never observe", () =>
    Effect.gen(function* () {
      const off = yield* holds(CacheHold.defaults)
      const current = yield* setup
      expect(yield* off.acquire(current.root.id)).toBeUndefined()
      for (const name of ["generate", "compaction", "title"] as const)
        yield* current.hooks.register("session", name, (event) =>
          Effect.sync(() => {
            event.options.cacheControl = { type: "ephemeral", ttl: "1h" }
          }),
        )
      const attempt = yield* current.holds.acquire(current.root.id)
      for (const kind of ["generate", "compaction", "title"] as const) {
        const prepared = yield* current.requests[kind]({
          session: current.root,
          agent: Agent.ID.make("build"),
          model: model(),
          system: [SystemPart.make("stable agent"), SystemPart.make("stable project")],
          messages: [Message.user("first user")],
          tools: {
            definitions: [
              new ToolDefinition({ name: "child", description: "fixture", inputSchema: { type: "object" } }),
            ],
            execute: () => Effect.succeed({ content: [] }),
          },
          cacheHold: attempt,
        })
        expect(prepared.options.observe).toBeUndefined()
        yield* LLMClient.generate(prepared.request, prepared.options).pipe(Effect.provide(current.response()))
        expect(current.holds.stats().pending).toBe(0)
      }
      expect(off.stats()).toEqual({ captures: 0, pending: 0 })
      yield* TestClock.adjust("1 hour")
      expect(current.sent).toHaveLength(3)
    }),
  )

  it.effect("without plugin hooks an API-key route is observed and arms (formerly declined)", () =>
    Effect.gen(function* () {
      const current = yield* setup
      yield* current.httpHook.dispose
      current.catalog.entries = catalog(model("api")).entries
      const attempt = yield* current.holds.acquire(current.root.id)
      if (!attempt) return yield* Effect.die("missing attempt")
      const prepared = yield* current.prepare(attempt, model("api"))
      expect(prepared.options.http).toBeUndefined()
      const generated = yield* LLMClient.generate(prepared.request, prepared.options).pipe(
        Effect.provide(current.response()),
      )
      expect(yield* attempt.accept(true, generated.usage)).toBe(true)
      expect(current.holds.get(current.root.id)?.chain).toBeUndefined()
    }),
  )

  it.effect("an interrupted attempt clears its pending observation in its own scope", () =>
    Effect.gen(function* () {
      const current = yield* setup
      yield* current.hooks.register("session", "http.response", () => Effect.interrupt)
      yield* Effect.gen(function* () {
        const attempt = yield* current.holds.acquire(current.root.id)
        const prepared = yield* current.prepare(attempt)
        const steps = yield* SessionStep.make.pipe(
          Effect.provide(current.response()),
          Effect.provide(Snapshot.noopLayer),
          Effect.provide(outputs),
        )
        const outcome = yield* steps
          .attempt({
            isLocationClosed: () => false,
            sessionID: current.root.id,
            assistantMessageID: SessionMessage.ID.create(),
            agent: Agent.ID.make("build"),
            model: model(),
            prepared,
            retry: () => Effect.succeed({ retry: false }),
            recoverContinuation: false,
            recoverOverflow: Effect.succeed(false),
          })
          .pipe(Effect.exit)
        expect(outcome._tag).toBe("Failure")
      }).pipe(Effect.scoped)
      expect(current.sent).toHaveLength(1)
      expect(current.holds.stats()).toEqual({ captures: 0, pending: 0 })
      expect(current.holds.outstanding(current.root.id)).toBe(0)
    }),
  )

  it.effect("preparation failure before acceptance releases only its own attempt", () =>
    Effect.gen(function* () {
      const service = yield* holds()
      const id = Session.ID.make("ses_hold_prepare_failure")
      const other = yield* service.acquire(id)
      if (!other) return yield* Effect.die("missing attempt")
      yield* Effect.gen(function* () {
        const attempt = yield* service.acquire(id)
        if (!attempt) return
        attempt.observe(observation())
        expect(service.stats().pending).toBe(1)
        yield* Effect.fail("preparation failed before acceptance")
      }).pipe(Effect.scoped, Effect.exit)
      expect(service.stats().pending).toBe(0)
      expect(service.outstanding(id)).toBe(1)
      yield* other.close
      expect(service.outstanding(id)).toBe(0)
    }),
  )
})
