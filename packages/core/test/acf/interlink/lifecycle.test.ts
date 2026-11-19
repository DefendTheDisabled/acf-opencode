// CP-ocp-103 slice A4 without the SubagentJob seam (§2.7, §2.8, §2.10): deletion, withdrawal by another client, the
// undo presence reconcile, reply-tool withdrawal and the Stop capture's own closure (proof 9), through the real graph.
import { beforeEach, describe, expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Effect, Exit } from "effect"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Session } from "@opencode/core/session"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionMessageTable } from "@opencode/core/session/sql"
import {
  call,
  enabled,
  eventually,
  execution,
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

const rows = Effect.fn("InterlinkTest.rows")(function* () {
  const { db } = yield* Database.Service
  return yield* db.select().from(Table).all().pipe(Effect.orDie)
})

const rowOf = (id: string) => rows().pipe(Effect.map((all) => all.find((item) => item.id === id)))

const inbox = (sessionID: Session.ID) => Session.Service.use((sessions) => sessions.inbox(sessionID))

/** The texts waiting in a session's inbox. */
const waiting = (sessionID: Session.ID) =>
  inbox(sessionID).pipe(
    Effect.map((items) =>
      items.flatMap((item) => (item.type === "synthetic" || item.type === "user" ? [item.payload.text] : [])),
    ),
  )

const promote = (sessionID: Session.ID) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    return yield* SessionInbox.promote(db, yield* Bus.Service, sessionID, "input")
  })

const task = (from: Party, to: Party, prompt = "do it") =>
  call(from, "interlink", { kind: "task", sessionID: to.session.id, prompt }).pipe(
    Effect.map((result) => metadata(result).id),
  )

describe("native Interlink, lifecycle", () => {
  enabled.live(
    "deleting a recipient closes its open tasks, makes unread input undeliverable and tells callers once",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir)
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          const read = yield* task(a, b, "read")
          expect(yield* promote(b.session.id)).toBe(1)
          const unread = yield* task(a, b, "unread")
          execution.wakes.length = 0
          yield* Session.Service.use((sessions) => sessions.remove(b.session.id))
          yield* eventually(rowOf(read).pipe(Effect.map((row) => row?.state === "closed")))
          for (const id of [unread, read]) {
            const row = (yield* rowOf(id))!
            expect([row.state, row.reason]).toEqual(["closed", "deleted"])
          }
          expect((yield* rowOf(unread))!.admitted).toBe("undeliverable")
          expect((yield* rowOf(unread))!.payload).toBeNull()
          yield* eventually(waiting(a.session.id).pipe(Effect.map((texts) => texts.length === 2)))
          const told = yield* waiting(a.session.id)
          expect(told.filter((item) => item.includes("its recipient session was deleted"))).toHaveLength(2)
          expect(execution.wakes).toContain(a.session.id)
          expect(execution.wakes).not.toContain(b.session.id)
        }),
      ),
  )

  enabled.live(
    "deleting a caller cancels its tasks: unread input is withdrawn unseen; a recipient that read one is told",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir)
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          const read = yield* task(a, b, "read")
          expect(yield* promote(b.session.id)).toBe(1)
          const unread = yield* task(a, b, "unread")
          yield* Session.Service.use((sessions) => sessions.remove(a.session.id))
          yield* eventually(rowOf(unread).pipe(Effect.map((row) => row?.state === "cancelled")))
          expect([(yield* rowOf(unread))!.reason, (yield* rowOf(unread))!.admitted]).toEqual([
            "caller deleted",
            "withdrawn",
          ])
          expect((yield* rowOf(read))!.state).toBe("cancelled")
          const texts = yield* waiting(b.session.id)
          expect(texts.filter((item) => item.includes("the session that sent it was deleted"))).toHaveLength(1)
          expect(texts.some((item) => item.includes("unread"))).toBe(false)
        }),
      ),
  )

  enabled.live("a withdrawal by another client closes the task as withdrawn by user and tells the caller once", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const id = yield* task(a, b)
        yield* Session.Service.use((sessions) =>
          sessions.cancelInbox({ sessionID: b.session.id, inboxID: id as SessionMessage.ID }),
        )
        yield* eventually(waiting(a.session.id).pipe(Effect.map((texts) => texts.length > 0)))
        expect([(yield* rowOf(id))!.state, (yield* rowOf(id))!.reason]).toEqual(["cancelled", "withdrawn by user"])
        yield* Effect.sleep("30 millis")
        const told = yield* waiting(a.session.id)
        expect(told.filter((item) => item.includes("withdrawn by the user"))).toHaveLength(1)
        // Interlink's own cancel publishes the same native event, but its task is no user withdrawal.
        const other = yield* task(a, b)
        yield* call(a, "interlink", { cancel: other })
        yield* Effect.sleep("30 millis")
        expect((yield* waiting(a.session.id)).filter((item) => item.includes("withdrawn by the user"))).toHaveLength(1)
      }),
    ),
  )

  enabled.live("undo: unread input returns under its original ID; a read open task closes as undone; S14 resets", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const sessions = yield* Session.Service
        const boundary = SessionMessage.ID.create()
        yield* sessions.prompt({ sessionID: b.session.id, id: boundary, text: "the person's prompt", resume: false })
        expect(yield* promote(b.session.id)).toBe(1)
        const read = yield* task(a, b, "read before the undo")
        expect(yield* promote(b.session.id)).toBe(1)
        const unread = metadata(yield* call(a, "interlink", { sessionID: b.session.id, prompt: "unread message" })).id
        const before = yield* sessions.changes({ sessionID: b.session.id })
        execution.wakes.length = 0

        yield* sessions.revert.stage({ sessionID: b.session.id, messageID: boundary, files: false })
        yield* sessions.revert.commit(b.session.id)

        // The reconcile runs from the committed stream, in b's gate.
        yield* eventually(inbox(b.session.id).pipe(Effect.map((items) => items.some((item) => item.id === unread))))
        const restored = (yield* rowOf(unread))!
        expect(restored.admitted).toBe("admitted")
        expect([(yield* rowOf(read))!.state, (yield* rowOf(read))!.reason]).toEqual(["closed", "undo"])
        yield* eventually(
          waiting(a.session.id).pipe(Effect.map((texts) => texts.some((item) => item.includes("undid")))),
        )
        // A runtime reconcile re-admits without waking: the person's next turn reads it.
        expect(execution.wakes).not.toContain(b.session.id)

        // S14: the revert reads as a reset baseline; the re-admitted input appears when it is promoted.
        const reset = yield* sessions.changes({ sessionID: b.session.id, after: before.revision })
        expect(reset.reset).toBe(true)
        expect(yield* promote(b.session.id)).toBe(1)
        const after = yield* sessions.changes({ sessionID: b.session.id, after: reset.revision })
        expect(after.entries.map((entry) => entry.message.id)).toContain(unread as SessionMessage.ID)
        expect((yield* rowOf(unread))!.admitted).toBe("read")
      }),
    ),
  )

  enabled.live("a holder that can no longer see interlink has its open tasks closed (no return tool), told once", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const sessions = yield* Session.Service
        const id = yield* task(a, b)
        yield* sessions.switchAgent({ sessionID: b.session.id, agent: Agent.ID.make("plain") })
        yield* eventually(rowOf(id).pipe(Effect.map((row) => row?.state === "closed")))
        expect((yield* rowOf(id))!.reason).toBe("no return tool")
        // Admitted input stays where it is; only a still-pending input would be withdrawn.
        expect((yield* rowOf(id))!.admitted).toBe("admitted")
        yield* eventually(waiting(a.session.id).pipe(Effect.map((texts) => texts.length > 0)))
        // A second change finds nothing open: no second notice.
        yield* sessions.switchAgent({ sessionID: b.session.id, agent: Agent.ID.make("principal") })
        yield* sessions.switchAgent({ sessionID: b.session.id, agent: Agent.ID.make("plain") })
        yield* Effect.sleep("50 millis")
        // The caller is told why, naming the agent the recipient now runs (OE-01's notice).
        expect(
          (yield* waiting(a.session.id)).filter((item) =>
            item.includes(`${id} is closed: its recipient session now runs agent "plain", which cannot use Interlink`),
          ),
        ).toHaveLength(1)
        // Status is an observation only: it writes nothing.
        const status = yield* call(a, "session_status", { mode: "task", task: id })
        expect(text(status)).toContain("closed (no return tool)")
      }),
    ),
  )

  describe("Stop capture (proof 9)", () => {
    enabled.live(
      "one waking notice per caller and one passive list for the stopped session; tasks it sent are untouched",
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const where = yield* location(dir)
            const a = yield* party(where, "principal")
            const c = yield* party(where, "principal")
            const b = yield* party(where, "principal")
            const d = yield* party(where, "principal")
            const fromA = yield* task(a, b, "from a")
            const fromC = yield* task(c, b, "from c")
            const toD = yield* task(b, d, "to d")
            const toD2 = yield* task(b, d, "to d again")
            const service = yield* AcfInterlink.Service
            const before = (yield* waiting(d.session.id)).length
            const closure = (yield* service.captureStop(b.session.id))!
            expect(closure.held.map(String).sort()).toEqual([fromA, fromC].sort())
            // The capture is a read: nothing changed yet.
            expect((yield* rowOf(fromA))!.state).toBe("open")
            const decided = yield* closure.commit
            expect((yield* rowOf(fromA))!.state).toBe("stopped")
            expect((yield* rowOf(fromC))!.state).toBe("stopped")
            // Tasks the stopped session sent change no state, and their recipient is told nothing.
            expect((yield* rowOf(toD))!.state).toBe("open")
            expect((yield* rowOf(toD2))!.state).toBe("open")
            expect(decided).toHaveLength(3)
            execution.wakes.length = 0
            yield* closure.notify(decided)
            expect((yield* waiting(a.session.id)).filter((item) => item.includes("stopped by the user"))).toHaveLength(
              1,
            )
            expect((yield* waiting(c.session.id)).filter((item) => item.includes("stopped by the user"))).toHaveLength(
              1,
            )
            expect(
              (yield* waiting(b.session.id)).filter((item) => item.includes("The user stopped this session")),
            ).toHaveLength(1)
            expect(yield* waiting(d.session.id)).toHaveLength(before)
            expect(
              (yield* rows()).filter((row) => row.kind === "notice" && row.recipient_session === d.session.id),
            ).toHaveLength(0)
            // Callers are woken; the stopped session is not.
            expect([...execution.wakes].sort()).toEqual([a.session.id, c.session.id].sort())
          }),
        ),
    )

    enabled.live("a return that wins before commit keeps its outcome and gives no notice", () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir)
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          const id = yield* task(a, b)
          const service = yield* AcfInterlink.Service
          const closure = (yield* service.captureStop(b.session.id))!
          expect(closure.held.map(String)).toEqual([id])
          yield* call(b, "interlink", { kind: "return", task: id, prompt: "made it" })
          const decided = yield* closure.commit
          expect(decided).toHaveLength(0)
          expect((yield* rowOf(id))!.state).toBe("returned")
          expect((yield* rows()).filter((row) => row.kind === "notice")).toHaveLength(0)
        }),
      ),
    )

    enabled.live("an empty capture writes nothing and forks nothing", () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir)
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          const e = yield* party(where, "principal")
          yield* call(a, "interlink", { sessionID: b.session.id, prompt: "a message, not a task" })
          // A session that only sent a task holds none: its Stop touches nothing either.
          yield* task(e, b, "e's task")
          const before = yield* rows()
          const service = yield* AcfInterlink.Service
          expect(yield* service.captureStop(e.session.id)).toBeUndefined()
          // A session that only exchanged messages holds no task.
          expect(yield* service.captureStop(a.session.id)).toBeUndefined()
          expect(yield* rows()).toEqual(before)
        }),
      ),
    )

    enabled.live("a measurement that cannot be read never decides whether a Stop closes its tasks (ISC 239)", () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir)
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          const id = yield* task(a, b)
          yield* step(b.session.id, "principal")
          const { db } = yield* Database.Service
          // A malformed stored row in the recipient's window: SQLite's json_extract raises on it.
          yield* db
            .run(
              sql`UPDATE ${SessionMessageTable} SET data = '{not json' WHERE session_id = ${b.session.id} AND type = 'assistant'`,
            )
            .pipe(Effect.orDie)
          const service = yield* AcfInterlink.Service
          // The instrument: the window's own expression now fails on that row.
          const probe = db.all(
            sql`SELECT json_extract(data, '$.model.id') FROM ${SessionMessageTable} WHERE session_id = ${b.session.id} AND type = 'assistant'`,
          )
          expect(Exit.isFailure(yield* Effect.exit(probe))).toBe(true)
          const closure = (yield* service.captureStop(b.session.id))!
          const decided = yield* closure.commit
          expect(decided).toHaveLength(2)
          const closed = (yield* rowOf(id))!
          expect(closed.state).toBe("stopped")
          expect(closed.ends).toBeNull()
          expect(closed.models).toBeNull()
          execution.wakes.length = 0
          yield* closure.notify(decided)
          expect(execution.wakes).toEqual([a.session.id])
        }),
      ),
    )

    enabled.live("a stopped close has no acting model in the report", () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir)
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          yield* task(a, b)
          const service = yield* AcfInterlink.Service
          const closure = (yield* service.captureStop(b.session.id))!
          yield* closure.notify(yield* closure.commit)
          const report = text(yield* call(a, "session_status", { mode: "report" }))
          expect(report).toContain("unknown model: 1 task(s)")
          expect(report).toContain("- cancelled: 0; stopped: 1")
        }),
      ),
    )
  })
})
