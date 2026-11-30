// CP-ocp-123 U3: the answer route's Core operation (4.4), answered status read and not written (4.6), the subscriber's
// publication (4.9) and the kept behaviour (4.10), through the real graph: T14/T15's `waiting` refusal, T17-T20 and
// T23-T28, and CP-ocp-121's step isolation and ordinary-prompt cases carried. The server's stamp is given here as the
// server writes it (the classified origin); the real handler is proved in server/test/interlink-user-tasks.test.ts.
// The request's tag is proved through a real model run in user-tasks-request.test.ts.
import path from "path"
import { pathToFileURL } from "url"
import { beforeEach, describe, expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Deferred, Effect, Fiber } from "effect"
import { Message as LLMMessage } from "@opencode/ai/effect"
import type { SessionRequestMessage } from "@opencode/plugin/effect/session"
import { AcfOrigin } from "@opencode/schema/acf-origin"
import { Money } from "@opencode/schema/money"
import { AcfUserTasks } from "@opencode/schema/acf-user-tasks"
import { InterlinkConfig } from "@opencode/core/acf/interlink/config"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { Permission } from "@opencode/core/permission"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import {
  call,
  disabled,
  enabled,
  eventually,
  execution,
  location,
  party,
  ref,
  step,
  text,
  tokens,
  withDir,
  withSettings,
  type Party,
} from "./harness"
import {
  cancelForm,
  changes,
  config,
  idOf,
  listed,
  on,
  pendingForm,
  reload,
  replyForm,
  rows,
  stored,
  userTask,
} from "./user-tasks-harness"

beforeEach(() => {
  execution.running.clear()
  execution.stopping.clear()
  execution.wakes.length = 0
  execution.interrupts.length = 0
})

/** The origin the server stamps on the terminal's submission (CP-ocp-104 2.1). */
const tui = { acf: { origin: { kind: "user", channel: "tui", at: 1 } } }
const SUBJECT = "Turn on the printer"

type Extra = {
  readonly messageID?: SessionMessage.ID
  readonly metadata?: Record<string, unknown>
  readonly files?: AcfUserTasksFiles
  readonly agents?: ReadonlyArray<{ readonly name: string }>
}
type AcfUserTasksFiles = ReadonlyArray<{ readonly uri: string; readonly name?: string }>

/** The answer route's Core operation, as the server calls it with its stamp. */
const answer = (id: string, body: string, extra: Extra = {}) =>
  AcfInterlink.Service.use((service) =>
    service.userTasks.answer({
      id,
      messageID: extra.messageID ?? SessionMessage.ID.create(),
      prompt: {
        text: body,
        ...(extra.files === undefined ? {} : { files: extra.files }),
        ...(extra.agents === undefined ? {} : { agents: extra.agents }),
      } as never,
      metadata: extra.metadata ?? tui,
    }),
  )

const get = (id: string) => AcfInterlink.Service.use((service) => service.userTasks.get(id))
const inbox = (from: Party) => Session.Service.use((sessions) => sessions.inbox(from.session.id))
const context = (sessionID: string) => Session.Service.use((sessions) => sessions.context(sessionID as Session.ID))
/** Delivers every pending input, as the runner does at its boundaries; returns how many it delivered. */
const promote = (from: Party) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const bus = yield* Bus.Service
    let total = 0
    for (;;) {
      const count = yield* SessionInbox.promote(db, bus, from.session.id, "input")
      if (!count) return total
      total += count
    }
  })
/** Ordinary chat in the session, as the terminal sends it outside reply mode. */
const chat = (from: Party, body: string, id?: SessionMessage.ID) =>
  Session.Service.use((sessions) =>
    sessions.prompt({ sessionID: from.session.id, id: id ?? SessionMessage.ID.create(), text: body, metadata: tui }),
  )

/** A task the agent sent async, with its subject. */
const sent = (from: Party, subject = SUBJECT) =>
  userTask(from, "The bundle prints at 3; the printer is off.", { description: subject }).pipe(Effect.map(idOf))

/** A task sent from a response that then completed, as a finished turn leaves it, so an undo can cut through it. */
const completed = (from: Party, subject = SUBJECT) =>
  Effect.gen(function* () {
    const messageID = yield* step(from.session.id, from.agent)
    const id = idOf(
      yield* userTask(from, "The bundle prints at 3; the printer is off.", { description: subject }, { messageID }),
    )
    // The turn ended where snapshots are unavailable, so an undo through it is history only (session/revert.ts).
    yield* (yield* Bus.Service).publish(SessionEvent.Step.Ended, {
      sessionID: from.session.id,
      assistantMessageID: messageID,
      finish: "stop",
      cost: Money.USD.zero,
      tokens,
      snapshotCoverage: { status: "unavailable" },
    })
    return id
  })

/** Lets the subscriber catch up, then the changed events since `from`. */
const since = (seen: string[], from: number) => Effect.sleep("30 millis").pipe(Effect.map(() => seen.slice(from)))

/**
 * A plugin that holds native prompt preparation of input whose text carries `marker` until released: the time
 * between the route's checks and the admission's commit (2.5).
 */
const holdPreparation = (marker: string) =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    yield* SdkPlugins.Service.use((sdk) =>
      sdk.register({
        id: `cp123.hold.${marker.toLowerCase()}`,
        effect: (host) =>
          host.session
            .hook("prompt", (event) =>
              event.prompt.text.includes(marker)
                ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
                : Effect.void,
            )
            .pipe(Effect.asVoid),
      }),
    )
    return { entered, release }
  })

describe("CP-ocp-123 U3: an async answer (T17)", () => {
  enabled.live("the route admits the user's message under its own ID, linked to the task; status reads answered", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const p = yield* party(yield* location(dir, config()), "principal")
        const id = yield* sent(p)
        const seen = yield* changes
        const from = (yield* since(seen, 0)).length
        const messageID = SessionMessage.ID.create()
        expect(yield* answer(id, "It's on now; print at 3.", { messageID })).toEqual({ answered: true })
        const [item] = yield* inbox(p)
        expect(item).toMatchObject({ id: messageID, type: "user" })
        if (item?.type !== "user") throw new Error("expected the user's message")
        expect(item.payload.text).toBe("It's on now; print at 3.")
        expect(AcfOrigin.read(item.payload.metadata)).toEqual({
          kind: "user",
          channel: "tui",
          at: 1,
          answers: { task: id, subject: SUBJECT },
        })
        // Native admission's own wake; the subscriber's changed event; the list drops the task with nothing written.
        expect(execution.wakes).toEqual([p.session.id])
        expect(yield* since(seen, from)).toEqual([p.session.id])
        expect(yield* listed(id)).toBeUndefined()
        expect((yield* get(id))?.status).toBe("answered")
        expect(yield* stored(id)).toEqual({ state: "open", answered_by: null })
        // Delivered, it still answers the task.
        expect(yield* promote(p)).toBe(1)
        expect((yield* context(p.session.id)).at(-1)).toMatchObject({ id: messageID, type: "user" })
        expect((yield* get(id))?.status).toBe("answered")
        expect(yield* listed(id)).toBeUndefined()
      }),
    ),
  )

  enabled.live("ordinary chat in the session leaves the task open", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const p = yield* party(yield* location(dir, config()), "principal")
        const id = yield* sent(p)
        yield* chat(p, "why do you need it on?")
        yield* promote(p)
        expect((yield* listed(id))?.id).toBe(id)
        expect((yield* get(id))?.status).toBe("open")
      }),
    ),
  )
})

describe("CP-ocp-123 U3: retries, IDs and interruption (T18)", () => {
  enabled.live("a surviving retry, pending and delivered, is accepted and adds and wakes nothing", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const p = yield* party(yield* location(dir, config()), "principal")
        const id = yield* sent(p)
        const messageID = SessionMessage.ID.create()
        expect(yield* answer(id, "yes", { messageID })).toEqual({ answered: true })
        expect(yield* answer(id, "yes", { messageID })).toEqual({ answered: true })
        expect(yield* inbox(p)).toHaveLength(1)
        expect(execution.wakes).toEqual([p.session.id])
        yield* promote(p)
        expect(yield* answer(id, "yes", { messageID })).toEqual({ answered: true })
        expect(yield* inbox(p)).toEqual([])
        expect((yield* context(p.session.id)).filter((message) => message.id === messageID)).toHaveLength(1)
        expect(execution.wakes).toEqual([p.session.id])
      }),
    ),
  )

  enabled.live("a second submission under a new ID is refused answered and adds nothing", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const p = yield* party(yield* location(dir, config()), "principal")
        const id = yield* sent(p)
        expect(yield* answer(id, "A")).toEqual({ answered: true })
        expect(yield* answer(id, "B")).toEqual({ answered: false, reason: "answered" })
        expect(yield* inbox(p)).toHaveLength(1)
      }),
    ),
  )

  enabled.live(
    "a reused ID owned by chat or by another task's answer is refused conflict: nothing added or woken",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const p = yield* party(yield* location(dir, config()), "principal")
          const a = yield* sent(p, "Task A")
          const b = yield* sent(p, "Task B")
          const chatID = SessionMessage.ID.create()
          yield* chat(p, "hello", chatID)
          const answerB = SessionMessage.ID.create()
          expect(yield* answer(b, "for B", { messageID: answerB })).toEqual({ answered: true })
          const seen = yield* changes
          const from = (yield* since(seen, 0)).length
          execution.wakes.length = 0
          for (const reused of [chatID, answerB])
            expect(yield* answer(a, "for A", { messageID: reused })).toEqual({ answered: false, reason: "conflict" })
          expect(yield* since(seen, from)).toEqual([])
          // Delivered, the chat's ID is still not A's. B's answer is delivered too, which publishes B's change
          // (CP-ocp-125, audit M1: History then reads B answered at the delivery); the refusal after it publishes none.
          yield* promote(p)
          yield* promote(p)
          yield* eventually(since(seen, from).pipe(Effect.map((events) => events.includes(p.session.id))))
          const delivered = (yield* since(seen, 0)).length
          expect(yield* answer(a, "for A", { messageID: chatID })).toEqual({ answered: false, reason: "conflict" })
          expect(execution.wakes).toEqual([])
          expect(yield* since(seen, delivered)).toEqual([])
          expect((yield* listed(a))?.id).toBe(a)
          expect(
            (yield* context(p.session.id)).filter((message) => message.type === "user").map((message) => message.id),
          ).toEqual([chatID, answerB])
        }),
      ),
  )

  enabled.live("a fork's copy of an answer, resubmitted to the source task under its new ID, is a conflict", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const p = yield* party(yield* location(dir, config()), "principal")
        const id = yield* sent(p)
        const messageID = SessionMessage.ID.create()
        yield* answer(id, "the original answer", { messageID })
        yield* promote(p)
        const sessions = yield* Session.Service
        const fork = yield* sessions.fork({ sessionID: p.session.id })
        const copy = (yield* context(fork.id)).find(
          (message) => message.type === "user" && AcfOrigin.read(message.metadata)?.answers?.task === id,
        )
        expect(copy).toBeDefined()
        expect(copy!.id).not.toBe(messageID)
        expect(yield* answer(id, "again", { messageID: copy!.id })).toEqual({ answered: false, reason: "conflict" })
        expect((yield* get(id))?.status).toBe("answered")
      }),
    ),
  )

  enabled.live("an unused ID goes on to the ordinary checks and is admitted", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const p = yield* party(yield* location(dir, config()), "principal")
        const id = yield* sent(p)
        const fresh = SessionMessage.ID.create()
        expect(yield* answer(id, "fine", { messageID: fresh })).toEqual({ answered: true })
        expect((yield* inbox(p)).map((item) => item.id)).toEqual([fresh])
      }),
    ),
  )

  // T41's named tradeoff (2.5; re-check M2a, S6): two windows answer the same task. A is held in preparation after
  // its checks; B submits and commits; A is released. Both are admitted, each linked to the task, B before A: the
  // earlier draft arrives after the later one. Withdrawing one leaves the task answered by the other, and a third,
  // serial answer is refused `answered`. This pins the disclosed behaviour; it is not a guarantee of one answer.
  enabled.live("T41: two answers in flight are both admitted, B before A; one withdrawn leaves it answered", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const hold = yield* holdPreparation("HOLD-WINDOW-A")
        const p = yield* party(yield* location(dir, config()), "principal")
        const sessions = yield* Session.Service
        const id = yield* sent(p)
        const a = SessionMessage.ID.create()
        const b = SessionMessage.ID.create()
        const first = yield* answer(id, "HOLD-WINDOW-A the first draft", { messageID: a }).pipe(Effect.forkScoped)
        yield* Deferred.await(hold.entered)
        expect(yield* answer(id, "the second draft", { messageID: b })).toEqual({ answered: true })
        yield* Deferred.succeed(hold.release, undefined)
        expect(yield* Fiber.join(first)).toEqual({ answered: true })
        const queued = yield* inbox(p)
        expect(queued.map((item) => item.id)).toEqual([b, a])
        for (const item of queued)
          expect(
            AcfOrigin.read((item as { payload?: { metadata?: Readonly<Record<string, unknown>> } }).payload?.metadata)
              ?.answers?.task,
          ).toBe(id)
        yield* sessions.cancelInbox({ sessionID: p.session.id, inboxID: b })
        expect((yield* get(id))?.status).toBe("answered")
        expect(yield* listed(id)).toBeUndefined()
        expect(yield* answer(id, "a third, later")).toEqual({ answered: false, reason: "answered" })
        expect((yield* inbox(p)).map((item) => item.id)).toEqual([a])
      }),
    ),
  )

  enabled.live("an interrupt during preparation commits, publishes and wakes nothing", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const hold = yield* holdPreparation("HOLD-PRECOMMIT")
        const p = yield* party(yield* location(dir, config()), "principal")
        const id = yield* sent(p)
        const seen = yield* changes
        const from = (yield* since(seen, 0)).length
        const running = yield* answer(id, "HOLD-PRECOMMIT the answer").pipe(Effect.forkScoped)
        yield* Deferred.await(hold.entered)
        yield* Fiber.interrupt(running)
        expect(yield* inbox(p)).toEqual([])
        expect(execution.wakes).toEqual([])
        expect(yield* since(seen, from)).toEqual([])
        expect((yield* listed(id))?.id).toBe(id)
      }),
    ),
  )

  enabled.live("an interrupt after the commit: the session is still woken and the subscriber still publishes", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const p = yield* party(yield* location(dir, config()), "principal")
        const id = yield* sent(p)
        const seen = yield* changes
        const from = (yield* since(seen, 0)).length
        const reached = yield* Deferred.make<void>()
        const gate = yield* Deferred.make<void>()
        const bus = yield* Bus.Service
        const unsubscribe = yield* bus.listen((event) =>
          event.type === SessionEvent.InboxEnqueued.type && JSON.stringify(event.data).includes("POSTCOMMIT")
            ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(gate)))
            : Effect.void,
        )
        yield* Effect.addFinalizer(() => unsubscribe)
        const running = yield* answer(id, "POSTCOMMIT the answer").pipe(Effect.forkScoped)
        yield* Deferred.await(reached)
        const interrupting = yield* Fiber.interrupt(running).pipe(Effect.forkScoped)
        yield* Effect.sleep("20 millis")
        yield* Deferred.succeed(gate, undefined)
        yield* Fiber.join(interrupting)
        yield* eventually(Effect.sync(() => execution.wakes.includes(p.session.id)))
        yield* eventually(since(seen, from).pipe(Effect.map((events) => events.includes(p.session.id))))
        expect(yield* inbox(p)).toHaveLength(1)
        expect(yield* listed(id)).toBeUndefined()
      }),
    ),
  )

  enabled.live("a staged undo after the call is committed by the answer, which wakes; a retry then wakes nothing", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const p = yield* party(yield* location(dir, config()), "principal")
        const sessions = yield* Session.Service
        const id = yield* sent(p)
        const later = SessionMessage.ID.create()
        yield* chat(p, "something said after the task", later)
        yield* promote(p)
        yield* sessions.revert.stage({ sessionID: p.session.id, messageID: later, files: false })
        execution.wakes.length = 0
        const messageID = SessionMessage.ID.create()
        expect(yield* answer(id, "answer", { messageID })).toEqual({ answered: true })
        expect((yield* sessions.get(p.session.id)).revert).toBeUndefined()
        expect((yield* context(p.session.id)).some((message) => message.id === later)).toBe(false)
        expect(execution.wakes).toEqual([p.session.id])
        expect((yield* get(id))?.status).toBe("answered")
        // A reconciled retry with an undo staged is answered from the ID read: no admission and no wake.
        yield* promote(p)
        const after = SessionMessage.ID.create()
        yield* chat(p, "more", after)
        yield* promote(p)
        yield* sessions.revert.stage({ sessionID: p.session.id, messageID: after, files: false })
        execution.wakes.length = 0
        expect(yield* answer(id, "answer", { messageID })).toEqual({ answered: true })
        expect(execution.wakes).toEqual([])
        expect((yield* sessions.get(p.session.id)).revert).toBeDefined()
      }),
    ),
  )

  enabled.live(
    "the late same-ID overlap: another item takes the ID while the answer prepares; the route answers conflict",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const hold = yield* holdPreparation("HOLD-OVERLAP")
          const p = yield* party(yield* location(dir, config()), "principal")
          const id = yield* sent(p)
          const messageID = SessionMessage.ID.create()
          const running = yield* answer(id, "HOLD-OVERLAP the answer", { messageID }).pipe(Effect.forkScoped)
          yield* Deferred.await(hold.entered)
          yield* chat(p, "an unrelated message under the same ID", messageID)
          yield* Deferred.succeed(hold.release, undefined)
          const result = yield* Fiber.join(running).pipe(
            Effect.catchTag("Session.PromptConflictError", () =>
              Effect.succeed({ answered: false, reason: "conflict" } as AcfUserTasks.Answered),
            ),
          )
          expect(result).toEqual({ answered: false, reason: "conflict" })
          // The item that holds the ID is the chat, with no link; the task stays open. Any wake native reconciliation
          // rang for it is the disclosed effect (4.4 step 3), not asserted here.
          const items = yield* inbox(p)
          expect(items.map((item) => item.id)).toEqual([messageID])
          expect(items[0]?.type === "user" && AcfOrigin.read(items[0].payload.metadata)?.answers).toBeUndefined()
          expect((yield* listed(id))?.id).toBe(id)
        }),
      ),
  )
})

// The promotion boundary (the reviewer's witness): the retry's ID read is held while the answer moves from the inbox
// to the transcript in one native transaction, then released.
const witness = {
  hold: undefined as Deferred.Deferred<void> | undefined,
  reached: undefined as Deferred.Deferred<void> | undefined,
}
const hooked = withSettings({
  userTaskHooks: {
    answering: () =>
      Effect.gen(function* () {
        if (witness.reached === undefined || witness.hold === undefined) return
        yield* Deferred.succeed(witness.reached, undefined)
        yield* Deferred.await(witness.hold)
      }),
  },
})

describe("CP-ocp-123 U3: the promotion boundary (T18)", () => {
  beforeEach(() => {
    witness.hold = undefined
    witness.reached = undefined
  })

  hooked.live("a retry read across promotion is still the retry, and the draft is not refused as a second answer", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const p = yield* party(yield* location(dir, config()), "principal")
        const id = yield* sent(p)
        const messageID = SessionMessage.ID.create()
        expect(yield* answer(id, "the answer", { messageID })).toEqual({ answered: true })
        witness.hold = yield* Deferred.make<void>()
        witness.reached = yield* Deferred.make<void>()
        const retry = yield* answer(id, "the answer", { messageID }).pipe(Effect.forkScoped)
        yield* Deferred.await(witness.reached)
        expect(yield* promote(p)).toBe(1)
        yield* Deferred.succeed(witness.hold, undefined)
        expect(yield* Fiber.join(retry)).toEqual({ answered: true })
        expect((yield* context(p.session.id)).filter((message) => message.id === messageID)).toHaveLength(1)
      }),
    ),
  )
})

describe("CP-ocp-123 U3: refusals write nothing (T19, T15)", () => {
  const nothing = (p: Party, seen: string[], from: number) =>
    Effect.gen(function* () {
      expect(yield* inbox(p)).toEqual([])
      expect(execution.wakes).toEqual([])
      expect(yield* since(seen, from)).toEqual([])
      expect((yield* Session.Service.use((sessions) => sessions.get(p.session.id))).revert).toBeUndefined()
    })

  enabled.live("closed, archived and gone are refused with their reasons", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const sessions = yield* Session.Service
        const p = yield* party(where, "principal")
        const closed = yield* sent(p, "closed one")
        yield* call(p, "interlink", { cancel: closed })
        const q = yield* party(where, "principal")
        const archived = yield* sent(q, "archived one")
        yield* sessions.archive(q.session.id)
        const r = yield* party(where, "principal")
        const gone = yield* sent(r, "gone one")
        yield* sessions.remove(r.session.id)
        const seen = yield* changes
        const from = (yield* since(seen, 0)).length
        execution.wakes.length = 0
        expect(yield* answer(closed, "x")).toEqual({ answered: false, reason: "closed" })
        expect(yield* answer(archived, "x")).toEqual({ answered: false, reason: "archived" })
        expect(yield* answer(gone, "x")).toEqual({ answered: false, reason: "gone" })
        expect(yield* answer("msg_unknown", "x")).toEqual({ answered: false, reason: "gone" })
        yield* nothing(p, seen, from)
        expect(yield* inbox(q)).toEqual([])
      }),
    ),
  )

  enabled.live("a task whose call waits is refused waiting; the form's reply then settles it once (T15)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const p = yield* party(yield* location(dir, config()), "principal")
        const running = yield* userTask(p, "Are you there?", { async: false }).pipe(Effect.forkScoped)
        const form = yield* pendingForm(p.scoped)
        const [row] = yield* rows()
        expect((yield* listed(row!.id))?.waiting).toBe(true)
        execution.wakes.length = 0
        expect(yield* answer(row!.id, "from reply mode")).toEqual({ answered: false, reason: "waiting" })
        expect(yield* inbox(p)).toEqual([])
        expect(execution.wakes).toEqual([])
        yield* replyForm(p.scoped, form.id, { answer: "from the form" })
        yield* Fiber.join(running)
        expect(yield* stored(row!.id)).toEqual({ state: "answered", answered_by: form.id })
        expect(yield* answer(row!.id, "late")).toEqual({ answered: false, reason: "answered" })
      }),
    ),
  )

  enabled.live("after Esc ends the wait, the task is answered through the route", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const p = yield* party(yield* location(dir, config()), "principal")
        const running = yield* userTask(p, "Are you there?", { async: false }).pipe(Effect.forkScoped)
        const form = yield* pendingForm(p.scoped)
        yield* cancelForm(p.scoped, form.id)
        yield* Fiber.join(running)
        const [row] = yield* rows()
        expect(yield* answer(row!.id, "here, with a fuller answer")).toEqual({ answered: true })
        expect((yield* get(row!.id))?.status).toBe("answered")
      }),
    ),
  )

  enabled.live("empty: no text, or only agents, is refused; an attachment alone is accepted", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const p = yield* party(yield* location(dir, config()), "principal")
        const id = yield* sent(p)
        const seen = yield* changes
        const from = (yield* since(seen, 0)).length
        execution.wakes.length = 0
        expect(yield* answer(id, "   ")).toEqual({ answered: false, reason: "empty" })
        expect(yield* answer(id, "", { agents: [{ name: "principal" }] })).toEqual({ answered: false, reason: "empty" })
        yield* nothing(p, seen, from)
        const file = path.join(dir, "note.txt")
        yield* Effect.promise(() => Bun.write(file, "the printer is on"))
        expect(yield* answer(id, "", { files: [{ uri: pathToFileURL(file).href, name: "note.txt" }] })).toEqual({
          answered: true,
        })
      }),
    ),
  )
})

describe("CP-ocp-123 U3: the disabled service", () => {
  disabled.live("answers disabled and admits nothing", () =>
    Effect.gen(function* () {
      expect(yield* answer("msg_any", "x")).toEqual({ answered: false, reason: "disabled" })
    }),
  )
})

describe("CP-ocp-123 U3: a staged undo (T20)", () => {
  enabled.live("an undo staged through the call is refused undone and stays staged", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const p = yield* party(yield* location(dir, config()), "principal")
        const sessions = yield* Session.Service
        // A cut at a message before the call removes the call with everything after it.
        const earlier = SessionMessage.ID.create()
        yield* chat(p, "said before the task", earlier)
        yield* promote(p)
        const id = yield* completed(p)
        const [row] = yield* rows()
        yield* sessions.revert.stage({ sessionID: p.session.id, messageID: earlier, files: false })
        execution.wakes.length = 0
        expect(yield* answer(id, "answer")).toEqual({ answered: false, reason: "undone" })
        expect(yield* inbox(p)).toEqual([])
        expect(execution.wakes).toEqual([])
        expect((yield* sessions.get(p.session.id)).revert?.messageID).toBe(earlier)
        expect((yield* context(p.session.id)).some((message) => message.id === row!.sender_message)).toBe(true)
      }),
    ),
  )

  enabled.live("the named tradeoff: an undo staged through the call while the answer prepares is finalized by it", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const hold = yield* holdPreparation("HOLD-UNDO")
        const p = yield* party(yield* location(dir, config()), "principal")
        const sessions = yield* Session.Service
        const earlier = SessionMessage.ID.create()
        yield* chat(p, "said before the task", earlier)
        yield* promote(p)
        const id = yield* completed(p)
        const [row] = yield* rows()
        const messageID = SessionMessage.ID.create()
        const running = yield* answer(id, "HOLD-UNDO the answer", { messageID }).pipe(Effect.forkScoped)
        yield* Deferred.await(hold.entered)
        yield* sessions.revert.stage({ sessionID: p.session.id, messageID: earlier, files: false })
        yield* Deferred.succeed(hold.release, undefined)
        // Recorded and linked; the call it answers is gone, and so is the staged marker.
        expect(yield* Fiber.join(running)).toEqual({ answered: true })
        expect((yield* sessions.get(p.session.id)).revert).toBeUndefined()
        expect((yield* context(p.session.id)).some((message) => message.id === row!.sender_message)).toBe(false)
        const [item] = yield* inbox(p)
        expect(item?.id).toBe(messageID)
        expect(item?.type === "user" && AcfOrigin.read(item.payload.metadata)?.answers?.task).toBe(id)
        expect((yield* get(id))?.status).toBe("ended")
      }),
    ),
  )
})

describe("CP-ocp-123 U3: what can't count, and the long tail (T23)", () => {
  enabled.live("a synthetic item with the link, and a user message before the call with it, answer nothing", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const p = yield* party(yield* location(dir, config()), "principal")
        const sessions = yield* Session.Service
        const early = SessionMessage.ID.create()
        yield* chat(p, "before the task", early)
        yield* promote(p)
        const id = yield* sent(p)
        const link = { acf: { origin: { kind: "system", channel: "tui", at: 1, answers: { task: id, subject: "x" } } } }
        yield* sessions.synthetic({ sessionID: p.session.id, text: "a synthetic note", metadata: link })
        // A user message before the call, carrying the link as if stamped.
        const { db } = yield* Database.Service
        yield* db
          .run(
            sql`UPDATE session_message SET data = json_set(data, '$.metadata', json(${JSON.stringify(link)})) WHERE id = ${early}`,
          )
          .pipe(Effect.orDie)
        expect((yield* listed(id))?.id).toBe(id)
        expect((yield* get(id))?.status).toBe("open")
        yield* promote(p)
        expect((yield* listed(id))?.id).toBe(id)
        expect((yield* get(id))?.status).toBe("open")
      }),
    ),
  )

  // CP-ocp-124's property, carried from v0.8's reply tests: a plugin's withdrawal of its own notice is not a
  // withdrawal of the answer. The notice is a synthetic item without the link, and withdrawal removes only such an
  // item (so naming the answer's ID withdraws nothing); the derived status reads the answer alone.
  enabled.live("a plugin withdrawing an unrelated notice leaves an answer queued or delivered answering its task", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const p = yield* party(yield* location(dir, config()), "principal")
        const sessions = yield* Session.Service
        const writer = { pluginID: "fixture.plugin", source: "fixture-writer" }
        const withdraw = (key: string) =>
          Effect.gen(function* () {
            const receipt = yield* sessions.synthetic(
              {
                sessionID: p.session.id,
                text: "unrelated pending notice",
                metadata: { stored_notice: { producer: "fixture", key, kind: "event" } },
              },
              writer,
            )
            expect(
              yield* sessions.withdrawNotice({ sessionID: p.session.id, noticeID: receipt.id, key }, writer),
            ).toEqual({ status: "withdrawn" })
          })
        const id = yield* sent(p)
        const other = yield* sent(p, "Still open")
        const messageID = SessionMessage.ID.create()
        expect(yield* answer(id, "It's on.", { messageID })).toEqual({ answered: true })
        const answered = Effect.gen(function* () {
          expect((yield* get(id))?.status).toBe("answered")
          expect(yield* listed(id)).toBeUndefined()
          expect(yield* stored(id)).toEqual({ state: "open", answered_by: null })
          // The control: the withdrawal answers and closes nothing either.
          expect((yield* get(other))?.status).toBe("open")
          expect((yield* listed(other))?.id).toBe(other)
        })
        // Queued.
        yield* withdraw("unrelated-queued")
        expect(
          yield* sessions.withdrawNotice(
            { sessionID: p.session.id, noticeID: messageID, key: "unrelated-queued" },
            writer,
          ),
        ).toEqual({ status: "absent" })
        expect((yield* inbox(p)).map((item) => item.id)).toEqual([messageID])
        yield* answered
        // Delivered.
        expect(yield* promote(p)).toBe(1)
        yield* withdraw("unrelated-delivered")
        expect(yield* inbox(p)).toEqual([])
        expect((yield* context(p.session.id)).some((message) => message.id === messageID)).toBe(true)
        yield* answered
      }),
    ),
  )

  enabled.live("one open task with 2,000 later user rows: list and own, timed", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const p = yield* party(yield* location(dir, config()), "principal")
        const id = yield* sent(p)
        const template = SessionMessage.ID.create()
        yield* chat(p, "a later message", template)
        yield* promote(p)
        const { db } = yield* Database.Service
        const columns = (yield* db
          .all<{ name: string }>(sql`PRAGMA table_info(session_message)`)
          .pipe(Effect.orDie)).map((column) => column.name)
        const values = columns.map((name) =>
          name === "id" ? `'msg_tail_' || printf('%05d', n)` : name === "seq" ? "seq + n" : name,
        )
        yield* db
          .run(
            sql.raw(
              `INSERT INTO session_message (${columns.join(", ")})
               SELECT ${values.join(", ")} FROM session_message,
                 (WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 2000) SELECT n FROM c)
               WHERE id = '${template}'`,
            ),
          )
          .pipe(Effect.orDie)
        const [tail] = yield* db
          .all<{ count: number }>(sql`SELECT count(*) AS count FROM session_message WHERE id LIKE 'msg_tail_%'`)
          .pipe(Effect.orDie)
        expect(tail?.count).toBe(2000)
        const service = yield* AcfInterlink.Service
        const timed = <A>(effect: Effect.Effect<A>) =>
          Effect.gen(function* () {
            const started = performance.now()
            for (let index = 0; index < 5; index++) yield* effect
            return (performance.now() - started) / 5
          })
        const list = yield* timed(service.userTasks.list())
        const own = yield* timed(service.userTasks.own(p.session.id, 5))
        console.log(
          `CP-ocp-123 T23 long tail: 2,000 later user rows; list ${list.toFixed(1)} ms, own ${own.toFixed(1)} ms`,
        )
        expect((yield* listed(id))?.id).toBe(id)
        expect(list).toBeLessThan(1000)
        expect(own).toBeLessThan(1000)
      }),
    ),
  )
})

describe("CP-ocp-123 U3: v0.8 rows, order, cancel, the cap and session_status (T24-T28)", () => {
  enabled.live("T24: a stored v0.8 answer stays answered; an open v0.8 row is answered through the route", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const p = yield* party(yield* location(dir, config()), "principal")
        const old = yield* sent(p, "answered in v0.8")
        const open = yield* sent(p, "open in v0.8")
        const { db } = yield* Database.Service
        yield* db
          .run(
            sql`UPDATE _acf_user_task SET state = 'answered', answered_by = 'msg_v08_inbox', followed_at = 5, time_closed = 6 WHERE id = ${old}`,
          )
          .pipe(Effect.orDie)
        yield* db.run(sql`UPDATE _acf_user_task SET followed_at = 7 WHERE id = ${open}`).pipe(Effect.orDie)
        expect((yield* get(old))?.status).toBe("answered")
        expect(yield* listed(old)).toBeUndefined()
        expect(yield* answer(old, "x")).toEqual({ answered: false, reason: "answered" })
        expect((yield* listed(open))?.id).toBe(open)
        expect(yield* answer(open, "now")).toEqual({ answered: true })
        expect(yield* listed(open)).toBeUndefined()
      }),
    ),
  )

  enabled.live("T25: an answer appears after the messages admitted since the task, delivered and read back paged", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const p = yield* party(yield* location(dir, config()), "principal")
        const sessions = yield* Session.Service
        const id = yield* sent(p)
        const between = SessionMessage.ID.create()
        yield* chat(p, "in between", between)
        yield* promote(p)
        const messageID = SessionMessage.ID.create()
        yield* answer(id, "the answer", { messageID })
        yield* promote(p)
        const users = (yield* context(p.session.id)).filter((message) => message.type === "user")
        expect(users.map((message) => message.id)).toEqual([between, messageID])
        const all = (yield* sessions.messages({ sessionID: p.session.id, order: "asc" })).map((message) => message.id)
        expect(all.indexOf(messageID)).toBeGreaterThan(all.indexOf(between))
        expect(all.at(-1)).toBe(messageID)
        // Read back a page at a time, newest first, as a client pages history.
        const [newest] = yield* sessions.messages({ sessionID: p.session.id, order: "desc", type: "user", limit: 1 })
        expect(newest?.id).toBe(messageID)
        const [next] = yield* sessions.messages({
          sessionID: p.session.id,
          order: "desc",
          type: "user",
          limit: 1,
          cursor: { id: messageID, direction: "next" },
        })
        expect(next?.id).toBe(between)
      }),
    ),
  )

  enabled.live("T26: cancelling a task answered by message reports answered", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const p = yield* party(yield* location(dir, config()), "principal")
        const id = yield* sent(p)
        yield* answer(id, "done")
        const cancelled = yield* call(p, "interlink", { cancel: id })
        expect(text(cancelled)).toBe(InterlinkText.receipt.alreadyClosed(id, "answered"))
        expect(yield* stored(id)).toEqual({ state: "open", answered_by: null })
      }),
    ),
  )

  enabled.live("T27: a waiting send counts toward the per-turn cap when it is sent", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const p = yield* party(yield* location(dir, config({ interlink: { ...on, per_turn: 1 } })), "principal")
        const messageID = yield* step(p.session.id, "principal")
        const running = yield* userTask(p, "Wait", { async: false }, { messageID, id: "call_one" }).pipe(
          Effect.forkScoped,
        )
        const form = yield* pendingForm(p.scoped)
        const second = yield* userTask(p, "Another", {}, { messageID, id: "call_two" })
        expect(text(second)).toBe(InterlinkText.refusal.perTurn(1))
        yield* cancelForm(p.scoped, form.id)
        yield* Fiber.join(running)
      }),
    ),
  )

  enabled.live("T28: session_status shows a waiting call, and task mode the derived states", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const p = yield* party(yield* location(dir, config()), "principal")
        const running = yield* userTask(p, "Wait", { async: false, description: "Waiting one" }).pipe(Effect.forkScoped)
        const form = yield* pendingForm(p.scoped)
        const [row] = yield* rows()
        const id = row!.id
        const mine = text(yield* call(p, "session_status", {}))
        expect(mine).toMatch(new RegExp(`- ${id} · "Waiting one" · opened .* · waiting in your call`))
        const waiting = text(yield* call(p, "session_status", { mode: "task", task: id }))
        expect(waiting).toContain(`User Task ${id}: open (your call is waiting for the answer)`)
        yield* cancelForm(p.scoped, form.id)
        yield* Fiber.join(running)
        expect(text(yield* call(p, "session_status", {}))).not.toContain("waiting in your call")
        expect(text(yield* call(p, "session_status", { mode: "task", task: id }))).toContain(`User Task ${id}: open`)
        yield* answer(id, "now")
        expect(text(yield* call(p, "session_status", { mode: "task", task: id }))).toContain(
          `User Task ${id}: answered`,
        )
        expect(text(yield* call(p, "session_status", {}))).not.toContain(id)
      }),
    ),
  )
})

// T21's hook-level cases: the tag branch on the converted messages, for each request kind Interlink's hook serves.
// Request preparation maps each converted message object to its stored row and keeps that map through the hooks
// (`session/model-request.ts`), so the branch must edit the same object: a replacement would render the same bytes
// and lose its source, which only a context-managed session's request would show.
const converted = (task: string, subject: string) => ({
  answer: {
    ...LLMMessage.make({ id: "msg_answer_row", role: "user", content: [LLMMessage.text("Thursday works.")] }),
    metadata: { acf: { origin: { kind: "user", channel: "tui", at: 1, answers: { task, subject } } } },
  } satisfies SessionRequestMessage,
  chat: {
    ...LLMMessage.make({ id: "msg_chat_row", role: "user", content: [LLMMessage.text("an ordinary message")] }),
    metadata: tui,
  } satisfies SessionRequestMessage,
})

const trigger = (from: Party, kind: "context" | "compaction" | "generate", messages: SessionRequestMessage[]) =>
  Effect.gen(function* () {
    const hooks = yield* PluginHooks.Service.pipe(Effect.provide(from.scoped))
    return yield* hooks.trigger("session", kind, {
      sessionID: from.session.id,
      agent: Agent.ID.make(from.agent),
      model: ref("test/parent"),
      system: [],
      messages,
      options: {},
      tools: {},
    })
  })

const texts = (message: LLMMessage) => message.content.map((part) => (part.type === "text" ? part.text : part.type))

describe("CP-ocp-123 U3: the request hook's tag branch (T21)", () => {
  for (const kind of ["context", "compaction", "generate"] as const)
    enabled.live(`${kind}: one tag first in the answer, on the same message object; other messages untouched`, () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const p = yield* party(yield* location(dir, config()), "principal")
          const { answer: reply, chat: other } = converted("msg_task_a", SUBJECT)
          const messages = [other, reply]
          const event = yield* trigger(p, kind, messages)
          const tag = InterlinkText.answerTag("msg_task_a", SUBJECT)
          expect(event.messages[1]).toBe(reply)
          expect(texts(reply)).toEqual([tag, "Thursday works."])
          expect(event.messages[0]).toBe(other)
          expect(texts(other)).toEqual(["an ordinary message"])
          // A second pass over the same messages adds no second tag.
          yield* trigger(p, kind, messages)
          expect(texts(reply)).toEqual([tag, "Thursday works."])
        }),
      ),
    )

  enabled.live("with the Location's Interlink switched off, a retained answer still gets its tag", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const p = yield* party(yield* location(dir, config()), "principal")
        yield* Effect.promise(() =>
          Bun.write(
            path.join(dir, "opencode.json"),
            JSON.stringify(config({ interlink: { enabled: false, user_tasks: true } })),
          ),
        )
        yield* reload(p.scoped)
        yield* eventually(
          Config.Service.use((config) => config.entries()).pipe(
            Effect.map((entries) => !InterlinkConfig.read(entries).on),
            Effect.provide(p.scoped),
          ),
        )
        // The plugin's own switch follows through its observer: the tool is gone once it has.
        yield* eventually(
          p.registry
            .snapshot(Permission.Policy.fromRules([{ action: "*", resource: "*", effect: "allow" }]))
            .pipe(Effect.map((snapshot) => !snapshot.definitions.some((item) => item.name === InterlinkText.name))),
        )
        const { answer: reply } = converted("msg_task_b", SUBJECT)
        yield* trigger(p, "context", [reply])
        expect(texts(reply)).toEqual([InterlinkText.answerTag("msg_task_b", SUBJECT), "Thursday works."])
      }),
    ),
  )
})

describe("CP-ocp-123 U3: changes without a write, the step's isolation, and ordinary prompts", () => {
  enabled.live("withdrawing a queued answer, or undoing a delivered one, reopens the task and publishes", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const p = yield* party(yield* location(dir, config()), "principal")
        const sessions = yield* Session.Service
        const id = yield* sent(p)
        const queued = SessionMessage.ID.create()
        yield* answer(id, "first", { messageID: queued })
        expect(yield* listed(id)).toBeUndefined()
        const seen = yield* changes
        let from = (yield* since(seen, 0)).length
        yield* sessions.cancelInbox({ sessionID: p.session.id, inboxID: queued })
        expect(yield* since(seen, from)).toEqual([p.session.id])
        expect((yield* listed(id))?.id).toBe(id)
        const delivered = SessionMessage.ID.create()
        yield* answer(id, "second", { messageID: delivered })
        yield* promote(p)
        expect(yield* listed(id)).toBeUndefined()
        from = (yield* since(seen, 0)).length
        yield* sessions.revert.stage({ sessionID: p.session.id, messageID: delivered, files: false })
        yield* sessions.revert.commit(p.session.id)
        yield* eventually(since(seen, from).pipe(Effect.map((events) => events.includes(p.session.id))))
        expect((yield* listed(id))?.id).toBe(id)
        expect(yield* stored(id)).toEqual({ state: "open", answered_by: null })
      }),
    ),
  )

  // CP-ocp-121 test 17, carried: the User Task step fails (its table removed) and the native withdrawal still finishes.
  enabled.live("a failing User Task step leaves the native steps after it running", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const p = yield* party(where, "principal")
        const q = yield* party(where, "principal")
        yield* sent(p)
        const task = yield* call(p, "interlink", { kind: "task", sessionID: q.session.id, prompt: "work" })
        const taskID = (task.metadata as { id: string }).id
        const { db } = yield* Database.Service
        yield* db.run(sql`DROP TABLE _acf_user_task`).pipe(Effect.orDie)
        yield* Session.Service.use((sessions) =>
          sessions.cancelInbox({ sessionID: q.session.id, inboxID: taskID as SessionMessage.ID }),
        )
        yield* eventually(
          inbox(p).pipe(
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

  // CP-ocp-121 test 20, carried (6, row 20): a terminal prompt beside open tasks is admitted as one with none.
  enabled.live("a terminal prompt with open tasks is admitted as one with none: same text and metadata", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config({ interlink: { enabled: true, user_tasks: true, marker: false } }))
        const p = yield* party(where, "principal")
        const q = yield* party(where, "principal")
        yield* sent(p, "Task A")
        yield* sent(p, "Task B")
        yield* chat(p, "an ordinary message")
        yield* chat(q, "an ordinary message")
        const [withTasks] = yield* inbox(p)
        const [without] = yield* inbox(q)
        expect(withTasks?.type === "user" && withTasks.payload).toEqual(without?.type === "user" && without.payload)
        expect(withTasks?.type === "user" && withTasks.payload.metadata).toEqual(tui)
      }),
    ),
  )
})
