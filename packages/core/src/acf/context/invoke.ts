export * as ContextInvoke from "./invoke.js"

import { Cause, Effect, Option } from "effect"
import { HOOK_BUDGETS } from "@opencode/plugin/effect/acf-context"
import type { Session } from "@opencode/schema/session"

/** One failure/deadline policy for registration-time owns and row-bound owner hooks.
 * Settlement belongs only to the generation whose work completed, never its replacement.
 */
export const call = <A, Hook extends keyof typeof HOOK_BUDGETS>(input: {
  readonly sessionID: Session.ID
  readonly owner: string
  readonly hook: Hook
  readonly enrolling?: boolean
  readonly current: () => boolean | Effect.Effect<boolean>
  readonly failed: (hook: Hook) => void
  readonly succeeded: (hook: Hook) => void
  readonly run: () => Effect.Effect<A>
}): Effect.Effect<Option.Option<A>> =>
  Effect.gen(function* () {
    const budget = HOOK_BUDGETS[input.hook]
    // Durable enrollment validation is settlement work, not time spent executing the plugin.
    const current = Effect.suspend(() => {
      const value = input.current()
      return typeof value === "boolean" ? Effect.succeed(value) : value
    })
    const work = { elapsed: 0, failed: false }
    const result = yield* Effect.suspend(() => {
      const started = performance.now()
      return input.run().pipe(
        // Capture completion in the work fiber, not after its parent's queued continuation.
        Effect.map((value) => {
          work.elapsed = performance.now() - started
          return value
        }),
      )
    }).pipe(
      Effect.timeoutOption(budget),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause)
        return current.pipe(
          Effect.flatMap((valid) => {
            if (!valid) return Effect.succeed(Option.none())
            work.failed = true
            input.failed(input.hook)
            return Effect.logWarning("context-owner hook failed", {
              sessionID: input.sessionID,
              owner: input.owner,
              hook: input.hook,
              cause,
            }).pipe(Effect.as(Option.none()))
          }),
        )
      }),
    )
    if (!(yield* current)) return Option.none()
    if (Option.isSome(result)) {
      const elapsed = work.elapsed
      if (elapsed > budget) {
        yield* Effect.logWarning("context-owner hook over budget", {
          sessionID: input.sessionID,
          owner: input.owner,
          hook: input.hook,
          budget,
          elapsed,
        })
        // A late decline cannot hand over an enrolled session. Before enrollment, a definite answer closes the gap.
        if (input.hook === "owns" && !input.enrolling) return Option.none()
      }
      input.succeeded(input.hook)
      return result
    }
    // Async preRender/prepared/owns overruns leave status unchanged. Throws above still count as failures.
    // A floor overrun is a missed wait, not a failed owner: the owner's answer is still on its way, and counting it
    // reported management inactive while every hook still ran.
    if (
      !work.failed &&
      input.hook !== "preRender" &&
      input.hook !== "prepared" &&
      input.hook !== "owns" &&
      input.hook !== "floor"
    )
      input.failed(input.hook)
    yield* Effect.logWarning("context-owner hook unavailable", {
      sessionID: input.sessionID,
      owner: input.owner,
      hook: input.hook,
      budget,
    })
    return result
  })
