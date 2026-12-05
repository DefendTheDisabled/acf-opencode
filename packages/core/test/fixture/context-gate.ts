import { Effect, Layer } from "effect"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextStore } from "@opencode/core/acf/context/store"

/** Leaf builtin fixtures have no context owner or database. Unexpected owner/store operations still fail. */
const unexpected = (): never => {
  throw new Error("Unexpected context-owner operation in a native builtin fixture")
}
export const nativeContext = Layer.mergeAll(
  Layer.mock(ContextOwners.Service, {
    mode: () => "native",
    registered: unexpected,
    current: unexpected,
    get: unexpected,
    forCaller: unexpected,
    owned: unexpected,
    status: unexpected,
    reason: unexpected,
    unavailable: unexpected,
    clearNotice: unexpected,
    noticeMark: unexpected,
    allowed: unexpected,
    failed: unexpected,
    succeeded: unexpected,
    reset: unexpected,
    refresh: unexpected,
    takenOver: unexpected,
  }),
  Layer.mock(ContextStore.Service, { session: () => Effect.undefined }),
)
