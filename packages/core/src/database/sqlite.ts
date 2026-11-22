export * as Sqlite from "./sqlite.js"

import { basename } from "path"
import { Clock, Context, Effect, Fiber, Scope, Semaphore, Stream } from "effect"
import { identity } from "effect/Function"
import { SqlClient, Statement } from "effect/sql"
import type { Borrower, Connection } from "effect/sql/SqlConnection"
import { classifySqliteError, SqlError } from "effect/sql/SqlError"

export class Native extends Context.Service<Native, unknown>()("@opencode/core/database/SqliteNative") {}

export interface ClientConfig {
  readonly spanAttributes?: Record<string, unknown>
  readonly transformResultNames?: (str: string) => string
  readonly transformQueryNames?: (str: string) => string
}

/** A statement that runs at least this long logs a warning. */
export const SLOW_STATEMENT_MS = 1000
const SLOW_STATEMENT_NANOS = BigInt(SLOW_STATEMENT_MS) * 1_000_000n

/** Characters of the statement a slow-statement warning keeps, after collapsing whitespace. */
export const SLOW_STATEMENT_SQL_LENGTH = 200

const SQLITE_BUSY = 5
const SQLITE_BUSY_SNAPSHOT = 517

/**
 * Whether a native SQLite error is BUSY, with any extended code except BUSY_SNAPSHOT: another
 * connection holds a lock that waiting can clear. A stale read snapshot never clears by waiting.
 * bun:sqlite gives the extended code as `errno`, node:sqlite as `errcode`.
 */
export function busy(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false
  const code = "errno" in cause ? cause.errno : "errcode" in cause ? cause.errcode : undefined
  return typeof code === "number" && (code & 0xff) === SQLITE_BUSY && code !== SQLITE_BUSY_SNAPSHOT
}

/**
 * Prepares a statement. Preparing can meet another connection's lock while it reads the schema;
 * only that refusal becomes a SqlError, so the caller can wait and try again. Any other prepare
 * failure still throws, as before.
 */
export function prepare<A>(make: () => A): A | SqlError {
  try {
    return make()
  } catch (cause) {
    if (!busy(cause)) throw cause
    return new SqlError({
      reason: classifySqliteError(cause, { message: "Failed to prepare statement", operation: "prepare" }),
    })
  }
}

/** Steps a prepared statement, turning only the step's own failure into a SqlError. */
export function step<A>(execute: () => A): A | SqlError {
  try {
    return execute()
  } catch (cause) {
    return new SqlError({
      reason: classifySqliteError(cause, { message: "Failed to execute statement", operation: "execute" }),
    })
  }
}

/**
 * Returns a stepped statement's outcome as its Effect, after a warning when it was slow.
 *
 * Drivers execute synchronously on the JavaScript thread, so every fiber in the process waits
 * for the statement. A statement that ran at least `SLOW_STATEMENT_MS` since `started`, read
 * from the fiber's monotonic clock before preparing it, logs the database file name, the
 * duration, the rows it returned (or `failed`) and the start of its SQL. Bound values are never
 * logged. When nothing is slow the cost is a clock lookup and two clock reads.
 *
 * The warning is diagnostic only: a logger defect is dropped so it cannot change the
 * statement's result, such as reporting a committed write or a `BEGIN` as failed. It is
 * enqueued once the statement returns and reaches the log file on the logger's next flush, so
 * a statement still running, or a warning still buffered, when the process is killed is never
 * reported. Only completed statements through these drivers are measured: a prepare that
 * throws for anything but a lock escapes untimed, as before, and the native open-time WAL
 * pragma is not covered.
 */
export function settle<A extends ReadonlyArray<unknown>>(
  filename: string,
  clock: Clock.Clock,
  started: bigint,
  query: string,
  outcome: A | SqlError,
): Effect.Effect<A, SqlError> {
  const result = outcome instanceof SqlError ? Effect.fail(outcome) : Effect.succeed(outcome)
  const elapsed = clock.monotonicTimeNanosUnsafe() - started
  if (elapsed < SLOW_STATEMENT_NANOS) return result
  return Effect.andThen(
    Effect.catchDefect(
      Effect.logWarning("slow sqlite statement", {
        database: basename(filename),
        durationMs: Number(elapsed / 1_000_000n),
        ...(outcome instanceof SqlError ? { failed: true } : { rows: outcome.length }),
        sql: excerpt(query),
      }),
      () => Effect.void,
    ),
    result,
  )
}

/** The start of a statement for a warning: whitespace collapsed, at most `SLOW_STATEMENT_SQL_LENGTH` characters. */
export function excerpt(query: string) {
  const sql = query.replace(/\s+/g, " ").trim()
  return sql.length > SLOW_STATEMENT_SQL_LENGTH ? `${sql.slice(0, SLOW_STATEMENT_SQL_LENGTH)}…` : sql
}

type Run = (
  query: string,
  params?: ReadonlyArray<unknown>,
) => Effect.Effect<ReadonlyArray<Record<string, unknown>>, SqlError>

type RunValues = (
  query: string,
  params?: ReadonlyArray<unknown>,
) => Effect.Effect<ReadonlyArray<ReadonlyArray<unknown>>, SqlError>

export const makeConnection = <Extensions extends object>(run: Run, runValues: RunValues, extensions: Extensions) =>
  identity<Connection & Extensions>({
    execute(query, params, transformRows) {
      return transformRows ? Effect.map(run(query, params), transformRows) : run(query, params)
    },
    executeRaw(query, params) {
      return run(query, params)
    },
    executeValues(query, params) {
      return runValues(query, params)
    },
    executeValuesUnprepared(query, params) {
      return runValues(query, params)
    },
    executeUnprepared(query, params, transformRows) {
      return this.execute(query, params, transformRows)
    },
    executeStream() {
      return Stream.die("executeStream not implemented")
    },
    ...extensions,
  })

export const makeClient = <
  Config extends ClientConfig,
  SqliteConnection extends Connection,
  const TypeId extends string,
  Extensions extends object,
>(
  options: Config,
  connection: SqliteConnection,
  typeId: TypeId,
  extensions: (acquirer: Effect.Effect<SqliteConnection, SqlError, Scope.Scope>) => Extensions,
) =>
  Effect.gen(function* () {
    const semaphore = yield* Semaphore.make(1)
    const acquirer = semaphore.withPermits(1)(Effect.succeed(connection))
    // ACF: CP-ocp-120 - a statement holds the connection until it has run. The acquirer returns the
    // permit as soon as it hands out the connection, so another fiber could BEGIN on this shared
    // connection first, and an autocommit write would land inside that transaction and share its
    // fate. Effect's own SQLite acquirers (makeSqliteAcquirers) lend the connection the same way.
    const borrower: Borrower = (use) => semaphore.withPermit(use(connection))
    const transactionAcquirer = Effect.uninterruptibleMask((restore) => {
      const fiber = Fiber.getCurrent()!
      const scope = Context.getUnsafe(fiber.context, Scope.Scope)
      return Effect.as(
        Effect.tap(restore(semaphore.take(1)), () => Scope.addFinalizer(scope, semaphore.release(1))),
        connection,
      )
    })
    const transformRows = options.transformResultNames
      ? Statement.defaultTransforms(options.transformResultNames).array
      : undefined

    return Object.assign(
      yield* SqlClient.make({
        acquirer,
        borrower,
        compiler: Statement.makeCompilerSqlite(options.transformQueryNames),
        transactionAcquirer,
        driver: "sqlite",
        spanAttributes: [
          ...(options.spanAttributes ? Object.entries(options.spanAttributes) : []),
          ["db.system.name", "sqlite"],
        ],
        transformRows,
      }),
      {
        [typeId]: typeId,
        config: options,
        ...extensions(acquirer),
      },
    ) as SqlClient.SqlClient &
      Record<TypeId, TypeId> & {
        readonly config: Config
        readonly updateValues: never
      } & Extensions
  })
