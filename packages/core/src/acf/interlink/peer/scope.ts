export * as InterlinkPeerScope from "./scope.js"

import { Context, Deferred, Effect, Exit } from "effect"

// ACF: CP-ocp-113 (K 2.8.0, 2.8.8; slice 1). K's per-service readiness and the post-commit signal native
// `atomically` uses: the state, the latch the worker waits on, and the transaction's signal cell. The readiness
// transition table, the scope record, `peerTx` and the predicates join this file in later slices.

/** K's readiness, in memory per boot; nothing about it is stored (K 2.8.0). */
export type Readiness = "off" | "storing" | "stored" | "classified" | "publishing" | "linked" | "links-off" | "retired"

/** From `stored` on, the peer columns exist and native peer branches apply K's marker term (K 2.8.3). */
export const stored = (readiness: Readiness) => readiness !== "off" && readiness !== "storing"

/**
 * The reason K's own fence paths store on a task they cancel because its relationship ended (K 3.8). Native paths
 * never write it, so a cancel with this reason is a relationship end, never a cancel the peer requested (K 2.8.3).
 */
export const RELATIONSHIP_ENDED = "relationship ended"

/**
 * K's latch: a generation the worker samples, and a signal it registers before rechecking (K 2.8.8). `bump` moves the
 * generation and wakes every registered waiter.
 */
export const latch = () => {
  let generation = 0
  let signal = Deferred.makeUnsafe<void>()
  return {
    generation: () => generation,
    /** The next bump's signal. Register it, then recheck the generation, then await it. */
    register: () => signal,
    bump: () => {
      generation++
      const done = signal
      signal = Deferred.makeUnsafe<void>()
      Deferred.doneUnsafe(done, Exit.void)
    },
  }
}
export type Latch = ReturnType<typeof latch>

/** K's mutable per-service holder; one per Interlink service, created with it. */
export const make = () => ({ readiness: "off" as Readiness, latch: latch() })
export type Peer = ReturnType<typeof make>

/** A transaction's signal cell: marked by a producer inside the transaction, read on its exit (K 2.8.8). */
export interface Cell {
  marked: boolean
}

/** The outermost `atomically` call's cell, or none. A nested call joins the outer cell. */
export const SignalCell = Context.Reference<Cell | undefined>("@opencode/AcfInterlink/SignalCell", {
  defaultValue: () => undefined,
})

/** Marks the current transaction's cell, if it has one: an in-memory write, no read, await or lock. */
export const mark = Effect.gen(function* () {
  const cell = yield* SignalCell
  if (cell !== undefined) cell.marked = true
})
