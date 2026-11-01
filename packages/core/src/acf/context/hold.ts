export * as ContextHold from "./hold.js"

import { Effect, Scope } from "effect"
import type { Session } from "@opencode/schema/session"
import type { CacheHold } from "../cache-hold/service.js"

/** Both transport capture and Step acceptance retain this one delegate, not the replaceable underlying attempt. */
export const acquire = Effect.fn("ContextHold.acquire")(function* (
  holds: Pick<CacheHold.Interface, "acquire"> & { readonly epoch: (sessionID: Session.ID) => number | undefined },
  sessionID: Session.ID,
) {
  const scope = yield* Scope.Scope
  const initial = yield* holds.acquire(sessionID)
  const epoch = holds.epoch(sessionID)
  const current = { attempt: initial, refreshed: false }
  const attempt: CacheHold.Attempt | undefined = initial && {
    capture: (...args) => Effect.suspend(() => current.attempt?.capture(...args) ?? Effect.void),
    accept: (...args) => Effect.suspend(() => current.attempt?.accept(...args) ?? Effect.succeed(false)),
    close: Effect.suspend(() => current.attempt?.close ?? Effect.void),
  }
  return {
    attempt,
    refresh: Effect.gen(function* () {
      if (!initial || current.refreshed || epoch === holds.epoch(sessionID)) return
      current.refreshed = true
      yield* current.attempt?.close ?? Effect.void
      current.attempt = yield* holds.acquire(sessionID).pipe(Scope.provide(scope))
    }),
  }
})
