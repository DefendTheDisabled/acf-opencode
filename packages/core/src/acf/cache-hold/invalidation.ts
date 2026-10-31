export * as CacheHoldInvalidation from "./invalidation.js"

import { Effect } from "effect"
import type { Location } from "../../location.js"
import type { SessionSchema } from "../../session/schema.js"
import { CacheHold } from "./service.js"

/** Both public invalidateCachePrefix and a context commit use this one location-routing path. */
export function make<E, E2>(input: {
  readonly location: Location.Ref
  readonly get: (sessionID: SessionSchema.ID) => Effect.Effect<{ readonly location: Location.Ref }, E>
  readonly holds: Pick<CacheHold.Interface, "invalidate">
  readonly remote: (location: Location.Ref) => Effect.Effect<Pick<CacheHold.Interface, "invalidate">, E2>
}) {
  return (request: { readonly sessionID: SessionSchema.ID; readonly reason?: string }) =>
    Effect.gen(function* () {
      const session = yield* input.get(request.sessionID)
      if (
        session.location.directory === input.location.directory &&
        session.location.workspaceID === input.location.workspaceID
      )
        return yield* input.holds.invalidate(request.sessionID, request.reason)
      const holds = yield* input.remote(session.location)
      return yield* holds.invalidate(request.sessionID, request.reason)
    })
}
