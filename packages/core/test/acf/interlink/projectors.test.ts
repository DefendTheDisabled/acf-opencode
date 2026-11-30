// CP-ocp-103 2.10 projector isolation (ICM-core, ISC 304): a projector failure is logged and the native transaction
// goes on only when the failure left that transaction intact; anything that may have rolled it back is raised, so a
// native event is never written in part.
import { beforeEach, describe, expect, test } from "bun:test"
import { Database as NativeDatabase, SQLiteError } from "bun:sqlite"
import { sql } from "drizzle-orm"
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors"
import { Cause, Effect, Exit } from "effect"
import { SqlError, classifySqliteError } from "effect/sql/SqlError"
import { InterlinkProjectors } from "@opencode/core/acf/interlink/projectors"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Session } from "@opencode/core/session"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessageTable } from "@opencode/core/session/sql"
import { EventSequenceTable } from "@opencode/core/event/sql"
import { call, enabled, execution, location, metadata, party, withDir } from "./harness"

beforeEach(() => {
  execution.running.clear()
  execution.wakes.length = 0
})

describe("which failures are isolated", () => {
  const code = (value: string | undefined) => (value === undefined ? new Error("plain") : { code: value })
  test("only SQLITE_ERROR, found through the cause chain; everything else is raised", () => {
    expect(InterlinkProjectors.intact(Cause.die(code("SQLITE_ERROR")))).toBe(true)
    expect(InterlinkProjectors.intact(Cause.die({ reason: { cause: code("SQLITE_ERROR") } }))).toBe(true)
    expect(InterlinkProjectors.intact(Cause.fail({ cause: { reason: { cause: code("SQLITE_ERROR") } } }))).toBe(true)
    for (const other of ["SQLITE_FULL", "SQLITE_IOERR_WRITE", "SQLITE_BUSY", "SQLITE_NOMEM", "SQLITE_INTERRUPT"])
      expect(InterlinkProjectors.intact(Cause.die(code(other)))).toBe(false)
    // A trigger's RAISE(ROLLBACK) reports a constraint code, and rolls the whole transaction back.
    expect(InterlinkProjectors.intact(Cause.die(code("SQLITE_CONSTRAINT_TRIGGER")))).toBe(false)
    expect(InterlinkProjectors.intact(Cause.die(code(undefined)))).toBe(false)
  })
})

describe("which driver causes leave the transaction intact", () => {
  // Use the native error and Effect's SQLite classifier, then build the same wrappers as the driver and Drizzle.
  const native = (statement: string, setup: readonly string[]) => {
    using db = new NativeDatabase(":memory:")
    for (const sql of setup) db.run(sql)
    try {
      db.run(statement)
    } catch (error) {
      if (error instanceof SQLiteError) return error
      throw error
    }
    throw new Error("expected the native statement to fail")
  }
  const table = "CREATE TABLE t (id TEXT)"
  const missing = native("UPDATE t SET read_seq = 1", [table])
  const other = native("UPDATE t SET time_read = 1", [table])
  const trigger = (action: "ABORT" | "ROLLBACK") =>
    native("INSERT INTO t VALUES ('x')", [
      table,
      `CREATE TRIGGER g BEFORE INSERT ON t BEGIN SELECT RAISE(${action}, 'forced'); END`,
    ])
  const driver = (error: SQLiteError) => new SqlError({ reason: classifySqliteError(error, { operation: "execute" }) })
  const query = (cause: Cause.Cause<unknown>) => new EffectDrizzleQueryError({ query: "fixture", params: [], cause })
  const intact = InterlinkProjectors.intact

  for (const kind of ["fail", "die"] as const) {
    test(`isolates a single SQLITE_ERROR as ${kind}, with or without Drizzle`, () => {
      expect([missing.code, missing.errno]).toEqual(["SQLITE_ERROR", 1])
      const cause = kind === "fail" ? Cause.fail : Cause.die
      const error = driver(missing)
      expect(intact(cause(missing))).toBe(true)
      expect(intact(cause(error))).toBe(true)
      expect(intact(cause(query(Cause.fail(error))))).toBe(true)
      expect(intact(cause(query(Cause.die(error))))).toBe(true)
    })
  }

  for (const action of ["ABORT", "ROLLBACK"] as const) {
    test(`propagates a native trigger's ${action}`, () => {
      const error = trigger(action)
      expect([error.code, error.errno & 0xff]).toEqual(["SQLITE_CONSTRAINT_TRIGGER", 19])
      expect(intact(Cause.die(query(Cause.fail(driver(error)))))).toBe(false)
    })
  }

  for (const order of ["first", "last"] as const) {
    const combine = <E>(cause: Cause.Cause<E>) =>
      order === "first" ? Cause.combine(Cause.interrupt(1), cause) : Cause.combine(cause, Cause.interrupt(1))
    test(`propagates an outer cause with an interrupt ${order}`, () => {
      const error = Cause.die(query(Cause.fail(driver(missing))))
      expect(intact(combine(error))).toBe(false)
    })
    test(`propagates a nested cause with an interrupt ${order}`, () => {
      expect(intact(Cause.die(query(combine(Cause.fail(driver(missing))))))).toBe(false)
    })
  }

  test("propagates two distinct outer or nested failures, even when both codes are SQLITE_ERROR", () => {
    const first = Cause.fail(driver(missing))
    const second = Cause.fail(driver(other))
    const outer = Cause.combine(Cause.die(query(first)), Cause.die(query(second)))
    const inner = Cause.combine(first, second)
    // Effect deduplicates equal reasons; make sure these witnesses really contain two.
    expect(outer.reasons).toHaveLength(2)
    expect(inner.reasons).toHaveLength(2)
    expect(intact(outer)).toBe(false)
    expect(intact(Cause.die(query(inner)))).toBe(false)
  })

  test("propagates an interrupt-only cause, bare or wrapped by Drizzle", () => {
    const cause = Cause.interrupt(1)
    expect(intact(cause)).toBe(false)
    expect(intact(Cause.die(query(cause)))).toBe(false)
  })
})

const promote = (sessionID: Session.ID) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    return yield* SessionInbox.promote(db, yield* Bus.Service, sessionID, "input")
  })
/** The native event stream's position for a session: the bus writes it after the projectors, in the same transaction. */
const position = (sessionID: Session.ID) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const rows = yield* db
      .select({ seq: EventSequenceTable.seq })
      .from(EventSequenceTable)
      .where(sql`${EventSequenceTable.aggregate_id} = ${sessionID}`)
      .all()
      .pipe(Effect.orDie)
    return rows[0]?.seq
  })
const transcript = (sessionID: Session.ID) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    return yield* db
      .select({ id: SessionMessageTable.id })
      .from(SessionMessageTable)
      .where(sql`${SessionMessageTable.session_id} = ${sessionID}`)
      .all()
      .pipe(Effect.orDie)
  })

describe("inside a native promotion", () => {
  enabled.live("a projector failure that rolled the transaction back fails the promotion; nothing is written", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const id = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "x" })).id
        const { db } = yield* Database.Service
        yield* db
          .run(
            sql.raw(
              "CREATE TRIGGER acf_test_rollback BEFORE UPDATE ON _acf_interlink BEGIN SELECT RAISE(ROLLBACK, 'forced'); END",
            ),
          )
          .pipe(Effect.orDie)
        const before = (yield* transcript(b.session.id)).length
        const seq = yield* position(b.session.id)
        const result = yield* Effect.exit(promote(b.session.id))
        expect(Exit.isFailure(result)).toBe(true)
        // Nothing after the projector ran outside a transaction: the session's event position did not move.
        expect(yield* position(b.session.id)).toBe(seq)
        // The native event was not written in part: the input is still waiting and the transcript is unchanged.
        expect(
          (yield* Session.Service.use((sessions) => sessions.inbox(b.session.id))).map((item) => String(item.id)),
        ).toContain(id)
        expect((yield* transcript(b.session.id)).length).toBe(before)
      }),
    ),
  )

  enabled.live("a projector failure that left it intact is logged; the promotion completes (confusable control)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const id = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "x" })).id
        const { db } = yield* Database.Service
        // A table the projector cannot write: its UPDATE fails with SQLITE_ERROR.
        yield* db.run(sql.raw("ALTER TABLE _acf_interlink RENAME COLUMN read_seq TO read_seq_gone")).pipe(Effect.orDie)
        const result = yield* Effect.exit(promote(b.session.id))
        expect(Exit.isSuccess(result)).toBe(true)
        expect(
          (yield* Session.Service.use((sessions) => sessions.inbox(b.session.id))).map((item) => item.id),
        ).not.toContain(id)
      }),
    ),
  )
})
