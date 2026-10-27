import { describe, expect } from "bun:test"
import { Usage } from "@opencode/ai"
import type { HttpMiddleware } from "@opencode/ai/route"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { CacheHoldPool } from "@opencode/core/acf/cache-hold/pool"
import { Bus } from "@opencode/core/bus"
import { Job } from "@opencode/core/job"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionEvent } from "@opencode/schema/session-event"
import { Effect, Exit, Layer, Scope } from "effect"
import { HttpClientRequest } from "effect/http"
import { TestClock, TestConsole } from "effect/testing"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(Layer.effect(Job.Service, Job.make).pipe(Layer.provideMerge(PluginTestLayer)))
const policy = { ...CacheHold.defaults, enabled: true }
const session = SessionSchema.ID.make("ses_hold_owner")
const body = new TextEncoder().encode(JSON.stringify({ cache_control: { type: "ephemeral", ttl: "1h" }, messages: [] }))
const request = HttpClientRequest.post("https://anthropic.test/messages").pipe(
  HttpClientRequest.setHeader("x-api-key", "placeholder"),
  HttpClientRequest.bodyUint8Array(body, "application/json"),
)
const authenticated = new Headers({ authorization: "Bearer invented-token" })
const middleware: HttpMiddleware = (input, handler) => handler(input)
const usage = new Usage({ cacheReadInputTokens: 100, cacheWriteInputTokens: 20 })
const install = (holds: CacheHold.Interface, id = session) => Effect.gen(function* () {
  const attempt = yield* holds.acquire(id)
  if (!attempt) return yield* Effect.die("enabled capture must return a token")
  yield* attempt.capture(request, authenticated, middleware, 0)
  return yield* attempt.accept(true, usage)
})
const child = (id: string) => ({
  id, type: "subagent", run: Effect.never,
  recovery: { kind: "subagent" as const, parentSessionID: session, childSessionID: SessionSchema.ID.make(`ses_${id}`), agent: "partner", description: id },
})

describe("cache-hold ownership and independent lifetimes", () => {
  it.effect("registration begins a wait; only the last terminal transition ends it", () => Effect.gen(function* () {
    const holds = yield* CacheHold.make(policy)
    const jobs = yield* Job.Service
    expect(yield* install(holds)).toBe(true)
    expect(holds.wait(session)).toBeUndefined()
    yield* jobs.start(child("first"))
    yield* TestClock.adjust(0)
    const wait = holds.wait(session)
    expect(wait).toMatchObject({ holds: 0, stopped: false })
    yield* jobs.start({ ...child("second"), background: true })
    yield* holds.endTurn(session)
    expect(holds.get(session)).toBeDefined()
    yield* jobs.cancel("first")
    yield* TestClock.adjust(0)
    expect(holds.wait(session)?.id).toBe(wait?.id)
    expect(yield* install(holds)).toBe(true)
    expect(holds.wait(session)?.id).toBe(wait?.id)
    yield* jobs.cancel("second")
    yield* TestClock.adjust(0)
    expect(holds.wait(session)).toBeUndefined()
    expect(holds.get(session)).toBeUndefined()
    expect(holds.status().circuit).toBe(false)
  }))

  it.effect("no-delegation turn completion and live prefix events release without opening the circuit", () => Effect.gen(function* () {
    const holds = yield* CacheHold.make(policy)
    const bus = yield* Bus.Service
    expect(yield* install(holds)).toBe(true)
    yield* holds.endTurn(session)
    expect(holds.get(session)).toBeUndefined()
    expect(yield* install(holds)).toBe(true)
    yield* TestClock.adjust(0)
    yield* bus.publish(SessionEvent.RevertEvent.Cleared, { sessionID: session })
    yield* TestClock.adjust(0)
    expect(holds.get(session)).toBeUndefined()
    expect(holds.status().circuit).toBe(false)
  }))

  it.effect("the byte ceiling is shared; settings revoke only their Location and fence pending tokens", () => Effect.gen(function* () {
    const pool = CacheHoldPool.make(body.byteLength * 2)
    yield* Effect.gen(function* () {
      const a = yield* CacheHold.make(policy, pool)
      const b = yield* CacheHold.make(policy, pool)
      const c = yield* CacheHold.make(policy, pool)
      expect(yield* install(a)).toBe(true)
      expect(yield* install(b)).toBe(true)
      expect(yield* install(c)).toBe(false)
      expect(pool.used()).toBe(body.byteLength * 2)
      expect(JSON.stringify(yield* TestConsole.logLines)).toContain("memory-ceiling")
      yield* a.configure(CacheHold.defaults)
      expect(a.get(session)).toBeUndefined()
      expect(b.get(session)).toBeDefined()
      expect(pool.used()).toBe(body.byteLength)
      expect(yield* install(c)).toBe(true)
      const token = yield* b.acquire(session)
      if (!token) return yield* Effect.die("missing token")
      yield* token.capture(request, authenticated, middleware, 0)
      yield* b.configure({ ...policy, interval: 1_000 })
      expect(yield* token.accept(true, usage)).toBe(false)
      expect(b.get(session)).toBeUndefined()
    }).pipe(Effect.scoped)
    expect(pool.used()).toBe(0)
  }))

  it.effect("Location disposal releases bytes and prevents a late token from reinstalling", () => Effect.gen(function* () {
    const pool = CacheHoldPool.make()
    const scope = yield* Scope.make()
    const holds = yield* CacheHold.make(policy, pool).pipe(Effect.provideService(Scope.Scope, scope))
    const token = yield* holds.acquire(session)
    if (!token) return yield* Effect.die("missing token")
    yield* token.capture(request, authenticated, middleware, 0)
    expect(pool.used()).toBe(body.byteLength)
    yield* Scope.close(scope, Exit.void)
    yield* token.capture(request, authenticated, middleware, 0)
    expect(yield* token.accept(true, usage)).toBe(false)
    expect(holds.status().closed).toBe(true)
    expect(pool.used()).toBe(0)
  }))
})
