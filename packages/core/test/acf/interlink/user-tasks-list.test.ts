// CP-ocp-121 U4: the user's list across the service (C13), through the real graph. Open tasks whose session exists
// unarchived and whose message exists, newest first, with each session's title and project and the agent's frozen
// identity; archive hides, unarchive shows again, a closed task stays unlisted, and a gone source is left out by the
// read itself, with no write (test 13's list cases; M7).
import { beforeEach, describe, expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { Database } from "@opencode/core/database/database"
import { Session } from "@opencode/core/session"
import { call, disabled, enabled, execution, location, party, step, withDir } from "./harness"
import { config, rows, userTask } from "./user-tasks-harness"

beforeEach(() => {
  execution.running.clear()
  execution.stopping.clear()
  execution.wakes.length = 0
  execution.interrupts.length = 0
})

const idOf = (result: { readonly metadata?: Record<string, unknown> }) =>
  (result.metadata as { user_task: { id: string } }).user_task.id

const list = AcfInterlink.Service.use((service) => service.userTasks.list())
const listed = list.pipe(Effect.map((value) => value.tasks.map((item) => item.id as string)))

describe("CP-ocp-121 U4: the list (C13, test 13)", () => {
  enabled.live("offered once a User Task exists: newest first, with title, project, pointer and sender", () =>
    withDir((dir) =>
      withDir((other) =>
        Effect.gen(function* () {
          const p = yield* party(yield* location(dir, config()), "principal")
          const q = yield* party(yield* location(other, config()), "principal")
          expect(yield* list).toEqual({ enabled: false, tasks: [] })

          const pointer = yield* step(p.session.id, "principal")
          const a = idOf(yield* userTask(p, "Choose a filing date", {}, { messageID: pointer, id: "call_choose_date" }))
          const b = idOf(yield* userTask(q, "Approve the draft"))
          const value = yield* list
          expect(value.enabled).toBe(true)
          expect(value.tasks.map((item) => item.id as string)).toEqual([b, a])
          const first = value.tasks.find((item) => item.id === a)
          expect(first).toMatchObject({
            sessionID: p.session.id,
            projectID: p.session.projectID,
            title: p.session.title,
            messageID: pointer,
            // §14.11: the call that sent it, which a message can hold more than one of.
            callID: "call_choose_date",
            subject: "Choose a filing date",
          })
          expect(first?.sender?.sessionID).toBe(p.session.id)
          expect(first?.sender?.agentID as string | undefined).toBe("principal")
          expect(first?.followed).toBeUndefined()

          yield* AcfInterlink.Service.use((service) => service.userTasks.follow(a))
          expect((yield* list).tasks.find((item) => item.id === a)?.followed).toBeNumber()
        }),
      ),
    ),
  )

  enabled.live("archive hides and unarchive shows again; a task closed while archived stays unlisted", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const p = yield* party(where, "principal")
        const control = yield* party(where, "principal")
        const a = idOf(yield* userTask(p, "Task A"))
        const c = idOf(yield* userTask(p, "Task C"))
        const kept = idOf(yield* userTask(control, "Control"))
        expect(yield* listed).toEqual([kept, c, a])

        yield* Session.Service.use((sessions) => sessions.archive(p.session.id))
        expect(yield* listed).toEqual([kept])
        yield* call(p, "interlink", { cancel: c })
        yield* Session.Service.use((sessions) => sessions.unarchive(p.session.id))
        expect(yield* listed).toEqual([kept, a])
      }),
    ),
  )

  enabled.live("a gone message or session is left out by the read itself, with no write (M7)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const p = yield* party(where, "principal")
        const q = yield* party(where, "principal")
        const control = yield* party(where, "principal")
        const pointer = yield* step(p.session.id, "principal")
        const a = idOf(yield* userTask(p, "Task A", {}, { messageID: pointer }))
        const b = idOf(yield* userTask(q, "Task B"))
        const kept = idOf(yield* userTask(control, "Control"))
        expect(yield* listed).toEqual([kept, b, a])

        // A committed removal of the message, as an undo makes it, and a session deleted with no subscriber running,
        // as after a restart: both rows stay open and are simply not listed.
        const db = (yield* Database.Service).db
        yield* db.run(sql`DELETE FROM session_message WHERE id = ${pointer}`).pipe(Effect.orDie)
        yield* db.run(sql`DELETE FROM session_v2 WHERE id = ${q.session.id}`).pipe(Effect.orDie)
        expect(yield* listed).toEqual([kept])
        expect((yield* rows()).map((row) => row.state)).toEqual(["open", "open", "open"])
      }),
    ),
  )
})

describe("CP-ocp-121 U4: the disabled service", () => {
  disabled.live("offers nothing", () =>
    Effect.gen(function* () {
      expect(yield* list).toEqual({ enabled: false, tasks: [] })
    }),
  )
})
