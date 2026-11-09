// Independent CP-103 v0.10.6 audit probes (Associate-GPT, relay 2026-11-08T03-24, Appendix A), ported to this tip:
// captureStop takes the session only, and the after-ask reachability read is `reachable`. P1, P3 and P5 follow the
// Principal's rulings (MF-03 and SH-01 amend the contract; MF-02's bound is a wait on the whole stage); the P2r, P4r,
// P8 finisher and P13 cases are added.
import { beforeEach, describe, expect, test } from "bun:test"
import { and, eq } from "drizzle-orm"
import { Clock, Deferred, Effect, Exit, Fiber, Option, Semaphore } from "effect"
import { TestClock } from "effect/testing"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkLimits } from "@opencode/core/acf/interlink/limits"
import { InterlinkSql } from "@opencode/core/acf/interlink/sql"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Session } from "@opencode/core/session"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionInboxTable } from "@opencode/core/session/sql"
import { Tool } from "@opencode/core/tool"
import {
  allow,
  asked,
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
  listed,
  reply,
  spied,
  step,
  text,
  withDir,
} from "./harness"

const Table = InterlinkSql.InterlinkTable
beforeEach(() => {
  execution.running.clear()
  execution.wakes.length = 0
})
const starting = {
  agents: {
    ...configuration.agents,
    principal: {
      ...configuration.agents.principal,
      permissions: [...allow, { action: "external_directory", resource: "*", effect: "allow" }],
    },
  },
}
const context = (sessionID: Session.ID, messageID: SessionMessage.ID, id: string): Tool.Context => ({
  sessionID,
  messageID,
  agent: Agent.ID.make("principal"),
  id: Tool.CallID.make(id),
  progress: () => Effect.void,
})
const clock = (base: Clock.Clock, millis: Effect.Effect<number>): Clock.Clock => ({
  currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe(),
  currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe(),
  currentTimeNanos: base.currentTimeNanos,
  monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
  monotonicTimeNanos: base.monotonicTimeNanos,
  sleep: (duration) => base.sleep(duration),
  currentTimeMillis: millis,
})

describe("independent CP-103 audit", () => {
  enabled.live("P1 default 64: serial control; parallel overshoot bounded to the crossing response, then refused", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const serial = yield* party(where, "principal")
        const parallel = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const c = yield* party(where, "principal")
        for (const from of [serial, parallel]) {
          const messageID = yield* step(from.session.id, "principal")
          for (let n = 0; n < 63; n++)
            expect(
              (yield* call(
                from,
                "interlink",
                { sessionID: b.session.id, prompt: `seed ${n}` },
                { messageID, id: `seed-${n}` },
              )).status,
            ).toBe("completed")
        }
        expect((yield* call(serial, "interlink", { sessionID: c.session.id, prompt: "64" })).status).toBe("completed")
        expect((yield* call(serial, "interlink", { sessionID: c.session.id, prompt: "65" })).status).toBe("error")
        const service = yield* AcfInterlink.Service
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const mutex = yield* Semaphore.make(1)
        let arrivals = 0
        yield* service.order({
          stopped: () => Effect.succeed(false),
          withLock: (effect) =>
            Effect.gen(function* () {
              arrivals++
              if (arrivals === 2) yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(release)
              return yield* mutex.withPermit(effect)
            }),
        })
        const messageID = yield* step(parallel.session.id, "principal")
        const sending = yield* Effect.all(
          [
            call(
              parallel,
              "interlink",
              { sessionID: b.session.id, prompt: "parallel 64" },
              { messageID, id: "parallel-64" },
            ),
            call(
              parallel,
              "interlink",
              { sessionID: c.session.id, prompt: "parallel 65" },
              { messageID, id: "parallel-65" },
            ),
          ],
          { concurrency: "unbounded" },
        ).pipe(Effect.forkChild)
        yield* Deferred.await(entered)
        yield* Deferred.succeed(release, undefined)
        const results = yield* Fiber.join(sending)
        const db = (yield* Database.Service).db
        const sent = (from: Session.ID) =>
          db.select().from(Table).where(eq(Table.sender_session, from)).all().pipe(Effect.orDie)
        // MF-03, CP amended (§2.13): the cap is a runaway breaker, not a reservation. The calls accepted in parallel
        // in the one response that crosses it may all pass its count; every later send in the turn is refused.
        expect(yield* sent(parallel.session.id)).toHaveLength(65)
        expect(results.filter((item) => item.status === "completed")).toHaveLength(2)
        yield* service.order({ stopped: () => Effect.succeed(false), withLock: (effect) => effect })
        const next = yield* step(parallel.session.id, "principal")
        const later = yield* call(
          parallel,
          "interlink",
          { sessionID: c.session.id, prompt: "next response" },
          {
            messageID: next,
            id: "after-crossing",
          },
        )
        expect(later.status).toBe("error")
        expect(text(later)).toContain("64")
        expect(yield* sent(parallel.session.id)).toHaveLength(65)
        // Control: a response that starts at the cap gets nothing through, however many calls it makes in parallel.
        const full = yield* party(where, "principal")
        const seeded = yield* step(full.session.id, "principal")
        for (let n = 0; n < 64; n++)
          yield* call(
            full,
            "interlink",
            { sessionID: b.session.id, prompt: `seed ${n}` },
            { messageID: seeded, id: `full-${n}` },
          )
        const crossing = yield* step(full.session.id, "principal")
        const refused = yield* Effect.all(
          [0, 1, 2].map((n) =>
            call(
              full,
              "interlink",
              { sessionID: c.session.id, prompt: `over ${n}` },
              { messageID: crossing, id: `over-${n}` },
            ),
          ),
          { concurrency: "unbounded" },
        )
        expect(refused.every((item) => item.status === "error")).toBe(true)
        expect(yield* sent(full.session.id)).toHaveLength(64)
      }),
    ),
  )

  for (const close of ["cancel", "stop"] as const)
    for (const trigger of ["none", "replay", "boot"] as const)
      enabled.live(`P2 first preparation / ${close} / ${trigger}`, () =>
        withDir((home) =>
          withDir((other) =>
            Effect.gen(function* () {
              const held = yield* Deferred.make<void>()
              const entered = yield* Deferred.make<void>()
              yield* SdkPlugins.Service.use((sdk) =>
                sdk.register({
                  id: "audit.first-preparation",
                  effect: (host) =>
                    host.session
                      .hook("prompt", (event) =>
                        event.prompt.text.includes("AUDIT-HOLD")
                          ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(held)))
                          : Effect.void,
                      )
                      .pipe(Effect.asVoid),
                }),
              )
              const a = yield* party(yield* location(home, starting), "principal")
              yield* party(yield* location(other, starting), "principal")
              const service = yield* AcfInterlink.Service
              const sessions = yield* Session.Service
              const messageID = yield* step(a.session.id, "principal")
              const input = {
                kind: "task",
                target_project: other,
                agent: "principal",
                prompt: "AUDIT-HOLD first input",
              }
              const sending = yield* call(a, "interlink", input, { messageID, id: "first-call" }).pipe(Effect.forkChild)
              yield* Deferred.await(entered)
              const initial = (yield* service.byCall({ sessionID: a.session.id, messageID, callID: "first-call" }))!
              expect(initial.created_at).not.toBeNull()
              if (close === "cancel") yield* call(a, "interlink", { cancel: initial.id })
              else {
                const closure = (yield* service.captureStop(initial.recipient_session))!
                yield* closure.notify(yield* closure.commit)
              }
              // MF-01: a second finisher waits for the running preparation (single flight), so it is forked here and
              // joined once the held preparation is released.
              const second =
                trigger === "replay"
                  ? yield* call(a, "interlink", input, { messageID, id: "first-call" }).pipe(
                      Effect.map((result) => result.status as string),
                      Effect.forkChild,
                    )
                  : trigger === "boot"
                    ? yield* service.boot.pipe(Effect.as("booted"), Effect.forkChild)
                    : undefined
              if (second !== undefined) {
                // Give the second finisher time to overlap the held preparation. It must still be waiting: a finisher
                // that acted alone would already have settled the input from an absent presence.
                const early = yield* Fiber.await(second).pipe(Effect.timeoutOption("500 millis"))
                if (trigger === "replay") expect(Option.isNone(early)).toBe(true)
                expect((yield* service.row(initial.id))?.admitted).toBe("pending")
              }
              yield* Deferred.succeed(held, undefined)
              yield* Fiber.join(sending)
              const repeated = second === undefined ? undefined : yield* Fiber.join(second)
              const row = (yield* service.row(initial.id))!
              const inbox = yield* sessions.inbox(initial.recipient_session)
              expect(row.state).toBe(close === "cancel" ? "cancelled" : "stopped")
              if (close === "cancel") {
                expect(row.admitted).toBe("withdrawn")
                expect(inbox.some((item) => item.id === row.id)).toBe(false)
                // A replay of a withdrawn first task is refused, never reported as accepted.
                if (trigger === "replay") expect(repeated).toBe("error")
              } else {
                expect(row.admitted).toBe("admitted")
                expect(inbox.some((item) => item.id === row.id)).toBe(true)
                expect(execution.wakes).not.toContain(row.recipient_session)
                if (trigger === "replay") expect(repeated).toBe("completed")
              }
            }),
          ),
        ),
      )

  // MF-01, restart: the first finisher is gone. The first prompt was admitted natively and the task decided before a
  // crash, but the row was never settled. Boot finishes it from native presence, as the preparation itself would have.
  for (const close of ["cancelled", "stopped"] as const)
    for (const native of ["inbox", "absent"] as const)
      enabled.live(`P2r first task decided before a restart / ${close} / ${native}`, () =>
        withDir((home) =>
          withDir((other) =>
            Effect.gen(function* () {
              const a = yield* party(yield* location(home, starting), "principal")
              yield* party(yield* location(other, starting), "principal")
              const service = yield* AcfInterlink.Service
              const sessions = yield* Session.Service
              const db = (yield* Database.Service).db
              const started = yield* call(a, "interlink", {
                kind: "task",
                target_project: other,
                agent: "principal",
                prompt: "first input",
              })
              const id = metadata(started).id as SessionMessage.ID
              const recipient = (yield* service.row(id))!.recipient_session
              expect((yield* sessions.inbox(recipient)).some((item) => item.id === id)).toBe(true)
              if (native === "absent")
                yield* db.delete(SessionInboxTable).where(eq(SessionInboxTable.id, id)).run().pipe(Effect.orDie)
              yield* db
                .update(Table)
                .set({ admitted: "pending", enqueued_seq: null, time_admitted: null, state: close, time_closed: 1 })
                .where(eq(Table.id, id))
                .run()
                .pipe(Effect.orDie)
              execution.wakes.length = 0
              yield* service.afterRecovery(yield* service.boot)
              const row = (yield* service.row(id))!
              const present = (yield* sessions.inbox(recipient)).some((item) => item.id === id)
              if (close === "cancelled") {
                expect(row.admitted).toBe("withdrawn")
                expect(present).toBe(false)
              } else if (native === "inbox") {
                expect(row.admitted).toBe("admitted")
                expect(present).toBe(true)
                expect(execution.wakes).not.toContain(recipient)
              } else expect(row.admitted).toBe("withdrawn")
            }),
          ),
        ),
      )

  // SH-01, contract amended (§2.12): each task records the sorted set of models served in its own window; first-seen
  // order is not recorded. A model served only before a task's admission is not in that task's set.
  enabled.live("P3 each task's model set is its own window's, sorted, in the open report and a batch Stop", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const task = (prompt: string) =>
          call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt }).pipe(
            Effect.map((result) => metadata(result).id as SessionMessage.ID),
          )
        const served = (model: string) =>
          Effect.gen(function* () {
            yield* endStep(b.session.id, yield* step(b.session.id, "principal", model))
          })
        const early = yield* task("early")
        yield* served("test/parent")
        const late = yield* task("late")
        yield* served("test/other")
        const last = yield* task("last")
        yield* served("test/parent")
        const report = text(yield* call(a, "session_status", { mode: "report" }))
        const service = yield* AcfInterlink.Service
        const closure = (yield* service.captureStop(b.session.id))!
        yield* closure.commit
        // Served parent, other, parent: first-seen order would be [parent, other]; the set is sorted.
        expect((yield* service.row(early))?.models).toEqual(["other", "parent"])
        expect((yield* service.row(late))?.models).toEqual(["other", "parent"])
        // Admitted after `other` was served: only `parent` is in its window.
        expect((yield* service.row(last))?.models).toEqual(["parent"])
        expect(report).toContain("mixed (other, parent): 2 task(s)")
        expect(report).toContain("parent: 1 task(s)")
      }),
    ),
  )

  enabled.live("P4 cancel records the recipient window through the winning close, not an earlier read", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const service = yield* AcfInterlink.Service
        const id = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "window" }))
          .id as SessionMessage.ID
        const messageID = yield* step(a.session.id, "principal")
        const sender = {
          sessionID: a.session.id,
          messageID,
          callID: "window-cancel",
          identity: yield* service.sender(context(a.session.id, messageID, "window-cancel")),
        }
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const real = Clock.Clock.defaultValue()
        let armed = true
        const controlled = clock(
          real,
          Effect.gen(function* () {
            if (armed) {
              armed = false
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(release)
            }
            return real.currentTimeMillisUnsafe()
          }),
        )
        const cancelling = yield* service
          .cancel({ sender, task: id })
          .pipe(Effect.provideService(Clock.Clock, controlled), Effect.forkChild)
        yield* Deferred.await(entered)
        yield* endStep(b.session.id, yield* step(b.session.id, "principal", "test/other"))
        yield* idle(b.session.id)
        yield* Deferred.succeed(release, undefined)
        const receipt = yield* Fiber.join(cancelling)
        const row = yield* service.row(id)
        expect(receipt.closed).toBe(true)
        expect(row?.models).toEqual(["other"])
        expect(row?.ends).toBe(1)
      }),
    ),
  )

  // MF-04 for a return: rows the returner commits before its closing transaction are in the window, through the close.
  enabled.live("P4r a return records the window through its own close", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const service = yield* AcfInterlink.Service
        const id = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "window" }))
          .id as SessionMessage.ID
        yield* endStep(b.session.id, yield* step(b.session.id, "principal", "test/parent"))
        const messageID = yield* step(b.session.id, "principal")
        const sender = {
          sessionID: b.session.id,
          messageID,
          callID: "window-return",
          identity: yield* service.sender(context(b.session.id, messageID, "window-return")),
        }
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const real = Clock.Clock.defaultValue()
        let armed = true
        const controlled = clock(
          real,
          Effect.gen(function* () {
            if (armed) {
              armed = false
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(release)
            }
            return real.currentTimeMillisUnsafe()
          }),
        )
        const returning = yield* service
          .answer({ sender, task: id, prompt: "done" })
          .pipe(Effect.provideService(Clock.Clock, controlled), Effect.forkChild)
        yield* Deferred.await(entered)
        yield* idle(b.session.id)
        yield* endStep(b.session.id, yield* step(b.session.id, "principal", "test/other"))
        yield* Deferred.succeed(release, undefined)
        expect(yield* Fiber.join(returning)).not.toBeUndefined()
        const row = yield* service.row(id)
        expect(row?.state).toBe("returned")
        expect(row?.models).toEqual(["other", "parent"])
        expect(row?.ends).toBe(1)
      }),
    ),
  )

  enabled.live("P5 the boot bound releases native recovery even while a real recipient gate stays held", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const id = metadata(yield* call(a, "interlink", { sessionID: b.session.id, prompt: "lost before admission" }))
          .id as SessionMessage.ID
        const db = (yield* Database.Service).db
        yield* db.delete(SessionInboxTable).where(eq(SessionInboxTable.id, id)).run().pipe(Effect.orDie)
        yield* db
          .update(Table)
          .set({ admitted: "pending", enqueued_seq: null, time_admitted: null })
          .where(eq(Table.id, id))
          .run()
          .pipe(Effect.orDie)
        const service = yield* AcfInterlink.Service
        yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.now() + 60000)
          const timer = yield* Effect.sleep("2 seconds").pipe(
            Effect.as("timer fired"),
            Effect.forkChild({ startImmediately: true }),
          )
          yield* TestClock.adjust("3 seconds")
          expect(yield* Fiber.join(timer)).toBe("timer fired")
          const held = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const owner = yield* SessionInbox.serialized(
            b.session.id,
            Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
          ).pipe(Effect.forkChild)
          yield* Deferred.await(held)
          // The bound is now a wait on the whole stage (MF-02): the boot's only timer is that wait, so the probe signals
          // when it is registered rather than counting clock reads inside the stage.
          const base = yield* Clock.Clock
          const timed = yield* Deferred.make<void>()
          const observed: Clock.Clock = {
            ...clock(base, base.currentTimeMillis),
            sleep: (duration) => Deferred.succeed(timed, undefined).pipe(Effect.andThen(base.sleep(duration))),
          }
          let done: AcfInterlink.Boot | undefined
          const boot = yield* service.boot.pipe(
            Effect.provideService(Clock.Clock, observed),
            Effect.tap((value) =>
              Effect.sync(() => {
                done = value
              }),
            ),
            Effect.forkChild,
          )
          yield* Deferred.await(timed)
          yield* Effect.yieldNow
          yield* TestClock.adjust("3 seconds")
          const result = yield* Fiber.join(boot)
          const beforeRelease = done
          // Native recovery may proceed now; the stage is still waiting on the held gate, its input not yet admitted.
          expect(beforeRelease).not.toBeUndefined()
          expect(beforeRelease?.complete).toBe(false)
          expect((yield* service.row(id))?.admitted).toBe("pending")
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(owner)
          // The stage ran on past the bound; after recovery waits for it, and the lost admission is made.
          yield* service.afterRecovery(result)
          expect((yield* service.row(id))?.admitted).toBe("admitted")
          expect(execution.wakes).toContain(b.session.id)
        }).pipe(Effect.provide(TestClock.layer()))
      }),
    ),
  )

  enabled.live("P6 concurrent retries of one follow-up count its effect once", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const service = yield* AcfInterlink.Service
        const task = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "task" }))
          .id as SessionMessage.ID
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const mutex = yield* Semaphore.make(1)
        let arrivals = 0
        yield* service.order({
          stopped: () => Effect.succeed(false),
          withLock: (effect) =>
            Effect.gen(function* () {
              if (++arrivals === 2) yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(release)
              return yield* mutex.withPermit(effect)
            }),
        })
        const messageID = yield* step(a.session.id, "principal")
        const send = call(a, "interlink", { task, prompt: "one follow-up" }, { messageID, id: "same-followup" })
        const sending = yield* Effect.all([send, send], { concurrency: "unbounded" }).pipe(Effect.forkChild)
        yield* Deferred.await(entered)
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(sending)
        const rows = yield* (yield* Database.Service).db
          .select()
          .from(Table)
          .where(and(eq(Table.sender_message, messageID), eq(Table.sender_call, "same-followup")))
          .all()
          .pipe(Effect.orDie)
        const row = yield* service.row(task)
        expect(rows).toHaveLength(1)
        expect(row?.followups).toBe(1)
      }),
    ),
  )

  test("P7 an old reservation's failed send cannot refund a post-reset exchange", () => {
    const a = Session.ID.create()
    const b = Session.ID.create()
    const pass = (gate: InterlinkLimits.Gate) => {
      if (gate.type !== "pass") throw new Error(`expected a pass, got ${gate.type}`)
      return gate.generation
    }
    const control = InterlinkLimits.make(1)
    control.release(a, b, pass(control.enter({ sender: a, recipient: b, turn: "t", at: 0 })))
    expect(control.count(a, b)).toBe(0)
    const limits = InterlinkLimits.make(1)
    const old = pass(limits.enter({ sender: a, recipient: b, turn: "t", at: 0 }))
    limits.reset(b, 1)
    pass(limits.enter({ sender: a, recipient: b, turn: "t", at: 2 }))
    limits.record(a, b, { id: "new", kind: "message", from: a, at: 2, first: "new exchange" })
    limits.release(a, b, old)
    expect(limits.count(a, b)).toBe(1)
    // The same across an Allow, which also restarts the count: an earlier run's refund leaves the new run alone.
    const allowed = InterlinkLimits.make(1)
    const before = pass(allowed.enter({ sender: a, recipient: b, turn: "t", at: 0 }))
    expect(allowed.enter({ sender: a, recipient: b, turn: "t", at: 1 }).type).toBe("ask")
    const run = allowed.settle({ sender: a, recipient: b, turn: "t", at: 1, outcome: "allowed" })
    expect(run).not.toBe(before)
    allowed.release(a, b, before)
    expect(allowed.count(a, b)).toBe(1)
    allowed.release(a, b, run!)
    expect(allowed.count(a, b)).toBe(0)
  })

  for (const finisher of ["repeat", "boot", "reconcile"] as const)
    enabled.live(
      `P8 failure before InboxCancelled cannot leave a successful private cancel with live input / ${finisher}`,
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const where = yield* location(dir)
            const a = yield* party(where, "principal")
            const b = yield* party(where, "principal")
            const service = yield* AcfInterlink.Service
            const sessions = yield* Session.Service
            const ordinary = metadata(
              yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "control" }),
            ).id as SessionMessage.ID
            yield* call(a, "interlink", { cancel: ordinary })
            expect((yield* sessions.inbox(b.session.id)).some((item) => item.id === ordinary)).toBe(false)
            const id = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "fault" }))
              .id as SessionMessage.ID
            const messageID = yield* step(a.session.id, "principal")
            const sender = {
              sessionID: a.session.id,
              messageID,
              callID: "fault-cancel",
              identity: yield* service.sender(context(a.session.id, messageID, "fault-cancel")),
            }
            const real = Clock.Clock.defaultValue()
            let reads = 0
            let atFailure: string | undefined
            const faulty = clock(
              real,
              Effect.gen(function* () {
                if (++reads === 2) {
                  atFailure = (yield* service.row(id))?.state ?? undefined
                  return yield* Effect.die(new Error("audit: failure before native InboxCancelled commit"))
                }
                return real.currentTimeMillisUnsafe()
              }),
            )
            const failed = yield* service
              .cancel({ sender, task: id })
              .pipe(Effect.provideService(Clock.Clock, faulty), Effect.exit)
            expect(Exit.isFailure(failed)).toBe(true)
            expect(atFailure).toBe("cancelled")
            expect((yield* sessions.inbox(b.session.id)).some((item) => item.id === id)).toBe(true)
            // MF-05: each of these finishes the withdrawal from the durable evidence (cancelled, admitted, present).
            execution.wakes.length = 0
            if (finisher === "repeat") {
              const repeat = yield* call(a, "interlink", { cancel: id })
              expect(text(repeat)).toContain("already cancelled")
            }
            if (finisher === "boot") yield* service.afterRecovery(yield* service.boot)
            if (finisher === "reconcile") yield* service.reconcile(b.session.id)
            const input = (yield* sessions.inbox(b.session.id)).some((item) => item.id === id)
            expect(input).toBe(false)
            const row = yield* service.row(id)
            expect(row?.state).toBe("cancelled")
            expect(row?.admitted).toBe("withdrawn")
            // The recipient never read it, so it is not told.
            expect(execution.wakes).not.toContain(b.session.id)
          }),
        ),
    )

  enabled.live("P9 the after-ask read cannot ignore a recipient now known to have no return tool", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, {
          agents: {
            ...configuration.agents,
            principal: {
              ...configuration.agents.principal,
              permissions: [{ action: "interlink", resource: "*", effect: "ask" }],
            },
          },
        })
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const service = yield* AcfInterlink.Service
        const sessions = yield* Session.Service
        const control = yield* call(a, "interlink", {
          kind: "task",
          sessionID: b.session.id,
          prompt: "unchanged",
        }).pipe(Effect.forkChild)
        yield* reply(a.scoped, (yield* asked(a.scoped, "interlink")).id, "once")
        const accepted = yield* Fiber.join(control)
        expect(accepted.status).toBe("completed")
        yield* call(b, "interlink", { kind: "return", task: metadata(accepted).id, prompt: "done" })
        const moving = yield* call(a, "interlink", {
          kind: "task",
          sessionID: b.session.id,
          prompt: "cannot return",
        }).pipe(Effect.forkChild)
        const ask = yield* asked(a.scoped, "interlink")
        yield* sessions.setPermissions({
          sessionID: b.session.id,
          permissions: [{ action: "interlink", resource: "*", effect: "deny" }],
        })
        expect(yield* service.reachable((yield* service.session(b.session.id))!)).toBe(false)
        yield* reply(a.scoped, ask.id, "once")
        const result = yield* Fiber.join(moving)
        expect(result.status).toBe("error")
      }),
    ),
  )

  enabled.live(
    "P10 agent-change load is confined to that selected cold holder; boot and unrelated selection stay cold",
    () =>
      withDir((home) =>
        withDir((cold) =>
          withDir((other) =>
            Effect.gen(function* () {
              const a = yield* party(yield* location(home), "principal")
              const service = yield* AcfInterlink.Service
              const sessions = yield* Session.Service
              const b = yield* sessions.create({
                location: yield* location(cold),
                agent: Agent.ID.make("principal"),
                model: ref("test/parent"),
              })
              const c = yield* sessions.create({
                location: yield* location(other),
                agent: Agent.ID.make("principal"),
                model: ref("test/parent"),
              })
              const messageID = yield* step(a.session.id, "principal")
              const sender = {
                sessionID: a.session.id,
                messageID,
                callID: "retained",
                identity: yield* service.sender(context(a.session.id, messageID, "retained")),
              }
              const receipt = yield* service.deliver({ kind: "task", sender, recipient: b.id, prompt: "retained" })
              // The send reads b's switch at its commit point, which builds b's Location (2.1, LC-M03); make it cold
              // again, as a holder whose Location has since been released, before the confinement checks.
              yield* LocationServiceMap.Service.use((locations) =>
                locations.invalidate(LocationServiceMap.canonical(b.location)),
              )
              expect(yield* service.live(b)).toBe(false)
              yield* service.afterRecovery({ complete: true, wakes: new Set() })
              expect(yield* service.live(b)).toBe(false)
              yield* sessions.switchAgent({ sessionID: c.id, agent: Agent.ID.make("plain") })
              yield* sessions.switchAgent({ sessionID: b.id, agent: Agent.ID.make("plain") })
              yield* eventually(service.row(receipt.id).pipe(Effect.map((item) => item?.state === "closed")))
              expect(yield* service.live(b)).toBe(true)
              expect(yield* service.live(c)).toBe(false)
            }),
          ),
        ),
      ),
  )

  enabled.live("P11 a delayed withdrawal subscriber measures only through its own event position", () =>
    withDir((home) =>
      withDir((cold) =>
        Effect.gen(function* () {
          const held = yield* Deferred.make<void>()
          const entered = yield* Deferred.make<void>()
          yield* SdkPlugins.Service.use((sdk) =>
            sdk.register({
              id: "audit.delayed-lifecycle",
              effect: (host) =>
                host.location.directory === cold
                  ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(held)))
                  : Effect.void,
            }),
          )
          const where = yield* location(home)
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          const sessions = yield* Session.Service
          const service = yield* AcfInterlink.Service
          const x = yield* sessions.create({
            location: yield* location(cold),
            agent: Agent.ID.make("principal"),
            model: ref("test/parent"),
          })
          const messageID = yield* step(a.session.id, "principal")
          const sender = {
            sessionID: a.session.id,
            messageID,
            callID: "retained-blocker",
            identity: yield* service.sender(context(a.session.id, messageID, "retained-blocker")),
          }
          yield* service.deliver({ kind: "task", sender, recipient: x.id, prompt: "retained" })
          const id = metadata(
            yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "withdraw" }),
          ).id as SessionMessage.ID
          yield* endStep(b.session.id, yield* step(b.session.id, "principal", "test/parent"))
          yield* idle(b.session.id)
          yield* sessions.switchAgent({ sessionID: x.id, agent: Agent.ID.make("plain") })
          yield* Deferred.await(entered)
          yield* sessions.cancelInbox({ sessionID: b.session.id, inboxID: id })
          yield* endStep(b.session.id, yield* step(b.session.id, "principal", "test/other"))
          yield* idle(b.session.id)
          yield* Deferred.succeed(held, undefined)
          yield* eventually(service.row(id).pipe(Effect.map((item) => item?.ends !== null)))
          const row = yield* service.row(id)
          expect(row?.models).toEqual(["parent"])
          expect(row?.ends).toBe(1)
        }),
      ),
    ),
  )

  // SH-04: the native child list's own row budget, not the ten-item result after slicing (kills mutant M7).
  spied.live("P13 the native child list returns at most ten plus the running children", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const sessions = yield* Session.Service
        const service = yield* AcfInterlink.Service
        const children: Session.ID[] = []
        for (let i = 0; i < 300; i++)
          children.push(
            (yield* sessions.create({ parentID: a.session.id, agent: Agent.ID.make("worker"), title: `child ${i}` }))
              .id,
          )
        execution.running.add(children[0])
        execution.running.add(children[1])
        const family = () => listed.filter((item) => item.input?.parentID === a.session.id)
        listed.length = 0
        expect(yield* service.children(a.session.id, 10)).toHaveLength(10)
        expect(family().map((item) => item.rows)).toEqual([12])
        listed.length = 0
        const own = text(yield* call(a, "session_status", {}))
        expect(own).toContain("child")
        expect(family().length).toBeGreaterThan(0)
        for (const item of family()) expect(item.rows).toBeLessThanOrEqual(12)
      }),
    ),
  )

  enabled.live("P12 running roots are not cut at the 100-row idle-candidate budget", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const sessions = yield* Session.Service
        const ids: string[] = []
        for (let i = 0; i < 105; i++) {
          const item = yield* sessions.create({
            location: where,
            agent: Agent.ID.make("principal"),
            model: ref("test/parent"),
          })
          ids.push(item.id)
          execution.running.add(item.id)
        }
        const result = text(yield* call(a, "session_status", { mode: "active" }))
        expect(result).toContain("Running contactable sessions: 105")
        for (const id of ids) expect(result).toContain(id)
      }),
    ),
  )
})
