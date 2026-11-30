// Regression tests from Associate-GPT's A1 audit (relay 2026-11-07T23-10, Appendix A), ported to the current code, with
// the confusable controls the Principal's rulings asked for. A1-01 status visibility over the full resource set;
// A1-02 only the winning cancel acts; A1-03 a replayed new-session start; A1-04 the recipient-model measurement; and
// the two mutant-killing probes (terminal-ID reuse on the delivered projector, issuing-row model vs current selection).
import { beforeEach, describe, expect } from "bun:test"
import { and, eq, sql } from "drizzle-orm"
import { Clock, Deferred, Effect, Fiber } from "effect"
import { AcfOrigin } from "@opencode/schema/acf-origin"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkIdentity } from "@opencode/core/acf/interlink/identity"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { Session } from "@opencode/core/session"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionInboxTable, SessionMessageTable } from "@opencode/core/session/sql"
import { Tool } from "@opencode/core/tool"
import { noToolCalls } from "../../lib/tool"
import {
  allow,
  call,
  configuration,
  enabled,
  endStep,
  eventually,
  execution,
  idle,
  location,
  metadata,
  party,
  ref,
  step,
  text,
  withDir,
} from "./harness"

const Table = InterlinkSql.InterlinkTable

/** A Clock whose first `currentTimeMillis` read pauses until released: the cancel's read-then-write window. */
const pause: { armed: boolean; entered?: Deferred.Deferred<void>; release?: Deferred.Deferred<void> } = { armed: false }
const real = Clock.Clock.defaultValue()
const controlled: Clock.Clock = {
  currentTimeMillisUnsafe: () => real.currentTimeMillisUnsafe(),
  currentTimeNanosUnsafe: () => real.currentTimeNanosUnsafe(),
  currentTimeNanos: real.currentTimeNanos,
  monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
  monotonicTimeNanos: real.monotonicTimeNanos,
  sleep: (duration) => real.sleep(duration),
  currentTimeMillis: Effect.gen(function* () {
    if (pause.armed) {
      pause.armed = false
      yield* Deferred.succeed(pause.entered!, undefined)
      yield* Deferred.await(pause.release!)
    }
    return real.currentTimeMillisUnsafe()
  }),
}

const context = (sessionID: Session.ID, messageID: SessionMessage.ID, id: string): Tool.Context => ({
  sessionID,
  agent: Agent.ID.make("principal"),
  messageID,
  id: Tool.CallID.make(id),
  progress: () => Effect.void,
  tool: noToolCalls,
})

/** Caller allows bare `profiled` but denies `profiled#two`; profile `one` is allowed. */
const profiledConfig = {
  agents: {
    ...configuration.agents,
    principal: {
      ...configuration.agents.principal,
      permissions: [...allow, { action: "interlink", resource: "profiled#two", effect: "deny" }],
    },
    profiled: {
      mode: "primary",
      permissions: allow,
      model_profiles: [
        { alias: "one", model: "test/parent" },
        { alias: "two", model: "test/other" },
      ],
    },
  },
}

beforeEach(() => {
  execution.running.clear()
  execution.wakes.length = 0
})

describe("A1 audit regressions", () => {
  enabled.live("A1-01 a loaded target is listed and shown only under its full resource set", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, profiledConfig)
        const a = yield* party(where, "principal")
        const sessions = yield* Session.Service
        const one = yield* sessions.create({
          location: where,
          agent: Agent.ID.make("profiled"),
          model: ref("test/parent"),
        })
        const two = yield* sessions.create({
          location: where,
          agent: Agent.ID.make("profiled"),
          model: ref("test/other"),
        })
        // The send rule, for ground truth: one is allowed, two is denied by its alias.
        expect((yield* call(a, "interlink", { kind: "task", sessionID: one.id, prompt: "allowed" })).status).toBe(
          "completed",
        )
        expect((yield* call(a, "interlink", { sessionID: two.id, prompt: "denied" })).status).toBe("error")
        // `active` agrees with the send rule, without asking.
        const active = text(yield* call(a, "session_status", { mode: "active" }))
        expect(active).toContain(one.id)
        expect(active).toContain("profile one")
        expect(active).not.toContain(two.id)
        // `session` mode: the allowed alias shows its workload, the denied one does not.
        const named = text(yield* call(a, "session_status", { mode: "session", sessionIDs: [one.id, two.id] }))
        expect(named).toContain(one.id)
        expect(named).toContain(`${two.id}: not visible`)
        expect(named).not.toContain(`${one.id}: not visible`)
        expect(named).toContain("Open tasks it holds: 1")
      }),
    ),
  )

  enabled.live("A1-01 a cold target stays bare-only and unloaded, whatever its alias", () =>
    withDir((dir) =>
      withDir((other) =>
        Effect.gen(function* () {
          const where = yield* location(dir, profiledConfig)
          const a = yield* party(where, "principal")
          // A second project, never loaded in this graph: its session exists only as a stored row.
          const far = yield* location(other, profiledConfig)
          const sessions = yield* Session.Service
          const cold = yield* sessions.create({
            location: far,
            agent: Agent.ID.make("profiled"),
            model: ref("test/other"),
          })
          const service = yield* AcfInterlink.Service
          expect(yield* service.live(cold)).toBe(false)
          const active = text(yield* call(a, "session_status", { mode: "active" }))
          // Listed on its bare agent, which is allowed; its alias cannot be known without loading it.
          expect(active).toContain(cold.id)
          expect(active).toContain("profile not verified (project not loaded)")
          expect(yield* service.live(cold)).toBe(false)
          // The send loads it, reads profile two, and is refused by the alias deny.
          expect((yield* call(a, "interlink", { sessionID: cold.id, prompt: "x" })).status).toBe("error")
          expect(yield* service.live(cold)).toBe(true)
          // Now warm: no longer listed.
          expect(text(yield* call(a, "session_status", { mode: "active" }))).not.toContain(cold.id)
        }),
      ),
    ),
  )

  enabled.live("A1-02 a return that wins after the cancel read: no false notice, receipt or closure", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const service = yield* AcfInterlink.Service
        const db = (yield* Database.Service).db
        const bus = yield* Bus.Service
        const id = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "race" }))
          .id as SessionMessage.ID
        yield* SessionInbox.promote(db, bus, b.session.id, "input")
        const messageID = yield* step(a.session.id, "principal")
        const identity = yield* service.sender(context(a.session.id, messageID, "cancel-race"))
        const returnMessageID = yield* step(b.session.id, "principal")
        const returnIdentity = yield* service.sender(context(b.session.id, returnMessageID, "return-race"))
        pause.entered = yield* Deferred.make<void>()
        pause.release = yield* Deferred.make<void>()
        pause.armed = true
        const cancelling = yield* service
          .cancel({ sender: { sessionID: a.session.id, messageID, callID: "cancel-race", identity }, task: id })
          .pipe(Effect.provideService(Clock.Clock, controlled), Effect.forkChild)
        yield* Effect.raceFirst(
          Deferred.await(pause.entered),
          Fiber.join(cancelling).pipe(Effect.andThen(Effect.die("clock probe not installed"))),
        )
        yield* service
          .answer({
            sender: {
              sessionID: b.session.id,
              messageID: returnMessageID,
              callID: "return-race",
              identity: returnIdentity,
            },
            task: id,
            prompt: "finished",
          })
          .pipe(Effect.timeout("2 seconds"), Effect.ensuring(Deferred.succeed(pause.release, undefined)))
        const receipt = yield* Fiber.join(cancelling)
        const notices = yield* Session.Service.use((sessions) => sessions.inbox(b.session.id))
        expect({
          state: (yield* service.row(id))?.state,
          cancelled: receipt.closed,
          notices: notices.map((item) => (item.type === "synthetic" ? item.payload.text : item.type)),
        }).toEqual({ state: "returned", cancelled: false, notices: [] })
        // The caller got exactly the return.
        const caller = yield* Session.Service.use((sessions) => sessions.inbox(a.session.id))
        expect(
          caller.filter((item) => item.type === "synthetic" && item.payload.text.includes("finished")),
        ).toHaveLength(1)
      }),
    ),
  )

  enabled.live("A1-02 controls: the winning cancel on a read task closes, tells once and says so", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const service = yield* AcfInterlink.Service
        const db = (yield* Database.Service).db
        const bus = yield* Bus.Service
        const id = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "read me" }))
          .id as SessionMessage.ID
        yield* SessionInbox.promote(db, bus, b.session.id, "input")
        const result = yield* call(a, "interlink", { cancel: id })
        expect(text(result)).toBe(InterlinkText.receipt.cancelled(id))
        expect((yield* service.row(id))?.state).toBe("cancelled")
        const told = yield* db
          .select()
          .from(Table)
          .where(and(eq(Table.task, id), eq(Table.kind, "notice"), eq(Table.notice, "cancelled")))
          .all()
          .pipe(Effect.orDie)
        expect(told).toHaveLength(1)
        // A repeat loses: no second notice, and the receipt says the task was already closed.
        const again = yield* call(a, "interlink", { cancel: id })
        expect(text(again)).toBe(InterlinkText.receipt.alreadyClosed(id, "cancelled"))
        const after = yield* db
          .select()
          .from(Table)
          .where(and(eq(Table.task, id), eq(Table.kind, "notice")))
          .all()
          .pipe(Effect.orDie)
        expect(after).toHaveLength(1)
      }),
    ),
  )

  enabled.live("A1-02 a cancel of a returned waiting task changes nothing", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const service = yield* AcfInterlink.Service
        // Still in b's inbox (never promoted) when b returns it: the admitted-in-inbox branch.
        const id = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "waiting" }))
          .id as SessionMessage.ID
        yield* call(b, "interlink", { kind: "return", task: id, prompt: "already done" })
        const result = yield* call(a, "interlink", { cancel: id })
        expect(text(result)).toBe(InterlinkText.receipt.alreadyClosed(id, "returned"))
        const after = yield* service.row(id)
        expect(after?.state).toBe("returned")
        // The input stays where it was: the losing cancel withdrew nothing.
        expect(after?.admitted).toBe("admitted")
        const inbox = yield* Session.Service.use((sessions) => sessions.inbox(b.session.id))
        expect(inbox.map((item) => item.id)).toContain(id)
      }),
    ),
  )

  enabled.live("cancel controls: a pending task with no inbox entry, and one whose entry exists (S01)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "seed" })
        const service = yield* AcfInterlink.Service
        const db = (yield* Database.Service).db
        const messageID = yield* step(a.session.id, "principal")
        const identity = yield* service.sender(context(a.session.id, messageID, "pending"))
        const notices = (task: SessionMessage.ID) =>
          db
            .select()
            .from(Table)
            .where(and(eq(Table.task, task), eq(Table.kind, "notice")))
            .all()
            .pipe(Effect.orDie)
        // Written but never admitted: a crash between the row and its admission.
        const bare = yield* pendingTask(db, a.session.id, messageID, "pending-bare", identity, b.session.id)
        expect(text(yield* call(a, "interlink", { cancel: bare.id }))).toBe(InterlinkText.receipt.cancelled(bare.id))
        expect(yield* service.row(bare.id)).toMatchObject({ state: "cancelled", admitted: "withdrawn", payload: null })
        expect(yield* notices(bare.id)).toHaveLength(0)
        // Admitted natively, but the row still pending: a crash between the admission and its settlement.
        const entered = yield* pendingTask(db, a.session.id, messageID, "pending-entered", identity, b.session.id)
        yield* Session.Service.use((sessions) =>
          sessions.synthetic({ sessionID: b.session.id, id: entered.id, text: entered.text, resume: false }),
        )
        expect(text(yield* call(a, "interlink", { cancel: entered.id }))).toBe(
          InterlinkText.receipt.cancelled(entered.id),
        )
        expect(yield* service.row(entered.id)).toMatchObject({ state: "cancelled", admitted: "withdrawn" })
        const left = yield* Session.Service.use((sessions) => sessions.inbox(b.session.id))
        expect(left.map((item) => item.id)).not.toContain(entered.id)
        expect(yield* notices(entered.id)).toHaveLength(0)
      }),
    ),
  )

  enabled.live(
    "cancel controls: an input an undo removed before its reconcile ran is withdrawn, not re-admitted (S01)",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir)
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          const service = yield* AcfInterlink.Service
          const db = (yield* Database.Service).db
          const id = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "undone" }))
            .id as SessionMessage.ID
          expect((yield* service.row(id))?.admitted).toBe("admitted")
          // The revert's suffix delete removed the entry; its reconcile has not run yet.
          yield* db.delete(SessionInboxTable).where(eq(SessionInboxTable.id, id)).run().pipe(Effect.orDie)
          expect(text(yield* call(a, "interlink", { cancel: id }))).toBe(InterlinkText.receipt.cancelled(id))
          expect(yield* service.row(id)).toMatchObject({ state: "cancelled", admitted: "withdrawn" })
          // The later reconcile finds nothing to bring back.
          expect(yield* service.reconcile(b.session.id)).toEqual([])
          expect(yield* Session.Service.use((sessions) => sessions.inbox(b.session.id))).toHaveLength(0)
        }),
      ),
  )

  enabled.live("cancel controls: a cancel contending with promotion is decided once, either way (S01)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const service = yield* AcfInterlink.Service
        const db = (yield* Database.Service).db
        const bus = yield* Bus.Service
        const outcomes = new Set<string>()
        for (const index of Array.from({ length: 12 }, (_, i) => i)) {
          const id = metadata(
            yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: `contended ${index}` }),
          ).id as SessionMessage.ID
          yield* Effect.all(
            [SessionInbox.promote(db, bus, b.session.id, "input"), call(a, "interlink", { cancel: id })],
            { concurrency: "unbounded" },
          )
          const current = (yield* service.row(id))!
          const told = yield* db
            .select()
            .from(Table)
            .where(and(eq(Table.task, id), eq(Table.kind, "notice"), eq(Table.notice, "cancelled")))
            .all()
            .pipe(Effect.orDie)
          const read =
            (yield* db
              .select({ id: SessionMessageTable.id })
              .from(SessionMessageTable)
              .where(eq(SessionMessageTable.id, id))
              .get()
              .pipe(Effect.orDie)) !== undefined
          expect(current.state).toBe("cancelled")
          // Read first: the recipient has it, so it is told once. Withdrawn first: it never had it, and is not told.
          if (current.admitted === "read") {
            expect(read).toBe(true)
            expect(told).toHaveLength(1)
          } else {
            expect(current.admitted).toBe("withdrawn")
            expect(read).toBe(false)
            expect(told).toHaveLength(0)
          }
          outcomes.add(current.admitted)
          // Promote whatever notice was admitted, so the next round starts with an empty inbox.
          while (((yield* SessionInbox.promote(db, bus, b.session.id, "input")) ?? 0) > 0) {}
          expect(yield* Session.Service.use((sessions) => sessions.inbox(b.session.id))).toHaveLength(0)
        }
        expect(outcomes.size).toBeGreaterThan(0)
      }),
    ),
  )

  enabled.live("A1-03 a replayed start before its session existed finishes the first prompt", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "seed" })
        const service = yield* AcfInterlink.Service
        const db = (yield* Database.Service).db
        const messageID = yield* step(a.session.id, "principal")
        const identity = yield* service.sender(context(a.session.id, messageID, "replay-start"))
        const { id, recipient } = yield* pendingStart(
          db,
          a.session.id,
          messageID,
          "replay-start",
          identity,
          where,
          true,
        )
        const replay = yield* call(
          a,
          "interlink",
          { kind: "task", target_project: dir, agent: "principal", prompt: "first" },
          { messageID, id: "replay-start" },
        )
        expect(replay.status).toBe("completed")
        const created = yield* service.session(recipient)
        expect(created?.agent).toBe(Agent.ID.make("principal"))
        expect(created?.parentID).toBeUndefined()
        const after = yield* service.row(id)
        expect(after?.admitted).toBe("admitted")
        // The first input is the native user prompt, never a synthetic substitute.
        const inbox = yield* Session.Service.use((sessions) => sessions.inbox(recipient))
        expect(inbox.map((item) => [item.id, item.type])).toEqual([[id, "user"]])
        // A second replay finds the same row and the same session: nothing duplicated.
        const again = yield* call(
          a,
          "interlink",
          { kind: "task", target_project: dir, agent: "principal", prompt: "first" },
          { messageID, id: "replay-start" },
        )
        expect(again.status).toBe("completed")
        expect((yield* Session.Service.use((sessions) => sessions.inbox(recipient))).length).toBe(1)
      }),
    ),
  )

  enabled.live("A1-03 a replayed start whose session was created and then deleted is refused, not recreated", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "seed" })
        const service = yield* AcfInterlink.Service
        const db = (yield* Database.Service).db
        const messageID = yield* step(a.session.id, "principal")
        const identity = yield* service.sender(context(a.session.id, messageID, "replay-gone"))
        const { id, recipient } = yield* pendingStart(db, a.session.id, messageID, "replay-gone", identity, where, true)
        // Created (the Created projector stamps created_at), then deleted before its first prompt ran.
        const sessions = yield* Session.Service
        yield* sessions.create({ id: recipient, location: where, agent: Agent.ID.make("principal") })
        expect((yield* service.row(id))?.created_at).not.toBeNull()
        yield* sessions.remove(recipient)
        const replay = yield* call(
          a,
          "interlink",
          { kind: "task", target_project: dir, agent: "principal", prompt: "first" },
          { messageID, id: "replay-gone" },
        )
        expect(replay.status).toBe("error")
        expect(text(replay)).toBe(InterlinkText.refusal.recipientGone(recipient))
        expect(yield* service.session(recipient)).toBeUndefined()
      }),
    ),
  )

  enabled.live("A1-03 a replayed start without its creation facts is refused, never accepted", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "seed" })
        const service = yield* AcfInterlink.Service
        const db = (yield* Database.Service).db
        const messageID = yield* step(a.session.id, "principal")
        const identity = yield* service.sender(context(a.session.id, messageID, "replay-start"))
        // The audit's exact fixture: a row written before `create` was retained (or a damaged one).
        const { id, recipient } = yield* pendingStart(
          db,
          a.session.id,
          messageID,
          "replay-start",
          identity,
          where,
          false,
        )
        const replay = yield* call(
          a,
          "interlink",
          { kind: "task", target_project: dir, agent: "principal", prompt: "first" },
          { messageID, id: "replay-start" },
        )
        expect(replay.status).toBe("error")
        expect(text(replay)).toBe(InterlinkText.refusal.withdrawn(id, recipient))
        expect(yield* service.session(recipient)).toBeUndefined()
        expect((yield* service.row(id))?.admitted).not.toBe("undeliverable")
      }),
    ),
  )

  enabled.live("A1-04 every close records the recipient's models and turn ends over the task's window", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const service = yield* AcfInterlink.Service
        // Activity before the task is outside its window.
        yield* endStep(b.session.id, yield* step(b.session.id, "principal", "test/third"))
        const send = (prompt: string) =>
          call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt }).pipe(
            Effect.map((result) => metadata(result).id as SessionMessage.ID),
          )
        const cancelled = yield* send("cancel me")
        // The recipient acts on model other, then ends a turn, while the caller's cancel comes from model parent.
        yield* endStep(b.session.id, yield* step(b.session.id, "principal", "test/other"))
        yield* idle(b.session.id)
        yield* call(a, "interlink", { cancel: cancelled })
        const row = yield* service.row(cancelled)
        expect(row?.models).toEqual(["other"])
        expect(row?.ends).toBe(1)

        // Mixed: two recipient models in one window, then a return from the second.
        const mixed = yield* send("mixed")
        yield* endStep(b.session.id, yield* step(b.session.id, "principal", "test/other"))
        yield* idle(b.session.id)
        const back = yield* step(b.session.id, "principal", "test/parent")
        yield* call(b, "interlink", { kind: "return", task: mixed, prompt: "done" }, { messageID: back })
        const returned = yield* service.row(mixed)
        expect(returned?.state).toBe("returned")
        expect(returned?.models).toEqual(["other", "parent"])
        expect(returned?.ends).toBe(1)

        // Never active after admission: unknown, not the caller's model.
        const silent = yield* send("silent")
        yield* call(a, "interlink", { cancel: silent })
        expect((yield* service.row(silent))?.models).toBeNull()
        expect((yield* service.row(silent))?.ends).toBe(0)

        // A non-return, non-cancel close: the reply tool withdrawn closes it with the recipient's window too.
        const lost = yield* send("lost")
        yield* endStep(b.session.id, yield* step(b.session.id, "principal", "test/other"))
        yield* Session.Service.use((sessions) =>
          sessions.switchAgent({ sessionID: b.session.id, agent: Agent.ID.make("plain") }),
        )
        yield* eventually(service.row(lost).pipe(Effect.map((current) => current?.state === "closed")))
        expect((yield* service.row(lost))?.models).toEqual(["other"])

        const report = text(yield* call(a, "session_status", { mode: "report" }))
        expect(report).toContain("other: 2 task(s)")
        expect(report).toContain("mixed (other, parent): 1 task(s)")
        expect(report).toContain("unknown model: 1 task(s)")
        expect(report).toContain("- turns ended in tasks closed without a return: 0:1 1:1")
        expect(report).not.toContain("third")
      }),
    ),
  )

  enabled.live("A1-04 report measures open tasks live, once per recipient", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const send = (prompt: string) => call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt })
        yield* send("early")
        yield* endStep(b.session.id, yield* step(b.session.id, "principal", "test/other"))
        yield* idle(b.session.id)
        yield* send("late")
        yield* endStep(b.session.id, yield* step(b.session.id, "principal", "test/parent"))
        yield* idle(b.session.id)
        const report = text(yield* call(a, "session_status", { mode: "report" }))
        // One read of b serves both, each measured from its own admission: the early task saw models other then
        // parent and two turn ends; the late one only parent and one turn end.
        expect(report).toContain("mixed (other, parent): 1 task(s)")
        expect(report).toContain("parent: 1 task(s)")
        expect(report).not.toContain("other: ")
        expect(report).toContain("- turns ended so far in open tasks: 2:1")
        expect(report).toContain("- turns ended so far in open tasks: 1:1")
      }),
    ),
  )

  enabled.live("issuing-row model, not the current selection, is the sender's served model (M5)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const messageID = yield* step(a.session.id, "principal", "test/other")
        yield* call(a, "interlink", { sessionID: b.session.id, prompt: "authorship" }, { messageID })
        const input = (yield* Session.Service.use((sessions) => sessions.inbox(b.session.id)))[0]
        if (input.type !== "synthetic") throw new Error("not synthetic")
        const origin = AcfOrigin.read(input.payload.metadata)
        expect(origin?.sender?.identity.served).toMatchObject({
          state: "known",
          model: { providerID: "test", id: "other" },
        })
        expect(origin?.sender?.identity.selectedModel).toBeUndefined()
      }),
    ),
  )

  enabled.live("projectors ignore a malformed payload and never revive a withdrawn input (M4)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const service = yield* AcfInterlink.Service
        const db = (yield* Database.Service).db
        const bus = yield* Bus.Service
        const id = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "withdraw" }))
          .id as SessionMessage.ID
        yield* call(a, "interlink", { cancel: id })
        expect((yield* service.row(id))?.admitted).toBe("withdrawn")
        // Native first-wins is bounded by surviving evidence: the cancel removed the inbox row, so the ID can be reused.
        yield* Session.Service.use((sessions) =>
          sessions.synthetic({ sessionID: b.session.id, id, text: "new native input", resume: false }),
        )
        yield* SessionInbox.promote(db, bus, b.session.id, "input")
        expect((yield* service.row(id))?.admitted).toBe("withdrawn")
        // Positive control: an ordinary live input still becomes read when promoted.
        const live = metadata(
          yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "malformed private payload" }),
        ).id as SessionMessage.ID
        yield* db.run(sql`UPDATE _acf_interlink SET payload = 'not-json' WHERE id = ${live}`).pipe(Effect.orDie)
        yield* Session.Service.use((sessions) =>
          sessions.synthetic({ sessionID: b.session.id, text: "ordinary native", resume: false }),
        )
        expect(yield* SessionInbox.promote(db, bus, b.session.id, "input")).toBe(1)
        expect(yield* SessionInbox.promote(db, bus, b.session.id, "input")).toBe(1)
        expect((yield* service.row(live))?.admitted).toBe("read")
      }),
    ),
  )

  enabled.live("concurrent returns have one closing winner and one converted message", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const id = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "answer" }))
          .id as SessionMessage.ID
        const results = yield* Effect.all(
          [
            call(b, "interlink", { kind: "return", task: id, prompt: "first" }),
            call(b, "interlink", { kind: "return", task: id, prompt: "second" }),
          ],
          { concurrency: "unbounded" },
        )
        expect(results.filter((result) => text(result).includes("It closed task"))).toHaveLength(1)
        expect(results.filter((result) => text(result).includes("delivered as a message"))).toHaveLength(1)
        const rows = yield* (yield* Database.Service).db
          .select()
          .from(Table)
          .where(and(eq(Table.kind, "return"), eq(Table.task, id)))
          .all()
          .pipe(Effect.orDie)
        expect(rows).toHaveLength(1)
      }),
    ),
  )
})

/** An ordinary task row written but not yet admitted: the durable state between `deliver`'s insert and its admission. */
const pendingTask = (
  db: Database.Interface["db"],
  sender: Session.ID,
  messageID: SessionMessage.ID,
  callID: string,
  identity: Effect.Success<ReturnType<AcfInterlink.Interface["sender"]>>,
  recipient: Session.ID,
) =>
  Effect.gen(function* () {
    const id = SessionMessage.ID.create()
    const from = InterlinkIdentity.label(identity)
    const relation = { kind: "task", task: id }
    const body = `${InterlinkText.label({ kind: "task", from, task: id, at: 1 })}\npending`
    yield* db
      .insert(Table)
      .values({
        id,
        schema_version: 1,
        kind: "task",
        sender_session: sender,
        sender_message: messageID,
        sender_call: callID,
        sender_identity: identity,
        recipient_session: recipient,
        created: false,
        payload: {
          type: "synthetic",
          text: body,
          description: `Interlink: task ${from}`,
          metadata: {
            source: "interlink",
            acf: {
              origin: { kind: "agent", channel: "interlink", sender: { sessionID: sender, identity }, at: 1, relation },
              interlink: relation,
            },
          },
          delivery: "queue",
          wake: true,
        },
        admitted: "pending",
        state: "open",
        followups: 0,
        time_created: 1,
      })
      .run()
      .pipe(Effect.orDie)
    return { id, text: body }
  })

/**
 * The exact durable state between `start`'s row write and `Session.create`: a pending first task under a pre-allocated
 * session ID. `withCreate` writes the creation facts `start` retains; without them, the row is the audit's fixture.
 */
const pendingStart = (
  db: Database.Interface["db"],
  sender: Session.ID,
  messageID: SessionMessage.ID,
  callID: string,
  identity: Effect.Success<ReturnType<AcfInterlink.Interface["sender"]>>,
  where: Location.Ref,
  withCreate: boolean,
) =>
  Effect.gen(function* () {
    const id = SessionMessage.ID.create()
    const recipient = Session.ID.create()
    const from = InterlinkIdentity.label(identity)
    const relation = { kind: "task", task: id }
    const payload = {
      type: "user" as const,
      text: `${InterlinkText.label({ kind: "task", from, task: id, at: 1 })}\nfirst`,
      description: `Interlink: task ${from}`,
      metadata: {
        source: "interlink",
        acf: {
          origin: { kind: "agent", channel: "interlink", sender: { sessionID: sender, identity }, at: 1, relation },
          interlink: relation,
        },
      },
      delivery: "queue" as const,
      wake: true,
      ...(withCreate ? { create: { location: where, agent: "principal" } } : {}),
    }
    yield* db
      .insert(Table)
      .values({
        id,
        schema_version: 1,
        kind: "task",
        sender_session: sender,
        sender_message: messageID,
        sender_call: callID,
        sender_identity: identity,
        recipient_session: recipient,
        created: true,
        payload,
        admitted: "pending",
        state: "open",
        followups: 0,
        time_created: 1,
      })
      .run()
      .pipe(Effect.orDie)
    return { id, recipient }
  })
