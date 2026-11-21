// ACF: CP-ocp-114 (N-06/N-07: the one bounded retry for a nonblocking registry-guard try).
export * as InterlinkNetworkSetup from "./setup.js"

import { Clock, Duration, Effect } from "effect"
import type { Busy } from "./contract.js"

const BASE_MS = 10
const CAP_MS = 250

export interface Options {
  /** One monotonic deadline for the whole acquisition, never one budget per attempt. */
  readonly budgetMs: number
  /** Polled before each wait: a shutdown ends the acquisition instead of waiting out the budget. */
  readonly stopped?: () => boolean
  /** Full-jitter source in [0, 1); only a test supplies one. */
  readonly random?: () => number
}

const busy = (value: unknown): value is Busy =>
  typeof value === "object" && value !== null && "type" in value && value.type === "busy"

/**
 * Retries only an attempt that returns Busy, with short asynchronous capped exponential backoff and
 * jitter, clipped to one monotonic deadline. An attempt returns (and so has released whatever it
 * took) before every wait; no guard is held while sleeping. A real fault is thrown by the attempt
 * and is not retried. This is for setup only: a K transaction or a sampling validity read keeps its
 * single nonblocking try.
 */
export const acquire = <A>(attempt: () => A | Busy, options: Options): Effect.Effect<A | Busy> =>
  Clock.clockWith((clock) =>
    Effect.gen(function* () {
      const started = clock.monotonicTimeNanosUnsafe()
      const random = options.random ?? Math.random
      let ceiling = BASE_MS
      let result: Busy = { type: "busy", observation: "The host registry setup was stopped" }
      const remaining = () => options.budgetMs - Number((clock.monotonicTimeNanosUnsafe() - started) / 1_000_000n)
      while (true) {
        if (options.stopped?.() === true || remaining() <= 0) return result
        const next = attempt()
        if (!busy(next)) return next
        result = next
        const left = remaining()
        if (left <= 0 || options.stopped?.() === true) return result
        yield* Effect.sleep(Duration.millis(Math.max(1, Math.min(left, Math.floor(random() * ceiling)))))
        ceiling = Math.min(CAP_MS, ceiling * 2)
      }
    }),
  )
