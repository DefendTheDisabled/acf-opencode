// CP-ocp-103 late-seam audit (Associate-GPT), Appendix A, ported from relay-files/multi-caller-interlink-v2/
// 2026-11-08T23-14_audit_cp-103-late-seams-code-gpt.md (SHA-256 d810a72e71af63b04d37857a3caf25012d34623f4dd56ce4599926258e15787c).
// Deliberate changes: L3 asserts two existence reads, the corrected cost contract (LS-S01); the diagnostic logs and the
// values computed only for them removed.
// Independent user0545 probes, through the native internal registration only (the harness's own location helper is not used).
import { beforeEach, expect, test } from "bun:test"
import { Database as Native } from "bun:sqlite"
import { sql } from "drizzle-orm"
import path from "node:path"
import { Deferred, Effect, Exit, Fiber, Option, Scope } from "effect"
import ts from "typescript"
import { AbsolutePath } from "@opencode/core/schema"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Session } from "@opencode/core/session"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { Agent } from "@opencode/core/agent"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { asked, call, configuration, enabled, eventually, execution, party, reply, withDir } from "./harness"

beforeEach(() => {
  execution.running.clear()
  execution.wakes.length = 0
  execution.interrupts.length = 0
  execution.hold = undefined
})
const on = { ...configuration, experimental: { interlink: { enabled: true } } }
const off = { ...configuration, experimental: { interlink: { enabled: false } } }
const asking = {
  ...on,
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
const where = (dir: string, config: unknown) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => Bun.write(path.join(dir, "opencode.json"), JSON.stringify(config)))
    return Location.Ref.make({ directory: AbsolutePath.make(dir) })
  })
const turnOff = (dir: string) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => Bun.write(path.join(dir, "opencode.json"), JSON.stringify(off)))
    const locations = yield* LocationServiceMap.Service
    yield* locations.invalidate(LocationServiceMap.canonical(Location.Ref.make({ directory: AbsolutePath.make(dir) })))
  })
const rows = Effect.gen(function* () {
  const database = yield* Database.Service
  if (!(yield* InterlinkSql.exists(database.db))) return []
  return yield* database.db.select().from(InterlinkSql.InterlinkTable).all().pipe(Effect.orDie)
})

for (const kind of ["message", "task", "start"] as const)
  for (const change of [false, true])
    enabled.live(
      `L1 ${kind}: ${change ? (kind === "message" ? "recipient reloads off while permission waits: completes (convention)" : "recipient reloads off while permission waits: cannot return, refused") : "unchanged on control"}`,
      () =>
        withDir((aDir) =>
          withDir((bDir) =>
            Effect.gen(function* () {
              const a = yield* party(yield* where(aDir, asking), "principal")
              const b = yield* party(yield* where(bDir, on), "principal")
              expect((yield* a.registry.snapshot([])).definitions.map((tool) => tool.name)).toContain("interlink")
              const input =
                kind === "start"
                  ? { kind: "task", target_project: bDir, agent: "principal", prompt: "after permission" }
                  : { kind, sessionID: b.session.id, prompt: "after permission" }
              const pending = yield* call(a, "interlink", input).pipe(Effect.forkChild)
              const request = yield* asked(a.scoped, "interlink")
              if (change) yield* turnOff(bDir)
              const service = yield* AcfInterlink.Service
              expect(yield* service.on(b.session)).toBe(!change)
              yield* reply(a.scoped, request.id, "once")
              const result = yield* Fiber.join(pending)
              const effects = yield* rows
              // v0.10.18 (maintainer, option 3): a message already waiting on its ask when the switch turns off may finish. A task
              // or a start is still refused: after the ask its recipient can no longer return it (MF-06, LC-M02), since a
              // Location with the switch off has no Interlink tool.
              const refused = change && kind !== "message"
              expect(result.status).toBe(refused ? "error" : "completed")
              if (refused) expect(effects).toEqual([])
              if (change && kind === "message")
                expect((yield* Session.Service.use((sessions) => sessions.inbox(b.session.id))).length).toBe(1)
            }),
          ),
        ),
    )

// SQL-client execution path, including warm native query-cache entries. Each returned statement is proxied:
// preparing a statement without executing it is deliberately NOT counted. L2 calibrates the exact driver path.
const traced = <A, E, R>(body: Effect.Effect<A, E, R>, observe?: (statement: string, params: unknown[]) => void) =>
  Effect.gen(function* () {
    const seen: string[] = []
    const active = { value: true }
    const restores: (() => void)[] = []
    const query = Native.prototype.query
    Native.prototype.query = function (this: Native, input: string) {
      const statement = query.call(this, input)
      const proxy: typeof statement = new Proxy(statement, {
        get(target, key) {
          // oxlint-disable-next-line no-restricted-globals -- Genuine reflection over native Statement methods.
          const value: unknown = Reflect.get(target, key)
          if (typeof value !== "function") return value
          return (...args: unknown[]) => {
            try {
              // oxlint-disable-next-line no-restricted-globals -- Bind the dynamically selected method to its native receiver.
              const result: unknown = Reflect.apply(value, target, args)
              return result === target ? proxy : result
            } finally {
              if (active.value && ["all", "get", "run", "values", "iterate"].includes(String(key))) {
                const expanded = target.toString()
                seen.push(expanded)
                observe?.(expanded, args)
              }
            }
          }
        },
      })
      return proxy
    } as typeof query
    restores.push(() => {
      Native.prototype.query = query
    })
    const direct = Native.prototype as unknown as Record<string, (...args: unknown[]) => unknown>
    for (const method of ["run", "exec"]) {
      const original = direct[method]
      direct[method] = function (this: unknown, ...args: unknown[]) {
        try {
          return original.apply(this, args)
        } finally {
          if (typeof args[0] === "string") seen.push(args[0])
        }
      }
      restores.push(() => {
        direct[method] = original
      })
    }
    const value = yield* body.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          active.value = false
          for (const restore of restores) restore()
        }),
      ),
    )
    return { value, seen, private: seen.filter((statement) => statement.includes("_acf_interlink")) }
  })

enabled.live("L2 actual-execution trace discriminates warm execution from an unexecuted prepared statement", () =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const warm = database.db.all(sql.raw("SELECT 123 as n")).pipe(Effect.orDie)
    yield* warm
    const result = yield* traced(
      Effect.gen(function* () {
        yield* warm
        yield* warm
        database.db.all(sql.raw("SELECT 999 as unexecuted"))
        const native = new Native(":memory:")
        native.query("SELECT 999 as unexecuted")
        native.close()
      }),
    )
    expect(result.seen.filter((statement) => statement.includes("123"))).toHaveLength(2)
    expect(result.seen.some((statement) => statement.includes("999"))).toBe(false)
  }),
)

enabled.live("L3 an unrelated deletion costs two existence reads, recipient then sender, and no transaction", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const loc = yield* where(dir, on)
      const a = yield* party(loc, "principal")
      const b = yield* party(loc, "principal")
      const fresh = yield* party(loc, "principal")
      yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "make table" })
      const service = yield* AcfInterlink.Service
      const negative = yield* traced(service.deleted(fresh.session.id))
      expect(negative.seen.filter((statement) => /^\s*begin/i.test(statement))).toEqual([])
      const reads = negative.private.filter((statement) => /^\s*select/i.test(statement))
      expect(reads).toHaveLength(2)
      expect(reads[0]).toContain("recipient_session")
      expect(reads[1]).toContain("sender_session")
    }),
  ),
)

for (const damage of ["abort", "column"] as const)
  enabled.live(
    `L4 native promotion boundary: ${damage === "abort" ? "ABORT must propagate" : "SQLITE_ERROR leaves native event intact"}`,
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const loc = yield* where(dir, on)
          const a = yield* party(loc, "principal")
          const b = yield* party(loc, "principal")
          yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "native boundary" })
          const database = yield* Database.Service
          yield* database.db
            .run(
              sql.raw(
                damage === "abort"
                  ? "CREATE TRIGGER audit_abort BEFORE UPDATE ON _acf_interlink BEGIN SELECT RAISE(ABORT, 'audit-abort'); END"
                  : "ALTER TABLE _acf_interlink RENAME COLUMN read_seq TO gone",
              ),
            )
            .pipe(Effect.orDie)
          const before = yield* Session.Service.use((sessions) => sessions.inbox(b.session.id))
          const result = yield* Effect.exit(
            SessionInbox.promote(database.db, yield* Bus.Service, b.session.id, "input"),
          )
          expect(Exit.isFailure(result)).toBe(damage === "abort")
          const after = yield* Session.Service.use((sessions) => sessions.inbox(b.session.id))
          if (damage === "abort") expect(after).toEqual(before)
          if (damage === "column") expect(after).toEqual([])
        }),
      ),
  )

for (const source of ["interlink", "isc", "interlink-cli", "INTERLINK", undefined])
  enabled.live(`L5 literal resume predicate: ${source ?? "absent metadata"}`, () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const loc = yield* where(dir, { ...off, experimental: { ...off.experimental, subagent_attached_return: true } })
        const a = yield* party(loc, "principal")
        execution.interrupts.length = 0
        yield* Session.Service.use((sessions) =>
          sessions.synthetic({
            sessionID: a.session.id,
            text: "a steer",
            delivery: "steer",
            resume: false,
            ...(source === undefined ? {} : { metadata: { source } }),
          }),
        )
        yield* SubagentJob.Service.use((jobs) => jobs.stop(a.session.id, { resume: true }))
        expect(execution.interrupts).toEqual([{ sessionID: a.session.id, resume: source !== "interlink" }])
      }),
    ),
  )

// Execute the ACTUAL pinned private function, not a reimplementation or a production export added for tests.
const processSource = await Bun.file(new URL("../../../../server/src/process.ts", import.meta.url)).text()
const parsed = ts.createSourceFile("process.ts", processSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
const pick = (name: string) => {
  const found: ts.VariableDeclaration[] = []
  const walk = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) found.push(node)
    ts.forEachChild(node, walk)
  }
  walk(parsed)
  return found
}
if (pick("installRestartContinuity").length !== 1 || pick("installRestartContinuityOther").length !== 0)
  throw new Error("native function AST discriminator failed")
const compiled = new Bun.Transpiler({ loader: "ts" }).transformSync(
  `const ${pick("installRestartContinuity")[0].getText(parsed)};`,
)
const install = new Function("Effect", "Exit", `${compiled}; return installRestartContinuity;`)(Effect, Exit) as (
  restart: { resumeSuspendedSessions: Effect.Effect<void> },
  after: Effect.Effect<void>,
) => Effect.Effect<void, never, Scope.Scope>

for (const phase of ["recovery", "after"] as const)
  test(`L6 shutdown cancels blocked ${phase}, rather than waiting for its work`, async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Scope.make()
          const entered = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const blocking = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
          const afterSeen: string[] = []
          const after = Effect.sync(() => {
            afterSeen.push("after")
          }).pipe(Effect.andThen(phase === "after" ? blocking : Effect.void))
          yield* install({ resumeSuspendedSessions: phase === "recovery" ? blocking : Effect.void }, after).pipe(
            Effect.provideService(Scope.Scope, scope),
          )
          yield* Deferred.await(entered)
          const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild({ startImmediately: true }))
          // A deadline on joining the closer, not on the closer itself; always release the work and settle it afterwards.
          const result = yield* Fiber.join(closing).pipe(Effect.timeoutOption("100 millis"))
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(closing)
          expect(Option.isSome(result)).toBe(true)
          expect(afterSeen).toEqual(phase === "recovery" ? [] : ["after"])
        }),
      ),
    )
  })

for (const failure of [false, true])
  test(`L7 afterRecovery follows native ${failure ? "failure" : "success"} once`, async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Scope.make()
          const finished = yield* Deferred.make<void>()
          const order: string[] = []
          const recovery = Effect.sync(() => {
            order.push("native")
          }).pipe(Effect.andThen(failure ? Effect.die("controlled recovery failure") : Effect.void))
          const after = Effect.sync(() => {
            order.push("after")
          }).pipe(Effect.andThen(Deferred.succeed(finished, undefined)), Effect.asVoid)
          yield* install({ resumeSuspendedSessions: recovery }, after).pipe(Effect.provideService(Scope.Scope, scope))
          const observed = yield* Deferred.await(finished).pipe(Effect.timeoutOption("100 millis"))
          yield* Scope.close(scope, Exit.void)
          expect(Option.isSome(observed)).toBe(true)
          expect(order).toEqual(["native", "after"])
        }),
      ),
    )
  })

const ownTransactions = (statements: readonly string[]) => {
  const groups: string[][] = []
  const state = { current: undefined as string[] | undefined }
  for (const statement of statements) {
    if (/^\s*begin/i.test(statement)) state.current = []
    else if (/^\s*(commit|rollback)/i.test(statement) && state.current) {
      groups.push(state.current)
      state.current = undefined
    } else state.current?.push(statement)
  }
  return groups.filter(
    (group) => group[0]?.includes("_acf_interlink") && !group.some((statement) => statement.includes("event_sequence")),
  )
}

for (const mode of ["absent", "off", "on", "matched"] as const)
  enabled.live(`L8 independent native statement sweep: ${mode}`, () =>
    withDir((home) =>
      withDir((project) =>
        Effect.gen(function* () {
          const attached = (config: typeof on) => ({
            ...config,
            experimental: { ...config.experimental, subagent_attached_return: true },
          })
          const loc = yield* where(home, attached(mode === "absent" ? off : on))
          const a = yield* party(loc, "principal")
          const b = yield* party(loc, "principal")
          const fresh = yield* party(loc, "principal")
          const sentinel = yield* party(loc, "principal")
          const subjectConfig = attached(mode === "off" || mode === "absent" ? off : on)
          const subject = mode === "matched" ? b : yield* party(yield* where(project, subjectConfig), "principal")
          const sessions = yield* Session.Service
          const database = yield* Database.Service
          const service = yield* AcfInterlink.Service
          if (mode !== "absent") {
            expect(
              (yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "positive row" })).status,
            ).toBe("completed")
            yield* database.db.run(sql.raw("CREATE TABLE audit_row_writes (op TEXT NOT NULL)")).pipe(Effect.orDie)
            for (const op of ["INSERT", "UPDATE", "DELETE"])
              yield* database.db
                .run(
                  sql.raw(
                    `CREATE TRIGGER audit_rows_${op} AFTER ${op} ON _acf_interlink BEGIN INSERT INTO audit_row_writes VALUES ('${op}'); END`,
                  ),
                )
                .pipe(Effect.orDie)
          }
          const writes = Effect.gen(function* () {
            if (mode === "absent") return []
            return yield* database.db.all<{ op: string }>(sql.raw("SELECT op FROM audit_row_writes")).pipe(Effect.orDie)
          })
          const fence = Promise.withResolvers<void>()
          const sweep = Effect.gen(function* () {
            // A native create, both Stop paths, boot/afterRecovery, real promotion/revert/cancel/selection/deletion.
            const extra = yield* sessions.create({ location: fresh.session.location, agent: Agent.ID.make("plain") })
            const boundary = SessionMessage.ID.create()
            yield* sessions.prompt({
              sessionID: subject.session.id,
              id: boundary,
              text: "ordinary prompt",
              resume: false,
            })
            yield* SessionInbox.promote(database.db, yield* Bus.Service, subject.session.id, "input")
            yield* sessions.revert.stage({ sessionID: subject.session.id, messageID: boundary, files: false })
            yield* sessions.revert.commit(subject.session.id)
            const queued = SessionMessage.ID.create()
            yield* sessions.prompt({
              sessionID: subject.session.id,
              id: queued,
              text: "ordinary queued",
              delivery: "queue",
              resume: false,
            })
            yield* sessions.cancelInbox({ sessionID: subject.session.id, inboxID: queued })
            yield* SubagentJob.Service.use((jobs) => jobs.stop(subject.session.id, { resume: true }))
            const dir = mode === "matched" ? home : project
            const config = mode === "matched" ? attached(on) : subjectConfig
            yield* where(dir, { ...config, experimental: { ...config.experimental, subagent_attached_return: false } })
            const locations = yield* LocationServiceMap.Service
            yield* locations.invalidate(LocationServiceMap.canonical(subject.session.location))
            yield* SubagentJob.Service.use((jobs) => jobs.stop(subject.session.id))
            yield* service.afterRecovery(yield* service.boot)
            yield* sessions.switchAgent({ sessionID: subject.session.id, agent: Agent.ID.make("plain") })
            yield* sessions.remove(subject.session.id)
            yield* sessions.remove(extra.id)
            // A final watched event in the SAME production subscriber stream. Its unique holding SELECT is the fence.
            yield* sessions.switchAgent({ sessionID: sentinel.session.id, agent: Agent.ID.make("plain") })
            if (mode !== "absent") yield* Effect.promise(() => fence.promise).pipe(Effect.timeout("5 seconds"))
            yield* Effect.yieldNow
          })
          const result = yield* traced(sweep, (statement) => {
            if (
              /^\s*select/i.test(statement) &&
              statement.includes("_acf_interlink") &&
              statement.includes(sentinel.session.id)
            )
              fence.resolve()
          })
          const changed = yield* writes
          const owned = ownTransactions(result.seen)
          const plans: string[] = []
          for (const statement of [...new Set(result.private.filter((item) => /^\s*select/i.test(item)))]) {
            const rows = yield* database.db
              .all<{ detail: string }>(sql.raw(`EXPLAIN QUERY PLAN ${statement}`))
              .pipe(Effect.orDie)
            plans.push(...rows.map((row) => row.detail).filter((detail) => detail.includes("_acf_interlink")))
          }
          if (mode === "absent") expect(result.private).toEqual([])
          if (mode === "off" || mode === "on") {
            expect(changed).toEqual([])
            expect(owned).toEqual([])
            expect(plans.length).toBeGreaterThan(0)
            expect(plans.every((detail) => detail.includes("USING"))).toBe(true)
            expect(result.private.every((statement) => /^\s*(select|update)/i.test(statement))).toBe(true)
          }
          if (mode === "matched") {
            expect(changed.length).toBeGreaterThan(0)
            expect(owned.length).toBeGreaterThan(0)
          }
        }),
      ),
    ),
  )

for (const followup of [false, true])
  for (const change of [false, true])
    enabled.live(
      `L9 ${change ? "recipient reloads off, completes (convention)," : "on control"} during reset ask (${followup ? "task-authorized followup" : "ordinary message"})`,
      () =>
        withDir((aDir) =>
          withDir((bDir) =>
            Effect.gen(function* () {
              const a = yield* party(
                yield* where(aDir, { ...on, experimental: { interlink: { enabled: true, pair_limit: 1 } } }),
                "principal",
              )
              const b = yield* party(yield* where(bDir, on), "principal")
              const first = yield* call(a, "interlink", {
                kind: followup ? "task" : "message",
                sessionID: b.session.id,
                prompt: "first",
              })
              expect(first.status).toBe("completed")
              const id = String(first.metadata?.id)
              const pending = yield* call(a, "interlink", {
                sessionID: b.session.id,
                ...(followup ? { task: id } : {}),
                prompt: "second",
              }).pipe(Effect.forkChild)
              const request = yield* asked(a.scoped, "interlink_reset")
              if (change) yield* turnOff(bDir)
              const service = yield* AcfInterlink.Service
              expect(yield* service.on(b.session)).toBe(!change)
              yield* reply(a.scoped, request.id, "once")
              const result = yield* Fiber.join(pending)
              const sent = (yield* rows).filter((row) => row.kind === "message" && row.payload?.text.includes("second"))
              // v0.10.18 (maintainer, option 3): a send already waiting on its reset ask when the switch turns off may finish.
              expect(result.status).toBe("completed")
              expect(sent).toHaveLength(1)
            }),
          ),
        ),
    )

for (const attached of [false, true])
  for (const held of [false, true])
    enabled.live(
      `L10 native Stop returns before caller notice gate (${attached ? "attached" : "off"}, ${held ? "held" : "free"})`,
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const loc = yield* where(dir, {
              ...on,
              experimental: { ...on.experimental, subagent_attached_return: attached },
            })
            const a = yield* party(loc, "principal")
            const b = yield* party(loc, "principal")
            const sessions = yield* Session.Service
            // Makes the on-path walk produce the real native summary, not just the empty-branch fast path.
            const child = yield* sessions.create({ agent: Agent.ID.make("worker"), parentID: b.session.id })
            execution.running.add(child.id)
            const task = yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "owned task" })
            const id = String(task.metadata?.id)
            const entered = yield* Deferred.make<void>()
            const release = yield* Deferred.make<void>()
            const gate = held
              ? yield* SessionInbox.serialized(
                  a.session.id,
                  Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
                ).pipe(Effect.forkChild)
              : undefined
            if (held) yield* Deferred.await(entered)
            const route = yield* SubagentJob.Service.use((jobs) => jobs.stop(b.session.id)).pipe(Effect.forkChild)
            const beforeRelease = yield* Fiber.join(route).pipe(Effect.timeoutOption("1 second"))
            yield* Deferred.succeed(release, undefined)
            if (gate) yield* Fiber.join(gate)
            yield* Fiber.join(route)
            yield* eventually(
              sessions
                .inbox(a.session.id)
                .pipe(
                  Effect.map((items) =>
                    items.some(
                      (item) => (item.type === "user" || item.type === "synthetic") && item.payload.text.includes(id),
                    ),
                  ),
                ),
            )
            const notices = yield* sessions.inbox(a.session.id)
            const count = notices.filter(
              (item) => (item.type === "user" || item.type === "synthetic") && item.payload.text.includes(id),
            ).length
            const stopped = (yield* rows).find((row) => row.id === id)
            expect(Option.isSome(beforeRelease)).toBe(true)
            expect(count).toBe(1)
            expect(stopped?.state).toBe("stopped")
            expect(execution.interrupts.some((item) => item.sessionID === child.id)).toBe(attached)
          }),
        ),
    )

test("L11 application scope can cancel afterRecovery joining its earlier service-scope stage", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const parent = yield* Scope.make()
        const app = yield* Scope.fork(parent)
        const services = yield* Scope.fork(app)
        const release = yield* Deferred.make<void>()
        const afterEntered = yield* Deferred.make<void>()
        const stage = yield* Deferred.await(release).pipe(Effect.forkIn(services))
        const after = Deferred.succeed(afterEntered, undefined).pipe(Effect.andThen(Fiber.join(stage)))
        yield* install({ resumeSuspendedSessions: Effect.void }, after).pipe(Effect.provideService(Scope.Scope, app))
        yield* Deferred.await(afterEntered)
        const closing = yield* Scope.close(parent, Exit.void).pipe(Effect.forkChild({ startImmediately: true }))
        const result = yield* Fiber.join(closing).pipe(Effect.timeoutOption("100 millis"))
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(closing)
        expect(Option.isSome(result)).toBe(true)
      }),
    ),
  )
})

for (const change of [false, true])
  enabled.live(
    `L12 converted return after reset ask: ${change ? "recipient reloads off, completes (convention)" : "on control"}`,
    () =>
      withDir((aDir) =>
        withDir((bDir) =>
          Effect.gen(function* () {
            const config = { ...on, experimental: { interlink: { enabled: true, pair_limit: 1 } } }
            const a = yield* party(yield* where(aDir, config), "principal")
            const b = yield* party(yield* where(bDir, config), "principal")
            const task = yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "task" })
            const id = String(task.metadata?.id)
            expect((yield* call(b, "interlink", { kind: "return", task: id, prompt: "first answer" })).status).toBe(
              "completed",
            )
            const pending = yield* call(b, "interlink", { kind: "return", task: id, prompt: "converted answer" }).pipe(
              Effect.forkChild,
            )
            const request = yield* asked(b.scoped, "interlink_reset")
            if (change) yield* turnOff(aDir)
            const service = yield* AcfInterlink.Service
            expect(yield* service.on(a.session)).toBe(!change)
            yield* reply(b.scoped, request.id, "once")
            const result = yield* Fiber.join(pending)
            // v0.10.18 (maintainer, option 3): a send already waiting on its reset ask when the switch turns off may finish.
            expect(result.status).toBe("completed")
            const answer = (yield* rows).filter(
              (row) => row.kind === "message" && row.payload?.text.includes("converted answer"),
            )
            expect(answer).toHaveLength(1)
          }),
        ),
      ),
  )
