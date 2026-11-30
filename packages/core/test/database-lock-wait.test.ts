import { describe, expect, test } from "bun:test"
import path from "path"
import { sql } from "drizzle-orm"
import { Cause, Clock, Deferred, Duration, Effect, Exit, Fiber, Logger, Option, Scheduler } from "effect"
import { BeginTransaction } from "effect/sql/SqlClient"
import { SqlError, UniqueViolation, LockTimeoutError } from "effect/sql/SqlError"
import { Database } from "@opencode/core/database/database"
import { EffectDrizzleSqlite } from "@opencode/core/database/drizzle"
import { Database as BunDatabase } from "bun:sqlite"
import { LockWait } from "@opencode/core/database/lock-wait"
import { sqliteLayer } from "@opencode/core/database/sqlite.bun"
import { Global } from "@opencode/util/global"
import { connect } from "./fixture/lock-connection"
import { tmpdir } from "./fixture/tmpdir"

// These tests hold Core's database lock from a real second connection: a lock is a property of the
// file, so nothing in-process stands in for it. Tests that wait real time use another process that
// keeps the lock until the test tells it to let go, so "the write finished after the release" is a
// fact of the test, not a race with the holder's output. The budget is shortened through
// LockWait.Budget rather than waited out, and tests about exact retry order use a controlled clock.

const holderScript = path.join(import.meta.dir, "fixture", "lock-holder.ts")

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(condition: () => boolean, what: string) {
  const deadline = Date.now() + 15_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(10)
  }
}

// Starts another process that takes the write lock and keeps it until `release()`.
async function hold(file: string) {
  const child = Bun.spawn([process.execPath, holderScript, "hold", file], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  })
  const output = { text: "", asked: false }
  const reading = (async () => {
    for await (const chunk of child.stdout) output.text += new TextDecoder().decode(chunk)
  })()
  await until(() => output.text.includes("held") || child.exitCode !== null, "the other process to take the lock")
  if (!output.text.includes("held")) throw new Error(`the other process exited with ${child.exitCode}`)
  return {
    release: () => {
      if (output.asked) return
      output.asked = true
      child.stdin.write("release\n")
      child.stdin.end()
    },
    asked: () => output.asked,
    released: () => output.text.includes("released"),
    // Lets go if the test has not, then resolves with the process's exit code.
    done: async () => {
      if (!output.asked) {
        output.asked = true
        child.stdin.write("release\n")
        child.stdin.end()
      }
      const code = await child.exited
      await reading
      return code
    },
  }
}

type Holder = Awaited<ReturnType<typeof hold>>

async function commitFromAnotherProcess(file: string) {
  const child = Bun.spawn([process.execPath, holderScript, "commit", file], { stdout: "pipe", stderr: "inherit" })
  expect(await child.exited).toBe(0)
}

type Db = Database.Interface["db"]

function collector() {
  const warnings: unknown[] = []
  const logger = Logger.make((entry) => {
    if (entry.logLevel === "Warn") warnings.push(entry.message)
  })
  return {
    layer: Logger.layer([logger]),
    waits: () => warnings.filter((warning) => Array.isArray(warning) && warning[0] === "sqlite lock wait"),
  }
}

// Runs `program` against a Core database at `file`, collecting the lock-wait warnings it logs.
async function core<A, E>(
  file: string,
  program: (db: Db) => Effect.Effect<A, E>,
  options: { readonly budget?: Duration.Duration; readonly data?: string } = {},
) {
  const logs = collector()
  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const database = yield* Database.Service
      return yield* program(database.db)
    }).pipe(
      Effect.provide(Database.layer({ path: file })),
      Effect.provideService(Global.Service, Global.make({ data: options.data ?? path.dirname(file) })),
      Effect.provideService(LockWait.Budget, options.budget ?? Duration.seconds(30)),
      Effect.provide(logs.layer),
    ),
  )
  return { exit, waits: logs.waits() }
}

// Whether Core's one connection has a transaction open, read synchronously at any moment.
interface Connection {
  readonly inTransaction: () => boolean
}

// The same session and driver as Core's, built here so a test can reach its connection.
// ACF: the official driver keeps its native database to itself. Its client shares one connection, which reports
// whether a transaction is open (`isTransaction`, the driver's own check before a rollback).
async function driver<A, E>(
  file: string,
  program: (db: Db, connection: Connection) => Effect.Effect<A, E>,
  options: { readonly scheduler?: Scheduler.Scheduler } = {},
) {
  const logs = collector()
  const run = Effect.gen(function* () {
    const db = yield* EffectDrizzleSqlite.makeWithDefaults()
    const shared = (yield* Effect.scoped(db.$client.reserve)) as unknown as { readonly isTransaction: () => boolean }
    if (typeof shared.isTransaction !== "function") throw new Error("the connection no longer reports its transaction")
    yield* db.run(`PRAGMA busy_timeout = ${LockWait.ATTEMPT_MS}`)
    LockWait.enable(db.$client)
    return yield* program(db, { inTransaction: () => shared.isTransaction() })
  }).pipe(Effect.provide(sqliteLayer({ filename: file })), Effect.provide(logs.layer))
  const exit = await Effect.runPromiseExit(
    options.scheduler === undefined ? run : run.pipe(Effect.provideService(Scheduler.Scheduler, options.scheduler)),
  )
  return { exit, waits: logs.waits() }
}

const setup = (db: Db) => db.run(sql`create table if not exists lock_probe (id integer primary key, note text)`)
const insert = (db: Db, note: string) => db.run(sql`insert into lock_probe (note) values (${note})`)
const count = (db: Db) =>
  db.get<{ n: number }>(sql`select count(*) as n from lock_probe`).pipe(Effect.map((row) => row?.n))

// The longest gap between ticks of a 20 ms timer while `effect` runs, including the time since the
// last tick when it ends: how long the thread was held. `ticks` shows the timer kept running.
const measured = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.suspend(() => {
    const timing = { last: performance.now(), gap: 0, ticks: 0 }
    const timer = setInterval(() => {
      const now = performance.now()
      timing.gap = Math.max(timing.gap, now - timing.last)
      timing.last = now
      timing.ticks += 1
    }, 20)
    return effect.pipe(
      Effect.map((value) => ({
        value,
        gap: Math.max(timing.gap, performance.now() - timing.last),
        ticks: timing.ticks,
      })),
      Effect.ensuring(Effect.sync(() => clearInterval(timer))),
    )
  })

// A clock whose time moves only when the code under test pauses, by the pause asked for plus `extra`.
// With `hang`, a pause never ends on its own.
function steppedClock(
  clock: Clock.Clock,
  options: { readonly extra?: number; readonly onPause?: () => void; readonly hang?: boolean } = {},
) {
  const state = { ms: 0, pauses: 0 }
  const stepped: Clock.Clock = Object.assign(Object.create(clock), {
    monotonicTimeNanosUnsafe: () => BigInt(state.ms) * 1_000_000n,
    sleep: (duration: Duration.Duration) =>
      Effect.sync(() => {
        state.ms += Duration.toMillis(duration) + (options.extra ?? 0)
        state.pauses += 1
        options.onPause?.()
      }).pipe(Effect.andThen(options.hang === true ? Effect.never : Effect.void)),
  })
  return { clock: stepped, state }
}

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

const busyError = (errno: number) => Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY", errno })

describe("database lock waits", () => {
  test("a write waits out another process's lock past SQLite's old 5 s wait, without holding the thread", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "opencode.db")
    const state = { holder: undefined as Holder | undefined }
    const result = await core(file, (db) =>
      Effect.gen(function* () {
        yield* setup(db)
        const holder = yield* Effect.promise(() => hold(file))
        state.holder = holder
        const timer = setTimeout(holder.release, 6000)
        const write = yield* measured(db.transaction(() => insert(db, "core"), { behavior: "immediate" })).pipe(
          Effect.ensuring(Effect.sync(() => clearTimeout(timer))),
        )
        return { releasedFirst: holder.asked(), gap: write.gap, ticks: write.ticks, rows: yield* count(db) }
      }),
    )
    expect(await state.holder?.done()).toBe(0)

    expect(Exit.isSuccess(result.exit)).toBe(true)
    if (!Exit.isSuccess(result.exit)) return
    // The other process kept the lock until it was told to let go at 6 s, so finishing proves the wait.
    expect(result.exit.value.releasedFirst).toBe(true)
    expect(result.exit.value.rows).toBe(1)
    // Timing-sensitive by nature, so the bound is loose: SQLite's 5 s busy wait held the thread for
    // about 5,000 ms and then failed; a 25 ms attempt holds it for tens of milliseconds.
    expect(result.exit.value.gap).toBeLessThan(1000)
    expect(result.exit.value.ticks).toBeGreaterThan(100)
    expect(result.waits).toHaveLength(1)
    expect(result.waits[0]).toMatchObject([
      "sqlite lock wait",
      { database: "opencode.db", outcome: "acquired", sql: "BEGIN IMMEDIATE" },
    ])
    const fields = (result.waits[0] as [string, { waitedMs: number; attempts: number }])[1]
    expect(fields.waitedMs).toBeGreaterThanOrEqual(5000)
    expect(fields.attempts).toBeGreaterThan(1)
  })

  test("Core's reads go on while a write waits for the lock", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "opencode.db")
    const state = { holder: undefined as Holder | undefined, written: false }
    const result = await core(file, (db) =>
      Effect.gen(function* () {
        yield* setup(db)
        const holder = yield* Effect.promise(() => hold(file))
        state.holder = holder
        const write = yield* Effect.forkChild(
          db
            .transaction(() => insert(db, "core"), { behavior: "immediate" })
            .pipe(Effect.ensuring(Effect.sync(() => (state.written = true)))),
          { startImmediately: true },
        )
        yield* Effect.promise(() => sleep(300))
        const during = { read: yield* count(db), written: state.written }
        holder.release()
        yield* Fiber.join(write)
        return { ...during, after: yield* count(db) }
      }),
    )
    expect(await state.holder?.done()).toBe(0)

    expect(result.exit).toEqual(Exit.succeed({ read: 0, written: false, after: 1 }))
  })

  test("a write gives up with the lock error once its budget is spent, and leaves the database usable", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "opencode.db")
    const state = { holder: undefined as Holder | undefined }
    const result = await core(
      file,
      (db) =>
        Effect.gen(function* () {
          yield* setup(db)
          const holder = yield* Effect.promise(() => hold(file))
          state.holder = holder
          // The other process keeps the lock until it is told to let go, so this gives up while it is held.
          const first = yield* Effect.exit(db.transaction(() => insert(db, "first"), { behavior: "immediate" }))
          holder.release()
          yield* Effect.promise(() => until(holder.released, "the other process to release the lock"))
          yield* db.transaction(() => insert(db, "second"), { behavior: "immediate" })
          return { first, rows: yield* count(db) }
        }),
      { budget: Duration.seconds(1) },
    )
    expect(await state.holder?.done()).toBe(0)

    expect(Exit.isSuccess(result.exit)).toBe(true)
    if (!Exit.isSuccess(result.exit)) return
    const outcome = result.exit.value
    expect(lockError(outcome.first)?.reason).toBeInstanceOf(LockTimeoutError)
    expect(outcome.rows).toBe(1)
    expect(result.waits).toHaveLength(1)
    expect(result.waits[0]).toMatchObject(["sqlite lock wait", { outcome: "gave up", sql: "BEGIN IMMEDIATE" }])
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
      sql: "insert into",
    },
    {
      name: "the first write of a deferred transaction",
      write: (db: Db) => db.transaction(() => insert(db, "core"), { behavior: "deferred" }),
      sql: "insert into",
    },
    // ACF: upstream's transaction without a behavior is the client's BEGIN IMMEDIATE (#66473), so it meets the
    // lock at BEGIN, not at its first write. The warning names the control statement the client actually ran.
    {
      name: "a transaction without a behavior",
      write: (db: Db) => db.transaction(() => insert(db, "core")),
      sql: "BEGIN IMMEDIATE",
      exact: true,
    },
    {
      name: "a transaction under a caller's BeginTransaction",
      write: (db: Db) =>
        db.transaction(() => insert(db, "core")).pipe(Effect.provideService(BeginTransaction, "BEGIN EXCLUSIVE")),
      sql: "BEGIN EXCLUSIVE",
      exact: true,
    },
  ])("$name waits out the lock", async (scenario) => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "opencode.db")
    const state = { holder: undefined as Holder | undefined }
    const result = await core(file, (db) =>
      Effect.gen(function* () {
        yield* setup(db)
        const holder = yield* Effect.promise(() => hold(file))
        state.holder = holder
        const timer = setTimeout(holder.release, 2500)
        const write = yield* measured(scenario.write(db)).pipe(Effect.ensuring(Effect.sync(() => clearTimeout(timer))))
        return { releasedFirst: holder.asked(), gap: write.gap, ticks: write.ticks, rows: yield* count(db) }
      }),
    )
    expect(await state.holder?.done()).toBe(0)

    expect(Exit.isSuccess(result.exit)).toBe(true)
    if (!Exit.isSuccess(result.exit)) return
    expect(result.exit.value).toMatchObject({ releasedFirst: true, rows: 1 })
    expect(result.exit.value.gap).toBeLessThan(1000)
    expect(result.exit.value.ticks).toBeGreaterThan(40)
    expect(result.waits).toHaveLength(1)
    expect(result.waits[0]).toMatchObject(["sqlite lock wait", { outcome: "acquired" }])
    const reported = (result.waits[0] as [string, { sql: string }])[1].sql
    if ("exact" in scenario) expect(reported).toBe(scenario.sql)
    else expect(reported).toStartWith(scenario.sql)
  })

  // ACF: CP-ocp-120 on upstream's default. A transaction without a behavior begins immediate and so needs the write
  // lock even to read; a pure read is tagged deferred, which reads WAL's committed snapshot as an autocommit read does.
  test("while another connection holds the write lock, deferred and autocommit reads go on and an untagged one waits", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "opencode.db")
    const holder = connect(file)
    const result = await core(
      file,
      (db) =>
        Effect.gen(function* () {
          yield* setup(db)
          yield* insert(db, "committed")
          holder.run("begin immediate")
          holder.run("insert into lock_probe (note) values ('uncommitted')")
          const autocommit = yield* count(db)
          const deferred = yield* db.transaction(() => count(db), { behavior: "deferred" })
          const untagged = yield* Effect.exit(db.transaction(() => count(db)))
          holder.run("commit")
          const after = yield* db.transaction(() => count(db))
          return { autocommit, deferred, untagged: LockWait.busy(lockError(untagged)), after }
        }),
      { budget: Duration.millis(300) },
    )
    holder.close(true)

    expect(result.exit).toEqual(Exit.succeed({ autocommit: 1, deferred: 1, untagged: true, after: 2 }))
    expect(result.waits).toMatchObject([["sqlite lock wait", { outcome: "gave up", sql: "BEGIN IMMEDIATE" }]])
  })

  test("a write from a stale read snapshot fails at once instead of waiting", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "opencode.db")
    const result = await core(
      file,
      (db) =>
        Effect.gen(function* () {
          yield* setup(db)
          // ACF: only a deferred transaction reads before it writes; upstream's default now begins immediate.
          return yield* Effect.exit(
            db.transaction(
              () =>
                Effect.gen(function* () {
                  yield* count(db)
                  yield* Effect.promise(() => commitFromAnotherProcess(file))
                  yield* insert(db, "core")
                }),
              { behavior: "deferred" },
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
    const state = { holder: undefined as Holder | undefined }
    const result = await core(file, (db) =>
      Effect.gen(function* () {
        yield* setup(db)
        const holder = yield* Effect.promise(() => hold(file))
        state.holder = holder
        const write = yield* Effect.forkChild(
          db.transaction(() => insert(db, "interrupted"), { behavior: "immediate" }),
          { startImmediately: true },
        )
        yield* Effect.promise(() => sleep(300))
        yield* Fiber.interrupt(write)
        const readAfter = yield* count(db)
        holder.release()
        yield* Effect.promise(() => until(holder.released, "the other process to release the lock"))
        yield* db.transaction(() => insert(db, "after"), { behavior: "immediate" })
        const notes = yield* db.all<{ note: string }>(sql`select note from lock_probe order by id`)
        return { readAfter, notes: notes.map((row) => row.note) }
      }),
    )
    expect(await state.holder?.done()).toBe(0)

    expect(result.exit).toEqual(Exit.succeed({ readAfter: 0, notes: ["after"] }))
  })

  test("a transaction stops at once when interrupted during a pause between attempts", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "opencode.db")
    const holder = connect(file)
    const result = await driver(file, (db, core) =>
      Effect.gen(function* () {
        yield* setup(db)
        holder.run("begin immediate")
        const stepped = steppedClock(yield* Clock.Clock, { hang: true })
        const write = yield* Effect.forkChild(
          db
            .transaction(() => insert(db, "interrupted"), { behavior: "immediate" })
            .pipe(Effect.provideService(Clock.Clock, stepped.clock)),
          { startImmediately: true },
        )
        yield* Effect.promise(() => until(() => stepped.state.pauses > 0, "the write to pause"))
        const stopped = yield* Fiber.interrupt(write).pipe(Effect.timeoutOption(Duration.seconds(1)))
        holder.run("rollback")
        return { stopped: Option.isSome(stopped), openAfter: core.inTransaction(), rows: yield* count(db) }
      }),
    )
    holder.close(true)

    expect(result.exit).toEqual(Exit.succeed({ stopped: true, openAfter: false, rows: 0 }))
  })

  test("a transaction stopped at any point before its body never strands Core's connection", async () => {
    // The Stop reaches the write at its first yield, after the scheduler's operation budget (128
    // here). Padding the write by 0-127 operations moves that yield across the first 128
    // operations of the transaction, including the point between taking the connection's permit
    // and registering its release. After each Stop an independent read must still get the connection.
    // Where that yield lands depends on Effect's internals: when Effect or the reserve path changes,
    // check that making the reserve interruptible again still fails this test, or establish from
    // source that the window is gone. The sweep stops at the first stranded read; later ones are fallout.
    const pad = <A, E, R>(steps: number, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      steps === 0 ? effect : Effect.suspend(() => pad(steps - 1, effect))
    const result = await driver(":memory:", (db, core) =>
      Effect.gen(function* () {
        const report = { stopped: 0, stranded: [] as number[] }
        for (const steps of Array.from({ length: 128 }, (_, index) => index)) {
          const write = yield* Effect.forkChild(
            pad(
              steps,
              db.transaction(() => Effect.void, { behavior: "immediate" }),
            ),
            { startImmediately: true },
          )
          yield* Fiber.interrupt(write)
          if (Exit.hasInterrupts(yield* Fiber.await(write))) report.stopped += 1
          const read = yield* Effect.forkChild(db.get<{ ok: number }>("select 1 as ok"), { startImmediately: true })
          const answered = yield* Fiber.join(read).pipe(Effect.timeoutOption(Duration.seconds(1)))
          if (Option.isNone(answered)) {
            report.stranded.push(steps)
            yield* Fiber.interrupt(read)
            break
          }
        }
        return { ...report, open: core.inTransaction() }
      }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 128)),
    )

    expect(Exit.isSuccess(result.exit)).toBe(true)
    if (!Exit.isSuccess(result.exit)) return
    expect(result.exit.value.stranded).toEqual([])
    expect(result.exit.value.open).toBe(false)
    expect(result.exit.value.stopped).toBeGreaterThan(20)
  })

  test("a fault while reporting a wait cannot leave the transaction it began open", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "opencode.db")
    const holder = connect(file)
    const state = { bodyRan: false, faults: 0 }
    const result = await driver(file, (db, core) =>
      Effect.gen(function* () {
        yield* setup(db)
        holder.run("begin immediate")
        // The pause lasts past the warning's 1 s and lets the other connection go, so the next BEGIN
        // succeeds and the wait is reported. Only that report reads the client's config: it fails
        // here while Core's transaction is open, a fault in the report itself.
        const config = (db.$client as unknown as { readonly config: unknown }).config
        Object.defineProperty(db.$client, "config", {
          configurable: true,
          get: () => {
            if (!core.inTransaction()) return config
            state.faults += 1
            throw new Error("controlled report fault")
          },
        })
        const stepped = steppedClock(yield* Clock.Clock, { extra: 1100, onPause: () => holder.run("commit") })
        const first = yield* Effect.exit(
          db
            .transaction(() => insert(db, "core").pipe(Effect.tap(() => Effect.sync(() => (state.bodyRan = true)))), {
              behavior: "immediate",
            })
            .pipe(Effect.provideService(Clock.Clock, stepped.clock)),
        )
        Object.defineProperty(db.$client, "config", { configurable: true, value: config })
        const openAfter = core.inTransaction()
        const next = yield* Effect.exit(db.transaction(() => insert(db, "next"), { behavior: "immediate" }))
        return { first: first._tag, openAfter, next: next._tag, pauses: stepped.state.pauses, rows: yield* count(db) }
      }),
    )
    holder.close(true)

    expect(result.exit).toEqual(
      Exit.succeed({ first: "Success", openAfter: false, next: "Success", pauses: 1, rows: 2 }),
    )
    expect(state).toEqual({ bodyRan: true, faults: 1 })
  })

  // ACF: CP-ocp-120. Naming the client's default BEGIN reads the client's metadata; that read is part of the
  // diagnostic, so it happens only while a wait is reported and a fault in it cannot fail the transaction.
  test("a client whose metadata cannot be read still runs transactions, with or without a wait", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "opencode.db")
    const holder = connect(file)
    const state = { reads: 0 }
    const result = await driver(file, (db) =>
      Effect.gen(function* () {
        yield* setup(db)
        const config = (db.$client as unknown as { readonly config: unknown }).config
        Object.defineProperty(db.$client, "config", {
          configurable: true,
          get: () => {
            state.reads += 1
            throw new Error("controlled metadata fault")
          },
        })
        const plain = yield* Effect.exit(db.transaction(() => insert(db, "no wait")))
        const readsWithoutWait = state.reads
        holder.run("begin immediate")
        const stepped = steppedClock(yield* Clock.Clock, { extra: 1100, onPause: () => holder.run("commit") })
        const waited = yield* Effect.exit(
          db.transaction(() => insert(db, "after a wait")).pipe(Effect.provideService(Clock.Clock, stepped.clock)),
        )
        Object.defineProperty(db.$client, "config", { configurable: true, value: config })
        return { plain: plain._tag, readsWithoutWait, waited: waited._tag, rows: yield* count(db) }
      }),
    )
    holder.close(true)

    expect(result.exit).toEqual(Exit.succeed({ plain: "Success", readsWithoutWait: 0, waited: "Success", rows: 2 }))
    // The wait was long enough to report, so the report read the metadata and its fault was dropped.
    expect(state.reads).toBeGreaterThan(0)
    expect(result.waits).toEqual([])
  })

  // ACF: CP-ocp-120 on upstream's transactions. The session starts the client's own transaction again only
  // while it fails before its body; a lock error from the body, here after a first BEGIN that waited, must
  // come back as it is, or the body's work would run twice.
  test.each([
    { name: "on the first attempt", waits: false },
    { name: "after BEGIN waited for the lock", waits: true },
  ])("a lock error from a transaction's body is not retried ($name)", async (scenario) => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "opencode.db")
    const holder = connect(file)
    const state = { runs: 0 }
    const result = await driver(file, (db, core) =>
      Effect.gen(function* () {
        yield* setup(db)
        if (scenario.waits) holder.run("begin immediate")
        const stepped = steppedClock(yield* Clock.Clock, { onPause: () => holder.inTransaction && holder.run("commit") })
        const exit = yield* Effect.exit(
          db
            .transaction(() =>
              insert(db, "body").pipe(
                Effect.andThen(
                  Effect.suspend(() => {
                    state.runs += 1
                    return Effect.fail(busyError(5))
                  }),
                ),
              ),
            )
            .pipe(Effect.provideService(Clock.Clock, stepped.clock)),
        )
        return {
          busy: Exit.isFailure(exit) && LockWait.busy(Cause.squash(exit.cause)),
          pauses: stepped.state.pauses,
          open: core.inTransaction(),
          rows: yield* count(db),
        }
      }),
    )
    holder.close(true)

    expect(result.exit).toEqual(
      Exit.succeed({ busy: true, pauses: scenario.waits ? 1 : 0, open: false, rows: 0 }),
    )
    expect(state.runs).toBe(1)
  })

  // ACF: CP-ocp-120 waits only at a top-level start. A nested transaction's SAVEPOINT runs on the connection the
  // outer transaction holds, so a lock refusal there returns at once, without a pause or a second SAVEPOINT.
  test("a nested transaction's SAVEPOINT is never retried", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "opencode.db")
    const original = BunDatabase.prototype.query
    const state = { savepoints: 0, nestedRuns: 0 }
    const result = await driver(file, (db) =>
      Effect.gen(function* () {
        yield* setup(db)
        BunDatabase.prototype.query = function (this: BunDatabase, query: string) {
          if (query.startsWith("SAVEPOINT")) {
            state.savepoints += 1
            if (state.savepoints === 1) throw busyError(5)
          }
          return original.call(this, query)
        } as typeof original
        const stepped = steppedClock(yield* Clock.Clock)
        const nested = yield* db
          .transaction(() =>
            Effect.gen(function* () {
              yield* insert(db, "outer")
              return yield* Effect.exit(
                db.transaction(() =>
                  Effect.suspend(() => {
                    state.nestedRuns += 1
                    return insert(db, "nested")
                  }),
                ),
              )
            }),
          )
          .pipe(Effect.provideService(Clock.Clock, stepped.clock))
        BunDatabase.prototype.query = original
        return { busy: LockWait.busy(lockError(nested)), pauses: stepped.state.pauses, rows: yield* count(db) }
      }),
    ).finally(() => {
      BunDatabase.prototype.query = original
    })

    expect(result.exit).toEqual(Exit.succeed({ busy: true, pauses: 0, rows: 1 }))
    expect(state).toEqual({ savepoints: 1, nestedRuns: 0 })
    expect(result.waits).toEqual([])
  })

  test("an autocommit write never lands inside another fiber's transaction", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "opencode.db")
    // Yields the armed fiber after exactly `remaining` more operations: the scheduler may yield any
    // fiber at any operation, and a statement must stay correct wherever that happens.
    class Boundary extends Scheduler.MixedScheduler {
      armed: { id: number; remaining: number; fire: () => void } | undefined
      override shouldYield(fiber: Fiber.Fiber<unknown, unknown>) {
        const armed = this.armed
        if (armed?.id === fiber.id) {
          armed.remaining -= 1
          if (armed.remaining === 0) {
            this.armed = undefined
            fiber.currentDispatcher.scheduleTask(armed.fire, 0)
            return true
          }
        }
        return super.shouldYield(fiber)
      }
    }
    const scheduler = new Boundary()
    const result = await driver(
      file,
      (db) =>
        Effect.gen(function* () {
          yield* setup(db)
          const report = { cases: 0, fired: 0, lost: [] as string[] }
          const ways: ReadonlyArray<{ readonly name: string; readonly write: () => Effect.Effect<void, unknown> }> = [
            {
              name: "client",
              write: () =>
                Effect.asVoid(db.$client.unsafe("insert into lock_probe (note) values ('a')").withoutTransform),
            },
            { name: "session", write: () => Effect.asVoid(insert(db, "a")) },
          ]
          for (const way of ways) {
            for (const offset of Array.from({ length: 40 }, (_, index) => index + 1)) {
              yield* db.run(sql`delete from lock_probe`)
              const start = yield* Deferred.make<void>()
              const returned = yield* Deferred.make<void>()
              // Another fiber's transaction, begun the moment the write yields and rolled back once
              // the write has returned. If it begins before the write takes the connection, the write
              // waits for it, so it also ends after 100 ms: long enough that a resumed write has run.
              const other = yield* Effect.forkChild(
                Deferred.await(start).pipe(
                  Effect.andThen(
                    db.transaction(
                      () =>
                        Effect.raceFirst(Deferred.await(returned), Effect.sleep(Duration.millis(100))).pipe(
                          Effect.andThen(Effect.fail("rolled back")),
                        ),
                      { behavior: "immediate" },
                    ),
                  ),
                  Effect.flip,
                ),
                { startImmediately: true },
              )
              const fired = { value: false }
              yield* Effect.withFiber((fiber) => {
                scheduler.armed = {
                  id: fiber.id,
                  remaining: offset,
                  fire: () => {
                    fired.value = true
                    Deferred.doneUnsafe(start, Effect.void)
                  },
                }
                return way.write()
              })
              scheduler.armed = undefined
              yield* Deferred.succeed(returned, undefined)
              yield* Deferred.succeed(start, undefined)
              yield* Fiber.join(other)
              report.cases += 1
              if (fired.value) report.fired += 1
              if ((yield* count(db)) !== 1) report.lost.push(`${way.name}@${offset}`)
            }
          }
          return report
        }),
      { scheduler },
    )

    expect(Exit.isSuccess(result.exit)).toBe(true)
    if (!Exit.isSuccess(result.exit)) return
    expect(result.exit.value.cases).toBe(80)
    // Most offsets land inside the write; the rest yield after it, where nothing can go wrong.
    expect(result.exit.value.fired).toBeGreaterThan(20)
    expect(result.exit.value.lost).toEqual([])
  })

  test("a statement that meets the lock while it is being prepared waits like one refused when run", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "opencode.db")
    // ACF: the official driver keeps its native database to itself and prepares through `query`, so the
    // refusal is arranged on bun:sqlite's Database for the length of the test. Nothing else here prepares.
    const original = BunDatabase.prototype.query
    const fail = { busy: 1, other: 0, broken: 0 }
    const result = await driver(file, (db) =>
      Effect.gen(function* () {
        yield* setup(db)
        // Preparing reads the schema, and can be refused for a lock like any read. A real refusal at
        // that moment cannot be arranged from outside, so the native call fails the way SQLite does.
        BunDatabase.prototype.query = function (this: BunDatabase, query: string) {
          if (query.startsWith("insert") && fail.busy > 0) {
            fail.busy -= 1
            throw busyError(5)
          }
          if (query.startsWith("insert") && fail.other > 0) {
            fail.other -= 1
            fail.broken += 1
            throw Object.assign(new Error('near "x": syntax error'), { code: "SQLITE_ERROR", errno: 1 })
          }
          return original.call(this, query)
        } as typeof original
        const waited = yield* Effect.exit(insert(db, "after a refused prepare"))
        fail.other = 1
        const broken = yield* Effect.exit(insert(db, "after a broken prepare"))
        BunDatabase.prototype.query = original
        return {
          waited: waited._tag,
          // ACF: upstream's driver reports any failed prepare as the statement's SqlError, where ACF's own
          // driver let one that was not a lock throw. Either way it is not waited for.
          broken: Exit.isFailure(broken) && !Cause.hasDies(broken.cause) && lockError(broken) !== undefined,
          rows: yield* count(db),
        }
      }),
    ).finally(() => {
      BunDatabase.prototype.query = original
    })

    expect(result.exit).toEqual(Exit.succeed({ waited: "Success", broken: true, rows: 1 }))
    expect(fail).toEqual({ busy: 0, other: 0, broken: 1 })
  })

  test("a database outside WAL mode keeps SQLite's own 5 s wait and is not retried", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "opencode.db")
    const failsOnce = () => {
      const state = { attempts: 0 }
      const attempt = Effect.suspend(() => {
        state.attempts += 1
        return state.attempts === 1 ? Effect.fail(busyError(5)) : Effect.succeed("written")
      })
      return { attempt, state }
    }
    const check = (db: Db) =>
      Effect.gen(function* () {
        const timeout = yield* db.get<{ timeout: number }>("PRAGMA busy_timeout")
        const probe = failsOnce()
        const outcome = yield* Effect.exit(LockWait.retry(probe.attempt, { sql: "probe", client: db.$client }))
        return { timeout: timeout?.timeout, outcome: outcome._tag, attempts: probe.state.attempts }
      })
    // An in-memory database cannot use WAL; SQLite keeps it in memory journal mode.
    const memory = await core(":memory:", check, { data: tmp.path })
    const wal = await core(file, check)

    expect(memory.exit).toEqual(Exit.succeed({ timeout: 5000, outcome: "Failure", attempts: 1 }))
    expect(wal.exit).toEqual(Exit.succeed({ timeout: LockWait.ATTEMPT_MS, outcome: "Success", attempts: 2 }))
  })

  test("a wait that keeps being refused ends with the latest refusal", async () => {
    const errors = [busyError(5), busyError(261)]
    const state = { attempts: 0 }
    const attempt = Effect.suspend(() => {
      state.attempts += 1
      return Effect.fail(errors[Math.min(state.attempts, errors.length) - 1])
    })
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const stepped = steppedClock(yield* Clock.Clock)
        return yield* LockWait.retry(attempt, { sql: "probe" }).pipe(
          Effect.provideService(Clock.Clock, stepped.clock),
          Effect.provideService(LockWait.Budget, Duration.millis(15)),
        )
      }),
    )

    expect(state.attempts).toBe(2)
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(errors[1])
  })

  test("no attempt starts once a pause has run past the budget", async () => {
    const logs = collector()
    const first = busyError(5)
    const state = { attempts: 0 }
    const attempt = Effect.suspend(() => {
      state.attempts += 1
      return state.attempts === 1 ? Effect.fail(first) : Effect.succeed("written")
    })
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        // The pause asked for is 10 ms, but the process was busy and it ended 1 s later.
        const stepped = steppedClock(yield* Clock.Clock, { extra: 990 })
        return yield* LockWait.retry(attempt, { sql: "probe" }).pipe(
          Effect.provideService(Clock.Clock, stepped.clock),
          Effect.provideService(LockWait.Budget, Duration.millis(15)),
        )
      }).pipe(Effect.provide(logs.layer)),
    )

    expect(state.attempts).toBe(1)
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(first)
    expect(logs.waits()).toMatchObject([["sqlite lock wait", { outcome: "gave up", attempts: 1, waitedMs: 1000 }]])
  })

  test("only SQLite's BUSY, other than a stale snapshot, is worth waiting for", () => {
    const failure = (cause: unknown) =>
      new SqlError({ reason: new LockTimeoutError({ cause, message: "database is locked", operation: "execute" }) })
    // bun:sqlite carries the extended result code as errno, node:sqlite as errcode.
    expect(LockWait.busy(failure({ code: "SQLITE_BUSY", errno: 5 }))).toBe(true)
    expect(LockWait.busy(failure({ code: "ERR_SQLITE_ERROR", errcode: 5 }))).toBe(true)
    expect(LockWait.busy(failure({ code: "SQLITE_BUSY_RECOVERY", errno: 261 }))).toBe(true)
    expect(LockWait.busy(failure({ code: "SQLITE_BUSY_TIMEOUT", errno: 773 }))).toBe(true)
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
