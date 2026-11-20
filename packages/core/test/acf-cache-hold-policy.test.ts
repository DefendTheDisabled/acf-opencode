import { describe, expect } from "bun:test"
import { LLMClient } from "@opencode/ai/route"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { Job } from "@opencode/core/job"
import { Session } from "@opencode/core/session"
import { Clock, Deferred, Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { sseEvents } from "../../ai/test/lib/sse"
import { setup } from "./fixture/cache-hold"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(Layer.effect(Job.Service, Job.make).pipe(Layer.provideMerge(PluginTestLayer)))
const policy = { ...CacheHold.defaults, enabled: true }
const full = { cache_read_input_tokens: 120, cache_creation_input_tokens: 0, output_tokens: 0 }
// A cold read opens the provider's circuit; a partial read releases only its session (CP-ocp-116 amendment A1).
const cold = { cache_read_input_tokens: 0, cache_creation_input_tokens: 120, output_tokens: 0 }
const fixture = Effect.gen(function* () {
  const current = yield* setup
  const jobs = yield* Job.Service
  const start = (id: string, parent = current.root.id) =>
    jobs.start({
      id,
      type: "subagent",
      run: Effect.never,
      recovery: {
        kind: "subagent",
        parentSessionID: parent,
        childSessionID: Session.ID.make(`ses_${id}`),
        agent: "partner-opus",
        description: id,
      },
    })
  const capture = (holds: CacheHold.Interface, target = current.root) =>
    Effect.gen(function* () {
      const attempt = yield* holds.acquire(target.id)
      if (!attempt) return yield* Effect.die("missing attempt")
      const prepared = yield* current.prepare(attempt, undefined, target)
      const result = yield* LLMClient.generate(prepared.request, prepared.options).pipe(
        Effect.provide(current.response()),
      )
      return yield* attempt.accept(true, result.usage)
    })
  return { ...current, jobs, start, capture }
})

describe("cache-hold scheduling and wait budgets", () => {
  it.effect("coalesced terminal/start changes conservatively retain the old wait's count", () =>
    Effect.gen(function* () {
      const current = yield* fixture
      const gate = yield* Deferred.make<void>()
      const entered = yield* Deferred.make<void>()
      const blocked = { value: false }
      const view = Job.Service.of({
        ...current.jobs,
        live: Effect.gen(function* () {
          if (blocked.value) {
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(gate)
          }
          return yield* current.jobs.live
        }),
      })
      const holds = yield* current
        .make(policy)
        .pipe(Effect.provide(current.response("end_turn", full)), Effect.provideService(Job.Service, view))
      expect(yield* current.capture(holds)).toBe(true)
      yield* current.start("coalesced-first")
      yield* TestClock.adjust("50 minutes")
      const before = holds.wait(current.root.id)
      expect(before?.holds).toBe(1)
      blocked.value = true
      yield* current.jobs.cancel("coalesced-first")
      yield* Deferred.await(entered)
      yield* current.start("coalesced-next")
      blocked.value = false
      yield* Deferred.succeed(gate, undefined)
      yield* TestClock.adjust(0)
      expect(holds.wait(current.root.id)).toEqual(before)
      expect(yield* current.capture(holds)).toBe(true)
      yield* TestClock.adjust("50 minutes")
      expect(holds.wait(current.root.id)?.holds).toBe(2)
      yield* current.jobs.cancel("coalesced-next")
    }),
  )

  it.effect("a Principal and its waiting Partner hold independent prefixes and budgets", () =>
    Effect.gen(function* () {
      const current = yield* fixture
      const sessions = yield* Session.Service
      const partner = yield* sessions.create({ parentID: current.root.id, title: "Partner" })
      const holds = yield* current.make(policy).pipe(Effect.provide(current.response("end_turn", full)))
      expect(yield* current.capture(holds)).toBe(true)
      expect(yield* current.capture(holds, partner)).toBe(true)
      yield* current.start("principal-child")
      yield* current.start("partner-child", partner.id)
      yield* TestClock.adjust("50 minutes")
      expect(current.sent).toHaveLength(4)
      expect(holds.wait(current.root.id)?.holds).toBe(1)
      expect(holds.wait(partner.id)?.holds).toBe(1)
      yield* current.jobs.cancel("partner-child")
      yield* TestClock.adjust(0)
      expect(holds.get(partner.id)).toBeUndefined()
      yield* TestClock.adjust("50 minutes")
      expect(holds.wait(current.root.id)?.holds).toBe(2)
      yield* current.jobs.cancel("principal-child")
    }),
  )

  it.effect("three holds per wait survive recaptures; an exhausted wait never receives a new allowance", () =>
    Effect.gen(function* () {
      const current = yield* fixture
      const holds = yield* current.make(policy).pipe(Effect.provide(current.response("end_turn", full)))
      expect(holds.status().closed).toBe(false)
      expect(yield* current.capture(holds)).toBe(true)
      yield* current.start("partner")
      yield* TestClock.adjust("50 minutes")
      expect(current.sent).toHaveLength(2)
      expect(holds.wait(current.root.id)?.holds).toBe(1)
      const wait = holds.wait(current.root.id)?.id
      expect(yield* current.capture(holds)).toBe(true)
      yield* TestClock.adjust("50 minutes")
      expect(holds.wait(current.root.id)).toMatchObject({ id: wait, holds: 2 })
      yield* TestClock.adjust("50 minutes")
      expect(holds.wait(current.root.id)).toMatchObject({ id: wait, holds: 3, stopped: true })
      expect(holds.get(current.root.id)).toBeUndefined()
      expect(yield* current.capture(holds)).toBe(false)
      const sent = current.sent.length
      yield* TestClock.adjust("4 hours")
      expect(current.sent).toHaveLength(sent)
      yield* current.jobs.cancel("partner")
      yield* TestClock.adjust(0)
      expect(yield* current.capture(holds)).toBe(true)
      yield* current.start("next-partner")
      yield* TestClock.adjust("50 minutes")
      expect(holds.wait(current.root.id)).toMatchObject({ holds: 1, stopped: false })
      expect(holds.wait(current.root.id)?.id).not.toBe(wait)
      yield* current.jobs.cancel("next-partner")
    }),
  )

  it.effect("a Location change inherits the running wait and cannot open a fresh allowance", () =>
    Effect.gen(function* () {
      const current = yield* fixture
      const source = yield* current.make(policy).pipe(Effect.provide(current.response("end_turn", full)))
      expect(yield* current.capture(source)).toBe(true)
      yield* current.start("moving-partner")
      yield* TestClock.adjust("50 minutes")
      yield* TestClock.adjust("50 minutes")
      const wait = source.wait(current.root.id)
      expect(wait?.holds).toBe(2)
      // A move changes the prefix/Location owner, not the still-running Job generation.
      yield* source.invalidate(current.root.id, "session.moved")
      const destination = yield* current
        .make({ ...policy, source: "destination" })
        .pipe(Effect.provide(current.response("end_turn", full)))
      expect(yield* current.capture(destination)).toBe(true)
      expect(destination.wait(current.root.id)).toMatchObject({ id: wait?.id, holds: 2 })
      yield* TestClock.adjust("50 minutes")
      expect(destination.wait(current.root.id)).toMatchObject({ id: wait?.id, holds: 3, stopped: true })
      const next = yield* current.make({ ...policy, source: "next-location" })
      expect(yield* current.capture(next)).toBe(false)
      expect(next.wait(current.root.id)).toMatchObject({ id: wait?.id, holds: 3, stopped: true })
      yield* current.jobs.cancel("moving-partner")
      yield* TestClock.adjust(0)
      expect(yield* current.capture(next)).toBe(true)
      yield* current.start("next-wait")
      yield* TestClock.adjust(0)
      expect(next.wait(current.root.id)).toMatchObject({ holds: 0, stopped: false })
      expect(next.wait(current.root.id)?.id).not.toBe(wait?.id)
      yield* current.jobs.cancel("next-wait")
    }),
  )

  it.effect("a costly full read stops only that wait, leaving the circuit closed", () =>
    Effect.gen(function* () {
      const current = yield* fixture
      const holds = yield* current
        .make(policy)
        .pipe(Effect.provide(current.response("end_turn", full, false, 200, 2_001)))
      expect(yield* current.capture(holds)).toBe(true)
      yield* current.start("costly-partner")
      yield* TestClock.adjust("50 minutes")
      expect(holds.wait(current.root.id)).toMatchObject({ holds: 1, stopped: true })
      expect(holds.status().circuit).toBe(false)
      expect(holds.get(current.root.id)).toBeUndefined()
      expect(yield* current.capture(holds)).toBe(false)
      yield* current.jobs.cancel("costly-partner")
    }),
  )

  it.effect("a miss opens only its Location circuit; an unchanged policy cannot reset it", () =>
    Effect.gen(function* () {
      const a = yield* fixture
      const b = yield* fixture
      const first = yield* a.make(policy).pipe(Effect.provide(a.response("end_turn", cold)))
      const other = yield* b.make(policy).pipe(Effect.provide(b.response("end_turn", full)))
      expect(yield* a.capture(first)).toBe(true)
      expect(yield* b.capture(other)).toBe(true)
      yield* a.start("miss-partner")
      yield* b.start("full-partner")
      yield* TestClock.adjust("50 minutes")
      expect(first.status().circuit).toBe(true)
      expect(other.status().circuit).toBe(false)
      expect(other.wait(b.root.id)?.holds).toBe(1)
      yield* first.configure(policy)
      expect(first.status().circuit).toBe(true)
      yield* first.configure({ ...policy, maxHolds: 2 })
      expect(first.status().circuit).toBe(false)
      expect(first.wait(a.root.id)?.holds).toBe(1)
      yield* a.jobs.cancel("miss-partner")
      yield* b.jobs.cancel("full-partner")
    }),
  )

  it.effect("a wall-clock jump past the marker horizon releases without sending", () =>
    Effect.gen(function* () {
      const current = yield* fixture
      const clock = yield* Clock.Clock
      const wall = { now: 0 }
      const jumped: Clock.Clock = {
        ...clock,
        currentTimeMillisUnsafe: () => wall.now,
        currentTimeMillis: Effect.sync(() => wall.now),
        sleep: (duration) => clock.sleep(duration),
      }
      const holds = yield* current
        .make(policy)
        .pipe(Effect.provide(current.response("end_turn", full)), Effect.provideService(Clock.Clock, jumped))
      expect(yield* current.capture(holds)).toBe(true)
      yield* current.start("suspended-partner")
      wall.now = 61 * 60_000
      yield* TestClock.adjust("50 minutes")
      expect(current.sent).toHaveLength(1)
      expect(holds.get(current.root.id)).toBeUndefined()
      expect(holds.status().circuit).toBe(false)
      yield* current.jobs.cancel("suspended-partner")
    }),
  )

  it.effect("preemption never waits for the hold; overlapping attempts block sends and fallback alone installs", () =>
    Effect.gen(function* () {
      const current = yield* fixture
      const calls = { count: 0, aborted: 0 }
      const entered = yield* Deferred.make<void>()
      const http = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request, _url, signal) =>
          Effect.gen(function* () {
            calls.count++
            signal.addEventListener(
              "abort",
              () => {
                calls.aborted++
              },
              { once: true },
            )
            if (calls.count === 1) {
              yield* Deferred.succeed(entered, undefined)
              return yield* Effect.never
            }
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                sseEvents(
                  {
                    type: "message_start",
                    message: {
                      id: "msg_fallback",
                      role: "assistant",
                      type: "message",
                      model: "claude-opus-5-5",
                      content: [],
                      usage: full,
                    },
                  },
                  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
                  { type: "message_stop" },
                ),
                { headers: { "content-type": "text/event-stream" } },
              ),
            )
          }),
        ),
      )
      const holds = yield* current.make(policy).pipe(Effect.provide(http))
      expect(yield* current.capture(holds)).toBe(true)
      yield* current.start("preempted-partner")
      yield* TestClock.adjust("50 minutes")
      yield* Deferred.await(entered)
      const older = yield* holds.acquire(current.root.id)
      expect(yield* Clock.currentTimeMillis).toBe(3_000_000)
      expect(calls.aborted).toBe(1)
      if (!older) return yield* Effect.die("missing overlapping retry")
      expect(yield* current.capture(holds)).toBe(true)
      expect(holds.outstanding(current.root.id)).toBe(1)
      const capture = holds.get(current.root.id)
      yield* TestClock.adjust("50 minutes")
      expect(calls.count).toBe(1)
      yield* older.close
      yield* TestClock.adjust(0)
      expect(calls.count).toBe(2)
      expect(holds.get(current.root.id)).toBe(capture)
      expect(holds.wait(current.root.id)?.holds).toBe(2)
      expect(holds.status().circuit).toBe(false)
      yield* current.jobs.cancel("preempted-partner")
    }),
  )
})
