// CP-ocp-103, the owed-effects confirmation audit's probes (2026-11-08T08-49, Appendix A), ported through the real
// graph: Q1 a cancel notice's rollback and native dedupe; Q2 a notice boot decides about a later row (OE-02); Q3 a
// boot-finished withdrawal's measurement window (OE-03); Q4 the restart wake of a waiting input (OE-04); Q5 closes
// during a first task's preparation (OE-01). Each test's own comment states what it expects and why.
import { beforeEach, expect } from "bun:test"
import { eq, and, sql } from "drizzle-orm"
import { Clock, Deferred, Effect, Exit, Fiber } from "effect"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionInboxTable, SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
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
  step,
  withDir,
  type Party,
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

const clock = (base: Clock.Clock, millis: Effect.Effect<number>): Clock.Clock => ({
  currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe(),
  currentTimeMillis: millis,
  currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe(),
  currentTimeNanos: base.currentTimeNanos,
  monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
  monotonicTimeNanos: base.monotonicTimeNanos,
  sleep: (duration) => base.sleep(duration),
})

/** A won cancel whose native cancellation failed, then native promotion: the task is read and owes its notice. */
const owingReadCancel = (a: Party, b: Party) =>
  Effect.gen(function* () {
    const service = yield* AcfInterlink.Service
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const id = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "owed boundary" }))
      .id as SessionMessage.ID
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
        tool: noToolCalls,
      }),
    }
    const base = Clock.Clock.defaultValue()
    let reads = 0
    const fault = clock(
      base,
      Effect.suspend(() =>
        ++reads === 2 ? Effect.die(new Error("audit: native cancellation not committed")) : base.currentTimeMillis,
      ),
    )
    expect(
      Exit.isFailure(
        yield* service.cancel({ sender, task: id }).pipe(Effect.provideService(Clock.Clock, fault), Effect.exit),
      ),
    ).toBe(true)
    expect((yield* service.row(id))?.owed?.type).toBe("cancel")
    expect(yield* SessionInbox.promote(db, bus, b.session.id, "input")).toBe(1)
    return { id, sender }
  })

enabled.live(
  "Q1 cancel notice decision and discharge roll back together, then native admission dedupes after promotion",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const service = yield* AcfInterlink.Service
        const sessions = yield* Session.Service
        const db = (yield* Database.Service).db
        const bus = yield* Bus.Service
        const owed = yield* owingReadCancel(a, b)
        yield* db
          .run(
            sql.raw(
              "CREATE TRIGGER audit_owed_discharge BEFORE UPDATE OF owed ON _acf_interlink WHEN NEW.owed IS NULL BEGIN SELECT RAISE(ABORT, 'held discharge'); END",
            ),
          )
          .pipe(Effect.orDie)
        const failed = yield* service.cancel({ sender: owed.sender, task: owed.id }).pipe(Effect.exit)
        const retained = yield* service.row(owed.id)
        const decided = yield* notices(owed.id, b.session.id)
        yield* db.run(sql.raw("DROP TRIGGER audit_owed_discharge")).pipe(Effect.orDie)
        expect(Exit.isFailure(failed)).toBe(true)
        expect(retained?.owed?.type).toBe("cancel")
        expect(decided).toHaveLength(0)
        yield* call(a, "interlink", { cancel: owed.id })
        const told = yield* notices(owed.id, b.session.id)
        expect(told).toHaveLength(1)
        expect((yield* sessions.inbox(b.session.id)).filter((item) => item.id === told[0].id)).toHaveLength(1)
        expect((yield* service.row(owed.id))?.owed).toBeNull()
        expect(yield* SessionInbox.promote(db, bus, b.session.id, "input")).toBe(1)
        yield* call(a, "interlink", { cancel: owed.id })
        yield* service.reconcile(b.session.id)
        yield* service.afterRecovery(yield* service.boot)
        expect(yield* notices(owed.id, b.session.id)).toHaveLength(1)
        expect(
          yield* db
            .select({ id: SessionMessageTable.id })
            .from(SessionMessageTable)
            .where(eq(SessionMessageTable.id, told[0].id))
            .all()
            .pipe(Effect.orDie),
        ).toHaveLength(1)
      }),
    ),
)

enabled.live("Q2 a notice boot decides about a later row wakes its recipient once, by the notice's own rule", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const where = yield* location(dir)
      const a = yield* party(where, "principal")
      const b = yield* party(where, "principal")
      const service = yield* AcfInterlink.Service
      const sessions = yield* Session.Service
      const db = (yield* Database.Service).db
      const fresh = yield* owingReadCancel(a, b)
      const old = metadata(
        yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "old selector" }),
      ).id as SessionMessage.ID
      // O, from before the boot, selects B; F, beyond the cutoff, was read and still owes B its cancellation notice.
      yield* db
        .update(Table)
        .set({ time_created: Date.now() - 60000 })
        .where(eq(Table.id, old))
        .run()
        .pipe(Effect.orDie)
      yield* db
        .update(Table)
        .set({ time_created: Date.now() + 60000 })
        .where(eq(Table.id, fresh.id))
        .run()
        .pipe(Effect.orDie)
      execution.wakes.length = 0
      const boot = yield* service.boot
      // Collected for after native recovery, like every boot wake, not woken during the stage.
      expect([...boot.wakes]).toEqual([b.session.id])
      expect(execution.wakes).toEqual([])
      yield* service.afterRecovery(boot)
      const told = yield* notices(fresh.id, b.session.id)
      expect((yield* service.row(fresh.id))?.owed).toBeNull()
      expect(told).toHaveLength(1)
      expect((yield* sessions.inbox(b.session.id)).filter((item) => item.id === told[0].id)).toHaveLength(1)
      // The cutoff bounds selection and original-input wakes; this notice is newly decided and waking, so B wakes.
      expect(execution.wakes).toEqual([b.session.id])
      // Once: neither another reconcile nor another boot decides, admits or wakes anything for it.
      execution.wakes.length = 0
      yield* service.reconcile(b.session.id)
      yield* service.afterRecovery(yield* service.boot)
      expect(yield* notices(fresh.id, b.session.id)).toHaveLength(1)
      expect((yield* sessions.inbox(b.session.id)).filter((item) => item.id === told[0].id)).toHaveLength(1)
      expect(execution.wakes).toEqual([])
    }),
  ),
)

enabled.live("CP124 plugin withdrawal leaves the tracked Interlink row and its owed effects alone", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const where = yield* location(dir)
      const a = yield* party(where, "principal")
      const b = yield* party(where, "principal")
      const service = yield* AcfInterlink.Service
      const sessions = yield* Session.Service
      const id = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "tracked" }))
        .id as SessionMessage.ID
      const before = yield* service.row(id)
      expect(before).toBeDefined()
      expect((yield* sessions.inbox(b.session.id)).some((item) => item.id === id)).toBe(true)
      const owed = yield* notices(id, a.session.id, "closed")
      expect(owed).toEqual([])
      const writer = { pluginID: "fixture.plugin", source: "fixture-writer" }
      const receipt = yield* sessions.synthetic(
        {
          sessionID: b.session.id,
          text: "owned notice, not a task",
          metadata: { stored_notice: { producer: "fixture", key: "separate", kind: "event" } },
        },
        writer,
      )
      expect(
        yield* sessions.withdrawNotice({ sessionID: b.session.id, noticeID: receipt.id, key: "separate" }, writer),
      ).toEqual({ status: "withdrawn" })
      expect(yield* service.row(id)).toEqual(before)
      expect(yield* service.row(receipt.id)).toBeUndefined()
      expect(yield* notices(id, a.session.id, "closed")).toEqual(owed)
      expect((yield* sessions.inbox(b.session.id)).map((item) => item.id)).toEqual([id])

      // The tracked positive acts as a barrier on the SAME subscriber stream. Use a different task, so closing the
      // protected row prematurely could not make both the negative and the positive look correct.
      const sentinel = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "barrier" }))
        .id as SessionMessage.ID
      expect(sentinel).not.toBe(id)
      yield* sessions.cancelInbox({ sessionID: b.session.id, inboxID: sentinel })
      yield* eventually(notices(sentinel, a.session.id, "closed").pipe(Effect.map((items) => items.length === 1)))
      expect(yield* service.row(id)).toEqual(before)
      expect(yield* service.row(receipt.id)).toBeUndefined()
      expect(yield* notices(id, a.session.id, "closed")).toEqual(owed)
      expect((yield* sessions.inbox(b.session.id)).map((item) => item.id)).toEqual([id])
    }),
  ),
)

enabled.live("Q3 a withdrawal finished at boot measures the same window as one finished at once (OE-03)", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const where = yield* location(dir)
      const a = yield* party(where, "principal")
      const b = yield* party(where, "principal")
      const service = yield* AcfInterlink.Service
      const sessions = yield* Session.Service
      const db = (yield* Database.Service).db
      const id = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "withdrawal" }))
        .id as SessionMessage.ID
      // The table exists from the first send. Keep a copy of every owed value written, so the projector's own write
      // can be put back exactly.
      yield* db
        .run(sql.raw("CREATE TABLE audit_owed_written (id TEXT NOT NULL, owed TEXT NOT NULL)"))
        .pipe(Effect.orDie)
      yield* db
        .run(
          sql.raw(
            "CREATE TRIGGER audit_owed_copy AFTER UPDATE OF owed ON _acf_interlink WHEN NEW.owed IS NOT NULL BEGIN INSERT INTO audit_owed_written VALUES (NEW.id, NEW.owed); END",
          ),
        )
        .pipe(Effect.orDie)
      // Finished at once: the native withdrawal's projector records what is owed, and the subscriber finishes it.
      yield* sessions.cancelInbox({ sessionID: b.session.id, inboxID: id })
      yield* eventually(service.row(id).pipe(Effect.map((row) => row?.owed === null && row.ends !== null)))
      const direct = (yield* service.row(id))!
      expect(yield* notices(id, a.session.id, "closed")).toHaveLength(1)
      // The tuple a crash before the subscriber's step leaves: the projector's write, nothing recorded after it.
      // Retained-state replay, not an actual crash; O5 shows the projector writes it in the withdrawal's own transaction.
      yield* db
        .run(
          sql`UPDATE _acf_interlink SET owed = (SELECT owed FROM audit_owed_written WHERE id = ${id}), ends = NULL, models = NULL, time_created = time_created - 60000 WHERE id = ${id}`,
        )
        .pipe(Effect.orDie)
      expect((yield* service.row(id))?.owed).toEqual({ type: "withdrawal", seq: expect.any(Number) })
      // The recipient works on after the close: a later model's response, then a turn end.
      const later = yield* step(b.session.id, "principal", "test/post-withdrawal")
      yield* endStep(b.session.id, later)
      yield* idle(b.session.id)
      yield* service.afterRecovery(yield* service.boot)
      const atBoot = (yield* service.row(id))!
      expect([direct.ends, direct.models]).toEqual([0, null])
      expect([atBoot.ends, atBoot.models]).toEqual([direct.ends, direct.models])
      expect(atBoot.owed).toBeNull()
      expect(yield* notices(id, a.session.id, "closed")).toHaveLength(1)
    }),
  ),
)

// OE-04 is the feature lead's open decision (a task-specific restart signal, or an accepted silent-stall risk). This
// records today's behaviour; it may gain an assertion once that is decided.
for (const retained of ["admitted", "pending"] as const)
  enabled.live(
    `Q4 retained ${retained} input at restart: passive visibility, no recovery wake or caller signal (OE-04 pending)`,
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir)
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          const service = yield* AcfInterlink.Service
          const sessions = yield* Session.Service
          const db = (yield* Database.Service).db
          const id = metadata(
            yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "retained wake" }),
          ).id as SessionMessage.ID
          yield* db
            .update(Table)
            .set({ time_created: Date.now() - 60000 })
            .where(eq(Table.id, id))
            .run()
            .pipe(Effect.orDie)
          if (retained === "pending") {
            yield* db.delete(SessionInboxTable).where(eq(SessionInboxTable.id, id)).run().pipe(Effect.orDie)
            yield* db
              .update(Table)
              .set({ admitted: "pending", enqueued_seq: null, time_admitted: null })
              .where(eq(Table.id, id))
              .run()
              .pipe(Effect.orDie)
          }
          // The tuple left before a wake acquires a native execution claim. No actual process is killed.
          expect(
            (yield* db
              .select({ claim: SessionTable.time_suspended })
              .from(SessionTable)
              .where(eq(SessionTable.id, b.session.id))
              .get()
              .pipe(Effect.orDie))?.claim,
          ).toBeNull()
          execution.wakes.length = 0
          yield* service.afterRecovery(yield* service.boot)
          expect((yield* service.row(id))?.state).toBe("open")
          expect((yield* sessions.inbox(b.session.id)).filter((item) => item.id === id)).toHaveLength(1)
          expect(execution.wakes.filter((item) => item === b.session.id)).toHaveLength(retained === "pending" ? 1 : 0)
          expect(yield* notices(id, a.session.id, "closed")).toHaveLength(0)
          expect((yield* service.view(a.session.id)).sent.items.some((item) => item.id === id)).toBe(true)
          execution.wakes.length = 0
          yield* call(a, "interlink", { task: id, prompt: "a later message" })
          expect(execution.wakes.filter((item) => item === b.session.id)).toHaveLength(1)
        }),
      ),
  )

// Q5: a cancel or a Stop decided while the first task's native preparation waits. The decided input fact matches what
// arrives natively, and a closed first task never wakes its new session. The reply-tool close is OE-01 (end of file).
for (const closing of ["cancel", "stop"] as const)
  enabled.live(`Q5 first preparation versus ${closing}: the decided input fact matches what arrives natively`, () =>
    withDir((home) =>
      withDir((other) =>
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>()
          const prepare = yield* Deferred.make<void>()
          yield* SdkPlugins.Service.use((sdk) =>
            sdk.register({
              id: `audit.owed.${closing}`,
              effect: (host) =>
                host.session
                  .hook("prompt", (event) =>
                    event.prompt.text.includes("CLASS-FIRST-HOLD")
                      ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(prepare)))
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
          const sending = yield* call(
            a,
            "interlink",
            { kind: "task", target_project: other, agent: "principal", prompt: "CLASS-FIRST-HOLD" },
            { messageID, id: "first" },
          ).pipe(Effect.forkChild)
          yield* Deferred.await(entered)
          const first = (yield* service.byCall({ sessionID: a.session.id, messageID, callID: "first" }))!
          yield* Effect.gen(function* () {
            if (closing === "cancel") yield* call(a, "interlink", { cancel: first.id })
            if (closing === "stop") {
              const closure = (yield* service.captureStop(first.recipient_session))!
              yield* closure.notify(yield* closure.commit)
            }
          }).pipe(Effect.ensuring(Deferred.succeed(prepare, undefined)))
          const sent = yield* Fiber.join(sending).pipe(Effect.exit)
          const beforeRepair = (yield* sessions.inbox(first.recipient_session)).some((item) => item.id === first.id)
          yield* service.reconcile(first.recipient_session)
          yield* service.afterRecovery(yield* service.boot)
          const after = (yield* service.row(first.id))!
          const stillThere = (yield* sessions.inbox(first.recipient_session)).some((item) => item.id === first.id)
          expect(Exit.isSuccess(sent)).toBe(true)
          expect(after.state).toBe(closing === "cancel" ? "cancelled" : "stopped")
          expect(after.admitted).toBe(closing === "stop" ? "admitted" : "withdrawn")
          expect(after.owed).toBeNull()
          expect(beforeRepair).toBe(closing === "stop")
          expect(stillThere).toBe(closing === "stop")
          expect(execution.wakes.filter((item) => item === first.recipient_session)).toHaveLength(0)
        }),
      ),
    ),
  )

// OE-01 (pending the maintainer's answer): a reply-tool withdrawal decided while the first task's native preparation waits. While
// that input is `pending` no closer writes its input fact; the first-task step settles it from native presence and
// honours the close: Stop-like, the input is delivered, with no wake, and the caller is told once.
enabled.live(
  "Q5 first preparation versus reply-tool: the input is delivered, as after a Stop, and the caller told",
  () =>
    withDir((home) =>
      withDir((other) =>
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>()
          const prepare = yield* Deferred.make<void>()
          yield* SdkPlugins.Service.use((sdk) =>
            sdk.register({
              id: "audit.owed.reply-tool",
              effect: (host) =>
                host.session
                  .hook("prompt", (event) =>
                    event.prompt.text.includes("CLASS-FIRST-HOLD")
                      ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(prepare)))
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
          const sending = yield* call(
            a,
            "interlink",
            { kind: "task", target_project: other, agent: "principal", prompt: "CLASS-FIRST-HOLD" },
            { messageID, id: "first" },
          ).pipe(Effect.forkChild)
          yield* Deferred.await(entered)
          const first = (yield* service.byCall({ sessionID: a.session.id, messageID, callID: "first" }))!
          yield* Effect.gen(function* () {
            // The real trigger: the new session changes to an agent without Interlink while its prompt hook waits.
            yield* sessions.switchAgent({ sessionID: first.recipient_session, agent: Agent.ID.make("plain") })
            yield* eventually(service.row(first.id).pipe(Effect.map((row) => row?.state === "closed")))
          }).pipe(Effect.ensuring(Deferred.succeed(prepare, undefined)))
          const sent = yield* Fiber.join(sending).pipe(Effect.exit)
          const beforeRepair = (yield* sessions.inbox(first.recipient_session)).some((item) => item.id === first.id)
          yield* service.reconcile(first.recipient_session)
          yield* service.afterRecovery(yield* service.boot)
          const after = (yield* service.row(first.id))!
          expect(Exit.isSuccess(sent)).toBe(true)
          expect(after.state).toBe("closed")
          expect(after.admitted).toBe("admitted")
          expect(after.owed).toBeNull()
          expect(beforeRepair).toBe(true)
          expect((yield* sessions.inbox(first.recipient_session)).some((item) => item.id === first.id)).toBe(true)
          expect(execution.wakes.filter((item) => item === first.recipient_session)).toHaveLength(0)
          const told = yield* notices(first.id, a.session.id, "unanswerable")
          expect(told).toHaveLength(1)
          // The caller learns why the task closed, and which agent the new session now runs.
          expect(told[0]?.payload?.text).toContain(
            `${first.id} is closed: its recipient session now runs agent "plain", which cannot use Interlink`,
          )
        }),
      ),
    ),
)
// Q5's confusable negative: an ordinary input still `pending` is Interlink's own to admit, so the reply-tool close still
// withdraws it, and nothing admits it later.
enabled.live("Q5n an ordinary pending input is still withdrawn when its recipient loses the reply tool", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const where = yield* location(dir)
      const a = yield* party(where, "principal")
      const b = yield* party(where, "principal")
      const service = yield* AcfInterlink.Service
      const sessions = yield* Session.Service
      const db = (yield* Database.Service).db
      const id = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "in flight" }))
        .id as SessionMessage.ID
      // The tuple of a send whose admission has not run yet: the row written, nothing in the inbox.
      yield* db.delete(SessionInboxTable).where(eq(SessionInboxTable.id, id)).run().pipe(Effect.orDie)
      yield* db
        .update(Table)
        .set({ admitted: "pending", enqueued_seq: null, time_admitted: null })
        .where(eq(Table.id, id))
        .run()
        .pipe(Effect.orDie)
      execution.wakes.length = 0
      yield* sessions.switchAgent({ sessionID: b.session.id, agent: Agent.ID.make("plain") })
      yield* eventually(service.row(id).pipe(Effect.map((row) => row?.state === "closed")))
      expect((yield* service.row(id))?.admitted).toBe("withdrawn")
      yield* service.afterRecovery(yield* service.boot)
      expect((yield* sessions.inbox(b.session.id)).some((item) => item.id === id)).toBe(false)
      expect(execution.wakes.filter((item) => item === b.session.id)).toHaveLength(0)
      expect(yield* notices(id, a.session.id, "unanswerable")).toHaveLength(1)
    }),
  ),
)

// R5, from the OE confirmation audit (2026-11-08T12-00, Appendix A). A first task's input promoted and then undone
// before the first-task step settles it, then a restart: promotion's projector already wrote `read` in native's own
// transaction, so boot sees an undone read task, closes it `closed (undo)` and never prompts it again. This corrects
// the frame check's undo-then-crash residual, which assumed the row would still read `pending`.
enabled.live("R5 a first task promoted then undone before its settlement is closed at boot, not prompted again", () =>
  withDir((home) =>
    withDir((other) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>()
        const prepare = yield* Deferred.make<void>()
        const settling = yield* Deferred.make<void>()
        const finish = yield* Deferred.make<void>()
        const gate = { armed: true, prompts: 0 }
        yield* SdkPlugins.Service.use((sdk) =>
          sdk.register({
            id: "audit.r5.undo",
            effect: (host) =>
              host.session
                .hook("prompt", (event) => {
                  if (!event.prompt.text.includes("R5-FIRST-UNDO")) return Effect.void
                  gate.prompts++
                  return Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(prepare)))
                })
                .pipe(Effect.asVoid),
          }),
        )
        const a = yield* party(yield* location(home, starting), "principal")
        yield* party(yield* location(other, starting), "principal")
        const service = yield* AcfInterlink.Service
        const sessions = yield* Session.Service
        const db = (yield* Database.Service).db
        const bus = yield* Bus.Service
        const messageID = yield* step(a.session.id, "principal")
        const sending = yield* call(
          a,
          "interlink",
          { kind: "task", target_project: other, agent: "principal", prompt: "R5-FIRST-UNDO" },
          { messageID, id: "undo-first" },
        ).pipe(Effect.forkChild)
        yield* Deferred.await(entered)
        const first = (yield* service.byCall({ sessionID: a.session.id, messageID, callID: "undo-first" }))!
        // One barrier before the first-task step's ordering section, outside both locks; later sections pass.
        yield* service.order({
          stopped: () => Effect.succeed(false),
          withLock: (effect) =>
            Effect.suspend(() => {
              if (!gate.armed) return effect
              gate.armed = false
              return Deferred.succeed(settling, undefined).pipe(
                Effect.andThen(Deferred.await(finish)),
                Effect.andThen(effect),
              )
            }),
        })
        yield* Effect.gen(function* () {
          yield* Deferred.succeed(prepare, undefined)
          yield* Deferred.await(settling)
          expect((yield* service.row(first.id))?.admitted).toBe("pending")
          expect((yield* sessions.inbox(first.recipient_session)).some((item) => item.id === first.id)).toBe(true)
          expect(yield* SessionInbox.promote(db, bus, first.recipient_session, "input")).toBe(1)
          expect((yield* service.row(first.id))?.admitted).toBe("read")
          yield* sessions.revert.stage({ sessionID: first.recipient_session, messageID: first.id, files: false })
          yield* sessions.revert.commit(first.recipient_session)
          yield* service.afterRecovery(yield* service.boot)
          const after = (yield* service.row(first.id))!
          expect(after.admitted).toBe("read")
          expect([after.state, after.reason]).toEqual(["closed", "undo"])
          expect((yield* sessions.inbox(first.recipient_session)).some((item) => item.id === first.id)).toBe(false)
          expect(gate.prompts).toBe(1)
        }).pipe(
          Effect.ensuring(
            Deferred.succeed(prepare, undefined).pipe(Effect.andThen(Deferred.succeed(finish, undefined))),
          ),
        )
        yield* Fiber.join(sending)
        expect(gate.prompts).toBe(1)
      }),
    ),
  ),
)

// R6, from the same audit: the positive side of Q3. A boot-finished user withdrawal counts the work done before the
// withdrawal and excludes work done after it, measured at the withdrawal's actual event position, which the projector
// stored in the owed value. A stored position of 0 (or any earlier one) loses the work before the close.
enabled.live("R6 a boot-finished withdrawal counts the work before its event and none after", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const where = yield* location(dir)
      const a = yield* party(where, "principal")
      const b = yield* party(where, "principal")
      const service = yield* AcfInterlink.Service
      const sessions = yield* Session.Service
      const db = (yield* Database.Service).db
      const bus = yield* Bus.Service
      const id = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "r6 task" }))
        .id as SessionMessage.ID
      const captured = { seq: 0 }
      yield* bus.project(SessionEvent.InboxCancelled, (event) =>
        Effect.sync(() => {
          if (event.data.inboxID === id) captured.seq = event.durable.seq
        }),
      )
      yield* db.run(sql.raw("CREATE TABLE audit_r6_owed (id TEXT NOT NULL, owed TEXT NOT NULL)")).pipe(Effect.orDie)
      yield* db
        .run(
          sql.raw(
            "CREATE TRIGGER audit_r6_copy AFTER UPDATE OF owed ON _acf_interlink WHEN NEW.owed IS NOT NULL BEGIN INSERT INTO audit_r6_owed VALUES (NEW.id, NEW.owed); END",
          ),
        )
        .pipe(Effect.orDie)
      const before = yield* step(b.session.id, "principal", "test/before-withdrawal")
      yield* endStep(b.session.id, before)
      yield* idle(b.session.id)
      yield* sessions.cancelInbox({ sessionID: b.session.id, inboxID: id })
      yield* eventually(service.row(id).pipe(Effect.map((row) => row?.owed === null && row.ends !== null)))
      const direct = (yield* service.row(id))!
      expect([direct.ends, direct.models]).toEqual([1, ["before-withdrawal"]])
      // Replay the projector's own retained value, as a lost subscriber step leaves it.
      yield* db
        .run(
          sql`UPDATE _acf_interlink SET owed = (SELECT owed FROM audit_r6_owed WHERE id = ${id}), ends = NULL, models = NULL WHERE id = ${id}`,
        )
        .pipe(Effect.orDie)
      expect(captured.seq).toBeGreaterThan(0)
      expect((yield* service.row(id))?.owed).toEqual({ type: "withdrawal", seq: captured.seq })
      const after = yield* step(b.session.id, "principal", "test/after-withdrawal")
      yield* endStep(b.session.id, after)
      yield* idle(b.session.id)
      yield* service.afterRecovery(yield* service.boot)
      const recovered = (yield* service.row(id))!
      expect([recovered.ends, recovered.models]).toEqual([1, ["before-withdrawal"]])
      expect(recovered.owed).toBeNull()
      expect(yield* notices(id, a.session.id, "closed")).toHaveLength(1)
    }),
  ),
)
