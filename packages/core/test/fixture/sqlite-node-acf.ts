// ACF: bundled for Node by database-node-driver.test.ts and run with `node`, so the official node:sqlite client runs
// where Core's Node build runs it (it does not load inside `bun test` on every platform). Prints one JSON line.
//
// shape: two statements with the same SQL inside one transaction, with a scheduler yield forced right after the
// first one's `.values` has set its statement's return-arrays flag (V2-92 base move; the client's prepared cache
// shares that statement). `core` is Core's `sqliteLayer`; `cached` is the official client with its default cache,
// the control that must show the wrong shapes.
// slow: the slow-statement warnings Core's layer logs on a clock that moves one step per read (V2-71).
import { DatabaseSync } from "node:sqlite"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Clock, Effect, Layer, Logger, Scheduler } from "effect"
import { SqlClient } from "effect/sql"
import { sqliteLayer } from "../../src/database/sqlite.node"

const query = "SELECT ? AS probe"
const plain = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown

const statementPrototype = (() => {
  const native = new DatabaseSync(":memory:")
  const prototype = Object.getPrototypeOf(native.prepare("SELECT 1")) as { setReturnArrays: (flag: boolean) => void }
  native.close()
  return prototype
})()

// The rival statement runs on the same transaction's connection while the first one is parked at the forced yield.
const shape = async (layer: Layer.Layer<SqlClient.SqlClient>, rival: "values" | "object") => {
  const state = { id: -1, pending: false, ran: false, rival: undefined as unknown, task: undefined as unknown }
  const context = { value: undefined as unknown }
  class Boundary extends Scheduler.MixedScheduler {
    override shouldYield(fiber: Parameters<Scheduler.MixedScheduler["shouldYield"]>[0]) {
      if (!(fiber.id === state.id && state.pending)) return super.shouldYield(fiber)
      state.pending = false
      state.id = -1
      fiber.currentDispatcher.scheduleTask(() => {
        state.ran = true
        state.rival = Effect.runSync(
          Effect.provideContext(state.task as Effect.Effect<unknown>, context.value as never),
        )
      }, 0)
      return true
    }
  }
  const original = statementPrototype.setReturnArrays
  statementPrototype.setReturnArrays = function (this: unknown, flag: boolean) {
    const result = original.call(this, flag)
    if (flag && state.id !== -1) state.pending = true
    return result
  }
  try {
    return await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql.unsafe(query, [0]).values
            context.value = yield* Effect.context()
            const other = sql.unsafe(query, [2])
            state.task = rival === "values" ? other.values : other.withoutTransform
            const primary = yield* Effect.withFiber((fiber) => {
              state.id = fiber.id
              return sql.unsafe(query, [1]).values
            })
            state.id = -1
            return plain({ primary, rival: state.rival, ran: state.ran })
          }),
        )
      }).pipe(Effect.provide(layer), Effect.provideService(Scheduler.Scheduler, new Boundary())),
    )
  } finally {
    statementPrototype.setReturnArrays = original
  }
}

// How many times the same SQL is natively prepared over three runs. Core's layer turns the client's prepared cache
// off, so each run prepares it again; the official default prepares it once. This does not depend on how the
// statements are timed: the shape check above alone cannot show the cache is off, since the slow-statement timing
// keeps the forced yield out of a statement.
const prepares = async (layer: Layer.Layer<SqlClient.SqlClient>) => {
  const prototype = DatabaseSync.prototype as unknown as { prepare: (sql: string, ...rest: unknown[]) => unknown }
  const original = prototype.prepare
  const count = { value: 0 }
  prototype.prepare = function (this: unknown, sql: string, ...rest: unknown[]) {
    if (sql === query) count.value += 1
    return original.call(this, sql, ...rest)
  }
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe(query, [1]).values
        yield* sql.unsafe(query, [2]).withoutTransform
        yield* sql.unsafe(query, [3]).values
      }).pipe(Effect.provide(layer)),
    )
    return count.value
  } finally {
    prototype.prepare = original
  }
}

// Each read of this clock's monotonic time moves it forward 1.5 s, so one timed statement takes exactly 1,500 ms.
const stepping = (): Clock.Clock => {
  const ticks = { now: 0n }
  const monotonicTimeNanosUnsafe = () => (ticks.now += 1_500_000_000n)
  return {
    currentTimeMillisUnsafe: () => Date.now(),
    currentTimeMillis: Effect.sync(() => Date.now()),
    currentTimeNanosUnsafe: () => BigInt(Date.now()) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(Date.now()) * 1_000_000n),
    monotonicTimeNanosUnsafe,
    monotonicTimeNanos: Effect.sync(monotonicTimeNanosUnsafe),
    sleep: () => Effect.void,
  }
}

const slow = async () => {
  const warnings: unknown[] = []
  const logger = Logger.make((entry) => {
    if (entry.logLevel === "Warn") warnings.push(entry.message)
  })
  const timed = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provideService(effect, Clock.Clock, stepping())
  const results = await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`CREATE TABLE item (id INTEGER PRIMARY KEY)`
      const rows = yield* timed(sql`SELECT 1 AS one UNION ALL SELECT 2`)
      const values = yield* timed(sql`SELECT 3, 4`.values)
      const raw = yield* timed(sql`SELECT 5 AS five`.raw)
      const valuesUnprepared = yield* timed(sql`SELECT 6, 7`.valuesUnprepared)
      yield* timed(sql.withTransaction(sql`INSERT INTO item (id) VALUES (${1})`))
      const failed = yield* timed(sql`INSERT INTO item (id) VALUES (${1})`).pipe(Effect.flip)
      // The timing relies on a statement running synchronously; Effect.runSync refuses one that waits on a Promise.
      const context = yield* Effect.context<SqlClient.SqlClient>()
      const sync = {
        rows: Effect.runSync(Effect.provideContext(sql`SELECT 8 AS eight`, context)),
        values: Effect.runSync(Effect.provideContext(sql`SELECT 9, 10`.values, context)),
      }
      return plain({ rows, values, raw, valuesUnprepared, failed: failed._tag, sync })
    }).pipe(Effect.provide(sqliteLayer({ filename: ":memory:" })), Effect.provide(Logger.layer([logger]))),
  )
  return { results, warnings: plain(warnings) }
}

const cached = SqliteClient.layer({ filename: ":memory:" }).pipe(Layer.orDie)
const core = sqliteLayer({ filename: ":memory:" })
console.log(
  JSON.stringify({
    runtime: `${process.release.name} ${process.version}`,
    shape: {
      core: { object: await shape(core, "object"), values: await shape(core, "values") },
      cached: { object: await shape(cached, "object"), values: await shape(cached, "values") },
    },
    prepares: { core: await prepares(core), cached: await prepares(cached) },
    slow: await slow(),
  }),
)
