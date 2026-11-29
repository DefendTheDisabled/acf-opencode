// CP-ocp-121 U3: following a User Task and the user's reply closing it, through the real graph: the binding made at
// preparation (C10) and the subscriber's close of exactly that task (C9), one follow marker per session, withdrawal,
// the follow's outcomes, precedence, archive and removal, the changed event, the step's isolation and the ordinary
// input slice (tests 6's core cases, 8-13, 16's core cases, 17, 20). The terminal origin is stamped here as the server
// stamps it; the real handlers are proved in server/test/interlink-user-tasks.test.ts.
//
// "Closes nothing" is never assumed from a pause: the subscriber takes events in order on one fiber, so once a bound
// reply in a gate session is answered, every event before it has been handled (`barrier`).
import path from "path"
import { beforeEach, describe, expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Deferred, Effect, Fiber, Stream } from "effect"
import { AcfUserTasks } from "@opencode/schema/acf-user-tasks"
import { InterlinkConfig } from "@opencode/core/acf/interlink/config"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { InterlinkUserTasks } from "@opencode/core/acf/interlink/user-tasks/user-tasks"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Session } from "@opencode/core/session"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionNotice } from "@opencode/core/session/notice"
import {
  call,
  disabled,
  enabled,
  eventually,
  execution,
  location,
  party,
  step,
  text,
  withDir,
  withSettings,
  type Party,
} from "./harness"
import { config, reload, userTask } from "./user-tasks-harness"

/** Which seam holds, and the gates it holds on. Reset before each test. */
const witness = {
  admittedHold: false,
  prepareHold: false,
  reached: Deferred.makeUnsafe<void>(),
  hold: Deferred.makeUnsafe<void>(),
}

beforeEach(() => {
  execution.running.clear()
  execution.stopping.clear()
  execution.wakes.length = 0
  execution.interrupts.length = 0
  witness.admittedHold = false
  witness.prepareHold = false
  witness.reached = Deferred.makeUnsafe<void>()
  witness.hold = Deferred.makeUnsafe<void>()
})

/** Signals once that a seam was reached, then waits there until released; later passes go straight through. */
const held = Effect.gen(function* () {
  if (!(yield* Deferred.succeed(witness.reached, undefined))) return
  yield* Deferred.await(witness.hold)
})

const hooked = withSettings({
  userTaskHooks: { admitted: () => (witness.admittedHold ? held : Effect.void) },
})

/** The origin the server stamps on a terminal prompt (CP-ocp-104 2.1); `api` stands for any other stamped route. */
const tui = { acf: { origin: { kind: "user", channel: "tui", at: 1 } } }
const api = { acf: { origin: { kind: "user", channel: "api", at: 1 } } }

const idOf = (result: { readonly metadata?: Record<string, unknown> }) =>
  (result.metadata as { user_task: { id: string } }).user_task.id

/** A reply in the session, admitted under a known inbox ID. */
const reply = (
  from: Party,
  body: string,
  options: { readonly metadata?: Record<string, unknown>; readonly id?: string } = {},
) =>
  Effect.gen(function* () {
    const id = (options.id ?? SessionMessage.ID.create()) as SessionMessage.ID
    yield* Session.Service.use((sessions) =>
      sessions.prompt({ sessionID: from.session.id, id, text: body, metadata: options.metadata ?? tui }),
    )
    return id
  })

const follow = (id: string) => AcfInterlink.Service.use((service) => service.userTasks.follow(id))

const task = (id: string) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const found = yield* db
      .all<{
        state: string
        followed_at: number | null
        answered_by: string | null
      }>(sql`SELECT state, followed_at, answered_by FROM _acf_user_task WHERE id = ${id}`)
      .pipe(Effect.orDie)
    return found[0]
  })

const answered = (id: string) => eventually(task(id).pipe(Effect.map((row) => row?.state === "answered")))

/** The pending input's payload: its text and metadata as admitted. */
const pending = (from: Party, inboxID: string) =>
  Session.Service.use((sessions) => sessions.inbox(from.session.id)).pipe(
    Effect.map((items) => items.find((item) => item.id === inboxID)),
    Effect.map((item) => (item?.type === "user" ? item.payload : undefined)),
  )

/** The input's User Task binding notices (the user marker, on by default, stands beside them). */
const notices = (from: Party, inboxID: string) =>
  pending(from, inboxID).pipe(
    Effect.map((payload) =>
      SessionNotice.admissions(payload?.metadata?.[SessionNotice.ADMISSION_KEY]).valid.filter((item) =>
        item.stored_notice.key.startsWith("user-task:"),
      ),
    ),
  )

/** Waits until the party's Location reads User Tasks as on or off: a reload reaches its configuration asynchronously. */
const switched = (from: Party, on: boolean) =>
  eventually(
    Config.Service.use((config) => config.entries()).pipe(
      Effect.map((entries) => InterlinkConfig.read(entries).userTasks === on),
      Effect.provide(from.scoped),
    ),
  )

/** Every event before this point has been handled by the subscriber: a gate session's bound reply is answered. */
const barrier = (gate: Party) =>
  Effect.gen(function* () {
    const id = idOf(yield* userTask(gate, "barrier"))
    expect(yield* follow(id)).toEqual({ followed: true })
    yield* reply(gate, "barrier reply")
    yield* answered(id)
  })

const world = (dir: string) =>
  Effect.gen(function* () {
    const where = yield* location(dir, config())
    return {
      where,
      p: yield* party(where, "principal"),
      q: yield* party(where, "principal"),
      gate: yield* party(where, "principal"),
    }
  })

describe("CP-ocp-121 U3: the binding and the close", () => {
  // Test 6's core cases: the reply closes exactly the followed task; its input carries exactly one binding notice, the
  // §4.6 text, and the user's text unchanged.
  enabled.live("a terminal reply closes the followed task and only it; its input carries one binding notice", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p } = yield* world(dir)
        const a = idOf(yield* userTask(p, "Task A"))
        const b = idOf(yield* userTask(p, "Task B"))
        expect(yield* follow(b)).toEqual({ followed: true })
        const inbox = yield* reply(p, "here is my answer")
        yield* answered(b)
        expect(yield* task(b)).toMatchObject({ state: "answered", answered_by: inbox })
        expect((yield* task(a))?.state).toBe("open")
        const payload = yield* pending(p, inbox)
        expect(payload?.text).toBe("here is my answer")
        expect(yield* notices(p, inbox)).toEqual([
          {
            text: InterlinkText.notice.userTask(b, "Task B"),
            stored_notice: { producer: "acf.interlink", key: `user-task:${inbox}:${b}`, kind: "event" },
          },
        ])
      }),
    ),
  )

  // Controls: an input on another stamped route, a reply in another session, and a session with no follow carry no
  // binding and close nothing. M3 (the hook's terminal check dropped) binds the api input; M4 (the bound read without
  // its session) binds the other session's reply.
  enabled.live("a non-terminal input, another session's reply, and no follow bind and close nothing", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p, q, gate } = yield* world(dir)
        const a = idOf(yield* userTask(p, "Task A"))
        expect(yield* follow(a)).toEqual({ followed: true })
        const viaApi = yield* reply(p, "from a program", { metadata: api })
        const elsewhere = yield* reply(q, "in another session")
        const unfollowed = idOf(yield* userTask(q, "Task in q"))
        const noFollow = yield* reply(q, "no follow here")
        yield* barrier(gate)
        expect(yield* notices(p, viaApi)).toEqual([])
        expect(yield* notices(q, elsewhere)).toEqual([])
        expect(yield* notices(q, noFollow)).toEqual([])
        expect(yield* task(a)).toMatchObject({ state: "open", answered_by: null })
        expect((yield* task(a))?.followed_at).not.toBeNull()
        expect((yield* task(unfollowed))?.state).toBe("open")
      }),
    ),
  )

  // A client-supplied inbox ID may contain a colon; the binding is read by its exact prefix. M25 (the task ID taken by
  // splitting the key on `:`) closes nothing.
  enabled.live("a reply under an ID containing a colon binds and closes the followed task", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p } = yield* world(dir)
        const b = idOf(yield* userTask(p, "Task B"))
        expect(yield* follow(b)).toEqual({ followed: true })
        const inbox = yield* reply(p, "colon id", { id: "msg_colon:part" })
        yield* answered(b)
        expect((yield* task(b))?.answered_by).toBe(inbox)
        expect(InterlinkUserTasks.boundTo((yield* pending(p, inbox))?.metadata, inbox)).toBe(b)
      }),
    ),
  )
})

describe("CP-ocp-121 U3: promotion (test 6) and a delivered retry (test 8, R4)", () => {
  // The task closes while the reply is still pending, before any notice row exists. On promotion the binding notice is
  // stored immediately before the reply (with the marker, where on, between them), as a synthetic row the model reads
  // as user-role text; the user's text is unchanged. A retry of the delivered reply under its ID reconciles: no second
  // enqueue, no second notice, no second close, though the follow has moved.
  for (const marker of [true, false])
    enabled.live(
      `on promotion the notice is stored just before the reply; a delivered retry changes nothing (marker ${marker})`,
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const where = yield* location(dir, config({ interlink: { enabled: true, user_tasks: true, marker } }))
            const p = yield* party(where, "principal")
            const gate = yield* party(where, "principal")
            const sessions = yield* Session.Service
            const a = idOf(yield* userTask(p, "Task A"))
            const b = idOf(yield* userTask(p, "Task B"))
            yield* follow(a)
            const inbox = yield* reply(p, "my answer")
            yield* answered(a)
            const synthetic = (yield* sessions.context(p.session.id)).filter((message) => message.type === "synthetic")
            expect(synthetic).toEqual([])

            const { db } = yield* Database.Service
            expect(yield* SessionInbox.promote(db, yield* Bus.Service, p.session.id, "input")).toBe(1)
            const tail = (yield* sessions.context(p.session.id)).slice(marker ? -3 : -2)
            expect(tail[0]).toMatchObject({ type: "synthetic", text: InterlinkText.notice.userTask(a, "Task A") })
            expect(SessionNotice.is(tail[0]!)).toBe(true)
            expect(tail.at(-1)).toMatchObject({ type: "user", text: "my answer" })
            if (marker) expect((tail[1] as { text?: string }).text).toStartWith("[From ")

            yield* follow(b)
            yield* reply(p, "my answer", { id: inbox })
            yield* barrier(gate)
            expect(yield* sessions.inbox(p.session.id)).toEqual([])
            const notices = (yield* sessions.context(p.session.id)).filter(
              (message) => message.type === "synthetic" && message.text === InterlinkText.notice.userTask(a, "Task A"),
            )
            expect(notices).toHaveLength(1)
            expect(yield* task(a)).toMatchObject({ state: "answered", answered_by: inbox })
            expect((yield* task(b))?.state).toBe("open")
          }),
        ),
    )
})

describe("CP-ocp-121 U3: the binding's conditions", () => {
  // Test 6: the binding holds with the marker off; only the marker's notice is absent.
  enabled.live("with the marker off the reply still binds and closes; no marker notice", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config({ interlink: { enabled: true, user_tasks: true, marker: false } }))
        const p = yield* party(where, "principal")
        const a = idOf(yield* userTask(p, "Task A"))
        yield* follow(a)
        const inbox = yield* reply(p, "to A")
        yield* answered(a)
        const all = SessionNotice.admissions((yield* pending(p, inbox))?.metadata?.[SessionNotice.ADMISSION_KEY]).valid
        expect(all.map((item) => item.stored_notice.key)).toEqual([`user-task:${inbox}:${a}`])
      }),
    ),
  )

  // C10/C26: where the switch was turned off after a task was sent, a terminal reply binds nothing; on again, it binds.
  enabled.live("where the switch is off, a reply binds nothing; on again, it binds", () =>
    withDir((dir) =>
      withDir((other) =>
        Effect.gen(function* () {
          const p = yield* party(yield* location(dir, config()), "principal")
          const gate = yield* party(yield* location(other, config()), "principal")
          const a = idOf(yield* userTask(p, "Task A"))
          yield* follow(a)
          yield* Effect.promise(() =>
            Bun.write(path.join(dir, "opencode.json"), JSON.stringify(config({ interlink: { enabled: true } }))),
          )
          yield* reload(p.scoped)
          yield* switched(p, false)
          const off = yield* reply(p, "with the switch off")
          yield* barrier(gate)
          expect(yield* notices(p, off)).toEqual([])
          expect((yield* task(a))?.state).toBe("open")
          yield* Effect.promise(() => Bun.write(path.join(dir, "opencode.json"), JSON.stringify(config())))
          yield* reload(p.scoped)
          yield* switched(p, true)
          yield* reply(p, "with the switch on")
          yield* answered(a)
        }),
      ),
    ),
  )
})

describe("CP-ocp-121 U3: a command reply (test 7)", () => {
  // A same-session configured command invoked from the terminal admits its prompt with the terminal origin (CP-ocp-104
  // 2.1), so it closes the followed task; a subagent command admits into a child session, where the parent's follow
  // does not apply. (A plugin command with no prompt, or a blank Enter, admits nothing to bind.)
  enabled.live("a same-session command reply closes the followed task; a subagent command closes nothing", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, {
          ...config({ interlink: { enabled: true, user_tasks: true, marker: false } }),
          commands: {
            greet: { template: "greeting $ARGUMENTS" },
            spawn: { template: "child work $ARGUMENTS", subagent: true, agent: "worker" },
          },
        })
        const p = yield* party(where, "principal")
        const gate = yield* party(where, "principal")
        const sessions = yield* Session.Service
        const origin = tui.acf.origin as never
        const a = idOf(yield* userTask(p, "Task A"))
        yield* follow(a)
        yield* sessions.command({ sessionID: p.session.id, command: "spawn", text: "for the child", origin })
        yield* barrier(gate)
        expect((yield* task(a))?.state).toBe("open")
        yield* sessions.command({ sessionID: p.session.id, command: "greet", text: "the reply", origin })
        yield* answered(a)
      }),
    ),
  )
})

describe("CP-ocp-121 U3: binding at preparation (test 8)", () => {
  // A follow of B while the reply bound to A is still being prepared: A closes, the notice names A, and B stays open as
  // the active follow, which the next reply closes. A test prompt hook registered after Interlink's holds preparation.
  hooked.live("a follow during preparation changes nothing for that reply; the next reply closes the new follow", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p } = yield* world(dir)
        yield* PluginHooks.Service.use((hooks) =>
          hooks.register("session", "prompt", () => (witness.prepareHold ? held : Effect.void)),
        ).pipe(Effect.provide(p.scoped))
        const a = idOf(yield* userTask(p, "Task A"))
        const b = idOf(yield* userTask(p, "Task B"))
        expect(yield* follow(a)).toEqual({ followed: true })
        witness.prepareHold = true
        const first = yield* reply(p, "to A").pipe(Effect.forkChild)
        yield* Deferred.await(witness.reached)
        expect(yield* follow(b)).toEqual({ followed: true })
        yield* Deferred.succeed(witness.hold, undefined)
        const inbox = yield* Fiber.join(first)
        yield* answered(a)
        expect((yield* notices(p, inbox)).map((item) => item.stored_notice.key)).toEqual([`user-task:${inbox}:${a}`])
        expect((yield* task(b))?.state).toBe("open")
        expect((yield* task(b))?.followed_at).not.toBeNull()
        yield* reply(p, "to B")
        yield* answered(b)
      }),
    ),
  )

  // A follow recorded after admission, before the subscriber takes the input up: the binding decides. M15 (the
  // subscriber selecting the followed task again) closes B instead of A.
  hooked.live("a follow between admission and the subscriber: the binding closes A; B stays open and followed", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p } = yield* world(dir)
        const a = idOf(yield* userTask(p, "Task A"))
        const b = idOf(yield* userTask(p, "Task B"))
        expect(yield* follow(a)).toEqual({ followed: true })
        witness.admittedHold = true
        yield* reply(p, "to A")
        yield* Deferred.await(witness.reached)
        expect(yield* follow(b)).toEqual({ followed: true })
        yield* Deferred.succeed(witness.hold, undefined)
        yield* answered(a)
        expect((yield* task(b))?.state).toBe("open")
        expect((yield* task(b))?.followed_at).not.toBeNull()
      }),
    ),
  )

  // A reply prepared with no follow, then a follow of A before its subscriber step: nothing closes, and A stays the
  // active follow for the next reply.
  hooked.live("a reply prepared with no follow closes nothing, even if a follow lands before its step", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p, gate } = yield* world(dir)
        const a = idOf(yield* userTask(p, "Task A"))
        witness.admittedHold = true
        const unbound = yield* reply(p, "before any follow")
        yield* Deferred.await(witness.reached)
        expect(yield* follow(a)).toEqual({ followed: true })
        yield* Deferred.succeed(witness.hold, undefined)
        yield* barrier(gate)
        expect(yield* notices(p, unbound)).toEqual([])
        expect((yield* task(a))?.state).toBe("open")
        yield* reply(p, "after the follow")
        yield* answered(a)
      }),
    ),
  )

  // Review R4: a retry of a pending reply under the same ID reconciles without preparing again, so the first binding
  // stands even though the follow has moved: one enqueue, one close, one notice.
  enabled.live("a retried pending reply binds and closes once; the first binding stands", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p, gate } = yield* world(dir)
        const a = idOf(yield* userTask(p, "Task A"))
        const b = idOf(yield* userTask(p, "Task B"))
        expect(yield* follow(a)).toEqual({ followed: true })
        const inbox = yield* reply(p, "my answer")
        yield* answered(a)
        expect(yield* follow(b)).toEqual({ followed: true })
        expect(yield* reply(p, "my answer", { id: inbox })).toBe(inbox)
        yield* barrier(gate)
        const items = yield* Session.Service.use((sessions) => sessions.inbox(p.session.id))
        expect(items.filter((item) => item.id === inbox)).toHaveLength(1)
        expect((yield* notices(p, inbox)).map((item) => item.stored_notice.key)).toEqual([`user-task:${inbox}:${a}`])
        expect((yield* task(b))?.state).toBe("open")
      }),
    ),
  )
})

describe("CP-ocp-121 U3: one follow marker and withdrawal (tests 9, 10)", () => {
  // Test 9: a follow clears the marker on every row of the session, whatever its state. M6 (a follow clearing only open
  // rows) leaves the answered A's marker set.
  enabled.live("a follow clears every other marker; an answered task's marker stays set but inactive", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p, gate } = yield* world(dir)
        const a = idOf(yield* userTask(p, "Task A"))
        const b = idOf(yield* userTask(p, "Task B"))
        yield* follow(a)
        yield* reply(p, "to A")
        yield* answered(a)
        expect((yield* task(a))?.followed_at).not.toBeNull()
        yield* follow(b)
        expect((yield* task(a))?.followed_at).toBeNull()
        expect((yield* task(b))?.followed_at).not.toBeNull()
        yield* reply(p, "to B")
        yield* answered(b)
        expect((yield* task(b))?.followed_at).not.toBeNull()
        const third = yield* reply(p, "a third message")
        yield* barrier(gate)
        expect(yield* notices(p, third)).toEqual([])
      }),
    ),
  )

  // Test 10, without a newer follow: the withdrawn reply's task reopens as the active follow. M5 (no reopen) leaves it
  // answered; M16 (`answer` clearing the marker) reopens it unfollowed, so the next reply closes nothing.
  enabled.live("a withdrawn reply reopens its task as the active follow; the next reply closes it", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p } = yield* world(dir)
        const a = idOf(yield* userTask(p, "Task A"))
        yield* follow(a)
        const first = yield* reply(p, "first answer")
        yield* answered(a)
        yield* Session.Service.use((sessions) => sessions.cancelInbox({ sessionID: p.session.id, inboxID: first }))
        yield* eventually(task(a).pipe(Effect.map((row) => row?.state === "open")))
        expect(yield* task(a)).toMatchObject({ state: "open", answered_by: null })
        expect((yield* task(a))?.followed_at).not.toBeNull()
        const second = yield* reply(p, "second answer")
        yield* answered(a)
        expect((yield* task(a))?.answered_by).toBe(second)
      }),
    ),
  )

  // Test 10, with a newer follow: A reopens unfollowed, and the next reply closes B.
  enabled.live(
    "a withdrawn reply after a newer follow reopens its task unfollowed; the next reply closes the new one",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const { p } = yield* world(dir)
          const a = idOf(yield* userTask(p, "Task A"))
          const b = idOf(yield* userTask(p, "Task B"))
          yield* follow(a)
          const first = yield* reply(p, "to A")
          yield* answered(a)
          yield* follow(b)
          yield* Session.Service.use((sessions) => sessions.cancelInbox({ sessionID: p.session.id, inboxID: first }))
          yield* eventually(task(a).pipe(Effect.map((row) => row?.state === "open")))
          expect((yield* task(a))?.followed_at).toBeNull()
          yield* reply(p, "to B")
          yield* answered(b)
          expect((yield* task(a))?.state).toBe("open")
        }),
      ),
  )

  enabled.live("CP124 withdrawing a plugin notice does not reopen the bound User Task", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p, gate } = yield* world(dir)
        const a = idOf(yield* userTask(p, "Task A"))
        yield* follow(a)
        const bound = yield* reply(p, "to A")
        yield* answered(a)
        const before = yield* task(a)
        expect(before).toMatchObject({ state: "answered", answered_by: bound })
        const sessions = yield* Session.Service
        const writer = { pluginID: "fixture.plugin", source: "fixture-writer" }
        const receipt = yield* sessions.synthetic(
          {
            sessionID: p.session.id,
            text: "unrelated pending notice",
            metadata: { stored_notice: { producer: "fixture", key: "unrelated", kind: "event" } },
          },
          writer,
        )
        expect(
          yield* sessions.withdrawNotice({ sessionID: p.session.id, noticeID: receipt.id, key: "unrelated" }, writer),
        ).toEqual({ status: "withdrawn" })
        yield* barrier(gate)
        expect(yield* task(a)).toEqual(before)
        expect((yield* sessions.inbox(p.session.id)).some((item) => item.id === bound)).toBe(true)
      }),
    ),
  )

  // A delivery-mode change is not a withdrawal, and withdrawing an unrelated input reopens nothing.
  enabled.live("a delivery change and an unrelated withdrawal reopen nothing", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p, gate } = yield* world(dir)
        const a = idOf(yield* userTask(p, "Task A"))
        yield* follow(a)
        const bound = yield* reply(p, "to A")
        yield* answered(a)
        yield* Session.Service.use((sessions) => sessions.queueInbox({ sessionID: p.session.id, inboxID: bound }))
        const other = yield* reply(p, "unrelated", { metadata: api })
        yield* Session.Service.use((sessions) => sessions.cancelInbox({ sessionID: p.session.id, inboxID: other }))
        yield* barrier(gate)
        expect(yield* task(a)).toMatchObject({ state: "answered", answered_by: bound })
      }),
    ),
  )
})

describe("CP-ocp-121 U3: the follow's outcomes (test 11)", () => {
  // With B the active follow before each attempt at A: a refused follow says why and still clears B, so the next reply
  // closes nothing. M17 (a refused follow leaving the incumbent) lets that reply close B.
  for (const why of ["not-open", "gone"] as const)
    enabled.live(`a follow refused as ${why} clears the session's follow`, () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const { p, gate } = yield* world(dir)
          const pointed = yield* step(p.session.id, "principal")
          const a = idOf(yield* userTask(p, "Task A", {}, { messageID: pointed }))
          const b = idOf(yield* userTask(p, "Task B"))
          if (why === "not-open") yield* call(p, "interlink", { cancel: a })
          if (why === "gone") {
            const db = (yield* Database.Service).db
            yield* db.run(sql`DELETE FROM session_message WHERE id = ${pointed}`).pipe(Effect.orDie)
          }
          expect(yield* follow(b)).toEqual({ followed: true })
          expect(yield* follow(a)).toEqual({ followed: false, reason: why })
          expect((yield* task(b))?.followed_at).toBeNull()
          const after = yield* reply(p, "after the refused follow")
          yield* barrier(gate)
          expect(yield* notices(p, after)).toEqual([])
          expect((yield* task(b))?.state).toBe("open")
        }),
      ),
    )

  enabled.live("a follow in an archived session is refused as archived and clears the session's follow", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p } = yield* world(dir)
        const a = idOf(yield* userTask(p, "Task A"))
        const b = idOf(yield* userTask(p, "Task B"))
        expect(yield* follow(b)).toEqual({ followed: true })
        yield* Session.Service.use((sessions) => sessions.archive(p.session.id))
        expect(yield* follow(a)).toEqual({ followed: false, reason: "archived" })
        expect((yield* task(b))?.followed_at).toBeNull()
      }),
    ),
  )

  enabled.live("an unknown ID is gone and changes nothing", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p } = yield* world(dir)
        const b = idOf(yield* userTask(p, "Task B"))
        expect(yield* follow(b)).toEqual({ followed: true })
        expect(yield* follow(SessionMessage.ID.create())).toEqual({ followed: false, reason: "gone" })
        expect((yield* task(b))?.followed_at).not.toBeNull()
      }),
    ),
  )

  disabled.live("the disabled service answers disabled", () =>
    Effect.gen(function* () {
      expect(yield* follow(SessionMessage.ID.create())).toEqual({ followed: false, reason: "disabled" })
    }),
  )
})

describe("CP-ocp-121 U3: precedence, archive and removal (tests 12, 13)", () => {
  // Test 12: an agent close before the answer wins, and the answer changes nothing; an answer before the close leaves
  // the close `alreadyClosed(…, answered)`.
  hooked.live("an agent close before the answer wins; an answer before the close makes it alreadyClosed", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p, gate } = yield* world(dir)
        const a = idOf(yield* userTask(p, "Task A"))
        yield* follow(a)
        witness.admittedHold = true
        yield* reply(p, "to A")
        yield* Deferred.await(witness.reached)
        expect(text(yield* call(p, "interlink", { cancel: a }))).toBe(InterlinkText.receipt.userClosed(a))
        yield* Deferred.succeed(witness.hold, undefined)
        yield* barrier(gate)
        expect(yield* task(a)).toMatchObject({ state: "closed", answered_by: null })

        const c = idOf(yield* userTask(p, "Task C"))
        yield* follow(c)
        yield* reply(p, "to C")
        yield* answered(c)
        expect(text(yield* call(p, "interlink", { cancel: c }))).toBe(
          InterlinkText.receipt.alreadyClosed(c, "answered"),
        )
      }),
    ),
  )

  // Test 13: a reply prepared while the session is archived binds nothing; a reply withdrawn while archived reopens its
  // task hidden, and on unarchive it is the active follow again.
  enabled.live("archived: a reply binds nothing; a withdrawn reply reopens its task, followed again on unarchive", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p, gate } = yield* world(dir)
        const service = yield* AcfInterlink.Service
        const a = idOf(yield* userTask(p, "Task A"))
        yield* follow(a)
        yield* Session.Service.use((sessions) => sessions.archive(p.session.id))
        const archived = yield* reply(p, "while archived")
        yield* barrier(gate)
        expect(yield* notices(p, archived)).toEqual([])
        expect((yield* task(a))?.state).toBe("open")

        yield* Session.Service.use((sessions) => sessions.unarchive(p.session.id))
        yield* follow(a)
        const bound = yield* reply(p, "to A")
        yield* answered(a)
        yield* Session.Service.use((sessions) => sessions.archive(p.session.id))
        yield* Session.Service.use((sessions) => sessions.cancelInbox({ sessionID: p.session.id, inboxID: bound }))
        yield* eventually(task(a).pipe(Effect.map((row) => row?.state === "open")))
        expect((yield* service.userTasks.get(a))?.source).toBe("archived")
        expect(yield* service.userTasks.bound(p.session.id)).toBeUndefined()
        yield* Session.Service.use((sessions) => sessions.unarchive(p.session.id))
        expect((yield* service.userTasks.bound(p.session.id))?.id).toBe(a as SessionMessage.ID)
      }),
    ),
  )

  // Test 13, staged undo: a reply that commits a staged undo removes the task's message after its binding is made and
  // before its answer (native order, `session/session.ts:172-175`). The harness's assistant steps carry no snapshot
  // coverage, so a staged undo cannot be built over one; the removal is made at the same point, after admission and
  // before the subscriber's answer. The task is not answered and reads as gone. M26 (`answer` without its message
  // check) answers it.
  hooked.live("a reply whose task's message is removed before its answer closes nothing; the task reads as gone", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p, gate } = yield* world(dir)
        const service = yield* AcfInterlink.Service
        const pointed = yield* step(p.session.id, "principal")
        const a = idOf(yield* userTask(p, "Task A", {}, { messageID: pointed }))
        expect(yield* follow(a)).toEqual({ followed: true })
        witness.admittedHold = true
        const inbox = yield* reply(p, "commits the undo")
        yield* Deferred.await(witness.reached)
        expect((yield* notices(p, inbox)).map((item) => item.stored_notice.key)).toEqual([`user-task:${inbox}:${a}`])
        const db = (yield* Database.Service).db
        yield* db.run(sql`DELETE FROM session_message WHERE id = ${pointed}`).pipe(Effect.orDie)
        yield* Deferred.succeed(witness.hold, undefined)
        yield* barrier(gate)
        expect((yield* task(a))?.state).toBe("open")
        expect((yield* service.userTasks.get(a))?.source).toBe("gone")
      }),
    ),
  )

  // Test 13, the source removed between lookup and mutation: a follow then returns gone and clears the session's follow;
  // a close changes no row and reads ended. A deleted session's task reads gone.
  enabled.live("a source removed before the follow or the close: gone, and ended; a deleted session reads gone", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p, q } = yield* world(dir)
        const service = yield* AcfInterlink.Service
        const db = (yield* Database.Service).db
        const first = yield* step(p.session.id, "principal")
        const a = idOf(yield* userTask(p, "Task A", {}, { messageID: first }))
        const second = yield* step(p.session.id, "principal")
        const c = idOf(yield* userTask(p, "Task C", {}, { messageID: second }))
        const b = idOf(yield* userTask(p, "Task B"))
        yield* follow(b)
        expect((yield* service.userTasks.get(a))?.source).toBe("live")
        yield* db.run(sql`DELETE FROM session_message WHERE id = ${first}`).pipe(Effect.orDie)
        expect(yield* follow(a)).toEqual({ followed: false, reason: "gone" })
        expect((yield* task(b))?.followed_at).toBeNull()
        expect((yield* service.userTasks.get(c))?.source).toBe("live")
        yield* db.run(sql`DELETE FROM session_message WHERE id = ${second}`).pipe(Effect.orDie)
        expect(text(yield* call(p, "interlink", { cancel: c }))).toBe(InterlinkText.receipt.alreadyClosed(c, "ended"))
        expect((yield* task(c))?.state).toBe("open")

        const d = idOf(yield* userTask(q, "Task D"))
        yield* Session.Service.use((sessions) => sessions.remove(q.session.id))
        expect((yield* service.userTasks.get(d))?.source).toBe("gone")
      }),
    ),
  )
})

describe("CP-ocp-121 U3: the changed event, isolation and the ordinary input (tests 16, 17, 20)", () => {
  // Test 16's core cases: the event follows follow, answer and reopen, and only a real change: a refused follow in a
  // session with no follow to clear, and a reply bound to nothing, publish none.
  enabled.live("the changed event follows a real follow, answer and reopen, and nothing else", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p, q, gate } = yield* world(dir)
        const changed: string[] = []
        yield* (yield* Bus.Service).subscribe(AcfUserTasks.Changed).pipe(
          Stream.runForEach((event) => Effect.sync(() => changed.push(event.data.sessionID))),
          Effect.forkScoped({ startImmediately: true }),
        )
        const a = idOf(yield* userTask(p, "Task A"))
        const closed = idOf(yield* userTask(q, "Closed in q"))
        yield* call(q, "interlink", { cancel: closed })
        yield* Effect.sleep("20 millis")
        changed.length = 0

        expect(yield* follow(closed)).toEqual({ followed: false, reason: "not-open" })
        yield* reply(q, "bound to nothing")
        yield* barrier(gate)
        yield* Effect.sleep("20 millis")
        // Only the barrier's own send, follow and answer.
        expect(changed).toEqual([gate.session.id, gate.session.id, gate.session.id])
        changed.length = 0

        yield* follow(a)
        const bound = yield* reply(p, "to A")
        yield* answered(a)
        yield* Session.Service.use((sessions) => sessions.cancelInbox({ sessionID: p.session.id, inboxID: bound }))
        yield* eventually(task(a).pipe(Effect.map((row) => row?.state === "open")))
        yield* Effect.sleep("20 millis")
        expect(changed).toEqual([p.session.id, p.session.id, p.session.id])
      }),
    ),
  )

  // Test 17: the User Task step fails (its table removed under it) and the native withdrawal still finishes: the
  // caller of a withdrawn peer task is told. M14 (the step not isolated) loses that notice.
  enabled.live("a failing User Task step leaves the native steps after it running", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p, q } = yield* world(dir)
        yield* userTask(p, "makes the table")
        const sent = yield* call(p, "interlink", { kind: "task", sessionID: q.session.id, prompt: "work" })
        const taskID = (sent.metadata as { id: string }).id
        const db = (yield* Database.Service).db
        yield* db.run(sql`DROP TABLE _acf_user_task`).pipe(Effect.orDie)
        yield* Session.Service.use((sessions) =>
          sessions.cancelInbox({ sessionID: q.session.id, inboxID: taskID as SessionMessage.ID }),
        )
        yield* eventually(
          Session.Service.use((sessions) => sessions.inbox(p.session.id)).pipe(
            Effect.map((items) =>
              items.some(
                (item) =>
                  item.type === "synthetic" && item.payload.text.includes(InterlinkText.notice.withdrawn(taskID)),
              ),
            ),
          ),
        )
      }),
    ),
  )

  // Test 20: a terminal prompt in a session with open, unfollowed User Tasks is admitted exactly as one in a session
  // with none: same text, same metadata, no admission notice.
  enabled.live("a terminal prompt with open, unfollowed tasks is admitted as one with none", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        // The marker off: its notice carries the input's own ID, which differs between the two.
        const where = yield* location(dir, config({ interlink: { enabled: true, user_tasks: true, marker: false } }))
        const p = yield* party(where, "principal")
        const q = yield* party(where, "principal")
        yield* userTask(p, "Task A")
        yield* userTask(p, "Task B")
        const withTasks = yield* pending(p, yield* reply(p, "an ordinary message"))
        const without = yield* pending(q, yield* reply(q, "an ordinary message"))
        expect(withTasks).toEqual(without)
        expect(withTasks?.metadata).toEqual(tui)
      }),
    ),
  )
})
