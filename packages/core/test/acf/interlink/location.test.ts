// CP-ocp-103 2.1 (v0.10.14): `experimental.interlink.enabled` is read per Location, as upstream reads a global
// service's switch (Schedule's `experimental.schedules`). Sender and recipient must both be in Locations where it is
// on; a Location turned off mid-task leaves nothing stranded. Through the real graph and real Location reloads.
import { beforeEach, describe, expect } from "bun:test"
import path from "path"
import { Effect, Fiber } from "effect"
import { Database as Native } from "bun:sqlite"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkSql } from "@opencode/core/acf/interlink/sql"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { Database } from "@opencode/core/database/database"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Session } from "@opencode/core/session"
import { Location } from "@opencode/core/location"
import { SessionTable } from "@opencode/core/session/sql"
import {
  asked,
  call,
  configuration,
  enabled,
  execution,
  location,
  metadata,
  party,
  reply,
  text,
  withDir,
  type Party,
} from "./harness"

const Table = InterlinkSql.InterlinkTable
const off = { ...configuration, experimental: { interlink: { enabled: false } } }

beforeEach(() => {
  execution.running.clear()
  execution.wakes.length = 0
})

const rows = Effect.fn("LocationTest.rows")(function* () {
  const { db } = yield* Database.Service
  if (!(yield* InterlinkSql.exists(db))) return []
  return yield* db.select().from(Table).all().pipe(Effect.orDie)
})
const sessionCount = Effect.fn("LocationTest.sessions")(function* () {
  const { db } = yield* Database.Service
  return (yield* db.select({ id: SessionTable.id }).from(SessionTable).all().pipe(Effect.orDie)).length
})
const waiting = (sessionID: Session.ID) =>
  Session.Service.use((sessions) => sessions.inbox(sessionID)).pipe(
    Effect.map((items) =>
      items.flatMap((item) => (item.type === "synthetic" || item.type === "user" ? [item.payload.text] : [])),
    ),
  )
const tools = (from: Party) => from.registry.snapshot([]).pipe(Effect.map((s) => s.definitions.map((d) => d.name)))
const task = (from: Party, to: Party, prompt = "do it") =>
  call(from, "interlink", { kind: "task", sessionID: to.session.id, prompt }).pipe(
    Effect.map((result) => metadata(result).id),
  )
/** Rewrites a Location's configuration and reloads it, as a configuration change does. */
const turn = Effect.fn("LocationTest.turn")(function* (dir: string, config: unknown) {
  yield* Effect.promise(() => Bun.write(path.join(dir, "opencode.json"), JSON.stringify(config)))
  const locations = yield* LocationServiceMap.Service
  yield* locations.invalidate(LocationServiceMap.canonical(Location.Ref.make({ directory: dir as never })))
})

describe("per-Location switch", () => {
  enabled.live("a Location without the switch gets no Interlink tools; a sibling with it does", () =>
    withDir((on) =>
      withDir((dark) =>
        Effect.gen(function* () {
          const a = yield* party(yield* location(on), "principal")
          const b = yield* party(yield* location(dark, off), "principal")
          expect(yield* tools(a)).toContain("interlink")
          expect(yield* tools(a)).toContain("session_status")
          expect(yield* tools(b)).not.toContain("interlink")
          expect(yield* tools(b)).not.toContain("session_status")
        }),
      ),
    ),
  )

  enabled.live("a recipient whose Location is off is refused, task or message, and nothing is written", () =>
    withDir((on) =>
      withDir((dark) =>
        Effect.gen(function* () {
          const a = yield* party(yield* location(on), "principal")
          const b = yield* party(yield* location(dark, off), "principal")
          for (const kind of ["task", "message"] as const) {
            const refused = yield* call(a, "interlink", { kind, sessionID: b.session.id, prompt: "hello" })
            expect(refused.status).toBe("error")
            expect(text(refused)).toContain("Interlink is turned off in the project of")
          }
          expect(yield* rows()).toEqual([])
          expect(yield* waiting(b.session.id)).toEqual([])
        }),
      ),
    ),
  )

  enabled.live("no session is started in a project whose Location is off", () =>
    withDir((on) =>
      withDir((dark) =>
        Effect.gen(function* () {
          const a = yield* party(yield* location(on), "principal")
          // A session there makes the project known, as any use of it does.
          yield* party(yield* location(dark, off), "principal")
          const before = yield* sessionCount()
          const refused = yield* call(a, "interlink", {
            kind: "task",
            target_project: dark,
            agent: "principal",
            prompt: "start here",
          })
          expect(text(refused)).toContain("so no session can be started there")
          expect(yield* sessionCount()).toBe(before)
          expect(yield* rows()).toEqual([])
        }),
      ),
    ),
  )

  enabled.live("status lists a loaded session where it is on, not one where it is off, and names the off one", () =>
    withDir((on) =>
      withDir((dark) =>
        Effect.gen(function* () {
          const where = yield* location(on)
          const a = yield* party(where, "principal")
          const c = yield* party(where, "principal")
          const b = yield* party(yield* location(dark, off), "principal")
          const listed = text(yield* call(a, "session_status", { mode: "active" }))
          expect(listed).toContain(c.session.id)
          expect(listed).not.toContain(b.session.id)
          const named = text(yield* call(a, "session_status", { mode: "session", sessionIDs: [b.session.id] }))
          expect(named).toContain("Interlink is off in its project")
          expect(text(yield* call(a, "session_status", { mode: "session", sessionIDs: [c.session.id] }))).not.toContain(
            "Interlink is off",
          )
        }),
      ),
    ),
  )

  enabled.live("a Location's own pair_limit applies to sends from it", () =>
    withDir((on) =>
      Effect.gen(function* () {
        const where = yield* location(on, {
          ...configuration,
          experimental: { interlink: { enabled: true, pair_limit: 2 } },
        })
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const send = (prompt: string) => call(a, "interlink", { sessionID: b.session.id, prompt })
        expect((yield* send("one")).status).toBe("completed")
        expect((yield* send("two")).status).toBe("completed")
        const third = yield* send("three").pipe(Effect.forkChild)
        const ask = yield* asked(a.scoped, "interlink_reset")
        expect((ask.metadata as { interlink_reset: { limit: number } }).interlink_reset.limit).toBe(2)
        yield* reply(a.scoped, ask.id, "reject")
        yield* Fiber.await(third)
      }),
    ),
  )
})

describe("a Location turned off mid-task (2.1, 2.4a)", () => {
  enabled.live("the holder's open tasks close as unanswerable and the caller is told; later sends are refused", () =>
    withDir((on) =>
      withDir((turned) =>
        Effect.gen(function* () {
          const a = yield* party(yield* location(on), "principal")
          const b = yield* party(yield* location(turned), "principal")
          const id = yield* task(a, b, "the task")
          yield* turn(turned, off)
          const refused = yield* call(a, "interlink", { sessionID: b.session.id, prompt: "still there?" })
          expect(text(refused)).toContain("Interlink is turned off in the project of")
          const row = (yield* rows()).find((item) => item.id === id)!
          expect([row.state, row.reason]).toEqual(["closed", "no return tool"])
          expect((yield* waiting(a.session.id)).some((item) => item.includes(id))).toBe(true)
          // Nothing still owed: the close told the caller in its own transaction (2.4a, form a).
          expect((yield* rows()).filter((item) => item.owed !== null)).toEqual([])
        }),
      ),
    ),
  )

  enabled.live("a return to a caller whose Location is now off still closes its task and is delivered", () =>
    withDir((turned) =>
      withDir((on) =>
        Effect.gen(function* () {
          const a = yield* party(yield* location(turned), "principal")
          const b = yield* party(yield* location(on), "principal")
          const id = yield* task(a, b, "the task")
          yield* turn(turned, off)
          const returned = yield* call(b, "interlink", { kind: "return", task: id, prompt: "the answer" })
          expect(returned.status).toBe("completed")
          expect((yield* rows()).find((item) => item.id === id)!.state).toBe("returned")
          expect((yield* waiting(a.session.id)).some((item) => item.includes("the answer"))).toBe(true)
          // A further message citing the task is a new send, and the caller is no longer a recipient.
          const after = yield* call(b, "interlink", { task: id, prompt: "one more thing" })
          expect(text(after)).toContain("Interlink is turned off in the project of")
        }),
      ),
    ),
  )
})

/** The SQL statements the process prepares while `body` runs (bun:sqlite's `query`), for the inert-cost proof. */
const traced = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const seen: string[] = []
    const prototype = Native.prototype as unknown as { query: (sql: string) => unknown }
    const original = prototype.query
    prototype.query = function (this: unknown, sql: string) {
      seen.push(sql)
      return original.call(this, sql)
    }
    const value = yield* body.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          prototype.query = original
        }),
      ),
    )
    return { value, interlink: seen.filter((sql) => sql.includes("_acf_interlink")) }
  })

describe("inert where no Location has it on (2.1)", () => {
  const sweep = (a: Party, b: Party) =>
    Effect.gen(function* () {
      const service = yield* AcfInterlink.Service
      const boot = yield* service.boot
      yield* service.afterRecovery(boot)
      yield* SubagentJob.Service.use((jobs) => jobs.stop(a.session.id))
      yield* Session.Service.use((sessions) => sessions.remove(b.session.id))
      yield* Effect.sleep("50 millis")
      return boot
    })

  enabled.live("boot, recovery, a Stop and a deletion issue no Interlink SQL before the table exists", () =>
    withDir((dark) =>
      Effect.gen(function* () {
        const where = yield* location(dark, {
          ...off,
          experimental: { ...off.experimental, subagent_attached_return: true },
        })
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const run = yield* traced(sweep(a, b))
        expect(run.value).toEqual({ complete: true, wakes: new Set() })
        expect(run.interlink).toEqual([])
        expect(yield* rows()).toEqual([])
      }),
    ),
  )

  enabled.live("the same sweep reads Interlink's table once one exists (confusable control)", () =>
    withDir((on) =>
      Effect.gen(function* () {
        const where = yield* location(on, { ...configuration, experimental: { subagent_attached_return: true } })
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const c = yield* party(where, "principal")
        yield* task(c, a, "makes the table")
        const run = yield* traced(sweep(a, b))
        expect(run.interlink.length).toBeGreaterThan(0)
      }),
    ),
  )
})
