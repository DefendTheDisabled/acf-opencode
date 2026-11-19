// CP-ocp-103 slice A3, module side (§2.10, §2.14): the boot stage and its bound, lost admissions, decided notices, a
// new-session task a crash left before its session, and a malformed row that must not stall native delivery. The
// `process.ts` wiring is a late seam; these call the stage and the after-recovery step directly.
import { beforeEach, describe, expect } from "bun:test"
import { and, eq, sql } from "drizzle-orm"
import { Deferred, Effect, Fiber, Stream } from "effect"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionInboxTable } from "@opencode/core/session/sql"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import {
  call,
  configuration,
  disabled,
  enabled,
  eventually,
  execution,
  location,
  metadata,
  party,
  withDir,
  withSettings,
} from "./harness"

const Table = InterlinkSql.InterlinkTable
const unbounded = withSettings({ bootStageMs: -1 })

beforeEach(() => {
  execution.running.clear()
  execution.wakes.length = 0
  execution.interrupts.length = 0
  execution.hold = undefined
})

const rowOf = (id: string) =>
  Database.Service.use(({ db }) =>
    db
      .select()
      .from(Table)
      .where(eq(Table.id, id as SessionMessage.ID))
      .get()
      .pipe(Effect.orDie),
  )

const inbox = (sessionID: Session.ID) => Session.Service.use((sessions) => sessions.inbox(sessionID))

const texts = (sessionID: Session.ID) =>
  inbox(sessionID).pipe(
    Effect.map((items) =>
      items.flatMap((item) => (item.type === "synthetic" || item.type === "user" ? [item.payload.text] : [])),
    ),
  )

/** A crash after the row was written and before its admission: the inbox entry never existed. */
const loseAdmission = (recipient: Session.ID, id: string) =>
  Database.Service.use(({ db }) =>
    Effect.gen(function* () {
      yield* db
        .delete(SessionInboxTable)
        .where(and(eq(SessionInboxTable.id, id as SessionMessage.ID), eq(SessionInboxTable.session_id, recipient)))
        .run()
        .pipe(Effect.orDie)
      yield* db
        .update(Table)
        .set({ admitted: "pending", enqueued_seq: null, time_admitted: null })
        .where(eq(Table.id, id as SessionMessage.ID))
        .run()
        .pipe(Effect.orDie)
    }),
  )

const backdate = (id: string) =>
  Database.Service.use(({ db }) =>
    db
      .update(Table)
      .set({ time_created: sql`${Table.time_created} - 60000` })
      .where(eq(Table.id, id as SessionMessage.ID))
      .run()
      .pipe(Effect.orDie),
  )

describe("native Interlink, boot", () => {
  disabled.live("with no table the stage issues no query and is complete", () =>
    Effect.gen(function* () {
      const service = yield* AcfInterlink.Service
      const boot = yield* service.boot
      expect(boot.complete).toBe(true)
      expect(boot.wakes.size).toBe(0)
    }),
  )

  enabled.live("a lost admission is completed by the stage and woken only after recovery", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const id = metadata(yield* call(a, "interlink", { sessionID: b.session.id, prompt: "lost" })).id
        yield* loseAdmission(b.session.id, id)
        yield* backdate(id)
        execution.wakes.length = 0
        const service = yield* AcfInterlink.Service
        const boot = yield* service.boot
        expect(boot.complete).toBe(true)
        expect((yield* rowOf(id))!.admitted).toBe("admitted")
        expect((yield* inbox(b.session.id)).map((item) => item.id)).toContain(id as SessionMessage.ID)
        // Collected during the stage, before native recovery; woken after it.
        expect(execution.wakes).toHaveLength(0)
        expect([...boot.wakes]).toEqual([b.session.id])
        yield* service.afterRecovery(boot)
        expect(execution.wakes).toEqual([b.session.id])
      }),
    ),
  )

  enabled.live(
    "an input admitted or read before its row settled is settled from native presence, never admitted twice",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir)
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          const c = yield* party(where, "principal")
          const waiting = metadata(yield* call(a, "interlink", { sessionID: b.session.id, prompt: "waiting" })).id
          const read = metadata(yield* call(a, "interlink", { sessionID: c.session.id, prompt: "read" })).id
          const { db } = yield* Database.Service
          const bus = yield* Bus.Service
          const payloads = new Map([
            [waiting, (yield* rowOf(waiting))!.payload],
            [read, (yield* rowOf(read))!.payload],
          ])
          yield* SessionInbox.promote(db, bus, c.session.id, "input")
          expect((yield* rowOf(read))!.admitted).toBe("read")
          // A crash between native admission and the row's settle: the row still says pending, its payload kept.
          for (const id of [waiting, read])
            yield* db
              .update(Table)
              .set({
                admitted: "pending",
                payload: payloads.get(id)!,
                enqueued_seq: null,
                read_seq: null,
                time_admitted: null,
                time_read: null,
              })
              .where(eq(Table.id, id as SessionMessage.ID))
              .run()
              .pipe(Effect.orDie)
          yield* backdate(waiting)
          yield* backdate(read)
          const events: string[] = []
          const watch = yield* bus.subscribe([SessionEvent.InboxEnqueued]).pipe(
            Stream.runForEach((event) => Effect.sync(() => events.push(event.data.inboxID))),
            Effect.forkChild,
          )
          execution.wakes.length = 0
          const service = yield* AcfInterlink.Service
          const boot = yield* service.boot
          yield* Effect.sleep("20 millis")
          yield* Fiber.interrupt(watch)
          expect(boot.complete).toBe(true)
          expect(events).toEqual([])
          const settled = (yield* rowOf(waiting))!
          expect(settled.admitted).toBe("admitted")
          expect(settled.enqueued_seq).not.toBeNull()
          expect((yield* inbox(b.session.id)).filter((item) => item.id === waiting)).toHaveLength(1)
          expect((yield* rowOf(read))!.admitted).toBe("read")
          expect(yield* inbox(c.session.id)).toHaveLength(0)
          // The waiting input is woken by the ordinary wake rule; the read one is not.
          expect([...boot.wakes]).toEqual([b.session.id])
        }),
      ),
  )

  unbounded.live("a stage past its bound runs on without holding recovery; after recovery waits for it and wakes", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const id = metadata(yield* call(a, "interlink", { sessionID: b.session.id, prompt: "late" })).id
        yield* loseAdmission(b.session.id, id)
        yield* backdate(id)
        const service = yield* AcfInterlink.Service
        // A zero bound: boot returns at once and the stage it began runs on in its own fiber (MF-02); whether it has
        // reached the input yet is timing, so only its result after recovery is asserted.
        const boot = yield* service.boot
        expect(boot.complete).toBe(false)
        execution.wakes.length = 0
        yield* service.afterRecovery(boot)
        expect((yield* rowOf(id))!.admitted).toBe("admitted")
        expect(execution.wakes).toEqual([b.session.id])
      }),
    ),
  )

  // A stage past its bound can admit for a recipient that native recovery has already resumed. A live admission rings
  // an active execution's bell (`rows.ts` `wakeOrCollect`); boot collects instead, so the bell is rung after recovery.
  // Without it, a drain that already passed its last inbox check ends with the input unread (`bell.test.ts`).
  unbounded.live(
    "an input boot admits for an active recipient rings its bell after recovery, as live admission does",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir)
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          const id = metadata(yield* call(a, "interlink", { sessionID: b.session.id, prompt: "while resumed" })).id
          yield* loseAdmission(b.session.id, id)
          yield* backdate(id)
          const service = yield* AcfInterlink.Service
          // Native recovery resumed b while the stage ran on.
          execution.running.add(b.session.id)
          const boot = yield* service.boot
          execution.wakes.length = 0
          yield* service.afterRecovery(boot)
          expect((yield* rowOf(id))!.admitted).toBe("admitted")
          expect(execution.wakes).toEqual([b.session.id])
        }),
      ),
  )

  // Control for the case above: the wake rule's Stop exclusion still holds at boot, for an active or an idle recipient.
  // A Stop registers its intent only with attached return on (`subagent-job.ts` `stop`); off, it is a native interrupt
  // and a later input wakes the session, at boot as live.
  for (const state of ["active", "idle"] as const)
    enabled.live(`a Stop under way keeps a boot-admitted input stored without a wake (${state} recipient)`, () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, { ...configuration, experimental: { subagent_attached_return: true } })
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          yield* call(a, "interlink", { sessionID: b.session.id, prompt: "before the stop" })
          if (state === "active") execution.running.add(b.session.id)
          execution.hold = yield* Deferred.make<void>()
          const route = yield* SubagentJob.Service.use((jobs) => jobs.stop(b.session.id, { resume: false })).pipe(
            Effect.forkChild({ startImmediately: true }),
          )
          yield* eventually(Effect.sync(() => execution.interrupts.length === 1))
          execution.wakes.length = 0
          const service = yield* AcfInterlink.Service
          yield* service.afterRecovery({ complete: true, wakes: new Set([b.session.id]) })
          expect(execution.wakes).toEqual([])
          yield* Deferred.succeed(execution.hold, undefined)
          yield* Fiber.join(route)
        }),
      ),
    )

  enabled.live("decided notices a crash left unadmitted are admitted at boot; passive ones never wake", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const id = metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "t" })).id
        const service = yield* AcfInterlink.Service
        const closure = (yield* service.captureStop(b.session.id))!
        const decided = yield* closure.commit
        // The crash came before `notify`.
        for (const item of decided) yield* backdate(item.id)
        expect((yield* rowOf(id))!.state).toBe("stopped")
        execution.wakes.length = 0
        const boot = yield* service.boot
        expect((yield* texts(a.session.id)).some((item) => item.includes("stopped by the user"))).toBe(true)
        expect((yield* texts(b.session.id)).some((item) => item.includes("The user stopped this session"))).toBe(true)
        expect([...boot.wakes]).toEqual([a.session.id])
        yield* service.afterRecovery(boot)
        expect(execution.wakes).toEqual([a.session.id])
      }),
    ),
  )

  enabled.live("a new-session task a crash left before its session is created and admitted at boot", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        // Any send creates the table; then the crashed start's row, written before its session.
        yield* call(a, "interlink", { sessionID: b.session.id, prompt: "warm" })
        const { db } = yield* Database.Service
        const id = SessionMessage.ID.create()
        const sessionID = SessionSchema.ID.create()
        const prior = (yield* db.select().from(Table).all().pipe(Effect.orDie))[0]
        yield* db
          .insert(Table)
          .values({
            id,
            schema_version: InterlinkSql.SCHEMA_VERSION,
            kind: "task",
            sender_session: a.session.id,
            sender_message: prior.sender_message,
            sender_call: "call_crashed",
            sender_identity: prior.sender_identity,
            recipient_session: sessionID,
            created: true,
            payload: {
              ...prior.payload!,
              type: "user",
              text: "[Interlink task · from principal · task] \nstart over there",
              delivery: "queue",
              create: { location: where, agent: "principal" },
            },
            admitted: "pending",
            state: "open",
            followups: 0,
            time_created: Date.now() - 60000,
          })
          .run()
          .pipe(Effect.orDie)
        const service = yield* AcfInterlink.Service
        const boot = yield* service.boot
        const created = yield* Session.Service.use((sessions) => sessions.get(sessionID))
        expect(created.parentID).toBeUndefined()
        const row = (yield* rowOf(id))!
        expect(row.admitted).toBe("admitted")
        expect(row.created_at).not.toBeNull()
        expect((yield* inbox(sessionID)).map((item) => [item.id, item.type, item.delivery])).toEqual([
          [id, "user", "queue"],
        ])
        expect(boot.wakes.has(sessionID)).toBe(true)
      }),
    ),
  )

  enabled.live("a malformed Interlink row never stalls native delivery of the input with its ID (ISC 87)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        yield* call(a, "interlink", { sessionID: b.session.id, prompt: "warm" })
        const sessions = yield* Session.Service
        yield* sessions.synthetic({ sessionID: b.session.id, text: "native input", resume: false })
        const native = (yield* sessions.inbox(b.session.id)).find(
          (item) => item.type === "synthetic" && item.payload.text === "native input",
        )!
        const { db } = yield* Database.Service
        // A row with this ID whose JSON cannot be decoded.
        yield* db
          .run(
            sql`INSERT INTO _acf_interlink (id, schema_version, kind, recipient_session, created, payload, admitted, followups, time_created) VALUES (${native.id}, 1, 'message', ${b.session.id}, 0, 'not json {', 'admitted', 0, 0)`,
          )
          .pipe(Effect.orDie)
        // Promote everything waiting: the native input is delivered, and the projector's UPDATE decodes nothing.
        const bus = yield* Bus.Service
        while (((yield* SessionInbox.promote(db, bus, b.session.id, "input")) ?? 0) > 0) {}
        const delivered = yield* sessions.messages({ sessionID: b.session.id })
        expect(delivered.some((message) => message.id === native.id)).toBe(true)
        const status = yield* db
          .all<{ admitted: string }>(sql`SELECT admitted FROM _acf_interlink WHERE id = ${native.id}`)
          .pipe(Effect.orDie)
        expect(status[0].admitted).toBe("read")
      }),
    ),
  )
})
