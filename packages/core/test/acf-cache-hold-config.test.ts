import { describe, expect } from "bun:test"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { CacheHoldSettings } from "@opencode/core/acf/cache-hold/settings"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { ConfigNormalize } from "@opencode/core/config/normalize"
import { Job } from "@opencode/core/job"
import { PluginHost } from "@opencode/core/plugin/host"
import { Document, Event, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { Effect, Layer, Schema } from "effect"
import { TestClock, TestConsole } from "effect/testing"
import { authenticated, measured, middleware, raw, setup } from "./fixture/cache-hold"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(Layer.effect(Job.Service, Job.make).pipe(Layer.provideMerge(PluginTestLayer)))
const document = (value: unknown, warming = false) =>
  new Document({
    type: "document",
    info: new Info({
      experimental: Schema.decodeUnknownSync(ConfigExperimental.Info)({ cache_hold: value }),
      warming,
    }),
  })

describe("cache-hold config and optional plugin call", () => {
  for (const fixture of [
    { value: {}, enabled: false },
    { value: { enabled: true }, enabled: true },
    { value: { enabled: true, max_holds: 1, interval_seconds: 1 }, enabled: true },
    { value: { enabled: true, max_holds: 8, interval_seconds: 21_600 }, enabled: true },
    ...[
      null,
      true,
      [],
      { enabled: "yes" },
      { enabled: true, max_holds: 0 },
      { enabled: true, max_holds: 9 },
      { enabled: true, max_holds: 2.5 },
      { enabled: true, interval_seconds: 0 },
      { enabled: true, interval_seconds: 21_601 },
    ].map((value) => ({ value, enabled: false })),
  ])
    it.effect(`lenient native config admission: ${JSON.stringify(fixture.value)}`, () =>
      Effect.sync(() => {
        const normalized = ConfigNormalize.normalize({ experimental: { cache_hold: fixture.value, fast_models: [] } })
        expect(normalized.type).not.toBe("rejected")
        if (normalized.type === "rejected") return
        const info = Schema.decodeUnknownSync(Info)(normalized.encoded)
        expect<unknown>(info.experimental?.cache_hold).toEqual(fixture.value)
        const resolved = CacheHoldSettings.resolve([new Document({ type: "document", info })])
        expect(resolved.policy.enabled).toBe(fixture.enabled)
      }),
    )

  it.effect("child-key precedence preserves older cache_hold settings and resolves exact defaults", () =>
    Effect.sync(() => {
      const resolved = CacheHoldSettings.resolve([
        document({ enabled: true }),
        new Document({
          type: "document",
          info: new Info({ experimental: new ConfigExperimental.Info({ fast_models: [] }) }),
        }),
      ])
      expect(resolved.policy).toEqual({ enabled: true, interval: 3_000_000, maxHolds: 3, source: "virtual-config" })
      expect(CacheHoldSettings.resolve([]).policy).toEqual(CacheHold.defaults)
    }),
  )

  it.effect(
    "native reload revokes captures, logs resolved settings/conflict, and the awaited plugin call changes the epoch",
    () =>
      Effect.gen(function* () {
        const current = yield* setup
        const config = yield* Config.Test
        const bus = yield* Bus.Service
        const holds = yield* CacheHold.Service
        yield* TestClock.adjust(0)
        yield* config.setEntries([document({ enabled: true }, true)])
        yield* config.emitChange({ type: "update", path: "cache-hold-test.json" })
        yield* bus.publish(Event.Updated, {})
        yield* TestClock.adjust(0)
        const host = yield* PluginHost.make({ list: () => Effect.succeed([]) })
        const first = yield* holds.acquire(current.root.id)
        if (!first) return yield* Effect.die("config did not enable")
        yield* first.capture(raw, authenticated, middleware, 0)
        expect(yield* first.accept(true, measured)).toBe(true)
        const stale = yield* holds.acquire(current.root.id)
        if (!stale || !host.session.invalidateCachePrefix) return yield* Effect.die("missing native capability")
        yield* host.session.invalidateCachePrefix({ sessionID: current.root.id, reason: "context rewrite" })
        yield* stale.capture(raw, authenticated, middleware, 0)
        expect(yield* stale.accept(true, measured)).toBe(false)
        const next = yield* holds.acquire(current.root.id)
        if (!next) return yield* Effect.die("missing next token")
        yield* next.capture(raw, authenticated, middleware, 0)
        expect(yield* next.accept(true, measured)).toBe(true)
        const capture = holds.get(current.root.id)
        yield* config.emitChange({ type: "update", path: "not-a-semantic-config-change" })
        yield* TestClock.adjust(0)
        expect(holds.get(current.root.id)).toBe(capture)
        yield* config.emitChange({ type: "update", path: "other-model-settings.json" })
        yield* TestClock.adjust("100 millis")
        expect(holds.get(current.root.id)).toBe(capture)
        yield* config.setEntries([
          new Document({
            type: "document",
            info: new Info({
              warming: true,
              experimental: new ConfigExperimental.Info({ cache_hold: { enabled: true }, fast_models: [] }),
            }),
          }),
        ])
        yield* bus.publish(Event.Updated, {})
        yield* TestClock.adjust(0)
        expect(holds.get(current.root.id)).toBeUndefined()
        expect(holds.status().circuit).toBe(false)
        yield* config.emitChange({ type: "update", path: "cache-hold-test.json" })
        yield* TestClock.adjust("100 millis")
        yield* config.setEntries([document({ enabled: false })])
        yield* bus.publish(Event.Updated, {})
        yield* TestClock.adjust(0)
        expect(holds.get(current.root.id)).toBeUndefined()
        expect(yield* holds.acquire(current.root.id)).toBeUndefined()
        const logs = JSON.stringify(yield* TestConsole.logLines)
        for (const text of ["activation", "3000", "maxHolds", "virtual-config", "warming-conflict"])
          expect(logs).toContain(text)
      }),
  )
})
