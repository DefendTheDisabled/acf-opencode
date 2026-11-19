// CP-ocp-103 2.8 late seam: native Stop through the real SubagentJob, with Interlink's extension registered by the
// enabled service and absent from the disabled one. The executor is the harness fake, which records each interrupt and
// can hold it, so the order of capture, interrupt, closure and notices is observable (proofs 7, 9, 25 at the seam).
import { beforeEach, describe, expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber } from "effect"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { Database } from "@opencode/core/database/database"
import { Session } from "@opencode/core/session"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import {
  call,
  configuration,
  disabled,
  enabled,
  eventually,
  execution,
  location,
  metadata,
  party,
  text,
  withDir,
  type Party,
} from "./harness"

const Table = InterlinkSql.InterlinkTable
const attached = { ...configuration, experimental: { subagent_attached_return: true } }

beforeEach(() => {
  execution.running.clear()
  execution.wakes.length = 0
  execution.interrupts.length = 0
  execution.hold = undefined
})

const rows = Effect.fn("StopSeamTest.rows")(function* () {
  const { db } = yield* Database.Service
  if (!(yield* InterlinkSql.exists(db))) return []
  return yield* db.select().from(Table).all().pipe(Effect.orDie)
})
const rowOf = (id: string) => rows().pipe(Effect.map((all) => all.find((item) => item.id === id)))
const waiting = (sessionID: Session.ID) =>
  Session.Service.use((sessions) => sessions.inbox(sessionID)).pipe(
    Effect.map((items) =>
      items.flatMap((item) => (item.type === "synthetic" || item.type === "user" ? [item.payload.text] : [])),
    ),
  )
const task = (from: Party, to: Party, prompt = "do it") =>
  call(from, "interlink", { kind: "task", sessionID: to.session.id, prompt }).pipe(
    Effect.map((result) => metadata(result).id),
  )
const stop = (sessionID: Session.ID, resume = false) =>
  SubagentJob.Service.use((jobs) => jobs.stop(sessionID, { resume }))
const steer = (sessionID: Session.ID, body: string, source: string) =>
  Session.Service.use((sessions) =>
    sessions.synthetic({ sessionID, text: body, metadata: { source }, delivery: "steer", resume: false }),
  )

describe("native Stop through the SubagentJob seam", () => {
  enabled.live("attached return on: the closure commits before the route returns; only the notices follow", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, attached)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const id = yield* task(a, b, "the task")
        execution.wakes.length = 0
        yield* stop(b.session.id, true)
        // Inline commit: closed before the Stop returns, with the unread input still waiting in the inbox.
        expect((yield* rowOf(id))!.state).toBe("stopped")
        expect(yield* waiting(b.session.id)).toContainEqual(expect.stringContaining("the task"))
        expect(execution.interrupts).toEqual([{ sessionID: b.session.id, resume: false }])
        yield* eventually(
          waiting(a.session.id).pipe(Effect.map((items) => items.some((item) => item.includes("stopped by the user")))),
        )
        yield* eventually(
          waiting(b.session.id).pipe(
            Effect.map((items) => items.some((item) => item.includes("The user stopped this session"))),
          ),
        )
        // The caller is woken by its notice; the stopped session is not.
        expect(execution.wakes).toEqual([a.session.id])
      }),
    ),
  )

  enabled.live("attached return off: a read before the unchanged interrupt; the closure follows it", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const id = yield* task(a, b)
        execution.hold = yield* Deferred.make<void>()
        const route = yield* stop(b.session.id).pipe(Effect.forkChild({ startImmediately: true }))
        yield* eventually(Effect.sync(() => execution.interrupts.length === 1))
        // The interrupt is in progress and the closure has not run.
        expect((yield* rowOf(id))!.state).toBe("open")
        yield* Deferred.succeed(execution.hold, undefined)
        yield* Fiber.join(route)
        yield* eventually(rowOf(id).pipe(Effect.map((row) => row?.state === "stopped")))
        yield* eventually(
          waiting(a.session.id).pipe(Effect.map((items) => items.some((item) => item.includes("stopped by the user")))),
        )
      }),
    ),
  )

  enabled.live("attached return on: the route waits for the commit, under the live intent, but never for notices", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, attached)
        const b = yield* party(where, "principal")
        const jobs = yield* SubagentJob.Service
        const commit = yield* Deferred.make<void>()
        const notices = yield* Deferred.make<void>()
        const seen: string[] = []
        yield* jobs.extend({
          captureStop: () =>
            Effect.succeed({
              commit: Effect.gen(function* () {
                seen.push(`commit under intent: ${yield* jobs.stopped(b.session.id)}`)
                yield* Deferred.await(commit)
                return Effect.gen(function* () {
                  yield* Deferred.await(notices)
                  seen.push("notices")
                })
              }),
            }),
        })
        const route = yield* stop(b.session.id).pipe(Effect.forkChild({ startImmediately: true }))
        yield* eventually(Effect.sync(() => seen.length === 1))
        expect(seen).toEqual(["commit under intent: true"])
        yield* Effect.sleep("50 millis")
        expect(route.pollUnsafe()).toBeUndefined()
        yield* Deferred.succeed(commit, undefined)
        yield* Fiber.join(route)
        // The route returned with the notices still held; they finish on their own.
        expect(seen).toEqual(["commit under intent: true"])
        expect(yield* jobs.stopped(b.session.id)).toBe(false)
        yield* Deferred.succeed(notices, undefined)
        yield* eventually(Effect.sync(() => seen.includes("notices")))
      }),
    ),
  )

  enabled.live("an empty capture writes nothing: a Stop of a session that only sent a task", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, attached)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const id = yield* task(a, b)
        const before = yield* rows()
        yield* stop(a.session.id)
        expect(yield* rows()).toEqual(before)
        expect((yield* rowOf(id))!.state).toBe("open")
      }),
    ),
  )

  for (const path of ["on", "off"] as const)
    enabled.live(`a failing extension leaves the native Stop to finish (${path}); an interruption propagates`, () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, path === "on" ? attached : configuration)
          const b = yield* party(where, "principal")
          const jobs = yield* SubagentJob.Service
          yield* jobs.extend({ captureStop: () => Effect.die(new Error("capture failed")) })
          const failed = yield* Effect.exit(jobs.stop(b.session.id))
          expect(Exit.isSuccess(failed)).toBe(true)
          expect(execution.interrupts).toHaveLength(1)
          yield* jobs.extend({ captureStop: () => Effect.succeed({ commit: Effect.die(new Error("commit failed")) }) })
          expect(Exit.isSuccess(yield* Effect.exit(jobs.stop(b.session.id)))).toBe(true)
          yield* jobs.extend({ captureStop: () => Effect.interrupt })
          const interrupted = yield* Effect.exit(jobs.stop(b.session.id))
          expect(Exit.isFailure(interrupted) && Exit.hasInterrupts(interrupted)).toBe(true)
        }),
      ),
    )

  describe("resume rule (2.8 item 2)", () => {
    enabled.live("an Interlink steer alone does not resume a Stop; a person's steer does", () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, attached)
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          yield* call(a, "interlink", { sessionID: b.session.id, prompt: "a peer's steer" })
          yield* stop(b.session.id, true)
          yield* Session.Service.use((sessions) =>
            sessions.prompt({ sessionID: b.session.id, text: "keep going", delivery: "steer", resume: false }),
          )
          yield* stop(b.session.id, true)
          expect(execution.interrupts.map((item) => item.resume)).toEqual([false, true])
        }),
      ),
    )

    disabled.live("with Interlink disabled, a retained Interlink steer resumes as any synthetic does", () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, attached)
          const b = yield* party(where, "principal")
          yield* steer(b.session.id, "a retained peer steer", "interlink")
          yield* stop(b.session.id, true)
          expect(execution.interrupts).toEqual([{ sessionID: b.session.id, resume: true }])
        }),
      ),
    )

    enabled.live("the exclusion is literal: a synthetic from another source still resumes", () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, attached)
          const b = yield* party(where, "principal")
          yield* steer(b.session.id, "an interlink-like steer", "interlink-cli")
          yield* stop(b.session.id, true)
          expect(execution.interrupts).toEqual([{ sessionID: b.session.id, resume: true }])
        }),
      ),
    )
  })

  enabled.live("during a Stop: a message is admitted without a wake, a task is refused; after it, a task wakes", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, attached)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        execution.hold = yield* Deferred.make<void>()
        const route = yield* stop(b.session.id).pipe(Effect.forkChild({ startImmediately: true }))
        yield* eventually(Effect.sync(() => execution.interrupts.length === 1))
        execution.wakes.length = 0
        yield* call(a, "interlink", { sessionID: b.session.id, prompt: "during the stop" })
        expect(yield* waiting(b.session.id)).toContainEqual(expect.stringContaining("during the stop"))
        const refused = yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "a task" })
        expect(text(refused)).toContain("send again")
        expect((yield* rows()).filter((row) => row.kind === "task")).toHaveLength(0)
        expect(execution.wakes).toEqual([])
        yield* Deferred.succeed(execution.hold, undefined)
        yield* Fiber.join(route)
        yield* task(a, b, "after the stop")
        expect(execution.wakes).toEqual([b.session.id])
      }),
    ),
  )
})
