export * as LockWait from "./lock-wait.js"

import { basename } from "path"
import { Clock, Context, Duration, Effect, Exit, Option } from "effect"
import { SqlError } from "effect/sql/SqlError"
import { Sqlite } from "./sqlite.js"

// ACF: CP-ocp-120. SQLite statements run synchronously on the JavaScript thread that serves every
// session, so SQLite's own busy wait holds that thread for as long as another connection keeps the
// database locked: with a 5 s busy_timeout a single lock froze every session for 5 s and then ended
// the turn that hit it. On a database in WAL mode each statement now waits only briefly inside
// SQLite; the rest of the wait happens here, asynchronously, between attempts.

/** How long one statement waits inside SQLite, holding the thread, for another connection's lock. */
export const ATTEMPT_MS = 25

/**
 * How long one database operation waits for another connection's lock in total before it fails
 * with the lock error. Nonnegative; `Duration.infinity` waits without limit.
 */
export const Budget = Context.Reference<Duration.Duration>("@opencode/core/database/LockWaitBudget", {
  defaultValue: () => Duration.seconds(30),
})

/** A wait at least this long logs one warning; one that runs out of budget always does. */
export const REPORT_MS = 1000

const FIRST_PAUSE_MS = 10
const LONGEST_PAUSE_MS = 250
const NANOS_PER_MS = 1_000_000n

// Clients whose database is in WAL mode with the short busy timeout. In WAL a reader never blocks a
// writer's COMMIT and a refused statement changes nothing, so waiting and trying again is safe; any
// other client keeps SQLite's own wait and is never retried.
const waiting = new WeakSet<object>()

/** Lets `retry` wait for locks on this client. Call only once its database is in WAL mode. */
export function enable(client: object) {
  waiting.add(client)
}

/**
 * Whether waiting can clear this failure: SQLite's BUSY, with any extended code except
 * BUSY_SNAPSHOT. A stale read snapshot never clears by waiting, and LOCKED is a conflict inside
 * this connection. Both drivers keep the native error as the cause.
 */
export function busy(error: unknown): boolean {
  return Sqlite.busy(error instanceof SqlError ? error.reason.cause : error)
}

/**
 * Runs `attempt`, and while it fails because another connection holds the database lock, runs it
 * again after a pause that starts at 10 ms and doubles up to 250 ms. It stops when the attempt
 * succeeds or fails otherwise, or when the `Budget` would be passed before another attempt could
 * start; then the latest failure is returned unchanged. Time is the fiber clock's monotonic time.
 * Nothing extra runs until the first failure, and a `client` not enabled for waiting is never
 * retried. `attempt` must leave nothing behind when it fails: a statement that SQLite refused for
 * a lock changed nothing.
 *
 * `pause` wraps each pause, so a caller inside an uninterruptible region can let only the pauses
 * be interrupted. The wait warning can never change the result.
 */
export const retry = <A, E, R>(
  attempt: Effect.Effect<A, E, R>,
  report: { readonly sql: string; readonly client?: object },
  pause: <X, Y, Z>(effect: Effect.Effect<X, Y, Z>) => Effect.Effect<X, Y, Z> = (effect) => effect,
): Effect.Effect<A, E, R> =>
  Effect.catch(attempt, (error) =>
    (report.client === undefined || waiting.has(report.client)) && busy(error)
      ? Effect.withFiber((fiber) => {
          const clock = fiber.getRef(Clock.Clock)
          // An infinite budget never runs out.
          const budget = Option.getOrUndefined(Duration.toNanos(fiber.getRef(Budget)))
          const started = clock.monotonicTimeNanosUnsafe()
          const elapsed = () => clock.monotonicTimeNanosUnsafe() - started
          const past = (extra: bigint) => budget !== undefined && elapsed() + extra > budget
          const state = { attempts: 1, spent: false }
          const spent = (last: E) => {
            state.spent = true
            return Effect.fail(last)
          }
          const next = (delay: number) => {
            state.attempts += 1
            return Effect.catch(attempt, (failure) =>
              busy(failure) ? again(failure, Math.min(delay * 2, LONGEST_PAUSE_MS)) : Effect.fail(failure),
            )
          }
          const again = (last: E, delay: number): Effect.Effect<A, E, R> =>
            past(BigInt(delay) * NANOS_PER_MS)
              ? spent(last)
              : Effect.andThen(
                  pause(Effect.sleep(Duration.millis(delay))),
                  // A pause can run long; no attempt starts once the budget is spent.
                  Effect.suspend(() => (past(0n) ? spent(last) : next(delay))),
                )
          return again(error, FIRST_PAUSE_MS).pipe(
            Effect.onExit((exit) =>
              Effect.catchDefect(
                Effect.suspend(() => warn(exit, Number(elapsed() / NANOS_PER_MS), state, report)),
                () => Effect.void,
              ),
            ),
          )
        })
      : Effect.fail(error),
  )

function warn(
  exit: Exit.Exit<unknown, unknown>,
  waited: number,
  state: { readonly attempts: number; readonly spent: boolean },
  report: { readonly sql: string; readonly client?: object },
) {
  if (waited < REPORT_MS && !state.spent) return Effect.void
  const file = report.client === undefined ? undefined : database(report.client)
  return Effect.logWarning("sqlite lock wait", {
    ...(file === undefined ? {} : { database: basename(file) }),
    waitedMs: waited,
    attempts: state.attempts,
    outcome: Exit.isSuccess(exit)
      ? "acquired"
      : state.spent
        ? "gave up"
        : Exit.hasInterrupts(exit)
          ? "interrupted"
          : "failed",
    sql: Sqlite.excerpt(report.sql),
  })
}

/** The database file a Core SQLite client opened, for the wait warning. */
export function database(client: object): string | undefined {
  const config = (client as { readonly config?: { readonly filename?: unknown } }).config
  return typeof config?.filename === "string" ? config.filename : undefined
}
