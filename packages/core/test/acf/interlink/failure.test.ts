// CP-ocp-103 §2.7, §2.8 (ISC 517, the maintainer's November 15 requirement): when a recipient's turn ends in failure, each
// sender with an open task held there, or a message that turn read or left waiting, is told once, in one notice; tasks
// stay open; a return's sender is not told; a sender whose own last turn failed is told without being woken. A
// running recipient's provider retry wait shows in session_status and in a send's result, and a failed last turn shows
// as failed, not idle. Every case has a confusable control.
import { beforeEach, describe, expect } from "bun:test"
import { Effect } from "effect"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import {
  call,
  enabled,
  eventually,
  execution,
  idle,
  location,
  metadata,
  party,
  step,
  text,
  withDir,
  type Party,
} from "./harness"

const Table = InterlinkSql.InterlinkTable

beforeEach(() => {
  execution.running.clear()
  execution.wakes.length = 0
})

const limited = { type: "api", message: "Rate limited", status: 429 }
const shown = InterlinkText.providerError(limited)

const rows = Effect.fn("InterlinkTest.rows")(function* () {
  const { db } = yield* Database.Service
  return yield* db.select().from(Table).all().pipe(Effect.orDie)
})

/** The failure notices decided for a session, oldest first. */
const failures = (sessionID: Session.ID) =>
  rows().pipe(
    Effect.map((all) =>
      all
        .filter((item) => item.kind === "notice" && item.notice === "failed" && item.recipient_session === sessionID)
        .sort((x, y) => x.time_created - y.time_created || x.id.localeCompare(y.id)),
    ),
  )

const waiting = (sessionID: Session.ID) =>
  Session.Service.use((sessions) => sessions.inbox(sessionID)).pipe(
    Effect.map((items) =>
      items.flatMap((item) => (item.type === "synthetic" || item.type === "user" ? [item.payload.text] : [])),
    ),
  )

const promote = (sessionID: Session.ID) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    return yield* SessionInbox.promote(db, yield* Bus.Service, sessionID, "input")
  })

/** The session's turn ends in failure, as native's coordinator reports it. */
const fail = Effect.fn("InterlinkTest.fail")(function* (sessionID: Session.ID, error = limited) {
  const bus = yield* Bus.Service
  yield* bus.publish(SessionEvent.Execution.Started, { sessionID })
  yield* bus.publish(SessionEvent.Execution.Failed, { sessionID, error })
})

const send = (from: Party, to: Party, kind: "task" | "message", prompt: string) =>
  call(from, "interlink", { ...(kind === "task" ? { kind } : {}), sessionID: to.session.id, prompt }).pipe(
    Effect.map((result) => metadata(result).id),
  )

describe("native Interlink, a recipient whose turn fails (2.8, ISC 517)", () => {
  enabled.live("its task's sender is told once and woken; the task stays open; a successful turn tells no one", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const task = yield* send(a, b, "task", "do the work")
        expect(yield* promote(b.session.id)).toBe(1)
        // Control: a turn that ends well is not a failure.
        yield* idle(b.session.id)
        yield* fail(b.session.id)
        yield* eventually(failures(a.session.id).pipe(Effect.map((found) => found.length > 0)))
        // The stream handles events in order, so the successful turn before it decided nothing.
        const told = yield* failures(a.session.id)
        expect(told).toHaveLength(1)
        expect(told[0]!.payload?.text).toContain(
          InterlinkText.notice.failed({ recipient: b.session.id, error: shown, tasks: [task], messages: [] }),
        )
        expect(told[0]!.payload?.text).toContain('"429 Rate limited"')
        expect((yield* rows()).find((item) => item.id === task)?.state).toBe("open")
        expect(execution.wakes).toEqual([b.session.id, a.session.id])
        expect((yield* waiting(a.session.id)).some((item) => item.includes("ended with an error"))).toBe(true)
      }),
    ),
  )

  enabled.live("messages the failed turn read or left waiting are named; one read in an earlier turn is not", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const earlier = yield* send(a, b, "message", "read in a turn that ended well")
        expect(yield* promote(b.session.id)).toBe(1)
        yield* idle(b.session.id)
        const read = yield* send(a, b, "message", "read in the failing turn")
        expect(yield* promote(b.session.id)).toBe(1)
        const queued = yield* send(a, b, "task", "queued behind it")
        const pending = yield* send(a, b, "message", "still waiting")
        yield* fail(b.session.id)
        yield* eventually(failures(a.session.id).pipe(Effect.map((found) => found.length > 0)))
        const told = yield* failures(a.session.id)
        expect(told).toHaveLength(1)
        const notice = told[0]!.payload?.text ?? ""
        expect(notice).toContain(
          InterlinkText.notice.failed({
            recipient: b.session.id,
            error: shown,
            tasks: [queued],
            messages: [read, pending],
          }),
        )
        expect(notice).not.toContain(earlier)
      }),
    ),
  )

  enabled.live("a return's sender is not told; a message from the same sender in that turn is (control)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const task = yield* send(a, b, "task", "do the work")
        const answer = yield* call(b, "interlink", { kind: "return", task, prompt: "done" })
        expect(answer.status).toBe("completed")
        expect(yield* promote(a.session.id)).toBe(1)
        yield* fail(a.session.id)
        // No row of a's failed turn concerns b: nothing is told. Let the stream catch up past the failure first.
        const control = yield* send(b, a, "message", "a message in a's next turn")
        expect(yield* promote(a.session.id)).toBe(1)
        yield* fail(a.session.id)
        yield* eventually(failures(b.session.id).pipe(Effect.map((found) => found.length > 0)))
        const told = yield* failures(b.session.id)
        expect(told).toHaveLength(1)
        expect(told[0]!.payload?.text).toContain(`Your message ${control} reached that turn`)
        expect(told[0]!.payload?.text).not.toContain(task)
      }),
    ),
  )

  enabled.live("one notice per failure per sender, naming all of that sender's tasks and messages", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const c = yield* party(where, "principal")
        const first = yield* send(a, b, "task", "one")
        const second = yield* send(a, b, "task", "two")
        const message = yield* send(a, b, "message", "and this")
        const theirs = yield* send(c, b, "task", "c's task")
        yield* fail(b.session.id)
        yield* eventually(failures(c.session.id).pipe(Effect.map((found) => found.length > 0)))
        yield* eventually(failures(a.session.id).pipe(Effect.map((found) => found.length > 0)))
        const toA = yield* failures(a.session.id)
        const toC = yield* failures(c.session.id)
        expect(toA).toHaveLength(1)
        expect(toA[0]!.payload?.text).toContain(`Your tasks ${first}, ${second} stay open`)
        expect(toA[0]!.payload?.text).toContain(`Your message ${message} reached that turn`)
        expect(toA[0]!.payload?.text).not.toContain(theirs)
        expect(toC).toHaveLength(1)
        expect(toC[0]!.payload?.text).toContain(`Your task ${theirs} stays open`)
        // A second failure is a new event: each sender is told again.
        yield* fail(b.session.id)
        yield* eventually(failures(a.session.id).pipe(Effect.map((found) => found.length === 2)))
        expect(yield* failures(c.session.id)).toHaveLength(2)
      }),
    ),
  )

  enabled.live("a sender whose own last turn failed is told without being woken; after a good turn it is woken", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const task = yield* send(a, b, "task", "do the work")
        yield* fail(a.session.id)
        execution.wakes.length = 0
        yield* fail(b.session.id)
        yield* eventually(failures(a.session.id).pipe(Effect.map((found) => found.length === 1)))
        expect((yield* failures(a.session.id))[0]!.payload?.wake).toBe(false)
        expect(execution.wakes).toEqual([])
        // Delivered all the same, as a passive stored notice.
        expect((yield* waiting(a.session.id)).some((item) => item.includes(`Your task ${task} stays open`))).toBe(true)
        // Control: after a turn that ends well, the next failure notice wakes it.
        yield* idle(a.session.id)
        yield* fail(b.session.id)
        yield* eventually(failures(a.session.id).pipe(Effect.map((found) => found.length === 2)))
        expect((yield* failures(a.session.id))[1]!.payload?.wake).toBe(true)
        expect(execution.wakes).toEqual([a.session.id])
      }),
    ),
  )
})

describe("native Interlink, a recipient the provider is troubling, as shown (2.7, ISC 517)", () => {
  /** b's running turn waits to retry: native records the wait on its assistant row. */
  const retrying = Effect.fn("InterlinkTest.retrying")(function* (b: Party, at: number) {
    const assistantMessageID = yield* step(b.session.id, b.agent)
    const bus = yield* Bus.Service
    yield* bus.publish(SessionEvent.RetryScheduled, {
      sessionID: b.session.id,
      assistantMessageID,
      attempt: 2,
      at,
      error: limited,
    })
  })

  enabled.live(
    "session_status shows a retry wait and a failed last turn, not idle; idle and plain running stay so",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir)
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          yield* send(a, b, "message", "hello")
          const at = Date.now() + 60_000
          const status = () =>
            call(a, "session_status", { mode: "session", sessionIDs: [b.session.id] }).pipe(Effect.map(text))
          const active = () => call(a, "session_status", { mode: "active" }).pipe(Effect.map(text))
          const waits = InterlinkText.trouble.retrying(2, at, shown)
          // Control: running without a retry wait.
          execution.running.add(b.session.id)
          yield* step(b.session.id, b.agent)
          expect(yield* status()).toContain(" · running · ")
          expect(yield* status()).not.toContain("retrying")
          yield* retrying(b, at)
          expect(yield* status()).toContain(`running · ${waits}`)
          expect(yield* active()).toContain(`running · ${waits}`)
          // Control: the same record on a session that is not running is not a wait.
          execution.running.delete(b.session.id)
          expect(yield* status()).not.toContain("retrying")
          // Its turn ends in failure: failed, with the error, not idle.
          yield* fail(b.session.id)
          expect(yield* status()).toContain(InterlinkText.trouble.failed(shown))
          expect(yield* status()).not.toContain(" · idle · ")
          expect(yield* active()).toContain(InterlinkText.trouble.failed(shown))
          // Control: a later turn that ends well is idle again.
          yield* idle(b.session.id)
          expect(yield* status()).toContain(" · idle · ")
          expect(yield* status()).not.toContain("failed")
        }),
      ),
  )

  enabled.live("a send's result says the recipient is retrying while it waits, and not otherwise", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const at = Date.now() + 60_000
        const line = InterlinkText.receipt.retrying(2, at, shown)
        // Control: an idle recipient is woken, and the result says so instead.
        const woke = yield* call(a, "interlink", { sessionID: b.session.id, prompt: "first" })
        expect(text(woke)).toContain(InterlinkText.receipt.started)
        expect(text(woke)).not.toContain("retrying")
        // Control: running, not waiting.
        execution.running.add(b.session.id)
        yield* step(b.session.id, b.agent)
        const busy = yield* call(a, "interlink", { sessionID: b.session.id, prompt: "second" })
        expect(text(busy)).not.toContain("retrying")
        yield* retrying(b, at)
        const message = yield* call(a, "interlink", { sessionID: b.session.id, prompt: "third" })
        const task = yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "fourth" })
        expect(text(message)).toContain(line)
        expect(text(task)).toContain(line)
        expect(message.status).toBe("completed")
      }),
    ),
  )

  // Narrow confirmation N-S01, probe N6 with its control: the notice is decided while the delivery lock is held, and in
  // one case the recipient then finishes a later turn well before the notice is delivered. The notice reports a past
  // event, so it stays true whatever the recipient's current outcome is when it is read.
  for (const later of [false, true])
    enabled.live(
      `the notice names a past turn, so a later good turn does not falsify it (later success: ${later})`,
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const where = yield* location(dir)
            const a = yield* party(where, "principal")
            const b = yield* party(where, "principal")
            yield* send(a, b, "task", "do the work")
            const service = yield* AcfInterlink.Service
            yield* SubagentJob.Service.use((jobs) =>
              jobs.withDeliveryLock(
                Effect.gen(function* () {
                  yield* fail(b.session.id)
                  yield* eventually(failures(a.session.id).pipe(Effect.map((found) => found.length === 1)))
                  expect((yield* service.session(b.session.id))?.outcome).toBe("failed")
                  if (later) yield* idle(b.session.id)
                }),
              ),
            )
            yield* eventually(
              waiting(a.session.id).pipe(Effect.map((found) => found.some((item) => item.includes("ended with an")))),
            )
            const notice = (yield* failures(a.session.id))[0]!.payload!.text
            const current = (yield* service.session(b.session.id))?.outcome
            expect(current).toBe(later ? "succeeded" : "failed")
            expect(notice).toContain(`A turn of session ${b.session.id} ended with an error:`)
            // The audit's soundness check: a claim about the current last turn must match the current outcome.
            expect(!notice.includes("The last turn of session") || current === "failed").toBe(true)
          }),
        ),
    )
})
