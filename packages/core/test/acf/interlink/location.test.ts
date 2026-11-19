// CP-ocp-103 2.1 (v0.10.14): `experimental.interlink.enabled` is read per Location, as upstream reads a global
// service's switch (Schedule's `experimental.schedules`). Sender and recipient must both be in Locations where it is
// on; a Location turned off mid-task leaves nothing stranded. Through the real graph and real Location reloads.
import { beforeEach, describe, expect } from "bun:test"
import path from "path"
import { sql } from "drizzle-orm"
import { Deferred, Effect, Fiber, Option } from "effect"
import { Database as Native } from "bun:sqlite"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { Info } from "@opencode/schema/config"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { ConfigIntegration } from "@opencode/core/config/integration"
import { Integration } from "@opencode/core/integration"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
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
  eventually,
  execution,
  location,
  metadata,
  party,
  ref,
  reply,
  step,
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

/** A sender whose `interlink` rule asks, so a send waits on the user (LS-M01). */
const asking = {
  ...configuration,
  agents: {
    ...configuration.agents,
    principal: {
      ...configuration.agents.principal,
      permissions: [
        { action: "interlink", resource: "*", effect: "ask" },
        { action: "external_directory", resource: "*", effect: "allow" },
      ],
    },
  },
}

/**
 * The native in-place reload: `Config.integration` runs the same private reload a file change does, without disposing
 * the Location (the fix confirmation's F1-F3, F6). The changed switch is read from the real project file.
 */
const configReload = (scoped: Party["scoped"]) =>
  Config.Service.use((config) => {
    if (!config.integration) return Effect.die("native integration reload is absent")
    const id = Integration.ID.make("location-test-reload")
    return config.integration(
      id,
      new ConfigIntegration.Document({
        type: "document",
        integrationID: id,
        connection: { type: "env", name: "LOCATION_TEST_NO_CREDENTIALS" },
        info: new Info({}),
      }),
    )
  }).pipe(Effect.provide(scoped))

describe("the switch follows an in-place reload (2.1, LC-M01)", () => {
  for (const initial of [false, true])
    enabled.live(`${initial ? "on to off" : "off to on"}: the permission defaults follow, as the tools do`, () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const settings = (on: boolean) => ({ ...configuration, experimental: { interlink: { enabled: on } } })
          const a = yield* party(yield* location(dir, settings(initial)), "principal")
          const defaults = Agent.Service.use((agents) => agents.get(Agent.ID.make("plain"))).pipe(
            Effect.provide(a.scoped),
            Effect.map(
              (agent) =>
                (agent?.permissions ?? []).filter(
                  (rule) =>
                    (rule.action === "interlink" && rule.effect === "deny") ||
                    (rule.action === "interlink_reset" && rule.effect === "ask"),
                ).length,
            ),
          )
          expect(yield* defaults).toBe(initial ? 2 : 0)
          expect(yield* tools(a)).toContain(initial ? "interlink" : "read")
          yield* Effect.promise(() => Bun.write(path.join(dir, "opencode.json"), JSON.stringify(settings(!initial))))
          yield* configReload(a.scoped)
          yield* eventually(defaults.pipe(Effect.map((count) => count === (initial ? 0 : 2))))
          expect(yield* defaults).toBe(initial ? 0 : 2)
          yield* eventually(tools(a).pipe(Effect.map((names) => names.includes("interlink") === !initial)))
          expect((yield* tools(a)).includes("session_status")).toBe(!initial)
        }),
      ),
    )

  // A request keeps the tool snapshot it started with across a reload (`tool.ts`, Schedule's own comment), so a send
  // from that snapshot after the switch went off reaches Interlink's code with no ask. v0.10.19: as Schedule rechecks
  // its flag on each call (`tool/plugin/schedule.ts:57-64`), the call reads the sender's switch at entry and is refused.
  // The tools themselves are gone for the session's next request.
  for (const change of [false, true])
    enabled.live(
      `a send from a request's snapshot taken before the reload: ${change ? "refused at entry" : "on control, sent"}`,
      () =>
        withDir((aDir) =>
          withDir((bDir) =>
            Effect.gen(function* () {
              const a = yield* party(yield* location(aDir), "principal")
              const b = yield* party(yield* location(bDir), "principal")
              const snapshot = yield* a.registry.snapshot()
              const settings = { ...configuration, experimental: { interlink: { enabled: !change } } }
              yield* Effect.promise(() => Bun.write(path.join(aDir, "opencode.json"), JSON.stringify(settings)))
              yield* configReload(a.scoped)
              if (change) yield* eventually(tools(a).pipe(Effect.map((names) => !names.includes("interlink"))))
              const result = yield* snapshot
                .execute({
                  sessionID: a.session.id,
                  agent: Agent.ID.make(a.agent),
                  messageID: yield* step(a.session.id, a.agent),
                  call: {
                    type: "tool-call",
                    id: "call_snapshot",
                    name: "interlink",
                    input: { sessionID: b.session.id, prompt: "from the old snapshot" },
                  },
                })
                .pipe(
                  Effect.map((value) => ({ status: "completed" as const, output: value.output })),
                  Effect.catchTag("Tool.Error", (error) =>
                    Effect.succeed({ status: "error" as const, output: error.message }),
                  ),
                )
              expect(result.status).toBe(change ? "error" : "completed")
              if (change) expect(result.output).toContain(InterlinkText.refusal.senderOff)
              expect((yield* waiting(b.session.id)).length).toBe(change ? 0 : 1)
              if (change) expect(yield* tools(a)).not.toContain("interlink")
            }),
          ),
        ),
    )

  // v0.10.19: a return becomes a counted send where it converts to a message (its task has closed), so its sender's
  // switch is read there, before any ask; a closing return is not counted and is not read.
  enabled.live("a closing return from a snapshot taken before the reload still closes its task (not counted)", () =>
    withDir((aDir) =>
      withDir((bDir) =>
        Effect.gen(function* () {
          const a = yield* party(yield* location(aDir), "principal")
          const b = yield* party(yield* location(bDir), "principal")
          const task = metadata(
            yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "a task to answer" }),
          ).id
          const snapshot = yield* b.registry.snapshot()
          const settings = { ...configuration, experimental: { interlink: { enabled: false } } }
          yield* Effect.promise(() => Bun.write(path.join(bDir, "opencode.json"), JSON.stringify(settings)))
          yield* configReload(b.scoped)
          yield* eventually(tools(b).pipe(Effect.map((names) => !names.includes("interlink"))))
          const result = yield* snapshot.execute({
            sessionID: b.session.id,
            agent: Agent.ID.make(b.agent),
            messageID: yield* step(b.session.id, b.agent),
            call: {
              type: "tool-call",
              id: "call_closing",
              name: "interlink",
              input: { kind: "return", task, prompt: "the answer after all" },
            },
          })
          expect(result.output).toContain(`It closed task ${task}.`)
          const service = yield* AcfInterlink.Service
          expect((yield* service.row(task as AcfInterlink.ID))?.state).toBe("returned")
          expect((yield* waiting(a.session.id)).length).toBe(1)
        }),
      ),
    ),
  )

  for (const change of [false, true])
    enabled.live(
      `a converted return from a snapshot taken before the reload: ${change ? "refused at entry" : "on control, sent"}`,
      () =>
        withDir((aDir) =>
          withDir((bDir) =>
            Effect.gen(function* () {
              const a = yield* party(yield* location(aDir), "principal")
              const b = yield* party(yield* location(bDir), "principal")
              const task = metadata(
                yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "a task to close" }),
              ).id
              yield* call(a, "interlink", { cancel: task })
              const snapshot = yield* b.registry.snapshot()
              const settings = { ...configuration, experimental: { interlink: { enabled: !change } } }
              yield* Effect.promise(() => Bun.write(path.join(bDir, "opencode.json"), JSON.stringify(settings)))
              yield* configReload(b.scoped)
              if (change) yield* eventually(tools(b).pipe(Effect.map((names) => !names.includes("interlink"))))
              const result = yield* snapshot
                .execute({
                  sessionID: b.session.id,
                  agent: Agent.ID.make(b.agent),
                  messageID: yield* step(b.session.id, b.agent),
                  call: {
                    type: "tool-call",
                    id: "call_converted",
                    name: "interlink",
                    input: { kind: "return", task, prompt: "a late answer" },
                  },
                })
                .pipe(
                  Effect.map((value) => ({ status: "completed" as const, output: value.output })),
                  Effect.catchTag("Tool.Error", (error) =>
                    Effect.succeed({ status: "error" as const, output: error.message }),
                  ),
                )
              expect(result.status).toBe(change ? "error" : "completed")
              if (change) expect(result.output).toContain(InterlinkText.refusal.senderOff)
              expect((yield* waiting(a.session.id)).length).toBe(change ? 0 : 1)
            }),
          ),
        ),
    )
})

/**
 * One native case of the sender's side: a full teardown of the sender's Location declines an unclaimed waiting ask.
 * v0.10.15 took this as the whole sender side and built no sender check; the fix confirmation refuted that (LC-M01).
 * An in-place configuration reload keeps the ask alive, and a teardown leaves a claimed reply to its owner. Since
 * v0.10.19 the sender's switch is read once when a counted send runs, at entry, as Schedule rechecks its flag on each
 * call; a send past that read may finish (`audit-fix-confirm.test.ts` F1, F2, F6).
 */
describe("the sender's switch turned off while its send waits (2.11, LS-M01)", () => {
  for (const kind of ["message", "start"] as const)
    enabled.live(`${kind}: the reload declines the waiting ask; nothing is written, sent or created`, () =>
      withDir((aDir) =>
        withDir((bDir) =>
          Effect.gen(function* () {
            const a = yield* party(yield* location(aDir, asking), "principal")
            const b = yield* party(yield* location(bDir), "principal")
            const before = yield* sessionCount()
            const input =
              kind === "start"
                ? { kind: "task", target_project: bDir, agent: "principal", prompt: "after the ask" }
                : { kind, sessionID: b.session.id, prompt: "after the ask" }
            const pending = yield* call(a, "interlink", input).pipe(Effect.forkChild)
            yield* asked(a.scoped, "interlink")
            yield* turn(aDir, { ...asking, experimental: { interlink: { enabled: false } } })
            const service = yield* AcfInterlink.Service
            expect(yield* service.on(a.session)).toBe(false)
            expect(yield* service.on(b.session)).toBe(true)
            const settled = yield* Fiber.await(pending).pipe(Effect.timeoutOption("5 seconds"))
            expect(Option.isSome(settled)).toBe(true)
            expect(Option.isSome(settled) && settled.value._tag === "Failure").toBe(true)
            expect(yield* rows()).toEqual([])
            expect(yield* waiting(b.session.id)).toEqual([])
            expect(yield* sessionCount()).toBe(before)
          }),
        ),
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
          // So is a second return, which would become a counted message to that caller (2.3 Return).
          const again = yield* call(b, "interlink", { kind: "return", task: id, prompt: "a second answer" })
          expect(again.status).toBe("error")
          expect(text(again)).toContain("Interlink is turned off in the project of")
          expect((yield* waiting(a.session.id)).some((item) => item.includes("a second answer"))).toBe(false)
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
    return { value, all: seen, interlink: seen.filter((sql) => sql.includes("_acf_interlink")) }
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

/**
 * A Location with the switch off, once the table exists (ISC 308). After the first send anywhere the table serves the
 * whole home, so a native event in a Location with the switch off reaches Interlink's handlers. Each handler reads
 * first and stops there for a session Interlink has no row for: indexed reads only, no Interlink write, no Interlink
 * transaction and no inbox gate.
 */
describe("a Location with the switch off, once the table exists (2.1, ISC 308)", () => {
  const promote = (sessionID: Session.ID) =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      return yield* SessionInbox.promote(db, yield* Bus.Service, sessionID, "input")
    })
  const darkConfig = {
    ...configuration,
    experimental: { interlink: { enabled: false }, subagent_attached_return: true },
  }
  const onConfig = { ...configuration, experimental: { interlink: { enabled: true }, subagent_attached_return: true } }
  const attached = (config: typeof onConfig, value: boolean) => ({
    ...config,
    experimental: { ...config.experimental, subagent_attached_return: value },
  })

  /** Rows written to Interlink's table, counted by triggers, which fire only for rows actually changed. */
  const audit = Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db.run(sql.raw("CREATE TABLE IF NOT EXISTS audit_interlink_writes (op TEXT NOT NULL)")).pipe(Effect.orDie)
    for (const op of ["INSERT", "UPDATE", "DELETE"])
      yield* db
        .run(
          sql.raw(
            `CREATE TRIGGER IF NOT EXISTS audit_interlink_${op.toLowerCase()} AFTER ${op} ON _acf_interlink ` +
              `BEGIN INSERT INTO audit_interlink_writes VALUES ('${op}'); END`,
          ),
        )
        .pipe(Effect.orDie)
    yield* db.run(sql.raw("DELETE FROM audit_interlink_writes")).pipe(Effect.orDie)
  })
  const written = Effect.gen(function* () {
    const { db } = yield* Database.Service
    return yield* db.all<{ op: string }>(sql.raw("SELECT op FROM audit_interlink_writes")).pipe(Effect.orDie)
  })

  /**
   * Interlink's own transactions in a statement trace: one that opens on an Interlink statement and writes no event
   * position. A native publish also runs Interlink's inline projectors, but always records its event position.
   */
  const owned = (statements: readonly string[]) => {
    const groups: string[][] = []
    const state = { open: undefined as string[] | undefined }
    for (const statement of statements) {
      const head = statement.trim().toLowerCase()
      if (head.startsWith("begin")) state.open = []
      else if (state.open && (head.startsWith("commit") || head.startsWith("rollback"))) {
        groups.push(state.open)
        state.open = undefined
      } else state.open?.push(statement)
    }
    return groups.filter(
      (group) =>
        group[0]?.includes("_acf_interlink") === true && !group.some((item) => item.includes("event_sequence")),
    )
  }

  /** The query plan of each distinct Interlink read: every step on its table must use an index. */
  const plans = Effect.fn("LocationTest.plans")(function* (statements: readonly string[]) {
    const { db } = yield* Database.Service
    const reads = [
      ...new Set(statements.filter((item) => /^\s*select/i.test(item) && item.includes('"_acf_interlink"'))),
    ]
    return yield* Effect.forEach(reads, (read) =>
      db.all<{ detail: string }>(sql.raw(`EXPLAIN QUERY PLAN ${read}`)).pipe(
        Effect.orDie,
        Effect.map((rows) => rows.map((item) => item.detail).filter((detail) => detail.includes("_acf_interlink"))),
      ),
    ).pipe(Effect.map((all) => all.flat()))
  })

  /** Each native event the reviewer named, against one session: both Stop paths, boot, undo, a cancel, an agent
   * selection and the deletion. */
  const nativeWork = (dir: string, config: typeof onConfig, subject: Party) =>
    Effect.gen(function* () {
      const jobs = yield* SubagentJob.Service
      const sessions = yield* Session.Service
      const service = yield* AcfInterlink.Service
      yield* jobs.stop(subject.session.id)
      yield* turn(dir, attached(config, false))
      yield* jobs.stop(subject.session.id)
      yield* service.afterRecovery(yield* service.boot)
      const boundary = SessionMessage.ID.create()
      yield* sessions.prompt({ sessionID: subject.session.id, id: boundary, text: "a person's prompt", resume: false })
      yield* promote(subject.session.id)
      yield* sessions.revert.stage({ sessionID: subject.session.id, messageID: boundary, files: false })
      yield* sessions.revert.commit(subject.session.id)
      const queued = SessionMessage.ID.create()
      yield* sessions.prompt({
        sessionID: subject.session.id,
        id: queued,
        text: "queued",
        delivery: "queue",
        resume: false,
      })
      yield* sessions.cancelInbox({ sessionID: subject.session.id, inboxID: queued })
      // A model switch reaches the same reply-tool read as an agent switch (C-3, ISC 548).
      yield* sessions.switchModel({ sessionID: subject.session.id, model: ref("test/other") })
      yield* sessions.switchAgent({ sessionID: subject.session.id, agent: Agent.ID.make("plain") })
      yield* sessions.remove(subject.session.id)
      yield* Effect.sleep("100 millis")
      yield* turn(dir, config)
    })

  enabled.live("native work on a session Interlink never touched costs indexed reads only, off or on", () =>
    withDir((on) =>
      withDir((dark) =>
        Effect.gen(function* () {
          const here = yield* location(on, onConfig)
          const c = yield* party(here, "principal")
          const d = yield* party(here, "principal")
          yield* task(c, d, "makes the table")
          const fresh = yield* party(here, "principal")
          const x = yield* party(yield* location(dark, darkConfig), "principal")
          yield* audit
          for (const [dir, config, subject] of [
            [dark, darkConfig, x],
            [on, onConfig, fresh],
          ] as const) {
            const run = yield* traced(nativeWork(dir, config, subject))
            expect(yield* written).toEqual([])
            expect(owned(run.all)).toEqual([])
            // Interlink statements are reads, or a native publish's inline projector update that matched no row.
            expect(run.interlink.filter((item) => !/^\s*(select|update)/i.test(item))).toEqual([])
            const steps = yield* plans(run.interlink)
            expect(steps.length).toBeGreaterThan(0)
            expect(steps.filter((detail) => !detail.includes("USING"))).toEqual([])
          }
          // Confusable control, the same instruments on a session that holds a task: its Stop, undo and deletion
          // write rows and open Interlink's own transactions.
          const run = yield* traced(nativeWork(on, onConfig, d))
          expect((yield* written).length).toBeGreaterThan(0)
          expect(owned(run.all).length).toBeGreaterThan(0)
        }),
      ),
    ),
  )

  enabled.live("the undo reconcile takes no inbox gate for a session Interlink has no row for", () =>
    withDir((on) =>
      Effect.gen(function* () {
        const here = yield* location(on, onConfig)
        const c = yield* party(here, "principal")
        const d = yield* party(here, "principal")
        yield* task(c, d, "makes the table")
        const fresh = yield* party(here, "principal")
        const service = yield* AcfInterlink.Service
        const hold = (sessionID: Session.ID) =>
          Effect.gen(function* () {
            const release = yield* Deferred.make<void>()
            const entered = yield* Deferred.make<void>()
            const fiber = yield* SessionInbox.serialized(
              sessionID,
              Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
            ).pipe(Effect.forkChild)
            yield* Deferred.await(entered)
            return { release: Deferred.succeed(release, undefined).pipe(Effect.andThen(Fiber.join(fiber))) }
          })
        const free = yield* hold(fresh.session.id)
        expect(Option.isSome(yield* service.reconcile(fresh.session.id).pipe(Effect.timeoutOption("1 second")))).toBe(
          true,
        )
        yield* free.release
        // Confusable control: the recipient of a task waits for its gate.
        const busy = yield* hold(d.session.id)
        expect(Option.isNone(yield* service.reconcile(d.session.id).pipe(Effect.timeoutOption("300 millis")))).toBe(
          true,
        )
        yield* busy.release
      }),
    ),
  )
})
