// ACF: CP-ocp-113 CP-ocp-114 (one fixture over Core's actual driver and permit, not an alternate SQL layer).
import { Database } from "bun:sqlite"
import { Effect, Scope } from "effect"
import { SqlClient } from "effect/sql"
import { EffectDrizzleSqlite } from "../../../../src/database/drizzle/index.js"
import { sqliteLayer } from "../../../../src/database/sqlite.bun.js"
import type { Busy, ValidatedSnapshot } from "../../../../src/acf/interlink/network/contract.js"

export type Driver = {
  /**
   * Core's one SQLite connection: `inTransaction` is its handle's own flag. The client keeps the handle private, so the
   * flag is read through the connection its `reserve` yields, whose `isTransaction` returns the handle's `inTransaction`.
   */
  native: { readonly inTransaction: boolean }
  observer: Database
  client: SqlClient.SqlClient
  db: Effect.Success<ReturnType<typeof EffectDrizzleSqlite.makeWithDefaults>>
}

/** The client's connection object: @effect/sql-sqlite-bun's carries `isTransaction`, its handle's `inTransaction`. */
const flagged = (value: unknown): value is { isTransaction: () => unknown } =>
  typeof value === "object" && value !== null && "isTransaction" in value && typeof value.isTransaction === "function"

export function withDriver<A, E>(
  filename: string,
  body: (driver: Driver) => Effect.Effect<A, E, Scope.Scope>,
): Promise<A> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* SqlClient.SqlClient
      // The client has one connection (its permit guards it), so the connection `reserve` yields is the one every
      // statement and transaction runs on; reading the flag takes no permit.
      const connection: unknown = yield* Effect.scoped(client.reserve).pipe(Effect.orDie)
      if (!flagged(connection))
        return yield* Effect.die(new Error("The fixture did not receive Core's SQLite connection"))
      const native = {
        get inTransaction(): boolean {
          return connection.isTransaction() === true
        },
      }
      const db = yield* EffectDrizzleSqlite.makeWithDefaults()
      for (const pragma of [
        "journal_mode = WAL",
        "synchronous = NORMAL",
        "busy_timeout = 5000",
        "cache_size = -64000",
        "foreign_keys = ON",
      ])
        yield* db.run(`PRAGMA ${pragma}`)
      yield* db.run(
        "CREATE TABLE IF NOT EXISTS fixture (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES fixture(id) DEFERRABLE INITIALLY DEFERRED)",
      )
      const observer = yield* Effect.acquireRelease(
        Effect.sync(() => new Database(filename)),
        (value) => Effect.sync(() => value.close()),
      )
      return yield* body({ native, client, db, observer })
    }).pipe(Effect.provide(sqliteLayer({ filename })), Effect.scoped),
  )
}

export function committed(driver: Driver): number {
  const row = driver.observer.query<{ count: number }, []>("SELECT count(*) AS count FROM fixture").get()
  if (!row) throw new Error("Independent SQLite observer returned no row")
  return row.count
}

export function permitFree(driver: Driver): boolean {
  const probe = Effect.runFork(driver.client.unsafe("SELECT 1"))
  const free = probe.pollUnsafe() !== undefined
  if (!free) probe.interruptUnsafe()
  return free
}

/** Caller-side C20 composition, tested against Core COMMIT/ROLLBACK rather than a fake callback boundary. */
export function withSnapshot<A>(
  driver: Driver,
  validity: Effect.Effect<ValidatedSnapshot | Busy>,
  body: (snapshot: ValidatedSnapshot) => Effect.Effect<A, unknown>,
  hooks: { afterTransaction?: () => void; beforeRelease?: () => void } = {},
): Effect.Effect<A | Busy> {
  return Effect.scoped(
    Effect.gen(function* () {
      const outer = yield* Scope.Scope
      return yield* driver.db
        .transaction(
          () =>
            Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                const snapshot = yield* validity
                if ("type" in snapshot) return snapshot
                yield* Scope.addFinalizer(
                  outer,
                  Effect.sync(() => {
                    hooks.beforeRelease?.()
                    snapshot.release()
                  }),
                )
                return yield* restore(body(snapshot))
              }),
            ),
          { behavior: "immediate" },
        )
        .pipe(
          Effect.orDie,
          Effect.onExit(() => Effect.sync(() => hooks.afterTransaction?.())),
        )
    }),
  )
}

export type PermitSpan = { start: number; end: number }
/** A single reserve-property observation. It steps no SQL and changes neither the real semaphore nor transaction code. */
export function observePermit(driver: Driver, spans: PermitSpan[]): () => void {
  const reserve = driver.client.reserve
  Object.defineProperty(driver.client, "reserve", {
    configurable: true,
    value: reserve.pipe(
      Effect.tap(() =>
        Effect.gen(function* () {
          const span = { start: performance.now(), end: Number.NaN }
          spans.push(span)
          const scope = yield* Scope.Scope
          yield* Scope.addFinalizer(
            scope,
            Effect.sync(() => {
              span.end = performance.now()
            }),
          )
        }),
      ),
    ),
  })
  return () => Object.defineProperty(driver.client, "reserve", { configurable: true, value: reserve })
}
