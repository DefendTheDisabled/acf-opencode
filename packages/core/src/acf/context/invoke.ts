export * as ContextInvoke from "./invoke.js"

import { Cause, Effect, Option } from "effect"
import { HOOK_BUDGETS } from "@opencode/plugin/effect/acf-context"
import type { Session } from "@opencode/schema/session"

/** One failure/deadline policy for registration-time owns and row-bound owner hooks.
 * Settlement belongs only to the generation whose work completed, never its replacement.
 */
export const call = <A>(input: {
  readonly sessionID: Session.ID
  readonly owner: string
  readonly hook: keyof typeof HOOK_BUDGETS
  readonly current: () => boolean
  readonly failed: () => void
  readonly succeeded: () => void
  readonly run: () => Effect.Effect<A>
}): Effect.Effect<Option.Option<A>> =>
  Effect.gen(function* () {
    const budget = HOOK_BUDGETS[input.hook]
    const started = performance.now()
    const result = yield* Effect.suspend(input.run).pipe(
      Effect.timeoutOption(budget),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause)
        if (!input.current()) return Effect.succeed(Option.none())
        input.failed()
        return Effect.logWarning("context-owner hook failed", {
          sessionID: input.sessionID,
          owner: input.owner,
          hook: input.hook,
          cause,
        }).pipe(Effect.as(Option.none()))
      }),
    )
    if (!input.current()) return Option.none()
    if (Option.isSome(result)) {
      const elapsed = performance.now() - started
      if (elapsed > budget) {
        yield* Effect.logWarning("context-owner hook over budget", {
          sessionID: input.sessionID,
          owner: input.owner,
          hook: input.hook,
          budget,
          elapsed,
        })
        // A synchronous predicate cannot be preempted, but its late answer is still not ownership evidence.
        if (input.hook === "owns") return Option.none()
      }
      input.succeeded()
      return result
    }
    // Async preRender/prepared/owns overruns leave status unchanged. Throws above still mark failing.
    if (input.hook !== "preRender" && input.hook !== "prepared" && input.hook !== "owns") input.failed()
    yield* Effect.logWarning("context-owner hook unavailable", {
      sessionID: input.sessionID,
      owner: input.owner,
      hook: input.hook,
      budget,
    })
    return result
  })
