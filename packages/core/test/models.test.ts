import path from "path"
import { describe, expect, test } from "bun:test"
import { Money } from "@opencode/schema/money"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Logger, Ref, Scope, Stream } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { bodyDigest, ModelsDev } from "@opencode/core/models-dev"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { location } from "./fixture/location"
import { it } from "./lib/effect"

const cacheKey = "models-dev:catalog"

test("normalizes permissive interleaved values to compatibility", () => {
  expect(Model.compatibility("reasoning_text")).toEqual({ reasoningField: "reasoning_text" })
  expect(Model.compatibility({ field: "vendor_reasoning" })).toEqual({ reasoningField: "vendor_reasoning" })
  expect(Model.compatibility(true)).toBeUndefined()
  expect(Model.compatibility(false)).toBeUndefined()
})

const fixture = {
  acme: {
    id: "acme",
    name: "Acme",
    env: ["ACME_API_KEY"],
    npm: "@ai-sdk/openai-compatible",
    models: {
      "acme-1": {
        id: "acme-1",
        name: "Acme One",
        release_date: "2026-01-01",
        attachment: false,
        reasoning: false,
        temperature: true,
        tool_call: true,
        interleaved: { field: "vendor_reasoning" },
        limit: { context: 128000, output: 8192 },
      },
    },
  },
}

const fixtureSnapshot = [
  {
    info: {
      id: Provider.ID.make("acme"),
      name: "Acme",
      activation: "auto",
      package: "@opencode/ai/providers/openai-compatible",
    },
    models: [
      {
        id: Model.ID.make("acme-1"),
        modelID: Model.ID.make("acme-1"),
        providerID: Provider.ID.make("acme"),
        name: "Acme One",
        compatibility: { reasoningField: "vendor_reasoning" },
        family: undefined,
        package: undefined,
        settings: { provider: "acme" },
        capabilities: { tools: true, input: [], output: [], temperature: true },
        variants: [],
        time: { released: Date.parse("2026-01-01") },
        cost: [
          {
            input: Money.USDPerMillionTokens.zero,
            output: Money.USDPerMillionTokens.zero,
            cache: {
              read: Money.USDPerMillionTokens.zero,
              write: Money.USDPerMillionTokens.zero,
            },
          },
        ],
        status: "active",
        enabled: true,
        limit: { context: 128000, input: undefined, output: 8192 },
        headers: undefined,
        body: undefined,
      },
    ],
    environment: ["ACME_API_KEY"],
  },
] satisfies readonly ModelsDev.Snapshot[]

const fixture2 = {
  beta: {
    id: "beta",
    name: "Beta",
    env: ["BETA_API_KEY"],
    npm: "@ai-sdk/openai-compatible",
    models: {
      "beta-1": {
        id: "beta-1",
        name: "Beta One",
        release_date: "2026-02-01",
        attachment: false,
        reasoning: true,
        temperature: false,
        tool_call: false,
        limit: { context: 64000, output: 4096 },
      },
    },
  },
}

const fixture2Snapshot = [
  {
    info: {
      id: Provider.ID.make("beta"),
      name: "Beta",
      activation: "auto",
      package: "@opencode/ai/providers/openai-compatible",
    },
    models: [
      {
        id: Model.ID.make("beta-1"),
        modelID: Model.ID.make("beta-1"),
        providerID: Provider.ID.make("beta"),
        name: "Beta One",
        family: undefined,
        package: undefined,
        settings: { provider: "beta" },
        capabilities: { tools: false, input: [], output: [], temperature: false },
        variants: [],
        time: { released: Date.parse("2026-02-01") },
        cost: [
          {
            input: Money.USDPerMillionTokens.zero,
            output: Money.USDPerMillionTokens.zero,
            cache: {
              read: Money.USDPerMillionTokens.zero,
              write: Money.USDPerMillionTokens.zero,
            },
          },
        ],
        status: "active",
        enabled: true,
        limit: { context: 64000, input: undefined, output: 4096 },
        headers: undefined,
        body: undefined,
      },
    ],
    environment: ["BETA_API_KEY"],
  },
] satisfies readonly ModelsDev.Snapshot[]

interface MockState {
  body: string
  status: number
  calls: Array<{ url: string; userAgent: string | null }>
}

const makeMockClient = (state: Ref.Ref<MockState>) =>
  HttpClient.make((request) =>
    Effect.gen(function* () {
      yield* Ref.update(state, (s) => ({
        ...s,
        calls: [...s.calls, { url: request.url, userAgent: request.headers["user-agent"] ?? null }],
      }))
      const s = yield* Ref.get(state)
      return HttpClientResponse.fromWeb(request, new Response(s.body, { status: s.status }))
    }),
  )

interface MockCache {
  readonly values: Map<string, KV.Value>
}

const makeMockKV = (cache: MockCache, overrides: Partial<KV.Interface> = {}) =>
  Layer.mock(KV.Service, {
    get: (key) => Effect.sync(() => cache.values.get(key)),
    set: (key, value) => Effect.sync(() => cache.values.set(key, value)).pipe(Effect.asVoid),
    remove: (key) => Effect.sync(() => cache.values.delete(key)).pipe(Effect.asVoid),
    ...overrides,
  })

const makeBus = (publish: (type: string) => Effect.Effect<unknown>) =>
  Layer.effect(
    Bus.Service,
    Effect.map(Bus.Service, (service) =>
      Bus.Service.of({
        ...service,
        publish: (definition, data, options) =>
          service.publish(definition, data, options).pipe(Effect.tap(() => publish(definition.type))),
      }),
    ),
  ).pipe(Layer.provide(AppNodeBuilder.build(Bus.node)))

const buildLayer = (
  state: Ref.Ref<MockState>,
  cache: MockCache,
  options: ModelsDev.Options = { fetch: false },
  kv = makeMockKV(cache),
  bus?: Layer.Layer<Bus.Service>,
) =>
  // Layer.fresh is required because the ModelsDev implementation is a module-level Layer constant,
  // and Effect.provide uses a process-global MemoMap by default — without fresh,
  // every test would reuse the cachedInvalidateWithTTL state from the first run.
  Layer.fresh(
    AppNodeBuilder.build(LayerNode.group([ModelsDev.node, Bus.node]), [
      ModelsDev.node.replace(ModelsDev.configured(options)),
      LayerNodePlatform.httpClient.replace(Layer.succeed(HttpClient.HttpClient, makeMockClient(state))),
      KV.node.replace(kv),
      ...(bus ? [Bus.node.replace(bus)] : []),
    ]),
  )

// Mirrors production KV backends whose writes die as defects (e.g. Durable
// Object SQLite rejecting values over its 2 MB cap with EffectDrizzleQueryError).
const makeFailingWriteKV = (cache: MockCache) =>
  Layer.mock(KV.Service, {
    get: (key) => Effect.sync(() => cache.values.get(key)),
    set: () => Effect.die(new Error('Failed query: insert into "kv"')),
    remove: (key) => Effect.sync(() => cache.values.delete(key)).pipe(Effect.asVoid),
  })

const makeCache = (): MockCache => ({ values: new Map() })

const cacheLogger = (warnings: unknown[]) =>
  Logger.map(Logger.formatStructured, (entry) => {
    if (Array.isArray(entry.message) && entry.message[0] === "Failed to load models.dev catalog cache")
      warnings.push(entry.message[1])
  })

const writeCacheText = (cache: MockCache, text: string, updatedAt = Date.now()) =>
  cache.values.set(cacheKey, { updatedAt, digest: bodyDigest(text), body: text })

const writeCache = (cache: MockCache, data: object, updatedAt?: number) =>
  writeCacheText(cache, JSON.stringify(data), updatedAt)

const provided = <A, E>(
  state: Ref.Ref<MockState>,
  cache: MockCache,
  eff: Effect.Effect<A, E, ModelsDev.Service | Bus.Service | Scope.Scope>,
) => eff.pipe(Effect.provide(buildLayer(state, cache)))

const initialState: MockState = {
  body: JSON.stringify(fixture),
  status: 200,
  calls: [],
}

describe("ModelsDev Service", () => {
  it.live("get() returns normalized snapshots from KV when a cache entry exists", () =>
    Effect.gen(function* () {
      const cache = makeCache()
      writeCache(cache, fixture)
      const state = yield* Ref.make(initialState)
      const result = yield* provided(
        state,
        cache,
        ModelsDev.Service.use((s) => s.get()),
      )
      expect(result).toEqual(fixtureSnapshot)
      const final = yield* Ref.get(state)
      expect(final.calls).toEqual([])
    }),
  )

  it.live("maps models.dev npm packages onto native packages", () =>
    Effect.gen(function* () {
      const cache = makeCache()
      writeCache(cache, {
        acme: {
          ...fixture.acme,
          models: {
            "acme-1": {
              ...fixture.acme.models["acme-1"],
              provider: { npm: "@ai-sdk/openai" },
            },
          },
        },
        "cloudflare-workers-ai": {
          id: "cloudflare-workers-ai",
          name: "Cloudflare Workers AI",
          env: ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_KEY"],
          npm: "@ai-sdk/openai-compatible",
          api: "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/v1",
          models: {},
        },
        azure: {
          id: "azure",
          name: "Azure",
          env: ["AZURE_RESOURCE_NAME", "AZURE_API_KEY"],
          npm: "@ai-sdk/azure",
          models: {
            "gpt-5": {
              ...fixture.acme.models["acme-1"],
              id: "gpt-5",
            },
            "custom-chat": {
              ...fixture.acme.models["acme-1"],
              id: "custom-chat",
              provider: { shape: "completions" },
            },
          },
        },
      })
      const state = yield* Ref.make(initialState)
      const result = yield* provided(
        state,
        cache,
        ModelsDev.Service.use((service) => service.get()),
      )
      expect(result[0]?.info.package).toBe("@opencode/ai/providers/openai-compatible")
      expect(result[0]?.models[0]?.package).toBe("@opencode/ai/providers/openai")
      expect(result[1]?.info.package).toBe("@opencode/ai/providers/cloudflare-workers-ai")
      expect(result[1]?.info.settings).toBeUndefined()
      expect(result[2]?.info.package).toBe("@opencode/ai/providers/azure/responses")
      expect(result[2]?.models.find((model) => model.id === "gpt-5")?.package).toBeUndefined()
      expect(result[2]?.models.find((model) => model.id === "custom-chat")?.package).toBe(
        "@opencode/ai/providers/azure/chat",
      )
    }),
  )

  it.live("get() returns empty catalog when KV is empty, fetch disabled, and the bundled snapshot is disabled", () =>
    Effect.gen(function* () {
      const cache = makeCache()
      const state = yield* Ref.make(initialState)
      const result = yield* ModelsDev.Service.use((s) => s.get()).pipe(
        Effect.provide(buildLayer(state, cache, { fetch: false, snapshot: false })),
      )
      expect(result).toEqual([])
      const final = yield* Ref.get(state)
      expect(final.calls).toEqual([])
    }),
  )

  it.live("get() falls back to the bundled snapshot when KV is empty and fetch is disabled", () =>
    Effect.gen(function* () {
      const cache = makeCache()
      const state = yield* Ref.make(initialState)
      const result = yield* provided(
        state,
        cache,
        ModelsDev.Service.use((s) => s.get()),
      )
      expect(result.length).toBeGreaterThan(0)
      const anthropic = result.find((snapshot) => snapshot.info.id === "anthropic")
      expect(anthropic?.environment).toContain("ANTHROPIC_API_KEY")
      const final = yield* Ref.get(state)
      expect(final.calls).toEqual([])
    }),
  )

  it.live("get() falls back to the bundled snapshot when the KV read defects", () =>
    Effect.gen(function* () {
      const cache = makeCache()
      const warnings: unknown[] = []
      const state = yield* Ref.make(initialState)
      const result = yield* ModelsDev.Service.use((service) => service.get()).pipe(
        Effect.provide(
          buildLayer(
            state,
            cache,
            { fetch: false },
            makeMockKV(cache, { get: () => Effect.die(new Error("KV read failed")) }),
          ),
        ),
        Effect.provide(Logger.layer([cacheLogger(warnings)])),
      )
      expect(result.length).toBeGreaterThan(0)
      expect(result.some((snapshot) => snapshot.info.id === "anthropic")).toBe(true)
      expect(warnings).toHaveLength(1)
      expect((yield* Ref.get(state)).calls).toEqual([])
    }),
  )

  it.live("get() falls back to the bundled snapshot when invalid KV cleanup defects", () =>
    Effect.gen(function* () {
      const cache = makeCache()
      cache.values.set(cacheKey, "invalid")
      const warnings: unknown[] = []
      const state = yield* Ref.make(initialState)
      const result = yield* ModelsDev.Service.use((service) => service.get()).pipe(
        Effect.provide(
          buildLayer(
            state,
            cache,
            { fetch: false },
            makeMockKV(cache, { remove: () => Effect.die(new Error("KV remove failed")) }),
          ),
        ),
        Effect.provide(Logger.layer([cacheLogger(warnings)])),
      )
      expect(result.length).toBeGreaterThan(0)
      expect(result.some((snapshot) => snapshot.info.id === "anthropic")).toBe(true)
      expect(warnings).toHaveLength(1)
      expect(cache.values.get(cacheKey)).toBe("invalid")
      expect((yield* Ref.get(state)).calls).toEqual([])
    }),
  )

  for (const fresh of [true, false]) {
    it.live(`refresh recovers a bundled fallback once from a ${fresh ? "fresh" : "digest-equal"} cache`, () =>
      Effect.gen(function* () {
        const cache = makeCache()
        writeCache(cache, fixture2, Date.now() - (fresh ? 0 : 10 * 60 * 1000))
        const seeded = structuredClone(cache.values.get(cacheKey))
        const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
        const failed = yield* Ref.make(true)
        const warnings: unknown[] = []
        const writes: KV.Value[] = []
        const published: string[] = []
        const kv = makeMockKV(cache, {
          get: (key) =>
            Ref.get(failed).pipe(
              Effect.flatMap((value) =>
                value ? Effect.die(new Error("Startup KV read failed")) : Effect.sync(() => cache.values.get(key)),
              ),
            ),
          set: (key, value) =>
            Effect.sync(() => {
              writes.push(value)
              cache.values.set(key, value)
            }),
        })
        yield* Effect.gen(function* () {
          const service = yield* ModelsDev.Service
          const before = yield* service.get()
          expect(before.some((snapshot) => snapshot.info.id === "anthropic")).toBe(true)
          yield* Ref.set(failed, false)
          yield* service.refresh(false)
          const recovered = yield* service.get()
          expect(recovered.map((snapshot) => snapshot.info.id)).toEqual([Provider.ID.make("beta")])
          expect(recovered).toEqual(fixture2Snapshot)
          yield* service.refresh(false)
          expect(yield* service.get()).toBe(recovered)
        }).pipe(
          Effect.provide(
            buildLayer(
              state,
              cache,
              { fetch: false },
              kv,
              makeBus((type) => Effect.sync(() => published.push(type))),
            ),
          ),
          Effect.provide(Logger.layer([cacheLogger(warnings)])),
        )
        expect(warnings).toHaveLength(1)
        expect(writes).toEqual([])
        expect(published).toEqual([ModelsDev.Event.Refreshed.type])
        expect((yield* Ref.get(state)).calls).toHaveLength(fresh ? 0 : 2)
        expect(cache.values.get(cacheKey)).toEqual(seeded)
      }),
    )
  }

  it.live("refresh retries fallback invalidation until a cache-backed get consumes it", () =>
    Effect.gen(function* () {
      const cache = makeCache()
      writeCache(cache, fixture2)
      const seeded = structuredClone(cache.values.get(cacheKey))
      const state = yield* Ref.make(initialState)
      const failed = yield* Ref.make(true)
      const warnings: unknown[] = []
      const writes: KV.Value[] = []
      const published: string[] = []
      const kv = makeMockKV(cache, {
        get: (key) =>
          Ref.get(failed).pipe(
            Effect.flatMap((value) =>
              value ? Effect.die(new Error("Startup KV read failed")) : Effect.sync(() => cache.values.get(key)),
            ),
          ),
        set: (key, value) =>
          Effect.sync(() => {
            writes.push(value)
            cache.values.set(key, value)
          }),
      })
      yield* Effect.gen(function* () {
        const service = yield* ModelsDev.Service
        expect((yield* service.get()).some((snapshot) => snapshot.info.id === "anthropic")).toBe(true)
        yield* Ref.set(failed, false)
        yield* service.refresh(false)
        yield* service.refresh(false)
        expect(published).toEqual([ModelsDev.Event.Refreshed.type, ModelsDev.Event.Refreshed.type])
        const recovered = yield* service.get()
        expect(recovered).toEqual(fixture2Snapshot)
        yield* service.refresh(false)
        expect(yield* service.get()).toBe(recovered)
      }).pipe(
        Effect.provide(
          buildLayer(
            state,
            cache,
            { fetch: false },
            kv,
            makeBus((type) => Effect.sync(() => published.push(type))),
          ),
        ),
        Effect.provide(Logger.layer([cacheLogger(warnings)])),
      )
      expect(warnings).toHaveLength(1)
      expect(writes).toEqual([])
      expect(published).toEqual([ModelsDev.Event.Refreshed.type, ModelsDev.Event.Refreshed.type])
      expect((yield* Ref.get(state)).calls).toEqual([])
      expect(cache.values.get(cacheKey)).toEqual(seeded)
    }),
  )

  it.live("get() fetches when both guarded cache reads fail and the bundled snapshot is disabled", () =>
    Effect.gen(function* () {
      const cache = makeCache()
      const warnings: unknown[] = []
      const state = yield* Ref.make(initialState)
      const result = yield* ModelsDev.Service.use((service) => service.get()).pipe(
        Effect.provide(
          buildLayer(
            state,
            cache,
            { fetch: true, snapshot: false },
            makeMockKV(cache, { get: () => Effect.die(new Error("KV read failed without a snapshot")) }),
          ),
        ),
        Effect.provide(Logger.layer([cacheLogger(warnings)])),
      )
      expect(result).toEqual(fixtureSnapshot)
      expect(warnings).toHaveLength(2)
      expect((yield* Ref.get(state)).calls).toHaveLength(1)
      expect(cache.values.get(cacheKey)).toMatchObject({ body: JSON.stringify(fixture) })
    }),
  )

  for (const scenario of [
    { name: "pure KV-read interruption", cleanup: false, mixed: false },
    { name: "mixed KV-read interruption and defect", cleanup: false, mixed: true },
    { name: "mixed KV-cleanup interruption and defect", cleanup: true, mixed: true },
  ]) {
    it.live(`get() preserves ${scenario.name}`, () =>
      Effect.gen(function* () {
        const cache = makeCache()
        if (scenario.cleanup) cache.values.set(cacheKey, "invalid")
        const warnings: unknown[] = []
        const state = yield* Ref.make(initialState)
        const cause = scenario.mixed
          ? Cause.combine(Cause.interrupt(), Cause.die(new Error("KV mixed defect")))
          : Cause.interrupt()
        const failure = () => Effect.failCause(cause)
        const exit = yield* ModelsDev.Service.use((service) => service.get()).pipe(
          Effect.provide(
            buildLayer(
              state,
              cache,
              { fetch: false },
              makeMockKV(cache, scenario.cleanup ? { remove: failure } : { get: failure }),
            ),
          ),
          Effect.provide(Logger.layer([cacheLogger(warnings)])),
          Effect.exit,
        )
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isSuccess(exit)) return
        expect(Cause.hasInterrupts(exit.cause)).toBe(true)
        expect(Cause.hasDies(exit.cause)).toBe(scenario.mixed)
        expect(warnings).toHaveLength(0)
        expect((yield* Ref.get(state)).calls).toEqual([])
      }),
    )
  }

  test("get() keeps corrupt bundled snapshot bytes fatal even after a KV-read defect", async () => {
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        "--no-env-file",
        "test",
        path.join(import.meta.dir, "fixture", "models-dev-corrupt-snapshot.case.ts"),
      ],
      cwd: path.join(import.meta.dir, ".."),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(exit, `${stdout}\n${stderr}`).toBe(0)
    expect(`${stdout}\n${stderr}`).toContain("2 pass")
  })

  it.live("get() recovers from a corrupted KV entry by fetching a fresh catalog", () =>
    Effect.gen(function* () {
      const cache = makeCache()
      writeCacheText(cache, "{")
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      const context = yield* Layer.build(buildLayer(state, cache, { fetch: true, snapshot: false }))
      const result = yield* ModelsDev.Service.use((s) => s.get()).pipe(Effect.provide(context))
      expect(result).toEqual(fixture2Snapshot)
      expect(cache.values.get(cacheKey)).toMatchObject({
        body: JSON.stringify(fixture2),
        digest: bodyDigest(JSON.stringify(fixture2)),
      })
      const final = yield* Ref.get(state)
      expect(final.calls.length).toBe(1)
    }),
  )

  it.live("get() still populates the catalog when the KV cache write fails", () =>
    Effect.gen(function* () {
      const cache = makeCache()
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      const layer = Layer.fresh(
        AppNodeBuilder.build(ModelsDev.node, [
          ModelsDev.node.replace(ModelsDev.configured({ fetch: true, snapshot: false })),
          LayerNodePlatform.httpClient.replace(Layer.succeed(HttpClient.HttpClient, makeMockClient(state))),
          KV.node.replace(makeFailingWriteKV(cache)),
        ]),
      )
      const result = yield* ModelsDev.Service.use((s) => s.get()).pipe(Effect.provide(layer))
      expect(result).toEqual(fixture2Snapshot)
      expect(cache.values.has(cacheKey)).toBe(false)
      const final = yield* Ref.get(state)
      expect(final.calls.length).toBe(1)
    }),
  )

  it.live("uses the default models URL when the configured URL is empty", () =>
    Effect.gen(function* () {
      const cache = makeCache()
      const state = yield* Ref.make(initialState)
      yield* ModelsDev.Service.use((service) => service.get()).pipe(
        Effect.provide(buildLayer(state, cache, { url: "", fetch: true, snapshot: false })),
      )
      expect((yield* Ref.get(state)).calls[0]?.url).toBe("https://models.opencode.ai/api.json")
    }),
  )

  it.live("get() is single-flight under concurrent calls", () =>
    Effect.gen(function* () {
      const cache = makeCache()
      const state = yield* Ref.make(initialState)
      const results = yield* Effect.gen(function* () {
        const svc = yield* ModelsDev.Service
        return yield* Effect.all([svc.get(), svc.get(), svc.get(), svc.get(), svc.get()], {
          concurrency: "unbounded",
        })
      }).pipe(Effect.provide(buildLayer(state, cache, { fetch: true, snapshot: false })))
      for (const result of results) expect(result).toEqual(fixtureSnapshot)
      expect((yield* Ref.get(state)).calls.length).toBe(1)
    }),
  )

  it.live("get() caches across calls (later KV writes are ignored until invalidate)", () =>
    Effect.gen(function* () {
      const cache = makeCache()
      writeCache(cache, fixture)
      const state = yield* Ref.make(initialState)
      const first = yield* provided(
        state,
        cache,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          const a = yield* svc.get()
          writeCache(cache, fixture2)
          const b = yield* svc.get()
          return { a, b }
        }),
      )
      expect(first.a).toEqual(fixtureSnapshot)
      expect(first.b).toEqual(fixtureSnapshot)
    }),
  )

  it.live("refresh(true) fetches via HttpClient and updates the cache", () =>
    Effect.gen(function* () {
      const cache = makeCache()
      writeCache(cache, fixture)
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      const result = yield* provided(
        state,
        cache,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          const before = yield* svc.get()
          yield* svc.refresh(true)
          const after = yield* svc.get()
          return { before, after }
        }),
      )
      expect(result.before).toEqual(fixtureSnapshot)
      expect(result.after).toEqual(fixture2Snapshot)
      expect(cache.values.get(cacheKey)).toMatchObject({
        body: JSON.stringify(fixture2),
        digest: bodyDigest(JSON.stringify(fixture2)),
      })
      const final = yield* Ref.get(state)
      expect(final.calls.length).toBe(1)
      expect(final.calls[0].url).toContain("/api.json")
      expect(final.calls[0].userAgent).toContain("/opencode")
    }),
  )

  it.live("refresh(false) logs persistent KV-read defects without changing the catalog or publishing", () =>
    Effect.gen(function* () {
      const cache = makeCache()
      writeCache(cache, fixture, Date.now() - 10 * 60 * 1000)
      const seeded = structuredClone(cache.values.get(cacheKey))
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      const failed = yield* Ref.make(false)
      const writes: KV.Value[] = []
      const published: string[] = []
      const errors: unknown[] = []
      const logger = Logger.map(Logger.formatStructured, (entry) => {
        if (
          Array.isArray(entry.message) &&
          entry.message[0] === "Failed to load models.dev catalog cache during refresh"
        )
          errors.push(entry.message[1])
      })
      // Trace the awaited publication boundary; absence needs no subscriber timeout.
      const bus = makeBus((type) => Effect.sync(() => published.push(type)))
      const kv = makeMockKV(cache, {
        get: (key) =>
          Ref.get(failed).pipe(
            Effect.flatMap((value) =>
              value ? Effect.die(new Error("Persistent KV read failure")) : Effect.sync(() => cache.values.get(key)),
            ),
          ),
        set: (key, value) =>
          Effect.sync(() => {
            writes.push(value)
            cache.values.set(key, value)
          }),
      })
      const layer = buildLayer(state, cache, { fetch: false }, kv, bus)
      const result = yield* Effect.gen(function* () {
        const service = yield* ModelsDev.Service
        const before = yield* service.get()
        yield* Ref.set(failed, true)
        const first = yield* service.refresh(false).pipe(Effect.exit)
        const second = yield* service.refresh(false).pipe(Effect.exit)
        const after = yield* service.get()
        return { before, after, first, second }
      }).pipe(Effect.provide(layer), Effect.provide(Logger.layer([logger])))
      expect({
        http: (yield* Ref.get(state)).calls.length,
        writes: writes.length,
        published: published.length,
        logged: errors.length,
      }).toEqual({ http: 0, writes: 0, published: 0, logged: 2 })
      ;[result.first, result.second].forEach((exit) => expect(Exit.isSuccess(exit)).toBe(true))
      expect(result.before).toEqual(fixtureSnapshot)
      expect(result.after).toEqual(result.before)
      expect(cache.values.get(cacheKey)).toEqual(seeded)
    }),
  )

  for (const mixed of [false, true]) {
    it.live(`refresh preserves ${mixed ? "mixed" : "pure"} cache-read interruption`, () =>
      Effect.gen(function* () {
        const cache = makeCache()
        const state = yield* Ref.make(initialState)
        const cause = mixed
          ? Cause.combine(Cause.interrupt(), Cause.die(new Error("Interrupted cache read")))
          : Cause.interrupt()
        const exit = yield* ModelsDev.Service.use((service) => service.refresh(false)).pipe(
          Effect.provide(
            buildLayer(
              state,
              cache,
              { fetch: false },
              makeMockKV(cache, {
                get: () => Effect.failCause(cause),
              }),
            ),
          ),
          Effect.provide(Logger.layer([])),
          Effect.exit,
        )
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isSuccess(exit)) return
        expect(Cause.hasInterrupts(exit.cause)).toBe(true)
        expect(Cause.hasDies(exit.cause)).toBe(mixed)
        expect((yield* Ref.get(state)).calls).toEqual([])
      }),
    )
  }

  it.live("refresh skips an invalid-cache-removal defect without fetch, write or publication", () =>
    Effect.gen(function* () {
      const cache = makeCache()
      cache.values.set(cacheKey, "invalid")
      const state = yield* Ref.make(initialState)
      const writes: KV.Value[] = []
      const published: string[] = []
      const errors: unknown[] = []
      const logger = Logger.map(Logger.formatStructured, (entry) => {
        if (
          Array.isArray(entry.message) &&
          entry.message[0] === "Failed to load models.dev catalog cache during refresh"
        )
          errors.push(entry.message[1])
      })
      const kv = makeMockKV(cache, {
        remove: () => Effect.die(new Error("KV removal failed")),
        set: (key, value) =>
          Effect.sync(() => {
            writes.push(value)
            cache.values.set(key, value)
          }),
      })
      yield* ModelsDev.Service.use((service) => service.refresh(false)).pipe(
        Effect.provide(
          buildLayer(
            state,
            cache,
            { fetch: false },
            kv,
            makeBus((type) => Effect.sync(() => published.push(type))),
          ),
        ),
        Effect.provide(Logger.layer([logger])),
      )
      expect({
        http: (yield* Ref.get(state)).calls.length,
        writes: writes.length,
        published: published.length,
        logged: errors.length,
      }).toEqual({ http: 0, writes: 0, published: 0, logged: 1 })
      expect(cache.values.get(cacheKey)).toBe("invalid")
    }),
  )

  it.effect("scheduled refresh reaches the recovery tick after a KV-read defect", () =>
    Effect.gen(function* () {
      const cache = makeCache()
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      const failed = yield* Ref.make(true)
      const reads = yield* Ref.make(0)
      const first = yield* Deferred.make<void>()
      const complete = yield* Deferred.make<void>()
      const writes: KV.Value[] = []
      const published: string[] = []
      const errors: unknown[] = []
      const logger = Logger.map(Logger.formatStructured, (entry) => {
        if (
          Array.isArray(entry.message) &&
          (entry.message[0] === "Failed to fetch models.dev" ||
            entry.message[0] === "Failed to load models.dev catalog cache during refresh")
        )
          errors.push(entry.message[1])
      })
      const kv = makeMockKV(cache, {
        get: (key) =>
          Effect.gen(function* () {
            yield* Ref.update(reads, (value) => value + 1)
            if (yield* Ref.get(failed)) {
              yield* Deferred.succeed(first, undefined)
              return yield* Effect.die(new Error("First refresh KV read failed"))
            }
            return cache.values.get(key)
          }),
        set: (key, value) =>
          Effect.sync(() => {
            writes.push(value)
            cache.values.set(key, value)
          }),
      })
      const bus = makeBus((type) =>
        Effect.gen(function* () {
          published.push(type)
          if (type === ModelsDev.Event.Refreshed.type) yield* Deferred.succeed(complete, undefined)
        }),
      )
      yield* Effect.gen(function* () {
        const service = yield* ModelsDev.Service
        yield* Deferred.await(first)
        yield* Effect.yieldNow
        expect({
          reads: yield* Ref.get(reads),
          http: (yield* Ref.get(state)).calls.length,
          writes: writes.length,
          published: published.length,
          logged: errors.length,
        }).toEqual({ reads: 1, http: 0, writes: 0, published: 0, logged: 1 })
        yield* Ref.set(failed, false)
        yield* TestClock.adjust("5 minutes")
        yield* Effect.yieldNow
        // A dead polling fiber fails here instead of hanging on the publication latch.
        expect(yield* Ref.get(reads)).toBe(2)
        yield* Deferred.await(complete)
        expect((yield* Ref.get(state)).calls.length).toBe(1)
        expect(writes).toHaveLength(1)
        expect(published).toEqual([ModelsDev.Event.Refreshed.type])
        expect(errors).toHaveLength(1)
        expect(yield* service.get()).toEqual(fixture2Snapshot)
        expect(cache.values.get(cacheKey)).toMatchObject({ body: JSON.stringify(fixture2) })
      }).pipe(
        Effect.provide(buildLayer(state, cache, { fetch: true }, kv, bus)),
        Effect.provide(Logger.layer([logger])),
      )
    }),
  )

  it.live("refresh(false) skips fetch when the KV entry is fresh", () =>
    Effect.gen(function* () {
      const cache = makeCache()
      writeCache(cache, fixture, Date.now() - 1000)
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      yield* provided(
        state,
        cache,
        ModelsDev.Service.use((s) => s.refresh(false)),
      )
      const final = yield* Ref.get(state)
      expect(final.calls).toEqual([])
    }),
  )

  it.live("refresh(false) fetches when the KV entry is stale", () =>
    Effect.gen(function* () {
      const cache = makeCache()
      writeCache(cache, fixture, Date.now() - 10 * 60 * 1000)
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      const after = yield* provided(
        state,
        cache,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          const bus = yield* Bus.Service
          const refreshed = yield* bus.subscribe(ModelsDev.Event.Refreshed).pipe(
            Stream.take(1),
            Stream.runCollect,
            Effect.forkScoped,
            Effect.flatMap((fiber) =>
              Effect.gen(function* () {
                yield* Effect.yieldNow
                yield* svc.refresh(false)
                return yield* Fiber.join(fiber)
              }),
            ),
          )
          expect(refreshed.length).toBe(1)
          return yield* svc.get()
        }),
      )
      const final = yield* Ref.get(state)
      expect(final.calls.length).toBe(1)
      expect(after).toEqual(fixture2Snapshot)
      expect(cache.values.get(cacheKey)).toMatchObject({
        body: JSON.stringify(fixture2),
        digest: bodyDigest(JSON.stringify(fixture2)),
      })
    }),
  )

  it.live("refresh publishes Refreshed globally across locations", () =>
    Effect.gen(function* () {
      const cache = makeCache()
      writeCache(cache, fixture, Date.now() - 10 * 60 * 1000)
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      yield* provided(
        state,
        cache,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          const bus = yield* Bus.Service
          const refreshed = yield* bus
            .subscribe(ModelsDev.Event.Refreshed)
            .pipe(
              Stream.take(1),
              Stream.runCollect,
              Effect.provideService(
                Location.Service,
                Location.Service.of(location({ directory: AbsolutePath.make("/other-location") })),
              ),
              Effect.forkScoped,
            )
            .pipe(
              Effect.flatMap((fiber) =>
                Effect.gen(function* () {
                  yield* Effect.yieldNow
                  yield* svc.refresh(true).pipe(
                    Effect.provideService(
                      Location.Service,
                      Location.Service.of(location({ directory: AbsolutePath.make("/initial-location") })),
                    ),
                  )
                  return yield* Fiber.join(fiber)
                }),
              ),
            )
          expect(refreshed.length).toBe(1)
          expect(refreshed[0]?.location).toBeUndefined()
        }),
      )
    }),
  )

  // BOOT-02's recovery publish is a second Refreshed site; like the fetch path it must reach every location.
  it.live("refresh publishes a recovered fallback's Refreshed globally across locations", () =>
    Effect.gen(function* () {
      const cache = makeCache()
      writeCache(cache, fixture2)
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      const failed = yield* Ref.make(true)
      const kv = makeMockKV(cache, {
        get: (key) =>
          Ref.get(failed).pipe(
            Effect.flatMap((value) =>
              value ? Effect.die(new Error("Startup KV read failed")) : Effect.sync(() => cache.values.get(key)),
            ),
          ),
      })
      yield* Effect.gen(function* () {
        const service = yield* ModelsDev.Service
        const bus = yield* Bus.Service
        yield* service.get()
        yield* Ref.set(failed, false)
        const fiber = yield* bus.subscribe(ModelsDev.Event.Refreshed).pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.provideService(
            Location.Service,
            Location.Service.of(location({ directory: AbsolutePath.make("/other-location") })),
          ),
          Effect.forkScoped,
        )
        yield* Effect.yieldNow
        yield* service.refresh(false).pipe(
          Effect.provideService(
            Location.Service,
            Location.Service.of(location({ directory: AbsolutePath.make("/initial-location") })),
          ),
        )
        const refreshed = yield* Fiber.join(fiber)
        expect(refreshed.length).toBe(1)
        expect(refreshed[0]?.location).toBeUndefined()
      }).pipe(
        Effect.provide(buildLayer(state, cache, { fetch: false }, kv)),
        Effect.provide(Logger.layer([cacheLogger([])])),
      )
      // A fresh cache recovers without fetching, so the recovery branch is the only publisher here.
      expect((yield* Ref.get(state)).calls).toEqual([])
    }),
  )

  it.live("refresh(false) stays quiet when the fetched body matches the cached digest", () =>
    Effect.gen(function* () {
      const cache = makeCache()
      writeCache(cache, fixture, Date.now() - 10 * 60 * 1000)
      const seeded = structuredClone(cache.values.get(cacheKey))
      // The server serves a byte-identical body, so the refresh still hits
      // the network but must not rewrite the cache or publish Refreshed.
      const state = yield* Ref.make(initialState)
      yield* provided(
        state,
        cache,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          const bus = yield* Bus.Service
          const event = yield* bus.subscribe(ModelsDev.Event.Refreshed).pipe(
            Stream.take(1),
            Stream.runCollect,
            Effect.forkScoped,
            Effect.flatMap((fiber) =>
              Effect.gen(function* () {
                yield* Effect.yieldNow
                yield* svc.refresh(false)
                return yield* Fiber.join(fiber).pipe(Effect.timeoutOption("50 millis"))
              }),
            ),
          )
          expect(event._tag).toBe("None")
        }),
      )
      const final = yield* Ref.get(state)
      expect(final.calls.length).toBe(1)
      expect(cache.values.get(cacheKey)).toEqual(seeded)
    }),
  )

  it.live("refresh(false) republishes once for legacy cache entries without a digest", () =>
    Effect.gen(function* () {
      const cache = makeCache()
      cache.values.set(cacheKey, { updatedAt: Date.now() - 10 * 60 * 1000, body: JSON.stringify(fixture) })
      const state = yield* Ref.make(initialState)
      yield* provided(
        state,
        cache,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          const bus = yield* Bus.Service
          const refreshed = yield* bus.subscribe(ModelsDev.Event.Refreshed).pipe(
            Stream.take(1),
            Stream.runCollect,
            Effect.forkScoped,
            Effect.flatMap((fiber) =>
              Effect.gen(function* () {
                yield* Effect.yieldNow
                yield* svc.refresh(false)
                return yield* Fiber.join(fiber)
              }),
            ),
          )
          expect(refreshed.length).toBe(1)
        }),
      )
      // The rewritten entry now carries a digest, so later identical bodies stay quiet.
      expect(cache.values.get(cacheKey)).toMatchObject({ digest: bodyDigest(JSON.stringify(fixture)) })
    }),
  )

  it.live("refresh swallows HTTP errors and leaves cache intact", () =>
    Effect.gen(function* () {
      const cache = makeCache()
      writeCache(cache, fixture)
      const state = yield* Ref.make({ ...initialState, status: 500, body: "boom" })
      const result = yield* provided(
        state,
        cache,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          yield* svc.refresh(true)
          return yield* svc.get()
        }),
      )
      expect(result).toEqual(fixtureSnapshot)
      // retryTransient retries 5xx, so calls may be > 1.
      const final = yield* Ref.get(state)
      expect(final.calls.length).toBeGreaterThanOrEqual(1)
    }),
  )
})
