export * as LockWait from "./lock-wait.js"

import { basename } from "path"
import { Clock, Context, Duration, Effect } from "effect"
import { SqlError } from "effect/sql/SqlError"
import { Sqlite } from "./sqlite.js"

// ACF: CP-ocp-120. SQLite statements run synchronously on the JavaScript thread that serves every
// session, so SQLite's own busy wait holds that thread for as long as another connection keeps the
// database locked: with a 5 s busy_timeout a single lock froze every session for 5 s and then ended
// the turn that hit it. Each statement now waits only briefly inside SQLite; the rest of the wait
// happens here, asynchronously, between attempts.

/** How long one statement waits inside SQLite, holding the thread, for another connection's lock. */
export const ATTEMPT_MS = 25

/** How long one database operation waits for a lock in total before it fails with the lock error. */
export const Budget = Context.Reference<Duration.Duration>("@opencode/core/database/LockWaitBudget", {
  defaultValue: () => Duration.seconds(30),
})

/** A wait at least this long logs one warning when the operation succeeds; one that gives up always does. */
export const REPORT_MS = 1000

const FIRST_PAUSE_MS = 10
const LONGEST_PAUSE_MS = 250

const SQLITE_BUSY = 5
const SQLITE_BUSY_SNAPSHOT = 517

/**
 * Whether waiting can clear this failure: SQLite's BUSY, with any extended code except
 * BUSY_SNAPSHOT. A stale read snapshot never clears by waiting, and LOCKED is a conflict inside
 * this connection. Both drivers keep the native error as the cause: bun:sqlite gives the extended
 * code as `errno`, node:sqlite as `errcode`.
 */
export function busy(error: unknown): boolean {
  const cause = error instanceof SqlError ? error.reason.cause : error
  if (typeof cause !== "object" || cause === null) return false
  const code = "errno" in cause ? cause.errno : "errcode" in cause ? cause.errcode : undefined
  return typeof code === "number" && (code & 0xff) === SQLITE_BUSY && code !== SQLITE_BUSY_SNAPSHOT
}

/**
 * Runs `attempt`, and while it fails because another connection holds the database lock, runs it
 * again after a pause that starts at 10 ms and doubles up to 250 ms, until it succeeds, fails
 * otherwise, or the next pause would pass the `Budget`; then the last failure is returned unchanged.
 * Nothing extra runs until the first failure. `attempt` must leave nothing behind when it fails:
 * a statement that SQLite refused for a lock changed nothing.
 *
 * `pause` wraps each pause, so a caller inside an uninterruptible region can let only the pauses
 * be interrupted.
 */
export const retry = <A, E, R>(
  attempt: Effect.Effect<A, E, R>,
  report: { readonly sql: string; readonly client?: object },
  pause: <X, Y, Z>(effect: Effect.Effect<X, Y, Z>) => Effect.Effect<X, Y, Z> = (effect) => effect,
): Effect.Effect<A, E, R> =>
  Effect.catch(attempt, (error) =>
    busy(error)
      ? Effect.withFiber((fiber) => {
          const clock = fiber.getRef(Clock.Clock)
          const budget = Duration.toMillis(fiber.getRef(Budget))
          const started = clock.currentTimeMillisUnsafe()
          const state = { attempts: 1 }
          const again = (delay: number): Effect.Effect<A, E, R> =>
            clock.currentTimeMillisUnsafe() - started + delay > budget
              ? Effect.fail(error)
              : pause(Effect.sleep(Duration.millis(delay))).pipe(
                  Effect.andThen(
                    Effect.suspend(() => {
                      state.attempts += 1
                      return attempt
                    }),
                  ),
                  Effect.catch((next) =>
                    busy(next) ? again(Math.min(delay * 2, LONGEST_PAUSE_MS)) : Effect.fail(next),
                  ),
                )
          return again(FIRST_PAUSE_MS).pipe(
            Effect.onExit((exit) => {
              const waited = clock.currentTimeMillisUnsafe() - started
              if (waited < REPORT_MS && exit._tag === "Success") return Effect.void
              const file = report.client === undefined ? undefined : database(report.client)
              return Effect.catchDefect(
                Effect.logWarning("sqlite lock wait", {
                  ...(file === undefined ? {} : { database: basename(file) }),
                  waitedMs: waited,
                  attempts: state.attempts,
                  outcome: exit._tag === "Success" ? "acquired" : "gave up",
                  sql: Sqlite.excerpt(report.sql),
                }),
                () => Effect.void,
              )
            }),
          )
        })
      : Effect.fail(error),
  )

/** The database file a Core SQLite client opened, for the wait warning. */
export function database(client: object): string | undefined {
  const config = (client as { readonly config?: { readonly filename?: unknown } }).config
  return typeof config?.filename === "string" ? config.filename : undefined
}
