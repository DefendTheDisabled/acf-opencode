// ACF: CP-ocp-122. The session-only interrupt closes a session's open Interlink tasks only when it stopped a run: one
// that interrupted nothing (an idle or already-settling session) leaves the tasks open and their callers asleep. The
// executor is the harness fake; `execution.accepts` names the sessions whose interrupt stops a run.
import { beforeEach, expect } from "bun:test"
import { Effect } from "effect"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { Database } from "@opencode/core/database/database"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { call, configuration, enabled, eventually, execution, location, metadata, party, withDir } from "./harness"

beforeEach(() => {
  execution.running.clear()
  execution.wakes.length = 0
  execution.interrupts.length = 0
  execution.hold = undefined
  execution.accepts.clear()
})

const state = Effect.fn("InterruptOwnTest.state")(function* (id: string) {
  const { db } = yield* Database.Service
  const rows = yield* db.select().from(InterlinkSql.InterlinkTable).all().pipe(Effect.orDie)
  return rows.find((row) => row.id === id)?.state
})

enabled.live("an interrupt that stopped a run closes its tasks; one that stopped nothing leaves them open", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const where = yield* location(dir, configuration)
      const idle = { caller: yield* party(where, "principal"), target: yield* party(where, "principal") }
      const busy = { caller: yield* party(where, "principal"), target: yield* party(where, "principal") }
      const task = (pair: typeof idle) =>
        call(pair.caller, "interlink", {
          kind: "task",
          sessionID: pair.target.session.id,
          prompt: "fixture task",
        }).pipe(Effect.map(metadata))
      const left = yield* task(idle)
      const closed = yield* task(busy)
      expect(yield* state(left.id as string)).toBe("open")
      expect(yield* state(closed.id as string)).toBe("open")
      execution.wakes.length = 0
      execution.accepts.add(busy.target.session.id)
      const jobs = yield* SubagentJob.Service

      expect(yield* jobs.interrupt(idle.target.session.id, { resume: true })).toBe(false)
      expect(yield* jobs.interrupt(busy.target.session.id, { resume: true })).toBe(true)

      // The stopped run's task closes and its caller wakes; it was forked after the idle one's would have been.
      yield* eventually(state(closed.id as string).pipe(Effect.map((value) => value === "stopped")))
      yield* eventually(Effect.sync(() => execution.wakes.includes(busy.caller.session.id)))
      expect(yield* state(left.id as string)).toBe("open")
      expect(execution.wakes).not.toContain(idle.caller.session.id)
      expect(execution.interrupts.map((item) => item.sessionID)).toEqual([
        idle.target.session.id,
        busy.target.session.id,
      ])
      expect(yield* jobs.stopped(idle.target.session.id)).toBe(false)
      expect(yield* jobs.stopped(busy.target.session.id)).toBe(false)
    }),
  ),
)
