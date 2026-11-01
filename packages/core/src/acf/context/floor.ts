export * as ContextFloor from "./floor.js"

import { Effect, Option } from "effect"
import type { CommitResult, FloorBatch, FloorInput, FloorOutcome } from "@opencode/plugin/effect/acf-context"
import type { ContextHooks } from "./hooks.js"
import type { ContextStore } from "./store.js"

/** One owner round. A fallback is attempted only after a rejected primary batch, never after acceptance. */
export const run = Effect.fn("ContextFloor.run")(function* (input: {
  readonly state: ContextStore.SessionState
  readonly facts: FloorInput
  readonly hooks: ContextHooks.Interface
  readonly commit: (batch: FloorBatch) => Effect.Effect<CommitResult>
}): Effect.fn.Return<FloorOutcome> {
  const rejected: NonNullable<FloorOutcome["rejected"]>[number][] = []
  const result = yield* input.hooks.call(input.state, "floor", (hooks) => hooks.floor(input.facts))
  if (Option.isNone(result)) return { mode: input.facts.mode, accepted: "none" }
  if (!result.value.commit) return { mode: input.facts.mode, accepted: "none" }
  const committed = yield* input.commit(result.value.commit)
  if (committed.ok) return { mode: input.facts.mode, accepted: "commit" }
  rejected.push({ batch: "commit", rejections: committed.rejected })
  if (result.value.fallback) {
    const fallback = yield* input.commit(result.value.fallback)
    if (fallback.ok) return { mode: input.facts.mode, accepted: "fallback", rejected }
    rejected.push({ batch: "fallback", rejections: fallback.rejected })
  }
  return { mode: input.facts.mode, accepted: "none", rejected }
})
