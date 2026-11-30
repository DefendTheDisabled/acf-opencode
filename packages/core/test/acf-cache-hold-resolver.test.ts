// ACF: CP-ocp-116. Holds resolved through Core's real model catalog and ModelResolver: a configured provider in the
// production shape stamps and re-resolves the same native package, and hold resolution never installs a package.
import { describe, expect } from "bun:test"
import { LLMClient } from "@opencode/ai/route"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { Config } from "@opencode/core/config"
import { ConfigProviderPlugin } from "@opencode/core/config/plugin/provider"
import { Job } from "@opencode/core/job"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { Document, Info } from "@opencode/schema/config"
import { Npm } from "@opencode/util/npm"
import { Effect, Layer, Schema } from "effect"
import { TestClock, TestConsole } from "effect/testing"
import { setup } from "./fixture/cache-hold"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(Layer.effect(Job.Service, Job.make).pipe(Layer.provideMerge(PluginTestLayer)))
const NATIVE = "@opencode/ai/providers/anthropic"
const model = {
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  limit: { context: 500_000, output: 10_000 },
}
const install = Effect.fn(function* (providers: Record<string, unknown>) {
  const host = yield* PluginHost.make(yield* Plugin.Service, "test")
  yield* ConfigProviderPlugin.Plugin.effect(host).pipe(
    Effect.provide(
      Config.testLayer([new Document({ type: "document", info: Schema.decodeUnknownSync(Info)({ providers }) })]),
    ),
  )
})
/** A resolver whose package manager records every call. */
const resolver = Effect.gen(function* () {
  const calls: string[] = []
  const npm = Npm.Service.of({
    add: (name) => Effect.sync(() => void calls.push(`add:${name}`)).pipe(Effect.as({ directory: "", name })),
    resolve: (name) => Effect.sync(() => void calls.push(`resolve:${name}`)).pipe(Effect.as({ directory: "", name })),
    check: () => Effect.succeed(false),
    update: (name) => Effect.sync(() => void calls.push(`update:${name}`)).pipe(Effect.as({ directory: "", name })),
    follows: () => Effect.succeed(false),
    reject: () => Effect.succeed(false),
    which: () => Effect.undefined,
  })
  // Fresh: the shared memo map would otherwise hand back the harness's resolver, built with its own npm.
  const service = yield* ModelResolver.Service.pipe(
    Effect.provide(Layer.fresh(ModelResolver.layer)),
    Effect.provideService(Npm.Service, npm),
  )
  return { service, calls }
})
const get = (provider: string, id: string) =>
  Model.Service.use((models) => models.get(Provider.ID.make(provider), Model.ID.make(id))).pipe(
    Effect.flatMap((info) => (info ? Effect.succeed(info) : Effect.die(`missing ${provider}/${id}`))),
  )
const until = (predicate: Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    for (const _ of Array.from({ length: 100 })) {
      if (yield* predicate) return true
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)))
      yield* TestClock.adjust(0)
    }
    return false
  })

describe("holds through the real catalog and resolver", () => {
  it.effect("the production-shaped provider stamps and re-resolves the same native package; holds read in full", () =>
    Effect.gen(function* () {
      const current = yield* setup
      yield* install({
        anthropic: {
          package: "aisdk:@ai-sdk/anthropic",
          settings: { apiKey: "invented-api-key", baseURL: "https://anthropic.test/v1/" },
          models: { "claude-opus-5-5": model },
        },
      })
      const real = yield* resolver
      const info = yield* get("anthropic", "claude-opus-5-5")
      // The aisdk: specifier is rewritten to the native package, so nothing goes through the AI SDK bridge.
      expect(info.package).toBe(NATIVE)
      const served = yield* real.service.resolveModel(info)
      expect(served.package).toBe(NATIVE)
      const fresh = yield* real.service.resolveModel(info, undefined, { noInstall: true })
      expect(fresh.package).toBe(served.package)
      expect(fresh.model.route.id).toBe(served.model.route.id)
      expect(fresh.model.route.protocol).toBe("anthropic-messages")
      expect(fresh.model.route.transport.id).toBe("http-json")
      expect(fresh.model.route.endpoint.baseURL).toBe(served.model.route.endpoint.baseURL)

      const remote = current.response("end_turn", {
        cache_read_input_tokens: 120,
        cache_creation_input_tokens: 0,
        output_tokens: 0,
      })
      const holds = yield* CacheHold.make({ ...CacheHold.defaults, enabled: true }).pipe(
        Effect.provideService(ModelResolver.Service, real.service),
        Effect.provide(remote),
      )
      const attempt = yield* holds.acquire(current.root.id)
      if (!attempt) return yield* Effect.die("missing attempt")
      const prepared = yield* current.prepare(attempt, served)
      const result = yield* LLMClient.generate(prepared.request, prepared.options).pipe(Effect.provide(remote))
      expect(yield* attempt.accept(true, result.usage)).toBe(true)
      expect(holds.get(current.root.id)?.stamp.package).toBe(NATIVE)
      const jobs = yield* Job.Service
      yield* jobs.start({
        id: "resolver-wait",
        type: "subagent",
        run: Effect.never,
        recovery: {
          kind: "subagent",
          parentSessionID: current.root.id,
          childSessionID: Session.ID.make("ses_resolver_wait"),
          agent: "partner",
          description: "resolver wait",
        },
      })
      const before = real.calls.length
      yield* TestClock.adjust("50 minutes")
      expect(
        yield* until(
          TestConsole.logLines.pipe(Effect.map((lines) => JSON.stringify(lines).includes('"event":"read"'))),
        ),
      ).toBe(true)
      // The hold went out with the route's own authentication, applied when it was sent.
      expect(current.sent).toHaveLength(2)
      expect(current.received[1]?.["x-api-key"]).toBe("invented-api-key")
      // Hold resolution installed nothing.
      expect(real.calls.slice(before).filter((call) => !call.startsWith("resolve:"))).toEqual([])
      yield* jobs.cancel("resolver-wait")
    }),
  )

  it.effect(
    "no-install resolution of a package that is not loadable fails without installing (control: it would)",
    () =>
      Effect.gen(function* () {
        yield* install({
          external: {
            package: "@example/not-installed-provider",
            settings: { apiKey: "invented", baseURL: "https://external.test/v1/" },
            models: { m: model },
          },
        })
        const real = yield* resolver
        const info = yield* get("external", "m")
        const held = yield* real.service.resolveModel(info, undefined, { noInstall: true }).pipe(Effect.flip)
        expect(held).toBeDefined()
        // It may look the package up where it would be installed; it never installs or updates it.
        expect(real.calls).toEqual(["resolve:@example/not-installed-provider"])
        // Ordinary resolution of the same model does call the installer, so the recorder sees such calls.
        yield* real.service.resolveModel(info).pipe(Effect.ignore)
        expect(real.calls.some((call) => call.startsWith("add:") || call.startsWith("update:"))).toBe(true)
      }),
  )
})
