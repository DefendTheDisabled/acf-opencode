import { describe, expect } from "bun:test"
import {
  AIError,
  AuthenticationError,
  HttpContext,
  InvalidProviderOutputError,
  ProviderInternalError,
  QuotaExceededError,
  RateLimitError,
  TransportError,
} from "@opencode/ai"
import { classifyProviderFailure } from "@opencode/ai/provider-error"
import { RequestExecutor } from "@opencode/ai/route/executor"
import { ModelRetry } from "@opencode/core/model-retry"
import type { PluginHooks } from "@opencode/core/plugin/hooks"
import { SessionRetrySettings } from "@opencode/core/session/retry-settings"
import { SessionRunnerRetry } from "@opencode/core/session/runner/retry"
import { toSessionError } from "@opencode/core/session/to-session-error"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import { Clock, Effect, Random } from "effect"
import { TestClock } from "effect/testing"
import { testEffect } from "./lib/effect"

const it = testEffect(SessionRetrySettings.layer)
const sessionID = Session.ID.make("ses_persistent_retry")
const internal = new AIError({ reason: new ProviderInternalError({ message: "internal" }) })
const fatal = new AIError({ reason: new AuthenticationError({ message: "authentication" }) })
const incomplete = new AIError({
  reason: new InvalidProviderOutputError({ message: "incomplete", classification: "incomplete-stream" }),
})
const timeout = (operation: "request" | "read") =>
  new AIError({ reason: new TransportError({ message: "timeout", transport: "http", operation, code: "Timeout" }) })
const limit = (wait: number | undefined, marked = true, status = 429, typed = true) =>
  new AIError({
    // HttpContext and RateLimitError are the native contracts, errors.ts:9–13,79–83. A stream
    // failure carries HTTP 200 and these headers but no typed wait (anthropic-messages.ts:1498).
    reason: new RateLimitError({
      message: "rate limit",
      retryAfterMs: typed ? wait : undefined,
      http: new HttpContext({
        url: "https://fixture.invalid/messages",
        status,
        headers: {
          ...(marked ? { "x-opencode-retry": "limit" } : {}),
          ...(wait === undefined ? {} : { "retry-after-ms": String(wait) }),
        },
      }),
    }),
  })
const input = (
  cause: AIError,
  started = false,
  hook: (event: PluginHooks.Domains["session"]["retry"]) => void = () => {},
) => ({
  cause,
  error: toSessionError(cause),
  agent: Agent.ID.make("build"),
  model: Model.Ref.make({ providerID: Provider.ID.make("fixture"), id: Model.ID.make("model") }),
  started,
  retry: SessionRunnerRetry.isRetryable(cause),
  hook: (event: PluginHooks.Domains["session"]["retry"]) => Effect.sync(() => hook(event)),
})
const persistent = (giveUpAfter: number | false = 10_800_000) =>
  Effect.gen(function* () {
    const settings = yield* SessionRetrySettings.Service
    yield* settings.transform((editor) => editor.configure({ persistent: true, giveUpAfter }))
    return yield* SessionRunnerRetry.policy(sessionID)
  })
const exact = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(Random.Random, { nextDoubleUnsafe: () => 0.5, nextIntUnsafe: () => 0 }))

describe("persistent session retries (CP-ocp-054)", () => {
  for (const started of [false, true])
    it.effect(`T-1 standard equals ModelRetry with started=${started} and response marks`, () =>
      Effect.gen(function* () {
        const causes = [
          internal,
          limit(800),
          timeout("request"),
          fatal,
          incomplete,
          ...Array<AIError>(7).fill(internal),
        ]
        const run = (wrapped: boolean) =>
          Effect.gen(function* () {
            const policy = wrapped ? yield* SessionRunnerRetry.policy(sessionID) : yield* ModelRetry.policy
            const results = []
            for (const cause of causes) {
              const result = yield* policy(input(cause, started))
              results.push(result?.retry ? result : { retry: false })
            }
            return results
          }).pipe(Random.withSeed("standard-equivalence"))
        expect(yield* run(true)).toEqual(yield* run(false))
        const policy = yield* persistent()
        for (let i = 0; i < 11; i++) expect((yield* policy(input(internal))).retry).toBe(true)
      }),
    )

  for (const wait of [0, 800, 3_000, 59_999, 60_000, 2_523_000, 94_501_000, 8 * 86_400_000])
    for (const status of [429, 200])
      it.effect(`T-2 vouched ${wait}ms on HTTP ${status} is exact`, () =>
        Effect.gen(function* () {
          const policy = yield* persistent()
          expect(yield* policy(input(limit(wait, true, status, status !== 200)))).toMatchObject({
            retry: true,
            attempt: 2,
            delay: Math.min(wait, 7 * 86_400_000),
          })
        }),
      )

  it.effect("T-2 consecutive zero marks grow to outage pacing but never spend its budget", () =>
    exact(
      Effect.gen(function* () {
        const policy = yield* persistent(1)
        expect(yield* policy(input(limit(0)))).toMatchObject({ delay: 0 })
        for (let i = 0; i < 50; i++) {
          const delay = Math.min(2_000 * 2 ** Math.min(i, 5), 60_000)
          expect(yield* policy(input(limit(0)))).toMatchObject({ retry: true, delay })
          yield* TestClock.adjust(delay)
        }
        // A non-vouched failure breaks consecutiveness.
        expect((yield* policy(input(internal))).retry).toBe(true)
        expect(yield* policy(input(limit(0)))).toMatchObject({ retry: true, delay: 0 })
        yield* TestClock.adjust(1)
        expect(yield* policy(input(internal))).toEqual({ retry: false })
        for (let i = 0; i < 50; i++) expect((yield* policy(input(limit(800)))).retry).toBe(true)
      }),
    ),
  )

  it.effect("T-2 unmarked pacing, text-classified 500s and alternating failures expire", () =>
    Effect.gen(function* () {
      const paced = new AIError({
        reason: classifyProviderFailure({ message: "rate limit", status: 500, retryAfterMs: 60_000 }),
      })
      for (const sequence of [[limit(0, false)], [paced], [internal, limit(0, false)]]) {
        const policy = yield* persistent(100)
        expect((yield* policy(input(sequence[0]))).retry).toBe(true)
        yield* TestClock.adjust(100)
        expect(yield* policy(input(sequence.at(-1) ?? internal))).toEqual({ retry: false })
      }
      const policy = yield* persistent(100)
      expect((yield* policy(input(limit(undefined)))).retry).toBe(true)
      yield* TestClock.adjust(100)
      expect(yield* policy(input(limit(undefined)))).toEqual({ retry: false })
    }),
  )

  it.effect("T-3 outage gaps, minimum pause, timeout allowance and failure-checked overshoot", () =>
    exact(
      Effect.gen(function* () {
        const policy = yield* persistent(1_000)
        for (const delay of [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000])
          expect(yield* policy(input(timeout("request")))).toMatchObject({ retry: true, delay })
        expect(yield* policy(input(limit(3_600_000, false)))).toMatchObject({ delay: 900_000 })
        // Expiry does not interrupt a previously chosen wait or request.
        yield* TestClock.adjust(900_000 + 300_001)
        expect(yield* policy(input(internal))).toEqual({ retry: false })
        const never = yield* persistent(false)
        for (let i = 0; i < 30; i++) {
          expect((yield* never(input(timeout("request")))).retry).toBe(true)
          yield* TestClock.adjust(86_400_000)
        }
      }),
    ),
  )

  it.effect("T-3 jitter never puts an outage gap above 60 seconds", () =>
    Effect.gen(function* () {
      const policy = yield* persistent(false)
      for (let i = 0; i < 30; i++) {
        const decision = yield* policy(input(internal))
        expect(decision.retry).toBe(true)
        if (!decision.retry) return
        expect(decision.delay).toBeLessThanOrEqual(60_000)
        if (i >= 5) expect(decision.delay).toBeGreaterThanOrEqual(48_000)
      }
    }).pipe(Effect.provideService(Random.Random, { nextDoubleUnsafe: () => 0.999, nextIntUnsafe: () => 0 })),
  )

  it.effect("T-4 incomplete counts are separate from pre-output reads, limits and request timeouts", () =>
    Effect.gen(function* () {
      const policy = yield* persistent(false)
      for (let i = 0; i < 12; i++) {
        expect((yield* policy(input(timeout("read")))).retry).toBe(true)
        expect((yield* policy(input(limit(800)))).retry).toBe(true)
      }
      for (let i = 0; i < 10; i++) expect((yield* policy(input(i % 2 ? internal : incomplete, true))).retry).toBe(true)
      let hooked = false
      expect(
        yield* policy(
          input(incomplete, false, () => {
            hooked = true
          }),
        ),
      ).toEqual({ retry: false })
      expect(hooked).toBe(false)
      const timeouts = yield* persistent(false)
      for (let i = 0; i < 3; i++) expect((yield* timeouts(input(timeout("read"), true))).retry).toBe(true)
      expect(
        yield* timeouts(
          input(timeout("read"), true, () => {
            hooked = true
          }),
        ),
      ).toEqual({ retry: false })
      expect(hooked).toBe(false)
    }),
  )

  it.effect("T-4 output takes precedence over a mark and honours stream header waits only up to fifteen minutes", () =>
    Effect.gen(function* () {
      const policy = yield* persistent(false)
      expect(yield* policy(input(limit(7_200_000, true, 200, false), true))).toMatchObject({
        retry: true,
        delay: 900_000,
      })
      expect(yield* policy(input(limit(60_000, true, 200, false), true))).toMatchObject({ retry: true, delay: 60_000 })
    }),
  )

  it.effect("T-5 holds pause, never reset or pre-credit the clock; gaps reset after progress", () =>
    exact(
      Effect.gen(function* () {
        const policy = yield* persistent(10_000)
        expect(yield* policy(input(limit(86_400_000)))).toMatchObject({ delay: 86_400_000 })
        yield* TestClock.adjust(86_400_000)
        expect(yield* policy(input(internal))).toMatchObject({ delay: 2_000 })
        yield* TestClock.adjust(4_000)
        expect(yield* policy(input(limit(86_400_000)))).toMatchObject({ delay: 86_400_000 })
        yield* TestClock.adjust(86_400_000)
        expect(yield* policy(input(internal))).toMatchObject({ delay: 2_000 })
        yield* TestClock.adjust(5_999)
        expect((yield* policy(input(incomplete))).retry).toBe(true)
        expect(yield* policy(input(internal))).toMatchObject({ delay: 2_000 })
        yield* TestClock.adjust(1)
        expect(yield* policy(input(internal))).toEqual({ retry: false })
        expect((yield* policy(input(limit(800)))).retry).toBe(true)
        const fresh = yield* persistent(10_000)
        expect(yield* fresh(input(internal))).toMatchObject({ delay: 2_000 })
      }),
    ),
  )

  it.effect("T-6 hooks own the final delay and the outage clock pauses that final vouched delay", () =>
    Effect.gen(function* () {
      const policy = yield* persistent(100)
      expect((yield* policy(input(internal))).retry).toBe(true)
      for (const delay of [9 * 86_400_000, 1]) {
        expect(
          yield* policy(
            input(limit(800), false, (event) => {
              event.decision = { retry: true, delay }
            }),
          ),
        ).toMatchObject({ delay })
        yield* TestClock.adjust(delay)
      }
      expect((yield* policy(input(internal))).retry).toBe(true)
      yield* TestClock.adjust(100)
      expect(yield* policy(input(internal))).toEqual({ retry: false })
    }),
  )

  it.effect("T-7 stops are final; hook flips count from their first flip and expire before hooks", () =>
    Effect.gen(function* () {
      const policy = yield* persistent(100)
      const seen: number[] = []
      const flip = (event: PluginHooks.Domains["session"]["retry"]) => {
        seen.push(event.attempt)
        event.decision = { retry: true, delay: 0 }
      }
      expect(yield* policy(input(limit(86_400_000)))).toMatchObject({ delay: 86_400_000 })
      yield* TestClock.adjust(86_400_000)
      expect(yield* policy(input(fatal, false, flip))).toMatchObject({ retry: true, attempt: 3 })
      yield* TestClock.adjust(99)
      expect((yield* policy(input(fatal, false, flip))).retry).toBe(true)
      yield* TestClock.adjust(1)
      expect(yield* policy(input(fatal, false, flip))).toEqual({ retry: false })
      expect(seen).toEqual([3, 4])
      const fresh = yield* persistent()
      expect(yield* fresh(input(fatal))).toEqual({ retry: false })
      expect(
        yield* fresh(
          input(internal, false, (event) => {
            event.decision = { retry: false }
          }),
        ),
      ).toEqual({ retry: false })
      const snowflake = yield* persistent()
      expect(
        yield* snowflake(
          input(fatal, false, (event) => {
            expect(event.attempt).toBe(2)
            event.decision = { retry: true, delay: 0 }
          }),
        ),
      ).toMatchObject({ retry: true, attempt: 2, delay: 0 })
    }),
  )

  it.effect("T-7 quota stays fatal without override; x-should-retry is outage, not a vouched limit", () =>
    Effect.gen(function* () {
      const policy = yield* persistent(100)
      const quota = (headers: Record<string, string>) =>
        new AIError({
          reason: new QuotaExceededError({
            message: "usage limit",
            retryAfterMs: 60_000,
            http: new HttpContext({ url: "https://fixture.invalid", status: 429, headers }),
          }),
        })
      expect(yield* policy(input(quota({})))).toEqual({ retry: false })
      expect((yield* policy(input(quota({ "x-should-retry": "true" })))).retry).toBe(true)
      yield* TestClock.adjust(100)
      expect(yield* policy(input(quota({ "x-should-retry": "true" })))).toEqual({ retry: false })
    }),
  )

  it.effect("T-7 invalid hook-flip delays use the proposed outage gap, not a tight loop", () =>
    exact(
      Effect.gen(function* () {
        for (const delay of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
          const policy = yield* persistent()
          expect(
            yield* policy(
              input(fatal, false, (event) => {
                event.decision = { retry: true, delay }
              }),
            ),
          ).toMatchObject({ retry: true, delay: 2_000 })
        }
      }),
    ),
  )

  it.effect("T-12 settings snapshot applies only to new policies, and scoped transforms dispose", () =>
    Effect.gen(function* () {
      const settings = yield* SessionRetrySettings.Service
      const before = yield* SessionRunnerRetry.policy(sessionID)
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* settings.transform((editor) => editor.configure({ persistent: true, giveUpAfter: 1 }))
          const during = yield* SessionRunnerRetry.policy(sessionID)
          expect((yield* during(input(internal))).retry).toBe(true)
          yield* TestClock.adjust(1)
          expect(yield* during(input(internal))).toEqual({ retry: false })
          for (let i = 0; i < 10; i++) expect((yield* before(input(internal))).retry).toBe(true)
        }),
      )
      expect(settings.get()).toEqual({ persistent: false, giveUpAfter: 10_800_000 })
      expect(yield* Clock.currentTimeMillis).toBeGreaterThanOrEqual(1)
    }),
  )
})

describe("shared wait parser", () => {
  it.effect("T-2 uses the unchanged integer parser, including milliseconds precedence", () =>
    Effect.sync(() => {
      expect(RequestExecutor.retryAfterMs({ "retry-after-ms": "800", "retry-after": "100" })).toBe(800)
      expect(RequestExecutor.retryAfterMs({ "retry-after": "0.8001" })).toBe(801)
      expect(RequestExecutor.retryAfterMs({ "retry-after": "-1" })).toBe(0)
      expect(RequestExecutor.retryAfterMs({ "retry-after": "malformed" })).toBeUndefined()
    }),
  )
})
