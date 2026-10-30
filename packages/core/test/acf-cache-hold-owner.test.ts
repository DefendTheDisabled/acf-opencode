import { describe, expect } from "bun:test"
import { Usage } from "@opencode/ai"
import type { HttpMiddleware } from "@opencode/ai/route"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { CacheHoldPool } from "@opencode/core/acf/cache-hold/pool"
import { Bus } from "@opencode/core/bus"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { Session } from "@opencode/core/session"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionUsage } from "@opencode/core/session/usage"
import { Agent } from "@opencode/schema/agent"
import { Money } from "@opencode/schema/money"
import { SessionEvent } from "@opencode/schema/session-event"
import { Effect, Exit, Layer, Schema, Scope } from "effect"
import { HttpClientRequest } from "effect/http"
import { TestClock, TestConsole } from "effect/testing"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"
import { model, setup } from "./fixture/cache-hold"

const it = testEffect(Layer.effect(Job.Service, Job.make).pipe(Layer.provideMerge(PluginTestLayer)))
const policy = { ...CacheHold.defaults, enabled: true }
const session = SessionSchema.ID.make("ses_hold_owner")
const body = new TextEncoder().encode(
  JSON.stringify({
    system: [{ type: "text", text: "prefix", cache_control: { type: "ephemeral", ttl: "1h" } }],
    messages: [],
  }),
)
const request = HttpClientRequest.post("https://anthropic.test/messages").pipe(
  HttpClientRequest.setHeader("x-api-key", "placeholder"),
  HttpClientRequest.bodyUint8Array(body, "application/json"),
)
const authenticated = new Headers({ authorization: "Bearer invented-token" })
const middleware: HttpMiddleware = (input, handler) => handler(input)
const usage = new Usage({ cacheReadInputTokens: 100, cacheWriteInputTokens: 20 })
const install = (holds: CacheHold.Interface, id = session) =>
  Effect.gen(function* () {
    const attempt = yield* holds.acquire(id)
    if (!attempt) return yield* Effect.die("enabled capture must return a token")
    yield* attempt.capture(request, authenticated, middleware, 0)
    return yield* attempt.accept(true, usage)
  })
const child = (id: string) => ({
  id,
  type: "subagent",
  run: Effect.never,
  recovery: {
    kind: "subagent" as const,
    parentSessionID: session,
    childSessionID: SessionSchema.ID.make(`ses_${id}`),
    agent: "partner",
    description: id,
  },
})

describe("cache-hold ownership and independent lifetimes", () => {
  for (const fixture of [
    { name: "initial baseline", initial: true, text: undefined, accepted: true },
    // CP-ocp-094 D10: the initial batch's own date line belongs to the same admission.
    { name: "initial date line", initial: true, text: "Date is now: Thu Oct 29 2026", accepted: true },
    { name: "textless ordinary update", initial: undefined, text: undefined, accepted: false },
    { name: "false initial", initial: false, text: undefined, accepted: false },
    { name: "string initial", initial: "true", text: undefined, accepted: false },
    { name: "numeric initial", initial: 1, text: undefined, accepted: false },
    { name: "ordinary update", initial: undefined, text: "Chronological instruction update", accepted: false },
  ])
    it.effect(`only strict initial instruction admission preserves an attempt: ${fixture.name}`, () =>
      Effect.gen(function* () {
        const current = yield* setup
        const holds = current.holds
        const bus = yield* Bus.Service
        const attempt = yield* holds.acquire(current.root.id)
        if (!attempt) return yield* Effect.die("missing attempt")
        yield* attempt.capture(request, authenticated, middleware, 0)
        expect(holds.stats().pending).toBe(1)
        yield* bus.publish(
          SessionEvent.InstructionsUpdated,
          { sessionID: current.root.id, delta: {}, ...(fixture.text === undefined ? {} : { text: fixture.text }) },
          fixture.initial === undefined ? undefined : { metadata: { instructions: { initial: fixture.initial } } },
        )
        yield* TestClock.adjust(0)
        expect(yield* attempt.accept(true, usage)).toBe(fixture.accepted)
        expect(holds.get(current.root.id) !== undefined).toBe(fixture.accepted)
        expect(holds.status().circuit).toBe(false)
      }),
    )

  it.effect("every native prefix invalidation releases, but a title event does not", () =>
    Effect.gen(function* () {
      const current = yield* setup
      const session = current.root.id
      const holds = yield* CacheHold.make(policy)
      const bus = yield* Bus.Service
      const sessions = yield* Session.Service
      const location = yield* Location.Service
      const ref = model().ref
      const cases = [
        [SessionEvent.Compaction.Started, { sessionID: session, reason: "manual" }],
        [
          SessionEvent.Compaction.Ended,
          {
            sessionID: session,
            reason: "manual",
            model: ref,
            native: {},
            text: "",
            cost: Money.USD.zero,
            tokens: SessionUsage.tokens(undefined),
          },
        ],
        [SessionEvent.RevertEvent.Staged, { sessionID: session, revert: { messageID: "msg_fixture" } }],
        [SessionEvent.RevertEvent.Committed, { sessionID: session, to: "msg_fixture" }],
        [SessionEvent.RevertEvent.Cleared, { sessionID: session }],
        [SessionEvent.InstructionsUpdated, { sessionID: session, delta: {} }],
        [SessionEvent.InstructionsRebaselined, { sessionID: session }],
        [SessionEvent.InstructionsRefreshed, { sessionID: session }],
        [SessionEvent.AgentSelected, { sessionID: session, agent: Agent.ID.make("build") }],
        [SessionEvent.ModelSelected, { sessionID: session, model: ref }],
        [
          SessionEvent.Moved,
          {
            sessionID: session,
            location: Location.Ref.make({ directory: location.directory }),
            projectID: current.root.projectID,
          },
        ],
        [SessionEvent.Deleted, { sessionID: session }],
      ] as const
      yield* TestClock.adjust(0)
      expect(yield* install(holds, session)).toBe(true)
      const original = holds.get(session)
      yield* bus.publish(SessionEvent.Renamed, { sessionID: session, title: "title only" })
      yield* TestClock.adjust(0)
      expect(holds.get(session)).toBe(original)
      for (const [event, data] of cases) {
        expect(yield* install(holds, session)).toBe(true)
        const boundary = (yield* sessions.messages({ sessionID: session }))[0]?.id
        const input =
          event.type === "session.revert.staged"
            ? { sessionID: session, revert: { messageID: boundary } }
            : event.type === "session.revert.committed"
              ? { sessionID: session, to: boundary }
              : data
        yield* bus.publish(event, Schema.decodeUnknownSync(event.data)(input))
        yield* TestClock.adjust(0)
        expect(holds.get(session)).toBeUndefined()
        expect(holds.status().circuit).toBe(false)
      }
    }),
  )

  it.effect("registration begins a wait; only the last terminal transition ends it", () =>
    Effect.gen(function* () {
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
    }),
  )

  it.effect("no-delegation turn completion and live prefix events release without opening the circuit", () =>
    Effect.gen(function* () {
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
    }),
  )

  it.effect("the byte ceiling is shared; settings revoke only their Location and fence pending tokens", () =>
    Effect.gen(function* () {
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
        yield* token.capture(request, authenticated, middleware, 0)
        expect(b.stats().pending).toBe(0)
        expect(yield* token.accept(true, usage)).toBe(false)
        expect(b.get(session)).toBeUndefined()
      }).pipe(Effect.scoped)
      expect(pool.used()).toBe(0)
    }),
  )

  it.effect("Location disposal releases bytes and prevents a late token from reinstalling", () =>
    Effect.gen(function* () {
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
      expect(yield* holds.acquire(session)).toBeUndefined()
    }),
  )
})
