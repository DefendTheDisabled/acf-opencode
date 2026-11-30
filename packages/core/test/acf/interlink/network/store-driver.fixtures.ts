// ACF: CP-ocp-113 CP-ocp-114 (one fixture over Core's actual driver and permit, not an alternate SQL layer).
import { Database } from "bun:sqlite"
import { Effect, Scope } from "effect"
import { SqlClient } from "effect/sql"
import { EffectDrizzleSqlite } from "../../../../src/database/drizzle/index.js"
import { Sqlite } from "../../../../src/database/sqlite.js"
import { sqliteLayer } from "../../../../src/database/sqlite.bun.js"
import type { Busy, ValidatedSnapshot } from "../../../../src/acf/interlink/network/contract.js"

export type Driver = {
  native: Database
  observer: Database
  client: SqlClient.SqlClient
  db: Effect.Success<ReturnType<typeof EffectDrizzleSqlite.makeWithDefaults>>
}

export function withDriver<A, E>(
  filename: string,
  body: (driver: Driver) => Effect.Effect<A, E, Scope.Scope>,
): Promise<A> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const native = yield* Sqlite.Native
      if (!(native instanceof Database))
        return yield* Effect.die(new Error("The fixture did not receive Core's Bun SQLite handle"))
      const client = yield* SqlClient.SqlClient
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
