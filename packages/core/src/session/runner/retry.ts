export * as SessionRunnerRetry from "./retry.js"

import { AIError, isRetryable } from "@opencode/ai/effect"
import { RequestExecutor } from "@opencode/ai/route"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { SessionError } from "@opencode/schema/session-error"
import { Clock, Duration, Effect, Random } from "effect"
import { Bus } from "../../bus.js"
import { ModelRetry } from "../../model-retry.js"
import type { PluginHooks } from "../../plugin/hooks.js"
import { SessionEvent } from "../event.js"
import { SessionMessage } from "../message.js"
import { SessionSchema } from "../schema.js"
import { SessionRetrySettings } from "../retry-settings.js"

export { isRetryable }

interface Input {
  readonly cause: AIError
  readonly error: SessionError.Error
  readonly agent: Agent.ID
  readonly model: Model.Ref
  readonly hook: (event: PluginHooks.Domains["session"]["retry"]) => Effect.Effect<void>
  readonly retry: boolean
  readonly started?: boolean
}

export interface Decision {
  readonly retry: true
  readonly attempt: number
  readonly delay: number
}

// Outage ladder (CP-ocp-054 A1, maintainer 2026-11-15): nominal waits double from 2 s to 256 s, and the
// failure after eight retries in one outage streak stops. A vouched wait or an incomplete answer
// starts a new streak. A run of zero-wait vouched limits keeps its own 2 s to 60 s pacing and is
// never stopped by the count.
const OUTAGE_RETRIES = 8
const OUTAGE_CEILING = 256_000
const ZERO_CEILING = 60_000

// Jitter is ±20%, but never lifts a wait above its ceiling. The eight outage waits total about
// 6m48s to 9m21s, against 8m30s nominal.
const pace = (index: number, ceiling: number) =>
  Random.nextBetween(0.8, 1.2).pipe(
    Effect.map((jitter) => Math.min(ceiling, Math.ceil(Math.min(2_000 * 2 ** index, ceiling) * jitter))),
  )

export const policy = (sessionID: SessionSchema.ID) =>
  Effect.gen(function* () {
    const service = yield* SessionRetrySettings.Service
    const settings = service.get()
    const decide = yield* ModelRetry.policy
    // The incomplete lane owns a separate upstream schedule and timeout allowance. Other failures
    // never consume it, and its exhaustion cannot be revived by a retry hook.
    const incomplete = yield* ModelRetry.policy
    let attempt = 1
    let backoff = 0
    let outageStart: number | undefined
    let paused = 0
    let zeros = 0
    return (input: Input) =>
      Effect.gen(function* () {
        const reason = input.cause.reason
        const headers = reason.http?.headers
        const stated =
          "retryAfterMs" in reason && reason.retryAfterMs !== undefined
            ? reason.retryAfterMs
            : headers && RequestExecutor.retryAfterMs(headers)
        const unfinished =
          input.retry &&
          (input.started || (reason._tag === "InvalidProviderOutput" && reason.classification === "incomplete-stream"))
        const vouched = input.retry && !unfinished && headers?.["x-opencode-retry"] === "limit" && stated !== undefined
        const next = yield* Effect.gen(function* () {
          if (!settings.persistent) return yield* decide(input)
          attempt++
          const now = yield* Clock.currentTimeMillis
          if (input.retry && !unfinished && !vouched && outageStart === undefined) {
            outageStart = now
            paused = 0
          }
          // Expiry is failure-checked, not a deadline, and precedes hooks even for a normally fatal
          // error. Only a vouched limit is exempt, including after the outage budget has expired.
          if (
            !vouched &&
            outageStart !== undefined &&
            settings.giveUpAfter !== false &&
            now - outageStart - paused >= settings.giveUpAfter
          )
            return undefined
          if (!vouched) zeros = 0
          if (unfinished) {
            backoff = 0
            const next = yield* incomplete(input)
            return next?.retry
              ? { ...next, attempt, delay: Math.max(next.delay, Math.min(stated ?? 0, 900_000)) }
              : undefined
          }
          // Like expiry, a spent streak stops before hooks, even for a normally fatal error, so no hook
          // can extend the ladder or revive the operation.
          if (!vouched && backoff >= OUTAGE_RETRIES) return undefined
          if (!input.retry) return { attempt, retry: false, delay: yield* pace(backoff, OUTAGE_CEILING) }
          if (vouched) {
            backoff = 0
            zeros = stated === 0 ? zeros + 1 : 0
            return {
              attempt,
              retry: true,
              delay: zeros > 1 ? yield* pace(zeros - 2, ZERO_CEILING) : Math.min(stated, 7 * 86_400_000),
            }
          }
          const guessed = yield* pace(backoff++, OUTAGE_CEILING)
          return { attempt, retry: true, delay: Math.max(guessed, Math.min(stated ?? 0, 900_000)) }
        })
        if (!next) return { retry: false as const }
        const event: PluginHooks.Domains["session"]["retry"] = {
          sessionID,
          agent: input.agent,
          model: input.model,
          error: input.error,
          attempt: next.attempt,
          decision: next.retry ? { retry: true, delay: next.delay } : { retry: false },
        }
        yield* input.hook(event)
        if (!event.decision.retry) return event.decision
        const normalized =
          Number.isFinite(event.decision.delay) && event.decision.delay >= 0
            ? Math.ceil(event.decision.delay)
            : next.delay
        if (settings.persistent) {
          // A hook's retry of a proposed stop is an outage retry: it spends a ladder step and starts the
          // outage clock.
          if (!next.retry) backoff++
          if (!next.retry && outageStart === undefined) {
            outageStart = yield* Clock.currentTimeMillis
            paused = 0
          }
          if (vouched && outageStart !== undefined) paused += normalized
        }
        return { retry: true as const, attempt: next.attempt, delay: normalized }
      })
  })

export const make = (bus: Bus.Interface, sessionID: SessionSchema.ID) =>
  Effect.gen(function* () {
    const decide = yield* policy(sessionID)
    const wait = (input: {
      readonly decision: Decision
      readonly assistantMessageID: SessionMessage.ID
      readonly error: SessionError.Error
    }) =>
      Effect.gen(function* () {
        const scheduled = yield* Clock.currentTimeMillis
        yield* bus.publish(SessionEvent.RetryScheduled, {
          sessionID,
          assistantMessageID: input.assistantMessageID,
          attempt: input.decision.attempt,
          at: scheduled + input.decision.delay,
          error: input.error,
        })
        const remaining = Math.max(0, scheduled + input.decision.delay - (yield* Clock.currentTimeMillis))
        yield* Effect.sleep(Duration.millis(remaining))
      })
    return { decide, wait }
  })
