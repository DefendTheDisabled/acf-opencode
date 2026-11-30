import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { Database as BunDatabase } from "bun:sqlite"
import { Clock, Deferred, Effect, Fiber, Logger, Scheduler } from "effect"
import { SqlClient } from "effect/sql"
import { SqlError } from "effect/sql/SqlError"
import { SlowStatement } from "@opencode/core/database/slow-statement"
import { tmpdir } from "./fixture/tmpdir"

// ACF: the Bun driver runs here. The official Node client does not load inside `bun test` on every platform, so
// one loader failure would stop every check in this file; Core's Node driver is checked on Node itself, by
// database-node-driver.test.ts.
const bunDriver = await import("@opencode/core/database/sqlite.bun")

// Each read of this clock's monotonic time moves it forward by `stepMs`, so one statement,
// which the driver times with two reads, appears to take exactly `stepMs`.
function stepping(stepMs: number): Clock.Clock {
  const ticks = { now: 0n }
  const monotonicTimeNanosUnsafe = () => (ticks.now += BigInt(stepMs) * 1_000_000n)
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

const timed = <A, E, R>(stepMs: number, statement: Effect.Effect<A, E, R>) =>
  Effect.provideService(statement, Clock.Clock, stepping(stepMs))

describe.each([{ name: "bun", layer: bunDriver.sqliteLayer }])("sqlite slow statements ($name)", (driver) => {
  // A throwing sink stands for a broken logger: the warning must never change a statement's result.
  const run = <A, E>(
    effect: Effect.Effect<A, E, SqlClient.SqlClient>,
    options: { readonly filename?: string; readonly sink?: "record" | "throw" } = {},
  ) => {
    const warnings: unknown[] = []
    const logger = Logger.make((entry) => {
      if (entry.logLevel !== "Warn") return
      warnings.push(entry.message)
      if (options.sink === "throw") throw new Error("warning sink failed")
    })
    return Effect.runPromise(
      effect.pipe(
        Effect.provide(driver.layer({ filename: options.filename ?? ":memory:" })),
        Effect.provide(Logger.layer([logger])),
        Effect.scoped,
      ),
    ).then((result) => ({ result, warnings }))
  }

  test("warns at one second with the database, duration, row count and statement", async () => {
    expect(SlowStatement.SLOW_STATEMENT_MS).toBe(1000)
    const outcome = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        return yield* timed(1500, sql`SELECT 1 AS one UNION ALL SELECT 2`)
      }),
    )
    expect(outcome.result).toEqual([{ one: 1 }, { one: 2 }])
    expect(outcome.warnings).toEqual([
      [
        "slow sqlite statement",
        { database: ":memory:", durationMs: 1500, rows: 2, sql: "SELECT 1 AS one UNION ALL SELECT 2" },
      ],
    ])
  })

  test("stays silent below the threshold and warns from it", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* timed(1, sql`SELECT 1`)
        yield* timed(999, sql`SELECT 2`)
        yield* timed(1000, sql`SELECT 3`)
      }),
    )
    expect(outcome.warnings).toHaveLength(1)
    expect(outcome.warnings[0]).toMatchObject(["slow sqlite statement", { durationMs: 1000, sql: "SELECT 3" }])
  })

  test("names a file database by its file name only", async () => {
    await using tmp = await tmpdir()
    const outcome = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* timed(1500, sql`SELECT 1`)
      }),
      { filename: join(tmp.path, "slow.db") },
    )
    expect(outcome.warnings).toMatchObject([["slow sqlite statement", { database: "slow.db" }]])
  })

  test("times value queries too", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        return yield* timed(1500, sql`SELECT 1, 2 UNION ALL SELECT 3, 4 UNION ALL SELECT 5, 6`.values)
      }),
    )
    expect(outcome.result).toEqual([
      [1, 2],
      [3, 4],
      [5, 6],
    ])
    expect(outcome.warnings).toMatchObject([["slow sqlite statement", { durationMs: 1500, rows: 3 }]])
  })

  // ACF: V2-71 on the official drivers. Each of the connection's statement methods is timed: raw, unprepared and
  // unprepared values reach the connection through methods of their own.
  test("times raw and unprepared statements too", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        return {
          raw: yield* timed(1500, sql`SELECT 1 AS one`.raw),
          unprepared: yield* timed(1500, sql`SELECT 2 AS two`.unprepared),
          valuesUnprepared: yield* timed(1500, sql`SELECT 3, 4`.valuesUnprepared),
        }
      }),
    )
    expect(outcome.result).toEqual({ raw: [{ one: 1 }], unprepared: [{ two: 2 }], valuesUnprepared: [[3, 4]] })
    expect(outcome.warnings).toEqual([
      ["slow sqlite statement", { database: ":memory:", durationMs: 1500, rows: 1, sql: "SELECT 1 AS one" }],
      ["slow sqlite statement", { database: ":memory:", durationMs: 1500, rows: 1, sql: "SELECT 2 AS two" }],
      ["slow sqlite statement", { database: ":memory:", durationMs: 1500, rows: 1, sql: "SELECT 3, 4" }],
    ])
  })

  test("collapses whitespace and truncates the statement to its first 200 characters", async () => {
    const columns = Array.from({ length: 80 }, (_, index) => `${index} AS c${index}`)
    const outcome = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* timed(1500, sql.unsafe(`SELECT\n  ${columns.join(",\n  ")}`))
      }),
    )
    const expected = `SELECT ${columns.join(", ")}`
    expect(expected.length).toBeGreaterThan(SlowStatement.SLOW_STATEMENT_SQL_LENGTH)
    expect(outcome.warnings).toMatchObject([
      ["slow sqlite statement", { sql: `${expected.slice(0, SlowStatement.SLOW_STATEMENT_SQL_LENGTH)}…` }],
    ])
  })

  // The bound value stays out of the warning: only the statement text with its placeholders is logged.
  test("warns for a slow statement that fails and still fails it", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TABLE item (id INTEGER PRIMARY KEY)`
        yield* sql`INSERT INTO item (id) VALUES (${1})`
        return yield* timed(1500, sql`INSERT INTO item (id) VALUES (${1})`).pipe(Effect.flip)
      }),
    )
    expect(outcome.result).toBeInstanceOf(SqlError)
    expect(outcome.warnings).toEqual([
      [
        "slow sqlite statement",
        { database: ":memory:", durationMs: 1500, failed: true, sql: "INSERT INTO item (id) VALUES (?)" },
      ],
    ])
  })

  test("a failing warning sink leaves a slow write's success and a slow failure's error intact", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TABLE item (id INTEGER PRIMARY KEY)`
        const inserted = yield* timed(1500, sql`INSERT INTO item (id) VALUES (${1}) RETURNING id`)
        const duplicate = yield* timed(1500, sql`INSERT INTO item (id) VALUES (${1})`).pipe(Effect.flip)
        return { inserted, duplicate, stored: yield* sql`SELECT id FROM item` }
      }),
      { sink: "throw" },
    )
    expect(outcome.warnings).toHaveLength(2)
    expect(outcome.result.inserted).toEqual([{ id: 1 }])
    expect(outcome.result.duplicate).toBeInstanceOf(SqlError)
    expect(outcome.result.stored).toEqual([{ id: 1 }])
  })

  test("a failing warning sink on a slow transaction leaves the connection usable", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TABLE item (id INTEGER PRIMARY KEY)`
        yield* timed(1500, sql.withTransaction(sql`INSERT INTO item (id) VALUES (${1})`))
        yield* sql.withTransaction(sql`INSERT INTO item (id) VALUES (${2})`)
        return yield* sql`SELECT id FROM item ORDER BY id`
      }),
      { sink: "throw" },
    )
    expect(outcome.warnings.length).toBeGreaterThan(0)
    expect(outcome.result).toEqual([{ id: 1 }, { id: 2 }])
  })

  // ACF: V2-71 on the official drivers. The timing wraps the connection's own methods, so a statement that a
  // driver runs through another (bun's executeUnprepared runs execute) is still timed once.
  test("times each statement of a transaction once, BEGIN and COMMIT included", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TABLE item (id INTEGER PRIMARY KEY)`
        yield* timed(1500, sql.withTransaction(sql`INSERT INTO item (id) VALUES (${1})`))
      }),
    )
    expect(outcome.warnings).toEqual([
      ["slow sqlite statement", expect.objectContaining({ durationMs: 1500, sql: "BEGIN IMMEDIATE" })],
      ["slow sqlite statement", expect.objectContaining({ durationMs: 1500, sql: "INSERT INTO item (id) VALUES (?)" })],
      ["slow sqlite statement", expect.objectContaining({ durationMs: 1500, sql: "COMMIT" })],
    ])
  })

  // ACF: V2-71. The warning names the statement that held the thread, so a scheduler handoff while the statement is
  // timed must not let other fibers' work count as its own. The handoff here costs 1.5 s on the controlled clock, at
  // every point of the statement's first 40 operations; native work that takes the time still warns.
  test("does not count other fibers' work at a scheduler handoff", async () => {
    const clock = { ms: 0 }
    const manual: Clock.Clock = {
      currentTimeMillisUnsafe: () => Date.now(),
      currentTimeMillis: Effect.sync(() => Date.now()),
      currentTimeNanosUnsafe: () => BigInt(Date.now()) * 1_000_000n,
      currentTimeNanos: Effect.sync(() => BigInt(Date.now()) * 1_000_000n),
      monotonicTimeNanosUnsafe: () => BigInt(clock.ms) * 1_000_000n,
      monotonicTimeNanos: Effect.sync(() => BigInt(clock.ms) * 1_000_000n),
      sleep: () => Effect.void,
    }
    class Handoff extends Scheduler.MixedScheduler {
      armed: { id: number; remaining: number } | undefined
      handoffs = 0
      override shouldYield(fiber: Fiber.Fiber<unknown, unknown>) {
        const armed = this.armed
        if (armed?.id === fiber.id) {
          armed.remaining -= 1
          if (armed.remaining === 0) {
            this.armed = undefined
            this.handoffs += 1
            fiber.currentDispatcher.scheduleTask(() => (clock.ms += 1500), 0)
            return true
          }
        }
        return super.shouldYield(fiber)
      }
    }
    const scheduler = new Handoff()
    const original = BunDatabase.prototype.query
    const outcome = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        for (const offset of Array.from({ length: 40 }, (_, index) => index + 1)) {
          yield* Effect.withFiber((fiber) => {
            scheduler.armed = { id: fiber.id, remaining: offset }
            return sql`SELECT ${offset} AS handoff`
          })
          scheduler.armed = undefined
        }
        const handoffs = yield* Effect.sync(() => scheduler.handoffs)
        // The positive control: preparing the statement itself takes the time.
        BunDatabase.prototype.query = function (this: BunDatabase, query: string) {
          if (query.includes("AS native")) clock.ms += 1500
          return original.call(this, query)
        } as typeof original
        yield* sql`SELECT 1 AS native`
        BunDatabase.prototype.query = original
        return handoffs
      }).pipe(Effect.provideService(Clock.Clock, manual), Effect.provideService(Scheduler.Scheduler, scheduler)),
    ).finally(() => {
      BunDatabase.prototype.query = original
    })
    // The sweep hands off at many points; inside the timed region none can land.
    expect(outcome.result).toBeGreaterThan(10)
    expect(outcome.warnings).toEqual([
      ["slow sqlite statement", { database: ":memory:", durationMs: 1500, rows: 1, sql: "SELECT 1 AS native" }],
    ])
  })

  // ACF: V2-71. The handoff guarantee above holds only while a statement runs synchronously inside the timed region
  // (PreventSchedulerYield stops yields, not asynchronous waits). `Effect.runSync` refuses an effect that waits on a
  // Promise, so this fails if an uncontended statement's path, the timed region included, comes to wait on one:
  // reread the timing before trusting its warnings again. It does not catch an explicit yield, which runSync runs.
  test("runs an uncontended statement synchronously, which the timing relies on", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const context = yield* Effect.context<SqlClient.SqlClient>()
        const statement = (effect: Effect.Effect<unknown, unknown, SqlClient.SqlClient>) =>
          Effect.runSync(Effect.provideContext(effect, context))
        return {
          rows: statement(sql`SELECT 1 AS one`),
          values: statement(sql`SELECT 2, 3`.values),
          transaction: statement(sql.withTransaction(sql`SELECT 4 AS four`)),
        }
      }),
    )
    expect(outcome.result).toEqual({ rows: [{ one: 1 }], values: [[2, 3]], transaction: [{ four: 4 }] })
  })

  // ACF: V2-71. Only the statement's own run holds the thread; waiting for the connection, which another fiber's
  // transaction holds, does not. Time moves here only while the statement waits, so a statement timed from before
  // its wait would warn.
  test("does not count waiting for the connection", async () => {
    const clock = { ms: 0 }
    const manual: Clock.Clock = {
      currentTimeMillisUnsafe: () => Date.now(),
      currentTimeMillis: Effect.sync(() => Date.now()),
      currentTimeNanosUnsafe: () => BigInt(Date.now()) * 1_000_000n,
      currentTimeNanos: Effect.sync(() => BigInt(Date.now()) * 1_000_000n),
      monotonicTimeNanosUnsafe: () => BigInt(clock.ms) * 1_000_000n,
      monotonicTimeNanos: Effect.sync(() => BigInt(clock.ms) * 1_000_000n),
      sleep: () => Effect.void,
    }
    const outcome = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const holder = yield* Effect.forkChild(
          sql.withTransaction(Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))),
        )
        yield* Deferred.await(started)
        const waiting = yield* Effect.forkChild(sql`SELECT 1 AS one`, { startImmediately: true })
        clock.ms += 5000
        // The statement was still waiting for the connection while the time passed.
        const queued = waiting.pollUnsafe() === undefined
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(holder)
        return { queued, rows: yield* Fiber.join(waiting) }
      }).pipe(Effect.provideService(Clock.Clock, manual)),
    )
    expect(outcome.result).toEqual({ queued: true, rows: [{ one: 1 }] })
    expect(outcome.warnings).toEqual([])
  })
})
