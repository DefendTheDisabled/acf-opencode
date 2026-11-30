export * as SlowStatement from "./slow-statement.js"

import { basename } from "path"
import { Clock, Effect, Exit, Scheduler } from "effect"
import type { SqlClient } from "effect/sql"
import type { Connection } from "effect/sql/SqlConnection"

// ACF: V2-71 (CP-ocp-102 row 4). SQLite statements run synchronously on the JavaScript thread that serves every
// session, so while one runs every fiber in the process waits for it. A statement that runs for a second or more
// logs a warning naming it. Upstream's official Effect SQLite drivers (@effect/sql-sqlite-bun/-node) build their
// connection internally and offer no hook around a statement, so the timing wraps the methods of the one connection
// a client shares: every statement, borrowed or inside a transaction, runs through them.

/** A statement that runs at least this long logs a warning. */
export const SLOW_STATEMENT_MS = 1000
const SLOW_STATEMENT_NANOS = BigInt(SLOW_STATEMENT_MS) * 1_000_000n

/** Characters of the statement a warning keeps, after collapsing whitespace. */
export const SLOW_STATEMENT_SQL_LENGTH = 200

/** The start of a statement for a warning: whitespace collapsed, at most `SLOW_STATEMENT_SQL_LENGTH` characters. */
export function excerpt(query: string) {
  const sql = query.replace(/\s+/g, " ").trim()
  return sql.length > SLOW_STATEMENT_SQL_LENGTH ? `${sql.slice(0, SLOW_STATEMENT_SQL_LENGTH)}…` : sql
}

// The connection methods that run a statement. A method that runs another one, as bun's `executeUnprepared` runs
// `execute`, reaches the untimed original, so each statement is timed once.
const methods = ["execute", "executeRaw", "executeValues", "executeValuesUnprepared", "executeUnprepared"] as const

const watched = new WeakSet<object>()

type Run = (query: string, ...rest: ReadonlyArray<unknown>) => Effect.Effect<unknown, unknown>

/**
 * Times every statement `client` runs. Its drivers share one connection through a semaphore (the client's
 * `makeSqliteAcquirers`), so the connection `reserve` hands out is the one every statement runs on; its methods are
 * wrapped in place, once.
 *
 * A statement that ran at least `SLOW_STATEMENT_MS` on the fiber's monotonic clock logs the database file name, the
 * duration, the rows it returned (or `failed`) and the start of its SQL. Bound values are never logged, but SQL
 * literals are, so the log stays private. When nothing is slow the cost is a clock lookup, two clock reads and two
 * context switches. Only the statement's own run is measured: waiting for the connection, and Core's lock wait
 * between attempts (`LockWait`), happen outside it, and the timed region runs with `Scheduler.PreventSchedulerYield`,
 * so no scheduler handoff can let another fiber's work count as this statement's. Opening the database and its
 * open-time pragmas are not covered.
 *
 * The guarantee rests on both drivers running a statement synchronously inside that region: Bun's in one
 * `Effect.withFiber` callback, Node's through a prepare lookup that never waits on another fiber. PreventSchedulerYield
 * stops scheduler yields, not asynchronous waits, so a driver version that awaited inside a statement would make the
 * interval include whatever ran meanwhile. The slow-statement suites run uncontended statements (rows and values on
 * both drivers, a transaction on Bun) with `Effect.runSync`, which fails if their path comes to wait on a Promise.
 * It does not catch an explicit yield (`runSync` runs queued work itself), nor a change in the methods it does not
 * exercise; those need this comment reread against the driver.
 *
 * The warning is diagnostic only: a logger defect is dropped so it cannot change the statement's result, such as
 * reporting a committed write or a `BEGIN` as failed. It is enqueued once the statement returns and reaches the log
 * file on the logger's next flush, so a statement still running, or a warning still buffered, when the process is
 * killed is never reported.
 */
export const watch = (client: SqlClient.SqlClient, filename: string) =>
  Effect.scoped(Effect.map(client.reserve, (connection) => decorate(connection, filename)))

function decorate(connection: Connection, filename: string) {
  if (watched.has(connection)) return
  watched.add(connection)
  const original: Record<string, unknown> = { ...connection }
  const target = connection as unknown as Record<string, unknown>
  for (const name of methods) {
    const run = original[name]
    if (typeof run !== "function") continue
    target[name] = (query: string, ...rest: ReadonlyArray<unknown>) =>
      timed(filename, query, (run as Run).apply(original, [query, ...rest]))
  }
}

const timed = <A, E>(filename: string, query: string, statement: Effect.Effect<A, E>) =>
  Effect.withFiber<A, E>((fiber) => {
    const clock = fiber.getRef(Clock.Clock)
    const started = clock.monotonicTimeNanosUnsafe()
    return Effect.onExit(statement, (exit) => {
      const elapsed = clock.monotonicTimeNanosUnsafe() - started
      if (elapsed < SLOW_STATEMENT_NANOS) return Effect.void
      return Effect.catchDefect(
        Effect.suspend(() =>
          Effect.logWarning("slow sqlite statement", {
            database: basename(filename),
            durationMs: Number(elapsed / 1_000_000n),
            ...(Exit.isSuccess(exit) ? rows(exit.value) : { failed: true }),
            sql: excerpt(query),
          }),
        ),
        () => Effect.void,
      )
    })
    // No scheduler handoff between the two clock reads; this holds only while the statement runs synchronously.
  }).pipe(Effect.provideService(Scheduler.PreventSchedulerYield, true))

// node:sqlite's raw run of a statement without columns returns its change count, not rows.
const rows = (value: unknown) => (Array.isArray(value) ? { rows: value.length } : {})
