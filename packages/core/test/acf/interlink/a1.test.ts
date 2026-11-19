// CP-ocp-103 slice A1 proofs 1–6, 11, 15, 20 (Core), 21, 33 and the graph/venue controls, through the real graph.
import { beforeEach, describe, expect } from "bun:test"
import { Effect } from "effect"
import { AcfOrigin } from "@opencode/schema/acf-origin"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Session } from "@opencode/core/session"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { toolDefinitions } from "../../lib/tool"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessageTable } from "@opencode/core/session/sql"
import { eq } from "drizzle-orm"
import {
  call,
  disabled,
  enabled,
  endStep,
  execution,
  idle,
  location,
  metadata,
  party,
  scope,
  step,
  text,
  withDir,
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

const tableExists = Effect.fn("InterlinkTest.tableExists")(function* () {
  const { db } = yield* Database.Service
  return yield* InterlinkSql.exists(db)
})

const inbox = Effect.fn("InterlinkTest.inbox")(function* (sessionID: Session.ID) {
  return yield* Session.Service.use((sessions) => sessions.inbox(sessionID))
})

const promote = Effect.fn("InterlinkTest.promote")(function* (
  sessionID: Session.ID,
  scope: SessionInbox.Promotable = "input",
) {
  const { db } = yield* Database.Service
  const bus = yield* Bus.Service
  return yield* SessionInbox.promote(db, bus, sessionID, scope)
})

describe("native Interlink, slice A1", () => {
  enabled.live("registers both tools for an allowed agent and hides them by default (permission defaults)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const principal = yield* party(where, "principal")
        const plain = yield* party(where, "plain")
        // The Location's registry holds both tools; whole-tool filtering decides who sees them.
        const all = (yield* toolDefinitions(principal.registry)).map((tool) => tool.name)
        expect(all).toContain("interlink")
        expect(all).toContain("session_status")
        const permissions = yield* Effect.gen(function* () {
          const agents = yield* Agent.Service
          return {
            principal: (yield* agents.get(Agent.ID.make("principal")))!.permissions,
            plain: (yield* agents.get(Agent.ID.make("plain")))!.permissions,
          }
        }).pipe(Effect.provide(principal.scoped))
        const seen = (yield* toolDefinitions(principal.registry, permissions.principal)).map((tool) => tool.name)
        expect(seen).toContain("interlink")
        expect(seen).toContain("session_status")
        const hidden = (yield* toolDefinitions(plain.registry, permissions.plain)).map((tool) => tool.name)
        expect(hidden).not.toContain("interlink")
        expect(hidden).not.toContain("session_status")
      }),
    ),
  )

  enabled.live("two Locations resolve the same global service; no table exists until the first send", () =>
    withDir((one) =>
      withDir((two) =>
        Effect.gen(function* () {
          const a = yield* party(yield* location(one), "principal")
          const b = yield* party(yield* location(two), "principal")
          const first = yield* AcfInterlink.Service.pipe(Effect.provide(a.scoped))
          const second = yield* AcfInterlink.Service.pipe(Effect.provide(b.scoped))
          expect(first).toBe(second)
          expect(first.enabled).toBe(true)
          expect(yield* tableExists()).toBe(false)
          // Ordinary promotion with no table: the projectors issue no SQL.
          yield* Session.Service.use((sessions) =>
            sessions.synthetic({ sessionID: b.session.id, text: "native", resume: false }),
          )
          expect(yield* promote(b.session.id)).toBe(1)
          expect(yield* tableExists()).toBe(false)
          const sent = yield* call(a, "interlink", { sessionID: b.session.id, prompt: "hello" })
          expect(sent.status).toBe("completed")
          expect(yield* tableExists()).toBe(true)
        }),
      ),
    ),
  )

  disabled.live("disabled: no tools, no table, nothing registered", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const principal = yield* party(yield* location(dir), "principal")
        const names = (yield* toolDefinitions(principal.registry)).map((tool) => tool.name)
        expect(names).not.toContain("interlink")
        expect(names).not.toContain("session_status")
        const service = yield* AcfInterlink.Service
        expect(service.enabled).toBe(false)
        expect(yield* tableExists()).toBe(false)
      }),
    ),
  )

  enabled.live("a message steers into the recipient with the harness label, origin and a wake (proof 3, 20)", () =>
    withDir((one) =>
      withDir((two) =>
        Effect.gen(function* () {
          const a = yield* party(yield* location(one), "principal")
          const b = yield* party(yield* location(two), "principal")
          const result = yield* call(a, "interlink", { sessionID: b.session.id, prompt: "hello there" })
          expect(result.status).toBe("completed")
          const receipt = metadata(result)
          expect(receipt.acf_interlink.sessions).toEqual([a.session.id, b.session.id])
          const pending = yield* inbox(b.session.id)
          expect(pending).toHaveLength(1)
          const item = pending[0]
          expect(item.id).toBe(receipt.id as SessionMessage.ID)
          expect(item.type).toBe("synthetic")
          expect(item.delivery).toBe("steer")
          if (item.type !== "synthetic") throw new Error("expected a synthetic input")
          const [label, body] = item.payload.text.split("\n")
          expect(label).toStartWith("[Interlink message · from principal:parent@")
          expect(label).toContain(`:${a.session.id}`)
          expect(body).toBe("hello there")
          expect(item.payload.metadata?.source).toBe("interlink")
          const origin = AcfOrigin.read(item.payload.metadata)
          expect(origin?.kind).toBe("agent")
          expect(origin?.channel).toBe("interlink")
          expect(origin?.sender?.sessionID).toBe(a.session.id)
          expect(origin?.sender?.identity.served.state).toBe("known")
          expect(origin?.sender?.identity.profile.state).toBe("unknown")
          expect(execution.wakes).toEqual([b.session.id])
          const [row] = yield* rows()
          expect(row.admitted).toBe("admitted")
          expect(row.enqueued_seq).toBeNumber()
          // Promotion marks the row read and clears its payload in promotion's own transaction.
          expect(yield* promote(b.session.id, "steer")).toBe(1)
          const [read] = yield* rows()
          expect(read.admitted).toBe("read")
          expect(read.payload).toBeNull()
          expect(read.read_seq).toBeNumber()
        }),
      ),
    ),
  )

  enabled.live(
    "a task queues and opens; the first return closes it and wakes the caller; a second return is a message (proofs 1, 6)",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir)
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          const sent = yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "do the work" })
          expect(sent.status).toBe("completed")
          const taskID = metadata(sent).id
          const [queued] = yield* inbox(b.session.id)
          expect(queued.delivery).toBe("queue")
          const task = (yield* rows()).find((row) => row.id === taskID)!
          expect(task.kind).toBe("task")
          expect(task.state).toBe("open")
          expect(yield* promote(b.session.id)).toBe(1)
          execution.wakes.length = 0

          // Final text alone delivers nothing and closes nothing (proof 1): the recipient writes a final answer as
          // text and ends its turn, as a model relapsing to turn-end text would.
          const bus = yield* Bus.Service
          const final = yield* step(b.session.id, "principal")
          yield* bus.publish(SessionEvent.Text.Started, {
            sessionID: b.session.id,
            assistantMessageID: final,
            ordinal: 0,
          })
          yield* bus.publish(SessionEvent.Text.Ended, {
            sessionID: b.session.id,
            assistantMessageID: final,
            ordinal: 0,
            text: "Here is the finished work, as final text.",
          })
          yield* endStep(b.session.id, final)
          yield* idle(b.session.id)
          const written = yield* Database.Service.use(({ db }) =>
            db
              .select({ data: SessionMessageTable.data })
              .from(SessionMessageTable)
              .where(eq(SessionMessageTable.id, final))
              .get()
              .pipe(Effect.orDie),
          )
          expect(JSON.stringify(written?.data)).toContain("Here is the finished work, as final text.")
          expect(yield* inbox(a.session.id)).toHaveLength(0)
          expect((yield* rows()).find((row) => row.id === taskID)!.state).toBe("open")
          execution.wakes.length = 0

          const returned = yield* call(b, "interlink", { kind: "return", task: taskID, prompt: "done" })
          expect(returned.status).toBe("completed")
          expect(text(returned)).toContain(`It closed task ${taskID}`)
          const closed = (yield* rows()).find((row) => row.id === taskID)!
          expect(closed.state).toBe("returned")
          expect(closed.return_id).toBe(metadata(returned).id as SessionMessage.ID)
          const [answer] = yield* inbox(a.session.id)
          expect(answer.delivery).toBe("steer")
          if (answer.type !== "synthetic") throw new Error("expected a synthetic return")
          expect(answer.payload.text).toStartWith(`[Interlink return · from principal:parent@`)
          expect(answer.payload.text).toContain(`task ${taskID}`)
          expect(execution.wakes).toEqual([a.session.id])

          const again = yield* call(b, "interlink", { kind: "return", task: taskID, prompt: "more" })
          expect(again.status).toBe("completed")
          expect(text(again)).toContain("already closed, so this was delivered as a message")
          const second = (yield* rows()).find((row) => row.id === metadata(again).id)!
          expect(second.kind).toBe("message")
          expect(second.task).toBe(taskID as SessionMessage.ID)
        }),
      ),
  )

  enabled.live("only the holder may return; the other caller never sees a private return (proof 2)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const c = yield* party(where, "principal")
        const taskID = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "x" })).id
        const stolen = yield* call(c, "interlink", { kind: "return", task: taskID, prompt: "mine" })
        expect(stolen.status).toBe("error")
        expect(text(stolen)).toContain("not held by you")
        expect((yield* rows()).find((row) => row.id === taskID)!.state).toBe("open")
        yield* call(b, "interlink", { kind: "return", task: taskID, prompt: "private answer" })
        const seen = yield* inbox(c.session.id)
        expect(seen).toHaveLength(0)
        const status = yield* call(c, "session_status", { mode: "task", task: taskID })
        expect(text(status)).toContain("not visible")
        expect(text(status)).not.toContain("private answer")
        const own = yield* call(a, "session_status", { mode: "task", task: taskID })
        expect(text(own)).toContain("private answer")
      }),
    ),
  )

  enabled.live(
    "refusals: self, unknown, subagent sender and recipient, denied and no-return-tool targets write no row (proofs 4, 5, 33)",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir)
          const a = yield* party(where, "principal")
          const plain = yield* party(where, "plain")
          const sessions = yield* Session.Service
          const child = yield* sessions.create({ parentID: a.session.id, agent: Agent.ID.make("worker") })
          const childParty = { ...a, session: child, agent: "worker", scoped: yield* scope(child) }

          const self = yield* call(a, "interlink", { sessionID: a.session.id, prompt: "x" })
          expect(text(self)).toContain("cannot send Interlink input to itself")
          const unknown = yield* call(a, "interlink", { sessionID: "ses_nope", prompt: "x" })
          expect(text(unknown)).toContain("No session ses_nope exists")
          const toChild = yield* call(a, "interlink", { sessionID: child.id, prompt: "x" })
          expect(text(toChild)).toContain("is a subagent session")
          const fromChild = yield* call(childParty, "interlink", { sessionID: plain.session.id, prompt: "x" })
          expect(text(fromChild)).toBe(
            "Interlink connects top-level sessions. This session is a subagent: report to your parent session, which can contact peers.",
          )
          // `plain` would not see interlink: a task could never be returned (D-21); a message still goes.
          const task = yield* call(a, "interlink", { kind: "task", sessionID: plain.session.id, prompt: "x" })
          expect(text(task)).toContain("could never return a task")
          expect(yield* tableExists()).toBe(false)
          const message = yield* call(a, "interlink", { sessionID: plain.session.id, prompt: "fyi" })
          expect(message.status).toBe("completed")
          // `plain` itself is denied by the default rule.
          const denied = yield* call(plain, "interlink", { sessionID: a.session.id, prompt: "x" })
          expect(denied.status).toBe("error")
          expect((yield* rows()).length).toBe(1)
        }),
      ),
  )

  enabled.live("existing-session contact never selects an agent, profile or model (§2.2)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const result = yield* call(a, "interlink", {
          kind: "task",
          sessionID: b.session.id,
          agent: "plain",
          prompt: "x",
        })
        expect(text(result)).toContain("contacting an existing session never selects or switches")
        const message = yield* call(a, "interlink", { sessionID: b.session.id, model: "test/parent", prompt: "x" })
        expect(text(message)).toContain("apply only to a task")
      }),
    ),
  )

  enabled.live("a re-executed tool call finds its row and admits nothing twice (L-076)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const { step } = yield* Effect.promise(() => import("./harness"))
        const messageID = yield* step(a.session.id, "principal")
        const first = yield* call(
          a,
          "interlink",
          { kind: "task", sessionID: b.session.id, prompt: "once" },
          { messageID, id: "call_fixed" },
        )
        const second = yield* call(
          a,
          "interlink",
          { kind: "task", sessionID: b.session.id, prompt: "once" },
          { messageID, id: "call_fixed" },
        )
        expect(metadata(second).id).toBe(metadata(first).id)
        expect(yield* inbox(b.session.id)).toHaveLength(1)
        expect((yield* rows()).length).toBe(1)
        const other = yield* call(
          a,
          "interlink",
          { kind: "task", sessionID: b.session.id, prompt: "twice" },
          { messageID, id: "call_other" },
        )
        expect(metadata(other).id).not.toBe(metadata(first).id)
      }),
    ),
  )

  enabled.live(
    "cancel: an unread queued task is withdrawn unseen; a read task gets one cancelled notice (proof 11)",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir)
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          const queued = metadata(
            yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "q" }),
          ).id
          const cancelled = yield* call(a, "interlink", { cancel: queued, prompt: "not needed" })
          expect(cancelled.status).toBe("completed")
          const row = (yield* rows()).find((item) => item.id === queued)!
          expect(row.state).toBe("cancelled")
          expect(row.admitted).toBe("withdrawn")
          expect(row.payload).toBeNull()
          expect(yield* inbox(b.session.id)).toHaveLength(0)
          expect(yield* promote(b.session.id)).toBe(0)

          const read = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "r" })).id
          expect(yield* promote(b.session.id)).toBe(1)
          execution.wakes.length = 0
          const late = yield* call(a, "interlink", { cancel: read })
          expect(late.status).toBe("completed")
          expect((yield* rows()).find((item) => item.id === read)!.state).toBe("cancelled")
          const notices = yield* inbox(b.session.id)
          expect(notices).toHaveLength(1)
          if (notices[0].type !== "synthetic") throw new Error("expected a notice")
          expect(notices[0].payload.text).toContain(`Task ${read} was cancelled by its caller`)
          expect(execution.wakes).toEqual([b.session.id])
          // A repeat changes nothing and sends no second notice.
          const repeat = yield* call(a, "interlink", { cancel: read })
          expect(text(repeat)).toContain("already cancelled")
          expect(yield* inbox(b.session.id)).toHaveLength(1)
          // Only the caller may cancel.
          const other = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "o" })).id
          const foreign = yield* call(b, "interlink", { cancel: other })
          expect(text(foreign)).toContain("was not sent by you")
        }),
      ),
  )

  enabled.live("a withdrawal by another client closes the task as withdrawn by user (§2.8)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const taskID = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "w" })).id
        yield* Session.Service.use((sessions) =>
          sessions.cancelInbox({ sessionID: b.session.id, inboxID: taskID as SessionMessage.ID }),
        )
        const row = (yield* rows()).find((item) => item.id === taskID)!
        expect(row.admitted).toBe("withdrawn")
        expect(row.state).toBe("cancelled")
        expect(row.reason).toBe("withdrawn by user")
      }),
    ),
  )

  enabled.live("a message citing a task goes to its other party; a caller's is a follow-up (§2.7)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const c = yield* party(where, "principal")
        const taskID = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "t" })).id
        const followup = yield* call(a, "interlink", { task: taskID, prompt: "also this" })
        expect(metadata(followup).recipient).toBe(b.session.id)
        const reply = yield* call(b, "interlink", { task: taskID, prompt: "question" })
        expect(metadata(reply).recipient).toBe(a.session.id)
        expect((yield* rows()).find((row) => row.id === taskID)!.followups).toBe(1)
        expect((yield* rows()).find((row) => row.id === taskID)!.state).toBe("open")
        const outsider = yield* call(c, "interlink", { task: taskID, prompt: "hi" })
        expect(text(outsider)).toContain("not a party")
      }),
    ),
  )

  enabled.live("a return body is not a tool result: no output cut at 50 KiB (proof 15)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const taskID = metadata(
          yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "big" }),
        ).id
        const body = "ü".repeat(40_000) + "\nunique tail ✓"
        yield* call(b, "interlink", { kind: "return", task: taskID, prompt: body })
        const [answer] = yield* inbox(a.session.id)
        if (answer.type !== "synthetic") throw new Error("expected a return")
        expect(answer.payload.text.endsWith(body)).toBe(true)
      }),
    ),
  )

  enabled.live("session_status shows held and sent open tasks with counts (proof 16, own view)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        for (let index = 0; index < 25; index++)
          yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: `t${index}` })
        const own = text(yield* call(b, "session_status", {}))
        expect(own).toContain("Open tasks you hold: 25 (newest 20 shown)")
        const lines = own.split("\n").filter((line) => line.startsWith("- msg_"))
        expect(lines).toHaveLength(20)
        const sent = text(yield* call(a, "session_status", {}))
        expect(sent).toContain("Open tasks you sent: 25 (newest 20 shown)")
        const active = text(yield* call(a, "session_status", { mode: "active" }))
        expect(active).toContain(b.session.id)
        expect(active).not.toContain(`${a.session.id} ·`)
      }),
    ),
  )

  enabled.live("status writes nothing and wakes no session", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        yield* party(where, "principal")
        yield* call(a, "session_status", { mode: "active" })
        yield* call(a, "session_status", {})
        expect(execution.wakes).toEqual([])
        expect(yield* tableExists()).toBe(false)
      }),
    ),
  )
})
