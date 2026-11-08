// CP-ocp-103 second-audit confirmation probes (Associate-GPT, relay 2026-11-08T05-56, Appendix A: C0-C9), ported, and
// the owed-effect class fix (CF-01, CF-03, §2.4a). Real graph, inbox and projectors; only execution is faked by the
// harness. Departures from the appendix, each because a real close now records what it owes (§2.4a): C4's retained
// tuple carries the `owed` its cancel wrote; C8 adds an owed row; C9 keeps its fixture (a cancelled row with nothing
// owed, which no finisher touches) under the narrowed claim, and C9b shows that claim for a row that owes.
import { beforeEach, expect } from "bun:test"
import { and, eq, sql } from "drizzle-orm"
import { Clock, Deferred, Effect, Exit, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkSql } from "@opencode/core/acf/interlink/sql"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionInboxTable } from "@opencode/core/session/sql"
import { Tool } from "@opencode/core/tool"
import { allow, call, configuration, enabled, execution, location, metadata, party, step, withDir } from "./harness"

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
const clock = (base: Clock.Clock, millis: Effect.Effect<number>): Clock.Clock => ({
  currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe(),
  currentTimeMillis: millis,
  currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe(),
  currentTimeNanos: base.currentTimeNanos,
  monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
  monotonicTimeNanos: base.monotonicTimeNanos,
  sleep: (duration) => base.sleep(duration),
})
/**
 * The recipient ran and was interrupted after the old row's admission, as by a Stop: the old input is left waiting by
 * native's rule, not by a lost wake, so boot's lost-wake rule (OE-04) has nothing to wake for it.
 */
const interruptedSince = (sessionID: Session.ID) =>
  Bus.Service.use((bus) =>
    bus
      .publish(SessionEvent.Execution.Started, { sessionID })
      .pipe(Effect.andThen(bus.publish(SessionEvent.Execution.Interrupted, { sessionID, reason: "user" }))),
  )

const notices = (task: SessionMessage.ID, recipient: Session.ID, kind: InterlinkSql.Notice = "cancelled") =>
  Database.Service.use(({ db }) =>
    db
      .select()
      .from(Table)
      .where(
        and(
          eq(Table.kind, "notice"),
          eq(Table.notice, kind),
          eq(Table.task, task),
          eq(Table.recipient_session, recipient),
        ),
      )
      .all()
      .pipe(Effect.orDie),
  )
/** A prompt hook that holds every first prompt whose text carries `marker` until `prepare` is released. */
const holdPrompts = (id: string, marker: string, entered: Deferred.Deferred<void>, prepare: Deferred.Deferred<void>) =>
  SdkPlugins.Service.use((sdk) =>
    sdk.register({
      id,
      effect: (host) =>
        host.session
          .hook("prompt", (event) =>
            event.prompt.text.includes(marker)
              ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(prepare)))
              : Effect.void,
          )
          .pipe(Effect.asVoid),
    }),
  )

enabled.live("C0 normal read cancel decides one cancelled notice, then retry and boot duplicate nothing", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const where = yield* location(dir)
      const a = yield* party(where, "principal")
      const b = yield* party(where, "principal")
      const db = (yield* Database.Service).db
      const bus = yield* Bus.Service
      const service = yield* AcfInterlink.Service
      const id = metadata(
        yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "read control" }),
      ).id as SessionMessage.ID
      yield* SessionInbox.promote(db, bus, b.session.id, "input")
      yield* call(a, "interlink", { cancel: id })
      expect(yield* notices(id, b.session.id)).toHaveLength(1)
      // Decided in the close's own transaction: nothing is left owed.
      expect((yield* service.row(id))?.owed).toBeNull()
      yield* call(a, "interlink", { cancel: id })
      yield* service.afterRecovery(yield* service.boot)
      expect(yield* notices(id, b.session.id)).toHaveLength(1)
    }),
  ),
)

enabled.live("C1 first-task cancel is announced if native continuation promoted before settlement", () =>
  withDir((home) =>
    withDir((other) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>()
        const prepare = yield* Deferred.make<void>()
        yield* holdPrompts("audit.confirm.first", "CONFIRM-HOLD", entered, prepare)
        const a = yield* party(yield* location(home, starting), "principal")
        yield* party(yield* location(other, starting), "principal")
        const service = yield* AcfInterlink.Service
        const db = (yield* Database.Service).db
        const bus = yield* Bus.Service
        const messageID = yield* step(a.session.id, "principal")
        const sending = yield* call(
          a,
          "interlink",
          { kind: "task", target_project: other, agent: "principal", prompt: "CONFIRM-HOLD" },
          { messageID, id: "first" },
        ).pipe(Effect.forkChild)
        yield* Deferred.await(entered)
        const current = (yield* service.byCall({ sessionID: a.session.id, messageID, callID: "first" }))!
        yield* call(a, "interlink", { cancel: current.id, prompt: "plans changed" })
        // The close owes the recipient side: the preparation is still running, so nothing can settle it yet.
        expect((yield* service.row(current.id))?.owed?.type).toBe("cancel")
        const settling = yield* Deferred.make<void>()
        const finish = yield* Deferred.make<void>()
        // Hold only the settlement, after the native prompt admitted, to allow the native continuation in CP 2.4's table.
        yield* service.order({
          stopped: () => Effect.succeed(false),
          withLock: (effect) =>
            Deferred.succeed(settling, undefined).pipe(Effect.andThen(Deferred.await(finish)), Effect.andThen(effect)),
        })
        yield* Deferred.succeed(prepare, undefined)
        yield* Deferred.await(settling)
        const promoted = yield* SessionInbox.promote(db, bus, current.recipient_session, "input")
        yield* Deferred.succeed(finish, undefined)
        yield* Fiber.join(sending)
        expect(promoted).toBe(1)
        expect((yield* service.row(current.id))?.admitted).toBe("read")
        expect((yield* service.row(current.id))?.state).toBe("cancelled")
        const told = yield* notices(current.id, current.recipient_session)
        expect(told).toHaveLength(1)
        // The text the close recorded, with the caller's reason, not a generic one.
        expect(told[0].payload?.text).toContain("Reason: plans changed")
        expect((yield* service.row(current.id))?.owed).toBeNull()
      }),
    ),
  ),
)

for (const finisher of ["repeat", "reconcile", "boot"] as const)
  enabled.live(`C2 failed admitted cancel, native promotion before ${finisher}, still announces cancellation`, () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const service = yield* AcfInterlink.Service
        const db = (yield* Database.Service).db
        const bus = yield* Bus.Service
        const id = metadata(
          yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "failure then promotion" }),
        ).id as SessionMessage.ID
        const messageID = yield* step(a.session.id, "principal")
        const sender = {
          sessionID: a.session.id,
          messageID,
          callID: "fault",
          identity: yield* service.sender({
            sessionID: a.session.id,
            messageID,
            agent: Agent.ID.make("principal"),
            id: Tool.CallID.make("fault"),
            progress: () => Effect.void,
          }),
        }
        const base = Clock.Clock.defaultValue()
        let reads = 0
        const faulty = clock(
          base,
          Effect.suspend(() =>
            ++reads === 2
              ? Effect.die(new Error("confirm: native cancellation not committed"))
              : base.currentTimeMillis,
          ),
        )
        const failed = yield* service
          .cancel({ sender, task: id })
          .pipe(Effect.provideService(Clock.Clock, faulty), Effect.exit)
        expect(Exit.isFailure(failed)).toBe(true)
        expect((yield* service.row(id))?.state).toBe("cancelled")
        expect((yield* service.row(id))?.admitted).toBe("admitted")
        // The failed withdrawal released G: native work can now read the still-live input, including its real projector.
        expect(yield* SessionInbox.promote(db, bus, b.session.id, "input")).toBe(1)
        expect((yield* service.row(id))?.admitted).toBe("read")
        if (finisher === "repeat") yield* call(a, "interlink", { cancel: id })
        if (finisher === "reconcile") yield* service.reconcile(b.session.id)
        if (finisher === "boot") yield* service.afterRecovery(yield* service.boot)
        expect((yield* service.row(id))?.state).toBe("cancelled")
        expect((yield* service.row(id))?.admitted).toBe("read")
        expect(yield* notices(id, b.session.id)).toHaveLength(1)
        expect((yield* service.row(id))?.owed).toBeNull()
      }),
    ),
  )

for (const state of ["cancelled", "stopped"] as const)
  enabled.live(`C3 restart matrix, pending first task ${state} with surviving transcript`, () =>
    withDir((home) =>
      withDir((other) =>
        Effect.gen(function* () {
          const a = yield* party(yield* location(home, starting), "principal")
          yield* party(yield* location(other, starting), "principal")
          const service = yield* AcfInterlink.Service
          const db = (yield* Database.Service).db
          const bus = yield* Bus.Service
          const started = yield* call(a, "interlink", {
            kind: "task",
            target_project: other,
            agent: "principal",
            prompt: "matrix transcript",
          })
          const id = metadata(started).id as SessionMessage.ID
          const prior = (yield* service.row(id))!
          yield* SessionInbox.promote(db, bus, prior.recipient_session, "input")
          // Simulated retained pre-settlement facts, not a real process crash. Keep native presence and creation facts.
          yield* db
            .update(Table)
            .set({
              admitted: "pending",
              payload: prior.payload,
              enqueued_seq: null,
              read_seq: null,
              time_admitted: null,
              time_read: null,
              state,
              time_closed: 1,
              time_created: prior.time_created - 60000,
            })
            .where(eq(Table.id, id))
            .run()
            .pipe(Effect.orDie)
          execution.wakes.length = 0
          yield* service.afterRecovery(yield* service.boot)
          expect((yield* service.row(id))?.admitted).toBe("read")
          expect((yield* service.row(id))?.state).toBe(state)
          expect(yield* notices(id, prior.recipient_session)).toHaveLength(state === "cancelled" ? 1 : 0)
        }),
      ),
    ),
  )

enabled.live("C5 one stage failure reruns once, keeps its first admission and wakes each recipient once", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const where = yield* location(dir)
      const a = yield* party(where, "principal")
      const b = yield* party(where, "principal")
      const c = yield* party(where, "principal")
      const service = yield* AcfInterlink.Service
      const sessions = yield* Session.Service
      const db = (yield* Database.Service).db
      const ids: SessionMessage.ID[] = []
      for (const target of [b, c]) {
        const id = metadata(yield* call(a, "interlink", { sessionID: target.session.id, prompt: "rerun" }))
          .id as SessionMessage.ID
        ids.push(id)
        yield* db.delete(SessionInboxTable).where(eq(SessionInboxTable.id, id)).run().pipe(Effect.orDie)
        const row = (yield* service.row(id))!
        yield* db
          .update(Table)
          .set({ admitted: "pending", enqueued_seq: null, time_admitted: null, time_created: row.time_created - 60000 })
          .where(eq(Table.id, id))
          .run()
          .pipe(Effect.orDie)
      }
      const base = Clock.Clock.defaultValue()
      let reads = 0
      let faults = 0
      const controlled = clock(
        base,
        Effect.suspend(() => {
          if (++reads === 4) {
            faults++
            return Effect.die(new Error("confirm: second stage admission fails once"))
          }
          return base.currentTimeMillis
        }),
      )
      execution.wakes.length = 0
      const result = yield* service.boot.pipe(Effect.provideService(Clock.Clock, controlled))
      expect(faults).toBe(1)
      expect(result.complete).toBe(false)
      expect((yield* service.row(ids[0]))?.admitted).toBe("admitted")
      expect((yield* service.row(ids[1]))?.admitted).toBe("pending")
      yield* service.afterRecovery(result).pipe(Effect.provideService(Clock.Clock, controlled))
      for (const [index, target] of [b, c].entries()) {
        expect((yield* sessions.inbox(target.session.id)).filter((item) => item.id === ids[index])).toHaveLength(1)
        expect(execution.wakes.filter((id) => id === target.session.id)).toHaveLength(1)
      }
    }),
  ),
)

enabled.live("C6 a persistently failing stage gets one rerun, not an unbounded retry loop", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const where = yield* location(dir)
      const a = yield* party(where, "principal")
      const b = yield* party(where, "principal")
      const service = yield* AcfInterlink.Service
      const db = (yield* Database.Service).db
      const id = metadata(yield* call(a, "interlink", { sessionID: b.session.id, prompt: "persistent failure" }))
        .id as SessionMessage.ID
      yield* db.delete(SessionInboxTable).where(eq(SessionInboxTable.id, id)).run().pipe(Effect.orDie)
      const row = (yield* service.row(id))!
      yield* db
        .update(Table)
        .set({ admitted: "pending", enqueued_seq: null, time_admitted: null, time_created: row.time_created - 60000 })
        .where(eq(Table.id, id))
        .run()
        .pipe(Effect.orDie)
      const base = Clock.Clock.defaultValue()
      let reads = 0
      let faults = 0
      const controlled = clock(
        base,
        Effect.suspend(() => {
          if (++reads > 1) {
            faults++
            return Effect.die(new Error("confirm: stage admission keeps failing"))
          }
          return base.currentTimeMillis
        }),
      )
      const result = yield* service.boot.pipe(Effect.provideService(Clock.Clock, controlled))
      expect(result.complete).toBe(false)
      expect(faults).toBe(1)
      const retry = yield* service
        .afterRecovery(result)
        .pipe(Effect.provideService(Clock.Clock, controlled), Effect.exit)
      expect(Exit.isFailure(retry)).toBe(true)
      expect(faults).toBe(2)
    }),
  ),
)

enabled.live("C7 boot returns at its deadline, not only when a held native gate is eventually released", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const where = yield* location(dir)
      const a = yield* party(where, "principal")
      const b = yield* party(where, "principal")
      const service = yield* AcfInterlink.Service
      const db = (yield* Database.Service).db
      const id = metadata(yield* call(a, "interlink", { sessionID: b.session.id, prompt: "deadline discrimination" }))
        .id as SessionMessage.ID
      yield* db.delete(SessionInboxTable).where(eq(SessionInboxTable.id, id)).run().pipe(Effect.orDie)
      const row = (yield* service.row(id))!
      yield* db
        .update(Table)
        .set({ admitted: "pending", enqueued_seq: null, time_created: row.time_created - 60000 })
        .where(eq(Table.id, id))
        .run()
        .pipe(Effect.orDie)
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(Date.now() + 60000)
        const held = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const owner = yield* SessionInbox.serialized(
          b.session.id,
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
        ).pipe(Effect.forkChild)
        yield* Deferred.await(held)
        const base = yield* Clock.Clock
        const timed = yield* Deferred.make<void>()
        const observed: Clock.Clock = {
          ...clock(base, base.currentTimeMillis),
          sleep: (duration) => Deferred.succeed(timed, undefined).pipe(Effect.andThen(base.sleep(duration))),
        }
        let result: AcfInterlink.Boot | undefined
        const boot = yield* service.boot.pipe(
          Effect.provideService(Clock.Clock, observed),
          Effect.tap((value) =>
            Effect.sync(() => {
              result = value
            }),
          ),
          Effect.forkChild,
        )
        yield* Deferred.await(timed)
        yield* Effect.yieldNow
        yield* TestClock.adjust("3 seconds")
        const beforeRelease = result
        // Always release before asserting, so an overlong-deadline mutant fails an assertion, not a runner timeout.
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(owner)
        const final = yield* Fiber.join(boot)
        yield* service.afterRecovery(final)
        expect(beforeRelease).not.toBeUndefined()
        expect(beforeRelease?.complete).toBe(false)
      }).pipe(Effect.provide(TestClock.layer()))
    }),
  ),
)

for (const finisher of ["repeat", "reconcile", "boot"] as const)
  enabled.live(`C4 cancelled admitted input absent after restart is never re-admitted by ${finisher}`, () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const service = yield* AcfInterlink.Service
        const sessions = yield* Session.Service
        const db = (yield* Database.Service).db
        const id = metadata(
          yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "cancelled absent" }),
        ).id as SessionMessage.ID
        const prior = (yield* service.row(id))!
        // Retained decision plus absent native input, modelling the crash/undo settlement tuple, not an actual crash.
        // The decision includes what its close recorded as owed (§2.4a).
        yield* db
          .update(Table)
          .set({
            state: "cancelled",
            time_closed: 1,
            time_created: prior.time_created - 60000,
            owed: { type: "cancel", text: "cancelled" },
          })
          .where(eq(Table.id, id))
          .run()
          .pipe(Effect.orDie)
        yield* db.delete(SessionInboxTable).where(eq(SessionInboxTable.id, id)).run().pipe(Effect.orDie)
        execution.wakes.length = 0
        if (finisher === "repeat") yield* call(a, "interlink", { cancel: id })
        if (finisher === "reconcile") yield* service.reconcile(b.session.id)
        if (finisher === "boot") yield* service.afterRecovery(yield* service.boot)
        expect((yield* service.row(id))?.admitted).toBe("withdrawn")
        expect((yield* service.row(id))?.owed).toBeNull()
        expect((yield* sessions.inbox(b.session.id)).some((item) => item.id === id)).toBe(false)
        expect(execution.wakes).not.toContain(b.session.id)
      }),
    ),
  )

enabled.live("C8 LIVE and its index retain unread inputs, read open tasks and owed closes, not closed history", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* InterlinkSql.ensure(db)
    const recipient = Session.ID.create()
    const expected: SessionMessage.ID[] = []
    const admissions = ["pending", "admitted", "read", "withdrawn", "undeliverable"] as const
    const states = ["open", "returned", "cancelled", "stopped", "closed"] as const
    for (const admitted of admissions)
      for (const state of [...states, null]) {
        const id = SessionMessage.ID.create()
        const kind = state === null ? "message" : "task"
        yield* db
          .insert(Table)
          .values({
            id,
            schema_version: 1,
            kind,
            recipient_session: recipient,
            created: false,
            admitted,
            state,
            followups: 0,
            time_created: 0,
          })
          .run()
          .pipe(Effect.orDie)
        if (admitted === "pending" || admitted === "admitted" || (kind === "task" && state === "open"))
          expected.push(id)
      }
    // Closed history but for what its close still owes: kept until a finisher discharges it.
    for (const owed of [
      { type: "cancel", text: "t" },
      { type: "withdrawal", seq: 0 },
    ] satisfies InterlinkSql.Owed[]) {
      const id = SessionMessage.ID.create()
      yield* db
        .insert(Table)
        .values({
          id,
          schema_version: 1,
          kind: "task",
          recipient_session: recipient,
          created: false,
          admitted: owed.type === "cancel" ? "read" : "withdrawn",
          state: "cancelled",
          owed,
          followups: 0,
          time_created: 0,
        })
        .run()
        .pipe(Effect.orDie)
      expected.push(id)
    }
    const actual = yield* db
      .select({ id: Table.id })
      .from(Table)
      .where(sql.raw(InterlinkSql.LIVE))
      .all()
      .pipe(Effect.orDie)
    expect(actual.map((row) => row.id).toSorted()).toEqual(expected.toSorted())
    const index = yield* db
      .all<{ sql: string }>(sql`SELECT sql FROM sqlite_master WHERE name = '_acf_interlink_live_idx'`)
      .pipe(Effect.orDie)
    expect(index[0].sql).toContain(`WHERE ${InterlinkSql.LIVE}`)
    const plan = yield* db
      .all<{ detail: string }>(sql.raw(`EXPLAIN QUERY PLAN SELECT id FROM _acf_interlink WHERE ${InterlinkSql.LIVE}`))
      .pipe(Effect.orDie)
    expect(plan.some((row) => row.detail.includes("_acf_interlink_live_idx"))).toBe(true)
  }),
)

enabled.live("C9 a later cancelled row that owes nothing is left alone by the boot's recipient-wide reconcile", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const where = yield* location(dir)
      const a = yield* party(where, "principal")
      const b = yield* party(where, "principal")
      const service = yield* AcfInterlink.Service
      const sessions = yield* Session.Service
      const db = (yield* Database.Service).db
      const old = metadata(
        yield* call(a, "interlink", {
          kind: "task",
          sessionID: b.session.id,
          prompt: "old live task selects recipient",
        }),
      ).id as SessionMessage.ID
      const fresh = metadata(
        yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "outside this boot's cutoff" }),
      ).id as SessionMessage.ID
      // The appendix's deterministic cutoff fixture, not a live arrival: O is before the boot; F is beyond its cutoff
      // and cancelled with its input still waiting, but owes nothing, so no finisher has work on it.
      yield* db
        .update(Table)
        .set({ time_created: Date.now() - 60000 })
        .where(eq(Table.id, old))
        .run()
        .pipe(Effect.orDie)
      yield* db
        .update(Table)
        .set({ state: "cancelled", time_closed: 1, time_created: Date.now() + 60000 })
        .where(eq(Table.id, fresh))
        .run()
        .pipe(Effect.orDie)
      yield* service.afterRecovery(yield* service.boot)
      expect((yield* service.row(fresh))?.admitted).toBe("admitted")
      expect((yield* sessions.inbox(b.session.id)).some((item) => item.id === fresh)).toBe(true)
    }),
  ),
)

enabled.live("C9b the boot's recipient-wide reconcile finishes a later row's owed cancel, as a live one would", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const where = yield* location(dir)
      const a = yield* party(where, "principal")
      const b = yield* party(where, "principal")
      const service = yield* AcfInterlink.Service
      const sessions = yield* Session.Service
      const db = (yield* Database.Service).db
      const old = metadata(
        yield* call(a, "interlink", {
          kind: "task",
          sessionID: b.session.id,
          prompt: "old live task selects recipient",
        }),
      ).id as SessionMessage.ID
      const fresh = metadata(
        yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "a live cancel failed natively" }),
      ).id as SessionMessage.ID
      // F is beyond the cutoff, with what a winning close whose native cancellation failed leaves (MF-05, §2.4a).
      yield* db
        .update(Table)
        .set({ time_created: Date.now() - 60000 })
        .where(eq(Table.id, old))
        .run()
        .pipe(Effect.orDie)
      yield* db
        .update(Table)
        .set({
          state: "cancelled",
          time_closed: 1,
          time_created: Date.now() + 60000,
          owed: { type: "cancel", text: "cancelled" },
        })
        .where(eq(Table.id, fresh))
        .run()
        .pipe(Effect.orDie)
      yield* interruptedSince(b.session.id)
      execution.wakes.length = 0
      yield* service.afterRecovery(yield* service.boot)
      // Finished from the same evidence a live finisher uses: withdrawn natively, nothing told, nothing woken for it,
      // and the old task untouched.
      expect((yield* service.row(fresh))?.admitted).toBe("withdrawn")
      expect((yield* service.row(fresh))?.owed).toBeNull()
      expect((yield* sessions.inbox(b.session.id)).some((item) => item.id === fresh)).toBe(false)
      expect(yield* notices(fresh, b.session.id)).toHaveLength(0)
      expect(execution.wakes).toEqual([])
      expect((yield* service.row(old))?.admitted).toBe("admitted")
      expect((yield* sessions.inbox(b.session.id)).some((item) => item.id === old)).toBe(true)
    }),
  ),
)

// ---- The owed-effect class (§2.4a) beyond the appendix ------------------------------------------------------------

enabled.live("O1 a cancel that withdraws a waiting input natively discharges what it owed, and tells no one", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const where = yield* location(dir)
      const a = yield* party(where, "principal")
      const b = yield* party(where, "principal")
      const service = yield* AcfInterlink.Service
      const sessions = yield* Session.Service
      const id = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "waiting" }))
        .id as SessionMessage.ID
      expect((yield* service.row(id))?.admitted).toBe("admitted")
      yield* call(a, "interlink", { cancel: id })
      const after = (yield* service.row(id))!
      expect([after.state, after.admitted, after.owed]).toEqual(["cancelled", "withdrawn", null])
      expect((yield* sessions.inbox(b.session.id)).some((item) => item.id === id)).toBe(false)
      expect(yield* notices(id, b.session.id)).toHaveLength(0)
    }),
  ),
)

enabled.live("O2 a reconcile during a first task's preparation leaves its owed cancel to the first-task step", () =>
  withDir((home) =>
    withDir((other) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>()
        const prepare = yield* Deferred.make<void>()
        yield* holdPrompts("audit.confirm.reconcile", "RECONCILE-HOLD", entered, prepare)
        const a = yield* party(yield* location(home, starting), "principal")
        yield* party(yield* location(other, starting), "principal")
        const service = yield* AcfInterlink.Service
        const sessions = yield* Session.Service
        const messageID = yield* step(a.session.id, "principal")
        const sending = yield* call(
          a,
          "interlink",
          { kind: "task", target_project: other, agent: "principal", prompt: "RECONCILE-HOLD" },
          { messageID, id: "first" },
        ).pipe(Effect.forkChild)
        yield* Deferred.await(entered)
        const current = (yield* service.byCall({ sessionID: a.session.id, messageID, callID: "first" }))!
        yield* call(a, "interlink", { cancel: current.id })
        // The input is absent only because the preparation has not admitted it yet: not evidence of anything.
        yield* service.reconcile(current.recipient_session)
        expect((yield* service.row(current.id))?.admitted).toBe("pending")
        expect((yield* service.row(current.id))?.owed?.type).toBe("cancel")
        yield* Deferred.succeed(prepare, undefined)
        yield* Fiber.join(sending)
        // The preparation admitted the input; the first-task step withdrew it natively.
        expect((yield* service.row(current.id))?.admitted).toBe("withdrawn")
        expect((yield* service.row(current.id))?.owed).toBeNull()
        expect((yield* sessions.inbox(current.recipient_session)).some((item) => item.id === current.id)).toBe(false)
        expect(yield* notices(current.id, current.recipient_session)).toHaveLength(0)
      }),
    ),
  ),
)

enabled.live("O3 a repeated cancel finishes a first task whose first-task step ended without settling it", () =>
  withDir((home) =>
    withDir((other) =>
      Effect.gen(function* () {
        const a = yield* party(yield* location(home, starting), "principal")
        yield* party(yield* location(other, starting), "principal")
        const service = yield* AcfInterlink.Service
        const sessions = yield* Session.Service
        const db = (yield* Database.Service).db
        const id = metadata(
          yield* call(a, "interlink", { kind: "task", target_project: other, agent: "principal", prompt: "stranded" }),
        ).id as SessionMessage.ID
        const prior = (yield* service.row(id))!
        expect((yield* sessions.inbox(prior.recipient_session)).some((item) => item.id === id)).toBe(true)
        // A cancel decided during the preparation, then a settlement step that failed: pending, owed, input waiting.
        yield* db
          .update(Table)
          .set({
            admitted: "pending",
            enqueued_seq: null,
            time_admitted: null,
            state: "cancelled",
            time_closed: 1,
            owed: { type: "cancel", text: "cancelled" },
          })
          .where(eq(Table.id, id))
          .run()
          .pipe(Effect.orDie)
        yield* call(a, "interlink", { cancel: id })
        const after = (yield* service.row(id))!
        expect([after.admitted, after.owed]).toEqual(["withdrawn", null])
        expect((yield* sessions.inbox(prior.recipient_session)).some((item) => item.id === id)).toBe(false)
        expect(yield* notices(id, prior.recipient_session)).toHaveLength(0)
      }),
    ),
  ),
)

enabled.live(
  "O4 a withdrawal by the user whose subscriber step a crash cut off is told to its caller once, at boot",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const service = yield* AcfInterlink.Service
        const db = (yield* Database.Service).db
        const id = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "withdrawn" }))
          .id as SessionMessage.ID
        const prior = (yield* service.row(id))!
        // The projector's own write, as the withdrawal's transaction leaves it, with no subscriber step after it.
        yield* db.delete(SessionInboxTable).where(eq(SessionInboxTable.id, id)).run().pipe(Effect.orDie)
        yield* db
          .update(Table)
          .set({
            admitted: "withdrawn",
            payload: null,
            state: "cancelled",
            reason: "withdrawn by user",
            time_closed: prior.time_created,
            time_created: prior.time_created - 60000,
            owed: { type: "withdrawal", seq: prior.enqueued_seq ?? 0 },
          })
          .where(eq(Table.id, id))
          .run()
          .pipe(Effect.orDie)
        expect(yield* notices(id, a.session.id, "closed")).toHaveLength(0)
        yield* service.afterRecovery(yield* service.boot)
        expect(yield* notices(id, a.session.id, "closed")).toHaveLength(1)
        const after = (yield* service.row(id))!
        expect(after.owed).toBeNull()
        expect(after.ends).not.toBeNull()
        yield* service.afterRecovery(yield* service.boot)
        expect(yield* notices(id, a.session.id, "closed")).toHaveLength(1)
      }),
    ),
)

enabled.live("O5 the native withdrawal's projector records what the caller is owed; the subscriber discharges it", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const where = yield* location(dir)
      const a = yield* party(where, "principal")
      const b = yield* party(where, "principal")
      const service = yield* AcfInterlink.Service
      const sessions = yield* Session.Service
      const db = (yield* Database.Service).db
      const id = metadata(
        yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "withdrawn live" }),
      ).id as SessionMessage.ID
      // Block the subscriber's discharge so the projector's own write can be read: a trigger aborts its UPDATE.
      yield* db
        .run(
          sql.raw(
            "CREATE TRIGGER audit_confirm_hold BEFORE UPDATE OF owed ON _acf_interlink WHEN NEW.owed IS NULL BEGIN SELECT RAISE(ABORT, 'held'); END",
          ),
        )
        .pipe(Effect.orDie)
      yield* sessions.cancelInbox({ sessionID: b.session.id, inboxID: id })
      expect((yield* service.row(id))?.owed).toEqual({ type: "withdrawal", seq: expect.any(Number) })
      yield* db.run(sql.raw("DROP TRIGGER audit_confirm_hold")).pipe(Effect.orDie)
      yield* service.afterRecovery(yield* service.boot)
      expect(yield* notices(id, a.session.id, "closed")).toHaveLength(1)
      expect((yield* service.row(id))?.owed).toBeNull()
    }),
  ),
)

enabled.live("O6 a follow-up's row and its count are one transaction", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const where = yield* location(dir)
      const a = yield* party(where, "principal")
      const b = yield* party(where, "principal")
      const service = yield* AcfInterlink.Service
      const db = (yield* Database.Service).db
      const id = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "counted" }))
        .id as SessionMessage.ID
      const messages = () =>
        db
          .select({ id: Table.id })
          .from(Table)
          .where(and(eq(Table.kind, "message"), eq(Table.task, id)))
          .all()
          .pipe(Effect.orDie)
      // The count's write fails after the row's insert: with one transaction, neither is kept.
      yield* db
        .run(
          sql.raw(
            "CREATE TRIGGER audit_confirm_count BEFORE UPDATE OF followups ON _acf_interlink BEGIN SELECT RAISE(ABORT, 'count'); END",
          ),
        )
        .pipe(Effect.orDie)
      yield* call(a, "interlink", { task: id, prompt: "more" }).pipe(Effect.exit)
      expect(yield* messages()).toHaveLength(0)
      expect((yield* service.row(id))?.followups).toBe(0)
      yield* db.run(sql.raw("DROP TRIGGER audit_confirm_count")).pipe(Effect.orDie)
      yield* call(a, "interlink", { task: id, prompt: "more" })
      expect(yield* messages()).toHaveLength(1)
      expect((yield* service.row(id))?.followups).toBe(1)
    }),
  ),
)

enabled.live("O7 a deleted party ends what was owed to or about it", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const where = yield* location(dir)
      const a = yield* party(where, "principal")
      const b = yield* party(where, "principal")
      const c = yield* party(where, "principal")
      const service = yield* AcfInterlink.Service
      const sessions = yield* Session.Service
      const db = (yield* Database.Service).db
      // A cancel owed to B, and a withdrawal owed to C, the caller of a task to A.
      const toB = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "to b" }))
        .id as SessionMessage.ID
      const fromC = metadata(yield* call(c, "interlink", { kind: "task", sessionID: a.session.id, prompt: "from c" }))
        .id as SessionMessage.ID
      yield* db
        .update(Table)
        .set({ state: "cancelled", time_closed: 1, owed: { type: "cancel", text: "cancelled" } })
        .where(eq(Table.id, toB))
        .run()
        .pipe(Effect.orDie)
      yield* db
        .update(Table)
        .set({
          admitted: "withdrawn",
          state: "cancelled",
          reason: "withdrawn by user",
          time_closed: 1,
          owed: { type: "withdrawal", seq: 0 },
        })
        .where(eq(Table.id, fromC))
        .run()
        .pipe(Effect.orDie)
      yield* service.deleted(b.session.id)
      expect((yield* service.row(toB))?.owed).toBeNull()
      yield* sessions.remove(c.session.id)
      yield* service.afterRecovery(yield* service.boot)
      expect((yield* service.row(fromC))?.owed).toBeNull()
      expect(yield* notices(fromC, c.session.id, "closed")).toHaveLength(0)
    }),
  ),
)

enabled.live("O8 boot re-admits a later row's lost input but wakes only for rows from before it", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const where = yield* location(dir)
      const a = yield* party(where, "principal")
      const b = yield* party(where, "principal")
      const service = yield* AcfInterlink.Service
      const sessions = yield* Session.Service
      const db = (yield* Database.Service).db
      const old = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "old" }))
        .id as SessionMessage.ID
      const fresh = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "later" }))
        .id as SessionMessage.ID
      yield* db
        .update(Table)
        .set({ time_created: Date.now() - 60000 })
        .where(eq(Table.id, old))
        .run()
        .pipe(Effect.orDie)
      // A later row whose input a revert removed: the reconcile restores it, as a revert's own reconcile would.
      yield* db.delete(SessionInboxTable).where(eq(SessionInboxTable.id, fresh)).run().pipe(Effect.orDie)
      yield* db
        .update(Table)
        .set({ time_created: Date.now() + 60000 })
        .where(eq(Table.id, fresh))
        .run()
        .pipe(Effect.orDie)
      yield* interruptedSince(b.session.id)
      execution.wakes.length = 0
      yield* service.afterRecovery(yield* service.boot)
      expect((yield* sessions.inbox(b.session.id)).some((item) => item.id === fresh)).toBe(true)
      expect(execution.wakes).not.toContain(b.session.id)
    }),
  ),
)
