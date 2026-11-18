import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { Clock, Effect, Logger } from "effect"
import { SqlClient } from "effect/sql"
import { SqlError } from "effect/sql/SqlError"
import { Sqlite } from "@opencode/core/database/sqlite"
import { tmpdir } from "./fixture/tmpdir"

// Both drivers export `sqliteLayer`; Bun also provides node:sqlite, so both run here.
const bunDriver = await import("@opencode/core/database/sqlite.bun")
const nodeDriver = await import("@opencode/core/database/sqlite.node")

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

describe.each([
  { name: "bun", layer: bunDriver.sqliteLayer },
  { name: "node", layer: nodeDriver.sqliteLayer },
])("sqlite slow statements ($name)", (driver) => {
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
    expect(Sqlite.SLOW_STATEMENT_MS).toBe(1000)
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

  test("collapses whitespace and truncates the statement to its first 200 characters", async () => {
    const columns = Array.from({ length: 80 }, (_, index) => `${index} AS c${index}`)
    const outcome = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* timed(1500, sql.unsafe(`SELECT\n  ${columns.join(",\n  ")}`))
      }),
    )
    const expected = `SELECT ${columns.join(", ")}`
    expect(expected.length).toBeGreaterThan(Sqlite.SLOW_STATEMENT_SQL_LENGTH)
    expect(outcome.warnings).toMatchObject([
      ["slow sqlite statement", { sql: `${expected.slice(0, Sqlite.SLOW_STATEMENT_SQL_LENGTH)}…` }],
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
})
