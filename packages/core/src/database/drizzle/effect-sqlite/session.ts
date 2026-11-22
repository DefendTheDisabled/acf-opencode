/* oxlint-disable */
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Scope from "effect/Scope"
import type { SqlClient } from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import type { EffectCacheShape } from "drizzle-orm/cache/core/cache-effect"
import type { WithCacheConfig } from "drizzle-orm/cache/core/types"
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors"
import type { EffectLoggerShape } from "drizzle-orm/effect-core/logger"
import type { QueryEffectHKTBase } from "drizzle-orm/effect-core/query-effect"
import { entityKind } from "drizzle-orm/entity"
import type { AnyRelations } from "drizzle-orm/relations"
import type { RelationalQueryMapperConfig } from "drizzle-orm/relations"
import type { Query } from "drizzle-orm/sql/sql"
import type { SQLiteDialect } from "drizzle-orm/sqlite-core/dialect"
import {
  SQLiteEffectPreparedQuery,
  SQLiteEffectSession,
  SQLiteEffectTransaction,
} from "../sqlite-core/effect/session.js"
import { LockWait } from "../../lock-wait.js"
import type { SelectedFieldsOrdered } from "drizzle-orm/sqlite-core/query-builders/select.types"
import type { PreparedQueryConfig, SQLiteExecuteMethod, SQLiteTransactionConfig } from "drizzle-orm/sqlite-core/session"

export interface EffectSQLiteQueryEffectHKT extends QueryEffectHKTBase {
  readonly error: EffectDrizzleQueryError
  readonly context: never
}

/**
 * A SqlClient whose runtime rejects SQL transaction statements (BEGIN/COMMIT/SAVEPOINT) and
 * manages transactions natively instead — Cloudflare Durable Object SQLite. Producers set
 * `transactionStatements: false` (see `database/sqlite.workerd.ts`) and the session delegates
 * to the client's `withTransaction` rather than issuing transaction statements.
 */
export interface NativeTransactionSqlClient extends SqlClient {
  readonly transactionStatements: false
}

export function managesTransactionsNatively(client: SqlClient): client is NativeTransactionSqlClient {
  return (client as SqlClient & { readonly transactionStatements?: boolean }).transactionStatements === false
}

export type EffectSQLiteRunResult = readonly never[]

export interface EffectSQLiteSessionOptions {
  logger: EffectLoggerShape
  cache: EffectCacheShape
  useJitMappers?: boolean
}

export class EffectSQLiteSession<TRelations extends AnyRelations> extends SQLiteEffectSession<
  EffectSQLiteQueryEffectHKT,
  EffectSQLiteRunResult,
  TRelations
> {
  static override readonly [entityKind]: string = "EffectSQLiteSession"

  constructor(
    private client: SqlClient,
    dialect: SQLiteDialect,
    protected relations: TRelations,
    private options: EffectSQLiteSessionOptions,
  ) {
    super(dialect)
  }

  override prepareQuery<T extends PreparedQueryConfig = PreparedQueryConfig>(
    query: Query,
    fields: SelectedFieldsOrdered | undefined,
    executeMethod: SQLiteExecuteMethod,
    customResultMapper?: (rows: unknown[][], mapColumnValue?: (value: unknown) => unknown) => unknown,
    queryMetadata?: {
      type: "select" | "update" | "delete" | "insert"
      tables: string[]
    },
    cacheConfig?: WithCacheConfig,
  ): SQLiteEffectPreparedQuery<T, EffectSQLiteQueryEffectHKT> {
    return new SQLiteEffectPreparedQuery<T, EffectSQLiteQueryEffectHKT>(
      (params, method) => this.execute(query, params, method),
      query,
      this.options.logger,
      this.options.cache,
      queryMetadata,
      cacheConfig,
      fields,
      executeMethod,
      this.options.useJitMappers,
      customResultMapper,
      undefined,
      undefined,
      this.isInTransaction(),
    )
  }

  override prepareRelationalQuery<T extends PreparedQueryConfig = PreparedQueryConfig>(
    query: Query,
    fields: SelectedFieldsOrdered | undefined,
    executeMethod: SQLiteExecuteMethod,
    customResultMapper: (rows: Record<string, unknown>[], mapColumnValue?: (value: unknown) => unknown) => unknown,
    config: RelationalQueryMapperConfig,
  ): SQLiteEffectPreparedQuery<T, EffectSQLiteQueryEffectHKT, true> {
    return new SQLiteEffectPreparedQuery<T, EffectSQLiteQueryEffectHKT, true>(
      (params, method) => this.execute(query, params, method),
      query,
      this.options.logger,
      this.options.cache,
      undefined,
      undefined,
      fields,
      executeMethod,
      this.options.useJitMappers,
      customResultMapper,
      true,
      config,
      this.isInTransaction(),
    )
  }

  // ACF: CP-ocp-120 — a statement refused because another connection holds the database lock runs
  // again after an asynchronous pause instead of holding the JavaScript thread in SQLite's busy wait.
  // Outside a transaction each attempt takes the connection afresh; inside one it stays on the
  // transaction's connection.
  private execute(query: Query, params: unknown[], method: SQLiteExecuteMethod | "values") {
    const statement = this.client.unsafe(query.sql, params)
    const report = { sql: query.sql, client: this.client }
    if (method === "values") return LockWait.retry(statement.values, report).pipe(Effect.withTracerEnabled(false))
    if (method === "get")
      return LockWait.retry(statement.withoutTransform, report).pipe(
        Effect.map((rows) => rows[0]),
        Effect.withTracerEnabled(false),
      )
    return LockWait.retry(statement.withoutTransform, report).pipe(Effect.withTracerEnabled(false))
  }

  private isInTransaction() {
    return Effect.serviceOption(this.client.transactionService).pipe(Effect.map((option) => option._tag === "Some"))
  }

  private executeTransactionStatement(connection: Effect.Success<SqlClient["reserve"]>, query: string) {
    return connection.executeUnprepared(query, [], undefined).pipe(Effect.asVoid)
  }

  private withTransaction<A, E, R>(effect: Effect.Effect<A, E, R>, config: SQLiteTransactionConfig | undefined) {
    if (managesTransactionsNatively(this.client)) return this.client.withTransaction(effect)
    return Effect.uninterruptibleMask((restore) =>
      Effect.withFiber<A, E | SqlError, R>((fiber) => {
        const services = fiber.context
        const connectionOption = Context.getOption(services, this.client.transactionService)
        const run = (connection: Effect.Success<SqlClient["reserve"]>, id: number) =>
          Effect.provideContext(
            restore(effect),
            Context.add(services, this.client.transactionService, [connection, id]),
          ).pipe(
            Effect.exit,
            Effect.flatMap((exit) => {
              const finalize = Exit.isSuccess(exit)
                ? id === 0
                  ? this.executeTransactionStatement(connection, "commit").pipe(
                      // SQLite keeps the transaction open after deferred constraint commit failures.
                      Effect.catch((error) =>
                        this.executeTransactionStatement(connection, "rollback").pipe(
                          Effect.catch(() => Effect.void),
                          Effect.andThen(Effect.fail(error)),
                        ),
                      ),
                    )
                  : this.executeTransactionStatement(connection, `release savepoint effect_sql_${id}`)
                : id === 0
                  ? this.executeTransactionStatement(connection, "rollback")
                  : this.executeTransactionStatement(connection, `rollback to savepoint effect_sql_${id}`).pipe(
                      Effect.andThen(
                        this.executeTransactionStatement(connection, `release savepoint effect_sql_${id}`),
                      ),
                    )

              return finalize.pipe(Effect.flatMap(() => exit))
            }),
          )

        if (connectionOption._tag === "Some") {
          const connection = connectionOption.value[0]
          const id = connectionOption.value[1] + 1
          return this.executeTransactionStatement(connection, `savepoint effect_sql_${id}`).pipe(
            Effect.flatMap(() => run(connection, id)),
          )
        }

        // ACF: CP-ocp-120 - reserving the connection and BEGIN are one attempt. While another
        // connection holds the database lock, a failed attempt closes its own scope, returning the
        // connection so Core's other statements proceed, and the attempt runs again after an
        // asynchronous pause. Only the pauses can be interrupted. An interruption while reserving
        // could land after the connection's permit is taken but before its release is registered,
        // stranding the only connection; one between BEGIN and the transaction's own finalizer would
        // leave a transaction open on it.
        const begin = `begin ${config?.behavior ?? "deferred"}`
        return Scope.make().pipe(
          Effect.flatMap((outer) => {
            const attempt = Scope.fork(outer).pipe(
              Effect.flatMap((scope) =>
                Scope.provide(this.client.reserve, scope).pipe(
                  Effect.tap((connection) => this.executeTransactionStatement(connection, begin)),
                  Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
                ),
              ),
            )
            return LockWait.retry(attempt, { sql: begin, client: this.client }, restore).pipe(
              Effect.flatMap((connection) => run(connection, 0)),
              Effect.onExit((exit) => Scope.close(outer, exit)),
            )
          }),
        )
      }),
    )
  }

  override transaction<A, E, R>(
    transaction: (tx: EffectSQLiteTransaction<TRelations>) => Effect.Effect<A, E, R>,
    config?: SQLiteTransactionConfig,
  ): Effect.Effect<A, E | SqlError, R> {
    const { dialect, relations } = this

    return this.withTransaction(
      Effect.gen({ self: this }, function* () {
        const tx = new EffectSQLiteTransaction<TRelations>(dialect, this, relations)

        return yield* transaction(tx)
      }),
      config,
    )
  }
}

export class EffectSQLiteTransaction<TRelations extends AnyRelations> extends SQLiteEffectTransaction<
  EffectSQLiteQueryEffectHKT,
  EffectSQLiteRunResult,
  TRelations
> {
  static override readonly [entityKind]: string = "EffectSQLiteTransaction"

  override transaction: <A, E, R>(
    transaction: (
      tx: SQLiteEffectTransaction<EffectSQLiteQueryEffectHKT, EffectSQLiteRunResult, TRelations>,
    ) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, SqlError | E, R> = (tx) => this.session.transaction(tx)
}
