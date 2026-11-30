export * as LockWait from "./lock-wait.js"

import { basename } from "path"
import { Clock, Context, Duration, Effect, Exit, Option } from "effect"
import { SqlError } from "effect/sql/SqlError"
import { SlowStatement } from "./slow-statement.js"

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

const SQLITE_BUSY = 5
const SQLITE_BUSY_SNAPSHOT = 517

// Clients whose database is in WAL mode with the short busy timeout. In WAL a reader never blocks a
// writer's COMMIT and a refused statement changes nothing, so waiting and trying again is safe; any
// other client keeps SQLite's own wait and is never retried.
const waiting = new WeakSet<object>()

/** Lets `retry` and `transaction` wait for locks on this client. Call only once its database is in WAL mode. */
export function enable(client: object) {
  waiting.add(client)
}

/**
 * Whether waiting can clear this failure: SQLite's BUSY, with any extended code except
 * BUSY_SNAPSHOT. A stale read snapshot never clears by waiting, and LOCKED is a conflict inside
 * this connection. Both drivers keep the native error as the cause; bun:sqlite gives the extended
 * code as `errno`, node:sqlite as `errcode`. (The drivers' own `resultCode` reads only the error of
 * the runtime's driver, and Bun can run both.)
 */
export function busy(error: unknown): boolean {
  const cause = error instanceof SqlError ? error.reason.cause : error
  if (typeof cause !== "object" || cause === null) return false
  const code = "errno" in cause ? cause.errno : "errcode" in cause ? cause.errcode : undefined
  return typeof code === "number" && (code & 0xff) === SQLITE_BUSY && code !== SQLITE_BUSY_SNAPSHOT
}

interface Report {
  /** The statement the wait is for, or how to name it: read only while reporting, where a fault is dropped. */
  readonly sql: string | (() => string)
  readonly client?: object
}

interface Wait {
  attempts: number
  spent: boolean
  began: boolean
  readonly elapsed: () => bigint
}

const enabled = (report: Report) => report.client === undefined || waiting.has(report.client)

/**
 * Runs `attempt`, and while it fails because another connection holds the database lock, runs it
 * again after a pause that starts at 10 ms and doubles up to 250 ms. It stops when the attempt
 * succeeds or fails otherwise, or when the `Budget` would be passed before another attempt could
 * start; then the latest failure is returned unchanged. Time is the fiber clock's monotonic time.
 * Nothing extra runs until the first failure, and a `client` not enabled for waiting is never
 * retried. `attempt` must leave nothing behind when it fails: a statement that SQLite refused for
 * a lock changed nothing. The pauses are as interruptible as the caller. The wait warning can never
 * change the result.
 */
export const retry = <A, E, R>(attempt: Effect.Effect<A, E, R>, report: Report): Effect.Effect<A, E, R> =>
  Effect.catch(attempt, (error) => (enabled(report) && busy(error) ? wait(() => attempt, error, report) : Effect.fail(error)))

/**
 * Starts a transaction with `start(body)` and, while it fails before `body` begins because another
 * connection holds the database lock, starts it again as `retry` does. Before the body there is
 * only taking the connection and BEGIN, and a client's transaction that fails there gives the
 * connection back, so Core's other statements go on during the pauses. The wait ends when the body
 * begins and is reported then, inside the transaction. A failure after that, the body's or COMMIT's,
 * is returned as it is: the body may have done things a second run would repeat.
 */
export const transaction = <A, E, R, E2, R2>(
  start: (body: Effect.Effect<A, E, R>) => Effect.Effect<A, E2, R2>,
  body: Effect.Effect<A, E, R>,
  report: Report,
): Effect.Effect<A, E2, R2> =>
  Effect.suspend(() => {
    const first = { began: false }
    const marked = Effect.suspend(() => {
      first.began = true
      return body
    })
    return Effect.catch(start(marked), (error) =>
      !first.began && enabled(report) && busy(error)
        ? wait(
            (state) =>
              start(
                Effect.suspend(() => {
                  state.began = true
                  return Effect.andThen(safely(() => warn("acquired", state, report)), body)
                }),
              ),
            error,
            report,
          )
        : Effect.fail(error),
    )
  })

function wait<A, E, R>(attempt: (state: Wait) => Effect.Effect<A, E, R>, error: E, report: Report) {
  return Effect.withFiber<A, E, R>((fiber) => {
    const clock = fiber.getRef(Clock.Clock)
    // An infinite budget never runs out.
    const budget = Option.getOrUndefined(Duration.toNanos(fiber.getRef(Budget)))
    const started = clock.monotonicTimeNanosUnsafe()
    const state: Wait = { attempts: 1, spent: false, began: false, elapsed: () => clock.monotonicTimeNanosUnsafe() - started }
    const past = (extra: bigint) => budget !== undefined && state.elapsed() + extra > budget
    const spent = (last: E) => {
      state.spent = true
      return Effect.fail(last)
    }
    const next = (delay: number) => {
      state.attempts += 1
      return Effect.catch(attempt(state), (failure) =>
        // Once a transaction's body has begun, its failure is the body's, never a wait's.
        !state.began && busy(failure) ? again(failure, Math.min(delay * 2, LONGEST_PAUSE_MS)) : Effect.fail(failure),
      )
    }
    const again = (last: E, delay: number): Effect.Effect<A, E, R> =>
      past(BigInt(delay) * NANOS_PER_MS)
        ? spent(last)
        : Effect.andThen(
            Effect.sleep(Duration.millis(delay)),
            // A pause can run long; no attempt starts once the budget is spent.
            Effect.suspend(() => (past(0n) ? spent(last) : next(delay))),
          )
    return again(error, FIRST_PAUSE_MS).pipe(
      // A transaction whose body began reported its wait then.
      Effect.onExit((exit) => (state.began ? Effect.void : safely(() => warn(outcome(exit, state), state, report)))),
    )
  })
}

const outcome = (exit: Exit.Exit<unknown, unknown>, state: Wait) =>
  Exit.isSuccess(exit) ? "acquired" : state.spent ? "gave up" : Exit.hasInterrupts(exit) ? "interrupted" : "failed"

// The wait warning is diagnostic only: a fault in it, such as a client whose config cannot be read, is dropped.
const safely = (report: () => Effect.Effect<void>) => Effect.catchDefect(Effect.suspend(report), () => Effect.void)

function warn(outcome: string, state: Wait, report: Report) {
  const waited = Number(state.elapsed() / NANOS_PER_MS)
  if (waited < REPORT_MS && !state.spent) return Effect.void
  const file = report.client === undefined ? undefined : database(report.client)
  return Effect.logWarning("sqlite lock wait", {
    ...(file === undefined ? {} : { database: basename(file) }),
    waitedMs: waited,
    attempts: state.attempts,
    outcome,
    sql: SlowStatement.excerpt(typeof report.sql === "function" ? report.sql() : report.sql),
  })
}

/** The database file a Core SQLite client opened, for the wait warning. */
export function database(client: object): string | undefined {
  const config = (client as { readonly config?: { readonly filename?: unknown } }).config
  return typeof config?.filename === "string" ? config.filename : undefined
}
