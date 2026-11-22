import { describe, expect, test } from "bun:test"
import path from "path"
import { sql } from "drizzle-orm"
import { Cause, Duration, Effect, Exit, Fiber, Logger } from "effect"
import { SqlError, UniqueViolation, LockTimeoutError } from "effect/sql/SqlError"
import { Database } from "@opencode/core/database/database"
import { LockWait } from "@opencode/core/database/lock-wait"
import { Global } from "@opencode/util/global"
import { tmpdir } from "./fixture/tmpdir"

// These tests hold Core's database lock from a real second process: a lock is a property of the
// file, so nothing in-process stands in for it. They wait real time only while that process holds
// the lock; the budget is shortened through LockWait.Budget rather than waited out.

const holderScript = path.join(import.meta.dir, "fixture", "lock-holder.ts")

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(condition: () => boolean, what: string) {
  const deadline = Date.now() + 15_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(10)
  }
}

// Starts another process that takes the write lock for `ms`; resolves once it holds it.
async function hold(file: string, ms: number) {
  const child = Bun.spawn([process.execPath, holderScript, "hold", file, String(ms)], {
    stdout: "pipe",
    stderr: "inherit",
  })
  const output = { text: "" }
  const reading = (async () => {
    for await (const chunk of child.stdout) output.text += new TextDecoder().decode(chunk)
  })()
  await until(() => output.text.includes("held"), "the other process to take the lock")
  return {
    released: () => output.text.includes("released"),
    done: () => Promise.all([child.exited, reading]),
  }
}

async function commitFromAnotherProcess(file: string) {
  const child = Bun.spawn([process.execPath, holderScript, "commit", file], { stdout: "pipe", stderr: "inherit" })
  expect(await child.exited).toBe(0)
}

type Db = Database.Interface["db"]

// Runs `program` against a Core database at `file`, collecting the warnings it logs.
async function core<A, E>(
  file: string,
  program: (db: Db) => Effect.Effect<A, E>,
  options: { readonly budget?: Duration.Duration } = {},
) {
  const warnings: unknown[] = []
  const logger = Logger.make((entry) => {
    if (entry.logLevel === "Warn") warnings.push(entry.message)
  })
  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const database = yield* Database.Service
      return yield* program(database.db)
    }).pipe(
      Effect.provide(Database.layer({ path: file })),
      Effect.provideService(Global.Service, Global.make({ data: path.dirname(file) })),
      Effect.provideService(LockWait.Budget, options.budget ?? Duration.seconds(30)),
      Effect.provide(Logger.layer([logger])),
    ),
  )
  return { exit, waits: warnings.filter((warning) => Array.isArray(warning) && warning[0] === "sqlite lock wait") }
}

const setup = (db: Db) => db.run(sql`create table if not exists lock_probe (id integer primary key, note text)`)
const insert = (db: Db, note: string) => db.run(sql`insert into lock_probe (note) values (${note})`)
const count = (db: Db) =>
  db.get<{ n: number }>(sql`select count(*) as n from lock_probe`).pipe(Effect.map((row) => row?.n))

// The longest gap between ticks of a 20 ms timer while `effect` runs: how long the thread was held.
const measured = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.suspend(() => {
    const ticks = { last: performance.now(), gap: 0 }
    const timer = setInterval(() => {
      const now = performance.now()
      ticks.gap = Math.max(ticks.gap, now - ticks.last)
      ticks.last = now
    }, 20)
    return effect.pipe(
      Effect.map((value) => ({ value, gap: ticks.gap })),
      Effect.ensuring(Effect.sync(() => clearInterval(timer))),
    )
  })

// The SqlError behind a failure: drizzle wraps a statement's error, keeping it in a Cause.
function lockError(exit: Exit.Exit<unknown, unknown>) {
  if (!Exit.isFailure(exit)) return undefined
  return sqlErrorIn(exit.cause)
}

function sqlErrorIn(value: unknown): SqlError | undefined {
  if (value instanceof SqlError) return value
  if (Cause.isCause(value))
    return value.reasons
      .flatMap((reason) => (Cause.isFailReason(reason) ? [reason.error] : []))
      .map(sqlErrorIn)
      .find((error) => error !== undefined)
  if (typeof value === "object" && value !== null && "cause" in value) return sqlErrorIn(value.cause)
  return undefined
}

describe("database lock waits", () => {
  test("a write waits out another process's lock past SQLite's old 5 s wait, without holding the thread", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "opencode.db")
    const state = { holder: undefined as Awaited<ReturnType<typeof hold>> | undefined }
    const result = await core(file, (db) =>
      Effect.gen(function* () {
        yield* setup(db)
        state.holder = yield* Effect.promise(() => hold(file, 6000))
        const write = yield* measured(db.transaction(() => insert(db, "core"), { behavior: "immediate" }))
        return { released: state.holder.released(), gap: write.gap, rows: yield* count(db) }
      }),
    )
    await state.holder?.done()

    expect(Exit.isSuccess(result.exit)).toBe(true)
    if (!Exit.isSuccess(result.exit)) return
    expect(result.exit.value.released).toBe(true)
    expect(result.exit.value.rows).toBe(1)
    // Timing-sensitive by nature, so the bound is loose: SQLite's 5 s busy wait held the thread for
    // about 5,000 ms and then failed; a 25 ms attempt holds it for tens of milliseconds.
    expect(result.exit.value.gap).toBeLessThan(1000)
    expect(result.waits).toHaveLength(1)
    expect(result.waits[0]).toMatchObject([
      "sqlite lock wait",
      { database: "opencode.db", outcome: "acquired", sql: "begin immediate" },
    ])
    const fields = (result.waits[0] as [string, { waitedMs: number; attempts: number }])[1]
    expect(fields.waitedMs).toBeGreaterThanOrEqual(5000)
    expect(fields.attempts).toBeGreaterThan(1)
  })

  test("Core's reads go on while a write waits for the lock", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "opencode.db")
    const state = { holder: undefined as Awaited<ReturnType<typeof hold>> | undefined, written: false }
    const result = await core(file, (db) =>
      Effect.gen(function* () {
        yield* setup(db)
        const holder = yield* Effect.promise(() => hold(file, 3000))
        state.holder = holder
        const write = yield* Effect.forkChild(
          db
            .transaction(() => insert(db, "core"), { behavior: "immediate" })
            .pipe(Effect.ensuring(Effect.sync(() => (state.written = true)))),
          { startImmediately: true },
        )
        yield* Effect.promise(() => sleep(300))
        const read = yield* count(db)
        const during = { read, written: state.written, released: holder.released() }
        yield* Fiber.join(write)
        return during
      }),
    )
    await state.holder?.done()

    expect(Exit.isSuccess(result.exit)).toBe(true)
    if (!Exit.isSuccess(result.exit)) return
    expect(result.exit.value).toEqual({ read: 0, written: false, released: false })
  })

  test("a write gives up with the lock error once its budget is spent, and leaves the database usable", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "opencode.db")
    const state = { holder: undefined as Awaited<ReturnType<typeof hold>> | undefined }
    const result = await core(
      file,
      (db) =>
        Effect.gen(function* () {
          yield* setup(db)
          const holder = yield* Effect.promise(() => hold(file, 4000))
          state.holder = holder
          const first = yield* Effect.exit(db.transaction(() => insert(db, "first"), { behavior: "immediate" }))
          const releasedWhenItGaveUp = holder.released()
          yield* Effect.promise(() => until(holder.released, "the other process to release the lock"))
          yield* db.transaction(() => insert(db, "second"), { behavior: "immediate" })
          return { first, releasedWhenItGaveUp, rows: yield* count(db) }
        }),
      { budget: Duration.seconds(1) },
    )
    await state.holder?.done()

    expect(Exit.isSuccess(result.exit)).toBe(true)
    if (!Exit.isSuccess(result.exit)) return
    const outcome = result.exit.value
    expect(outcome.releasedWhenItGaveUp).toBe(false)
    expect(lockError(outcome.first)?.reason).toBeInstanceOf(LockTimeoutError)
    expect(outcome.rows).toBe(1)
    expect(result.waits).toHaveLength(1)
    expect(result.waits[0]).toMatchObject(["sqlite lock wait", { outcome: "gave up", sql: "begin immediate" }])
  })

  test("with nothing holding the lock a write takes one attempt and logs no wait", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "opencode.db")
    const result = await core(file, (db) =>
      Effect.gen(function* () {
        yield* setup(db)
        yield* db.transaction(() => insert(db, "core"), { behavior: "immediate" })
        yield* insert(db, "autocommit")
        return yield* count(db)
      }),
    )

    expect(result.exit).toEqual(Exit.succeed(2))
    expect(result.waits).toEqual([])
  })

  test.each([
    {
      name: "a write outside a transaction",
      write: (db: Db) => insert(db, "core"),
    },
    {
      name: "the first write of a deferred transaction",
      write: (db: Db) => db.transaction(() => insert(db, "core")),
    },
  ])("$name waits out the lock", async (scenario) => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "opencode.db")
    const state = { holder: undefined as Awaited<ReturnType<typeof hold>> | undefined }
    const result = await core(file, (db) =>
      Effect.gen(function* () {
        yield* setup(db)
        state.holder = yield* Effect.promise(() => hold(file, 2500))
        const write = yield* measured(scenario.write(db))
        return { released: state.holder.released(), gap: write.gap, rows: yield* count(db) }
      }),
    )
    await state.holder?.done()

    expect(Exit.isSuccess(result.exit)).toBe(true)
    if (!Exit.isSuccess(result.exit)) return
    expect(result.exit.value).toMatchObject({ released: true, rows: 1 })
    expect(result.exit.value.gap).toBeLessThan(1000)
    expect(result.waits).toHaveLength(1)
    expect(result.waits[0]).toMatchObject(["sqlite lock wait", { outcome: "acquired" }])
    expect((result.waits[0] as [string, { sql: string }])[1].sql).toStartWith("insert into")
  })

  test("a write from a stale read snapshot fails at once instead of waiting", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "opencode.db")
    const result = await core(
      file,
      (db) =>
        Effect.gen(function* () {
          yield* setup(db)
          return yield* Effect.exit(
            db.transaction(() =>
              Effect.gen(function* () {
                yield* count(db)
                yield* Effect.promise(() => commitFromAnotherProcess(file))
                yield* insert(db, "core")
              }),
            ),
          )
        }),
      { budget: Duration.seconds(20) },
    )

    expect(Exit.isSuccess(result.exit)).toBe(true)
    if (!Exit.isSuccess(result.exit)) return
    const error = lockError(result.exit.value)
    expect((error?.reason.cause as { errno?: number } | undefined)?.errno).toBe(517)
    expect(LockWait.busy(error)).toBe(false)
    expect(result.waits).toEqual([])
  })

  test("a write waiting for the lock can be interrupted, and leaves no transaction open", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "opencode.db")
    const state = { holder: undefined as Awaited<ReturnType<typeof hold>> | undefined }
    const result = await core(file, (db) =>
      Effect.gen(function* () {
        yield* setup(db)
        const holder = yield* Effect.promise(() => hold(file, 4000))
        state.holder = holder
        const write = yield* Effect.forkChild(
          db.transaction(() => insert(db, "interrupted"), { behavior: "immediate" }),
          {
            startImmediately: true,
          },
        )
        yield* Effect.promise(() => sleep(300))
        yield* Fiber.interrupt(write)
        const releasedWhenInterrupted = holder.released()
        const readAfter = yield* count(db)
        yield* Effect.promise(() => until(holder.released, "the other process to release the lock"))
        yield* db.transaction(() => insert(db, "after"), { behavior: "immediate" })
        const notes = yield* db.all<{ note: string }>(sql`select note from lock_probe order by id`)
        return { releasedWhenInterrupted, readAfter, notes: notes.map((row) => row.note) }
      }),
    )
    await state.holder?.done()

    expect(Exit.isSuccess(result.exit)).toBe(true)
    if (!Exit.isSuccess(result.exit)) return
    expect(result.exit.value).toEqual({ releasedWhenInterrupted: false, readAfter: 0, notes: ["after"] })
  })

  test("only SQLite's BUSY, other than a stale snapshot, is worth waiting for", () => {
    const failure = (cause: unknown) =>
      new SqlError({ reason: new LockTimeoutError({ cause, message: "database is locked", operation: "execute" }) })
    // bun:sqlite carries the extended result code as errno, node:sqlite as errcode.
    expect(LockWait.busy(failure({ code: "SQLITE_BUSY", errno: 5 }))).toBe(true)
    expect(LockWait.busy(failure({ code: "ERR_SQLITE_ERROR", errcode: 5 }))).toBe(true)
    expect(LockWait.busy(failure({ code: "SQLITE_BUSY_RECOVERY", errno: 261 }))).toBe(true)
    expect(LockWait.busy(failure({ code: "SQLITE_BUSY_SNAPSHOT", errno: 517 }))).toBe(false)
    expect(LockWait.busy(failure({ code: "ERR_SQLITE_ERROR", errcode: 517 }))).toBe(false)
    expect(LockWait.busy(failure({ code: "SQLITE_LOCKED", errno: 6 }))).toBe(false)
    expect(
      LockWait.busy(
        new SqlError({
          reason: new UniqueViolation({ cause: { errno: 2067 }, constraint: "x", operation: "execute" }),
        }),
      ),
    ).toBe(false)
    expect(LockWait.busy(new Error("database is locked"))).toBe(false)
    expect(LockWait.busy(undefined)).toBe(false)
  })
})
