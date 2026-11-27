// CP-ocp-123 U2: the sync wait (4.2) and the waiting set (4.3), through the real graph and the Location's real Forms:
// T6 the reversed default, T7-T9 an answer on the form, T10-T12 a wait that ends without one, T13 restart and T14 the
// waiting phase as one state. The answer route's `waiting` refusal (T14, T15) is U3's.
import path from "path"
import { beforeEach, describe, expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Deferred, Effect, Fiber, Stream } from "effect"
import { AcfUserTasks } from "@opencode/schema/acf-user-tasks"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { it } from "../../lib/effect"
import {
  call,
  enabled,
  eventually,
  execution,
  graphAt,
  location,
  party,
  step,
  text,
  withDir,
  withSettings,
} from "./harness"
import {
  cancelForm,
  config,
  pendingForm,
  pendingForms,
  replyForm,
  rows,
  userTask,
  userTaskList,
} from "./user-tasks-harness"

beforeEach(() => {
  execution.running.clear()
  execution.stopping.clear()
  execution.wakes.length = 0
  execution.interrupts.length = 0
})

const PROMPT = "The bundle prints at 3. If the printer is still off by then, I'll send the files by email instead."

const questions = [
  {
    question: "Which order should the merges land in?",
    header: "Merge order",
    options: [
      { label: "Core first", description: "Land Core, then the TUI" },
      { label: "TUI first", description: "Land the TUI, then Core" },
    ],
  },
  {
    question: "Which checks run before landing?",
    options: [
      { label: "Fulls", description: "Paired Full runs" },
      { label: "Mutants", description: "The mutant set" },
    ],
    multiple: true,
  },
]

/** Every changed event, by session, from now on. */
const changes = Effect.gen(function* () {
  const seen: string[] = []
  yield* (yield* Bus.Service).subscribe(AcfUserTasks.Changed).pipe(
    Stream.runForEach((event) => Effect.sync(() => seen.push(event.data.sessionID))),
    Effect.forkScoped({ startImmediately: true }),
  )
  return seen
})

const stored = (id: string) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const [row] = yield* db
      .all<{
        state: string
        answered_by: string | null
      }>(sql`SELECT state, answered_by FROM _acf_user_task WHERE id = ${id}`)
      .pipe(Effect.orDie)
    return row
  })

const listed = (id: string) => userTaskList.pipe(Effect.map((list) => list.tasks.find((task) => task.id === id)))

describe("CP-ocp-123 U2: the sync wait", () => {
  // T6, the reversed default: an omitted `async` returns v0.8's receipt at once, with no form and no waiting flag.
  enabled.live("T6: async omitted returns at once with v0.8's receipt; no form, nothing waiting", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const principal = yield* party(where, "principal")
        const result = yield* userTask(principal, "Turn on the printer")
        const [row] = yield* rows()
        expect(text(result)).toBe(InterlinkText.receipt.userTask(row!.id))
        expect(result.metadata).toEqual({ title: "User Task", user_task: { id: row!.id, action: "sent" } })
        expect(yield* pendingForms(principal.scoped)).toEqual([])
        expect(yield* listed(row!.id)).not.toHaveProperty("waiting")
      }),
    ),
  )

  // T7, T9 (no questions): the form is upstream's question kind, linked to the call and the task, with `prompt` as its
  // one field's description; the reply returns as the call's result and is recorded on the row.
  enabled.live("T7, T9: async false, answered on the one text field, returns the answer and records it", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const principal = yield* party(where, "principal")
        const messageID = yield* step(principal.session.id, "principal")
        const running = yield* userTask(
          principal,
          PROMPT,
          { async: false, description: "Turn on the printer" },
          { messageID, id: "call_sync" },
        ).pipe(Effect.forkScoped)
        const form = yield* pendingForm(principal.scoped)
        const [row] = yield* rows()
        expect(form.title).toBe("Turn on the printer")
        expect(form.metadata).toEqual({
          kind: "question",
          tool: { messageID, id: "call_sync" },
          user_task: row!.id,
        })
        // The explanation is on the form itself, where every client shows a field's description; no message beside it.
        expect(form.fields).toEqual([
          { key: "answer", type: "string", title: "Turn on the printer", description: PROMPT, required: true },
        ])
        expect((yield* listed(row!.id))?.waiting).toBe(true)

        yield* replyForm(principal.scoped, form.id, { answer: "It's on now, print at 3." })
        const result = yield* Fiber.join(running)
        expect(text(result)).toBe(InterlinkText.receipt.userTaskAnswered(row!.id, [], [["It's on now, print at 3."]]))
        expect(text(result)).toBe(`The user answered User Task ${row!.id}: "It's on now, print at 3.".`)
        expect(result.metadata).toEqual({
          title: "User Task",
          user_task: { id: row!.id, action: "sent", outcome: "answered" },
          answer: [["It's on now, print at 3."]],
        })
        const after = yield* stored(row!.id)
        expect(after?.state).toBe("answered")
        expect(after?.answered_by).toBe(form.id)
        expect(after?.answered_by).toStartWith("frm_")
        expect(yield* listed(row!.id)).toBeUndefined()
      }),
    ),
  )

  // T8, T9 (questions): upstream's field shape per question, `prompt` once ahead of the first question, a typed answer
  // of the user's own accepted, and each question's answer formatted as upstream's question formats it.
  enabled.live("T8, T9: questions become upstream's fields; a typed answer and a choice list return per question", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const principal = yield* party(where, "principal")
        const running = yield* userTask(principal, PROMPT, { async: false, questions }).pipe(Effect.forkScoped)
        const form = yield* pendingForm(principal.scoped)
        expect(form.metadata).toMatchObject({ user_task_question: questions[0]!.question })
        expect(form.metadata).not.toHaveProperty("message")
        expect(form.fields).toEqual(AcfUserTasks.fields({ questions, subject: PROMPT, prompt: PROMPT }))
        expect(form.fields[0]).toMatchObject({
          type: "string",
          custom: true,
          description: `${PROMPT}\n\n${questions[0]!.question}`,
        })
        expect(form.fields[1]).toMatchObject({ type: "multiselect", custom: true, description: questions[1]!.question })
        // A typed answer found in no option, and two choices.
        yield* replyForm(principal.scoped, form.id, { q0: "Neither: wait for Monday", q1: ["Fulls", "Mutants"] })
        const result = yield* Fiber.join(running)
        const [row] = yield* rows()
        expect(text(result)).toBe(
          `The user answered User Task ${row!.id}: "${questions[0]!.question}"="Neither: wait for Monday", "${questions[1]!.question}"="Fulls, Mutants".`,
        )
        expect((result.metadata as { answer: unknown }).answer).toEqual([
          ["Neither: wait for Monday"],
          ["Fulls", "Mutants"],
        ])
      }),
    ),
  )

  enabled.live("T8: a question left unanswered reads Unanswered, as upstream's does", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const principal = yield* party(where, "principal")
        const running = yield* userTask(principal, PROMPT, { async: false, questions }).pipe(Effect.forkScoped)
        const form = yield* pendingForm(principal.scoped)
        yield* replyForm(principal.scoped, form.id, { q0: "Core first" })
        const result = yield* Fiber.join(running)
        expect(text(result)).toEndWith(`"${questions[1]!.question}"="Unanswered".`)
      }),
    ),
  )

  // T10: Esc ends the wait with an ordinary result; the task stays open, nothing waits, and the release publishes,
  // though nothing was written, so a second client re-reads.
  enabled.live("T10: Esc ends the wait: an ordinary result, the task open, and a changed event with no write", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const principal = yield* party(where, "principal")
        const seen = yield* changes
        const running = yield* userTask(principal, PROMPT, { async: false }).pipe(Effect.forkScoped)
        const form = yield* pendingForm(principal.scoped)
        const [row] = yield* rows()
        expect((yield* listed(row!.id))?.waiting).toBe(true)
        yield* Effect.sleep("20 millis")
        const before = seen.length
        yield* cancelForm(principal.scoped, form.id)
        const result = yield* Fiber.join(running)
        expect(text(result)).toBe(InterlinkText.receipt.userTaskWaitEnded(row!.id))
        expect(result.metadata).toEqual({
          title: "User Task",
          user_task: { id: row!.id, action: "sent", outcome: "waited" },
        })
        expect(yield* stored(row!.id)).toEqual({ state: "open", answered_by: null })
        yield* Effect.sleep("20 millis")
        expect(seen.slice(before)).toEqual([principal.session.id])
        // What the re-read finds: the task listed, open, and no longer waiting.
        const after = yield* listed(row!.id)
        expect(after).toBeDefined()
        expect(after).not.toHaveProperty("waiting")
      }),
    ),
  )

  // T11: a cancel with a message (`opencode run`'s or ACP's shape) gives the same waited result, without the message.
  enabled.live("T11: a cancel with a message returns the waited result without it; the task stays open", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const principal = yield* party(where, "principal")
        const running = yield* userTask(principal, PROMPT, { async: false, questions }).pipe(Effect.forkScoped)
        const form = yield* pendingForm(principal.scoped)
        const reason = "The client could not show this question; make an assumption and say so."
        yield* cancelForm(principal.scoped, form.id, reason)
        const result = yield* Fiber.join(running)
        const [row] = yield* rows()
        expect(text(result)).toBe(InterlinkText.receipt.userTaskWaitEnded(row!.id))
        expect(JSON.stringify(result)).not.toContain("make an assumption")
        expect(result.error).toBeUndefined()
        expect((result.metadata as { user_task: unknown }).user_task).toEqual({
          id: row!.id,
          action: "sent",
          outcome: "waited",
        })
        expect((yield* stored(row!.id))?.state).toBe("open")
      }),
    ),
  )

  // T12: Stop cancels the form; nothing is written, the waiting flag clears and the release publishes.
  enabled.live("T12: Stop cancels the form, writes nothing, clears the waiting flag and publishes", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const principal = yield* party(where, "principal")
        const seen = yield* changes
        const running = yield* userTask(principal, PROMPT, { async: false }).pipe(Effect.forkScoped)
        yield* pendingForm(principal.scoped)
        const [row] = yield* rows()
        yield* Effect.sleep("20 millis")
        const before = seen.length
        yield* Fiber.interrupt(running)
        expect(yield* pendingForms(principal.scoped)).toEqual([])
        expect(yield* stored(row!.id)).toEqual({ state: "open", answered_by: null })
        const after = yield* listed(row!.id)
        expect(after).toBeDefined()
        expect(after).not.toHaveProperty("waiting")
        yield* Effect.sleep("20 millis")
        expect(seen.slice(before)).toEqual([principal.session.id])
      }),
    ),
  )

  // T13: a restart ends the wait with the process; the task is open and listed, and nothing waits.
  // A graph of its own over a database file, built twice: a restart (as CP-ocp-121's test 1).
  it.live("T13: after a restart the task is open and listed, and not waiting", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const file = path.join(dir, "db.sqlite")
        const project = path.join(dir, "project")
        yield* Effect.promise(() => Bun.write(path.join(project, ".keep"), ""))
        const id = yield* Effect.gen(function* () {
          const where = yield* location(project, config())
          const principal = yield* party(where, "principal")
          const messageID = yield* step(principal.session.id, "principal")
          yield* userTask(principal, PROMPT, { async: false }, { messageID }).pipe(Effect.forkScoped)
          yield* pendingForm(principal.scoped)
          const [row] = yield* rows()
          expect((yield* listed(row!.id))?.waiting).toBe(true)
          return row!.id
        }).pipe(Effect.scoped, Effect.provide(graphAt(file)))

        yield* Effect.gen(function* () {
          const service = yield* AcfInterlink.Service
          const boot = yield* service.boot
          yield* service.afterRecovery(boot)
          expect((yield* service.userTasks.get(id))?.row.state).toBe("open")
          const task = (yield* service.userTasks.list()).tasks.find((item) => item.id === id)
          expect(task).toBeDefined()
          expect(task).not.toHaveProperty("waiting")
          expect(service.userTasks.waiting.has(id)).toBe(false)
        }).pipe(Effect.scoped, Effect.provide(graphAt(file)))
      }),
    ),
  )

  // A repeated call never waits again: a re-executed call returns its first receipt, with no second form.
  enabled.live("a re-executed waiting call returns its first receipt and shows no second form", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const principal = yield* party(where, "principal")
        const messageID = yield* step(principal.session.id, "principal")
        const options = { messageID, id: "call_again" }
        yield* userTask(principal, PROMPT, { async: false }, options).pipe(Effect.forkScoped)
        const form = yield* pendingForm(principal.scoped)
        const again = yield* userTask(principal, PROMPT, { async: false }, options)
        const [row] = yield* rows()
        expect(text(again)).toBe(InterlinkText.receipt.userTask(row!.id))
        expect((yield* pendingForms(principal.scoped)).map((item) => item.id)).toEqual([form.id])
      }),
    ),
  )
})

// T14: the waiting phase is one state, from before the row is visible to after its settlement (review M4).
const probe = {
  service: undefined as AcfInterlink.Interface | undefined,
  seenAtCommit: [] as (AcfUserTasks.Task | undefined)[],
  settling: undefined as Deferred.Deferred<void> | undefined,
  reached: undefined as Deferred.Deferred<void> | undefined,
  /** Holds the first send's transaction after its count, so a second execution of the same call meets it. */
  first: undefined as Deferred.Deferred<void> | undefined,
  counted: 0,
}
const hooked = withSettings({
  userTaskHooks: {
    counted: () =>
      Effect.gen(function* () {
        probe.counted++
        if (probe.counted === 1 && probe.first) yield* Deferred.await(probe.first)
      }),
    // After the send's transaction commits and before its changed event: what the first observer reads.
    committed: (input) =>
      probe.service === undefined
        ? Effect.void
        : probe.service.userTasks
            .list()
            .pipe(
              Effect.map((list) =>
                probe.seenAtCommit.push(
                  list.tasks.find((task) => task.callID === input.callID && task.subject.startsWith("Wait")),
                ),
              ),
            ),
    settling: () =>
      Effect.gen(function* () {
        if (probe.reached) yield* Deferred.succeed(probe.reached, undefined)
        if (probe.settling) yield* Deferred.await(probe.settling)
      }),
  },
})

describe("CP-ocp-123 U2: the waiting phase (T14)", () => {
  beforeEach(() => {
    probe.service = undefined
    probe.seenAtCommit.length = 0
    probe.settling = undefined
    probe.reached = undefined
    probe.first = undefined
    probe.counted = 0
  })

  hooked.live("the send's own repeated report takes the non-waiting path, with no second form", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const principal = yield* party(where, "principal")
        probe.first = yield* Deferred.make<void>()
        const messageID = yield* step(principal.session.id, "principal")
        const options = { messageID, id: "call_twice" }
        const first = yield* userTask(principal, "Wait twice", { async: false }, options).pipe(Effect.forkScoped)
        yield* eventually(Effect.sync(() => probe.counted >= 1))
        // The same call executed again before the first commits: it passes the replay read and meets the insert.
        const second = yield* userTask(principal, "Wait twice", { async: false }, options).pipe(Effect.forkScoped)
        yield* Effect.sleep("30 millis")
        yield* Deferred.succeed(probe.first, undefined)
        const repeated = yield* Fiber.join(second)
        const [row] = yield* rows()
        expect(text(repeated)).toBe(InterlinkText.receipt.userTask(row!.id))
        // Both executions reached the send's count: the second was reported `repeated` by the send itself.
        expect(probe.counted).toBe(2)
        const forms = yield* pendingForms(principal.scoped)
        expect(forms).toHaveLength(1)
        yield* cancelForm(principal.scoped, forms[0]!.id)
        yield* Fiber.join(first)
      }),
    ),
  )

  hooked.live("the first observer of the row already reads it waiting", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const principal = yield* party(where, "principal")
        // The table and its readiness exist first, so the commit-time read lists rows.
        yield* userTask(principal, "An earlier task")
        probe.service = yield* AcfInterlink.Service
        const running = yield* userTask(principal, "Wait for this", { async: false }).pipe(Effect.forkScoped)
        const form = yield* pendingForm(principal.scoped)
        expect(probe.seenAtCommit).toHaveLength(1)
        expect(probe.seenAtCommit[0]?.waiting).toBe(true)
        yield* cancelForm(principal.scoped, form.id)
        yield* Fiber.join(running)
      }),
    ),
  )

  hooked.live(
    "with the form replied and settle held, the task still waits; once settle commits it reads answered",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, config())
          const principal = yield* party(where, "principal")
          probe.settling = yield* Deferred.make<void>()
          probe.reached = yield* Deferred.make<void>()
          const running = yield* userTask(principal, "Wait for this", { async: false }).pipe(Effect.forkScoped)
          const form = yield* pendingForm(principal.scoped)
          const [row] = yield* rows()
          yield* replyForm(principal.scoped, form.id, { answer: "yes" })
          yield* Deferred.await(probe.reached)
          const service = yield* AcfInterlink.Service
          expect(service.userTasks.waiting.has(row!.id)).toBe(true)
          expect((yield* listed(row!.id))?.waiting).toBe(true)
          expect((yield* stored(row!.id))?.state).toBe("open")
          yield* Deferred.succeed(probe.settling, undefined)
          yield* Fiber.join(running)
          expect(service.userTasks.waiting.has(row!.id)).toBe(false)
          expect((yield* stored(row!.id))?.state).toBe("answered")
        }),
      ),
  )

  enabled.live(
    "the agent closes the task while it waits; the answer then changes nothing, and the release publishes",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, config())
          const principal = yield* party(where, "principal")
          const seen = yield* changes
          const running = yield* userTask(principal, PROMPT, { async: false }).pipe(Effect.forkScoped)
          const form = yield* pendingForm(principal.scoped)
          const [row] = yield* rows()
          // Theory-only (4.10): the agent cancels in parallel with its own wait.
          const closed = yield* call(principal, "interlink", { cancel: row!.id })
          expect(text(closed)).toBe(InterlinkText.receipt.userClosed(row!.id))
          yield* Effect.sleep("20 millis")
          const before = seen.length
          yield* replyForm(principal.scoped, form.id, { answer: "too late" })
          const result = yield* Fiber.join(running)
          // The answer is still returned, and `settle` wrote nothing over the close.
          expect(text(result)).toBe(InterlinkText.receipt.userTaskAnswered(row!.id, [], [["too late"]]))
          expect(yield* stored(row!.id)).toEqual({ state: "closed", answered_by: null })
          yield* Effect.sleep("20 millis")
          expect(seen.slice(before)).toEqual([principal.session.id])
          expect((yield* AcfInterlink.Service).userTasks.waiting.has(row!.id)).toBe(false)
        }),
      ),
  )
})
