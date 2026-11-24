import { describe, expect, spyOn, test } from "bun:test"
import { Effect, Exit, Layer, Schema } from "effect"
import { asc, eq, sql, type SQL } from "drizzle-orm"
import { Database as SQLite } from "bun:sqlite"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { DatabaseMigration } from "@opencode/core/database/migration"
import { V1Migration } from "@opencode/core/database/v1-migration"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionChangeLog } from "@opencode/core/session/change-log"
import { SessionBlob } from "@opencode/core/session/blob"
import { SessionStored } from "@opencode/core/session/stored"
import { SessionStore } from "@opencode/core/session/store"
import { BlobTable, SessionMessageTable, SessionPartTable, SessionTable } from "@opencode/core/session/sql"
import { EventTable } from "@opencode/core/event/sql"
import { SessionTransfer } from "@opencode/core/session/transfer"
import { SessionExecution } from "@opencode/core/session/execution"
import { Session } from "@opencode/core/session"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/schema/schema"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { Money } from "@opencode/schema/money"
import { Shell } from "@opencode/schema/shell"
import { Skill } from "@opencode/schema/skill"
import { Project as CoreProject } from "@opencode/core/project"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import path from "node:path"
import { testEffect } from "./lib/effect"
import { tmpdir } from "./fixture/tmpdir"
import { globalProjectNode } from "./lib/project"
import { promptLocationNode } from "./fixture/prompt-location"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Global.node, Database.node, Bus.node, SessionProjector.node, SessionStore.node]),
    [Bus.node.replace(Bus.configured({ persist: true }))],
  ),
)
const id = Session.ID.make("ses_changes")
const directory = AbsolutePath.make("C:/cp079")
const model = { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }
const agent = Agent.ID.make("build")
const tokens = { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } }
const cost = Money.USD.make(0)
const error = { type: "unknown" as const, message: "fixture" }
const observe = <T extends object>(value: T, before: (query: object) => Effect.Effect<void>): T =>
  new Proxy(value, {
    get(target, key) {
      // oxlint-disable-next-line no-restricted-globals -- Proxy forwarding: the property is chosen at run time.
      const method = Reflect.get(target, key, target)
      if (typeof method !== "function") return method
      return (...args: unknown[]) => {
        const result = method.apply(target, args)
        if (key === "all") return before(target).pipe(Effect.andThen(result))
        return result &&
          typeof result === "object" &&
          (typeof result.all === "function" || typeof result.from === "function")
          ? observe(result, before)
          : result
      }
    },
  })
const seed = Effect.fn(function* (sessionID = id) {
  const db = (yield* Database.Service).db
  const bus = yield* Bus.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
    .onConflictDoNothing()
    .run()
  yield* bus.publish(SessionEvent.Created, {
    sessionID,
    projectID: Project.ID.global,
    location: { directory },
    slug: "same",
    version: "fixture",
  })
  return { db, bus, store: yield* SessionStore.Service }
})
type Replica = { revision?: string; rows: Map<string, { seq: number; message: SessionMessage.Info }> }
const check = Effect.fn(function* (replica: Replica, sessionID = id) {
  const store = yield* SessionStore.Service
  const db = (yield* Database.Service).db
  const result = yield* store.changes({ sessionID, after: replica.revision })
  if (result.reset) replica.rows.clear()
  for (const entry of result.entries) replica.rows.set(entry.message.id, entry)
  const actual = Array.from(replica.rows.values()).sort((a, b) => a.seq - b.seq)
  expect(actual.map((entry) => entry.message)).toEqual(yield* store.messages({ sessionID, order: "asc" }))
  expect(actual.map((entry) => entry.seq)).toEqual(
    (yield* db
      .select({ seq: SessionMessageTable.seq })
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.session_id, sessionID))
      .orderBy(asc(SessionMessageTable.seq))
      .all()).map((row) => row.seq),
  )
  replica.revision = result.revision
  return result
})

describe("S14 changes", () => {
  it.effect("Q-AO capture before a bounded page preserves a later insert and an earlier-row update", () =>
    Effect.gen(function* () {
      const { bus, store } = yield* seed()
      const assistantMessageID = SessionMessage.ID.make("msg_qao_earlier")
      yield* bus.publish(SessionEvent.Step.Started, { sessionID: id, assistantMessageID, agent, model, started: 0 })
      yield* bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "unchanged row" })
      const captured = yield* store.changesRevision({ sessionID: id })
      const page = yield* store.messages({ sessionID: id, order: "asc", afterSeq: -1, limit: 1 })
      expect(page.map((message) => message.id)).toEqual([assistantMessageID])
      const inserted = yield* bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "inserted after capture" })
      yield* bus.publish(SessionEvent.Step.Ended, {
        sessionID: id,
        assistantMessageID,
        finish: "stop",
        cost,
        tokens,
      })
      const changed = yield* store.changes({ sessionID: id, after: captured.revision })
      expect(changed.reset).toBe(false)
      expect(changed.entries.map((entry) => entry.message.id)).toEqual([
        assistantMessageID,
        SessionMessage.ID.fromEvent(inserted.id),
      ])
      expect(changed.entries[0].message).not.toEqual(page[0])
      expect((yield* store.messages({ sessionID: id })).find((message) => message.id === assistantMessageID)).toEqual(
        changed.entries[0].message,
      )
    }),
  )

  it.effect("Q-AO capture resets after a native revert removes a row", () =>
    Effect.gen(function* () {
      const { bus, store } = yield* seed()
      const boundary = yield* bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "boundary" })
      const removed = yield* bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "remove this row" })
      const captured = yield* store.changesRevision({ sessionID: id })
      yield* bus.publish(SessionEvent.RevertEvent.Committed, {
        sessionID: id,
        to: SessionMessage.ID.fromEvent(boundary.id),
      })
      const changed = yield* store.changes({ sessionID: id, after: captured.revision })
      expect(changed.reset).toBe(true)
      expect(changed.entries.map((entry) => entry.message.id)).not.toContain(SessionMessage.ID.fromEvent(removed.id))
    }),
  )

  it.effect("Q-AO capture equals the full changes revision at the same completed-import state", () =>
    Effect.gen(function* () {
      const { bus, store } = yield* seed()
      yield* bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "existing" })
      const captured = yield* store.changesRevision({ sessionID: id })
      const full = yield* store.changes({ sessionID: id })
      expect(captured).toEqual({ revision: full.revision })
      expect(JSON.parse(captured.revision).imported).toBe(true)
      expect(yield* store.changes({ sessionID: id, after: captured.revision })).toEqual({
        revision: captured.revision,
        reset: false,
        entries: [],
      })
    }),
  )

  it.effect("Q-AO missing-session capture gives the same NotFoundError as changes", () =>
    Effect.gen(function* () {
      const { store } = yield* seed()
      const sessionID = Session.ID.make("ses_qao_missing")
      const captured = yield* store.changesRevision({ sessionID }).pipe(Effect.flip)
      const full = yield* store.changes({ sessionID }).pipe(Effect.flip)
      expect(captured).toBeInstanceOf(Session.NotFoundError)
      expect(captured).toMatchObject({ _tag: full._tag, sessionID: full.sessionID })
    }),
  )

  it.effect("Q-AO handmade, wrong-life and wrong-nonce cursors still reset", () =>
    Effect.gen(function* () {
      const { bus, store } = yield* seed()
      yield* bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "baseline" })
      const captured = yield* store.changesRevision({ sessionID: id })
      const token = JSON.parse(captured.revision)
      for (const after of [
        String(token.seq),
        JSON.stringify({ seq: token.seq }),
        JSON.stringify({ ...token, life: "wrong-life" }),
        JSON.stringify({ ...token, nonce: "wrong-nonce" }),
      ]) {
        const changed = yield* store.changes({ sessionID: id, after })
        expect(changed.reset).toBe(true)
        expect(changed.entries).toHaveLength(1)
      }
      expect((yield* store.changes({ sessionID: id, after: captured.revision })).reset).toBe(false)
    }),
  )

  it.effect("Q-AO capture constructs no message-row select, while the full baseline does", () =>
    Effect.gen(function* () {
      const { db, bus, store } = yield* seed()
      yield* bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "nonempty baseline" })
      const reads = { messages: 0 }
      const select = db.select
      const stub = spyOn(db, "select").mockImplementation(
        (...args: unknown[]) =>
          // oxlint-disable-next-line no-restricted-globals -- One stand-in for every overload of select forwards its arguments as given.
          new Proxy(Reflect.apply(select, db, args), {
            get(target, key) {
              // oxlint-disable-next-line no-restricted-globals -- Proxy forwarding: the property is chosen at run time.
              const method = Reflect.get(target, key, target)
              if (key !== "from" || typeof method !== "function") return method
              return (table: unknown) => {
                if (table === SessionMessageTable) reads.messages++
                return method.call(target, table)
              }
            },
          }),
      )
      yield* Effect.gen(function* () {
        const full = yield* store.changes({ sessionID: id })
        expect(full.entries).toHaveLength(1)
        expect(reads.messages).toBeGreaterThan(0)
        reads.messages = 0
        expect(yield* store.changesRevision({ sessionID: id })).toEqual({ revision: full.revision })
        expect(reads.messages).toBe(0)
      }).pipe(Effect.ensuring(Effect.sync(() => stub.mockRestore())))
    }),
  )

  it.effect("Q-AO incomplete migration captures retain fresh tickets and always reset", () =>
    Effect.gen(function* () {
      const { store } = yield* seed()
      const stub = spyOn(V1Migration, "status").mockImplementation(() => Effect.succeed({ status: "required" }))
      yield* Effect.gen(function* () {
        const first = yield* store.changesRevision({ sessionID: id })
        const second = yield* store.changesRevision({ sessionID: id })
        expect(first.revision).not.toBe(second.revision)
        expect(JSON.parse(first.revision).imported).toBe(false)
        expect((yield* store.changes({ sessionID: id, after: first.revision })).reset).toBe(true)
      }).pipe(Effect.ensuring(Effect.sync(() => stub.mockRestore())))
    }),
  )

  it.effect("T14.1/3/5 first, empty, unchanged, malformed, foreign and future cursors", () =>
    Effect.gen(function* () {
      const { db, bus, store } = yield* seed()
      const replica: Replica = { rows: new Map() }
      const first = yield* check(replica)
      expect(first.reset).toBe(true)
      expect(first.entries).toEqual([])
      expect(JSON.parse(first.revision).seq).toBe(yield* Bus.latestSequence(db, id))
      expect(yield* check(replica)).toEqual({ ...first, reset: false })
      for (const after of [
        "not-json",
        "{}",
        JSON.stringify({ ...JSON.parse(first.revision), seq: 999 }),
        JSON.stringify({ ...JSON.parse(first.revision), seq: 0.5 }),
      ]) {
        expect((yield* store.changes({ sessionID: id, after })).reset).toBe(true)
      }
      yield* bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "new" })
      expect((yield* check(replica)).entries).toHaveLength(1)
      expect((yield* check(replica)).entries).toHaveLength(0)
      const foreign = Session.ID.make("ses_foreign")
      yield* seed(foreign)
      yield* bus.publish(SessionEvent.Synthetic, { sessionID: foreign, text: "foreign" })
      yield* db.run(sql`DELETE FROM _acf_session_history`)
      const a = yield* store.changes({ sessionID: id })
      const b = yield* store.changes({ sessionID: foreign })
      expect(JSON.parse(a.revision).seq).toBe(JSON.parse(b.revision).seq)
      expect((yield* store.changes({ sessionID: foreign, after: a.revision })).reset).toBe(true)
      expect(yield* db.all(sql`SELECT * FROM _acf_session_history`)).toEqual([])
      expect(
        Exit.isFailure(yield* store.changes({ sessionID: Session.ID.make("ses_missing") }).pipe(Effect.exit)),
      ).toBe(true)
    }),
  )

  it.effect("T14.2/6/7 real durable writer matrix, event classification and random replica induction", () =>
    Effect.gen(function* () {
      const { bus } = yield* seed()
      const assistantMessageID = SessionMessage.ID.make("msg_assistant")
      const base = { sessionID: id, assistantMessageID }
      const tool = { ...base, id: "call_fixture" }
      const shell = Shell.Info.make({
        id: Shell.ID.make("sh_fixture"),
        status: "running",
        command: "echo fixture",
        cwd: directory,
        shell: "fixture",
        file: "fixture.out",
        metadata: {},
        time: { started: 0 },
      })
      const matrix: Bus.PublishInput[] = [
        [
          SessionEvent.InboxEnqueued,
          {
            sessionID: id,
            inboxID: SessionMessage.ID.make("msg_prompt"),
            item: { type: "user", delivery: "steer", payload: { text: "prompt" } },
          },
        ],
        [SessionEvent.InboxDelivered, { sessionID: id, inboxID: SessionMessage.ID.make("msg_prompt") }],
        [SessionEvent.Synthetic, { sessionID: id, text: "before" }],
        [
          SessionEvent.Skill.Activated,
          { sessionID: id, id: Skill.ID.make("fixture"), name: Skill.Name.make("fixture"), text: "skill" },
        ],
        [SessionEvent.InstructionsUpdated, { sessionID: id, delta: {}, text: "instructions", metadata: {} }],
        [SessionEvent.InstructionsRebaselined, { sessionID: id }],
        [SessionEvent.InstructionsRefreshed, { sessionID: id }],
        [SessionEvent.AgentSelected, { sessionID: id, agent }],
        [SessionEvent.ModelSelected, { sessionID: id, model }],
        [SessionEvent.Moved, { sessionID: id, location: { directory }, projectID: Project.ID.global }],
        [SessionEvent.Step.Started, { ...base, agent, model, started: 0 }],
        [SessionEvent.Step.Streamed, base],
        [SessionEvent.Text.Started, { ...base, ordinal: 0 }],
        [SessionEvent.Text.Ended, { ...base, ordinal: 0, text: "old" }],
        [SessionEvent.Reasoning.Started, { ...base, ordinal: 1 }],
        [SessionEvent.Reasoning.Ended, { ...base, ordinal: 1, text: "fixture" }],
        [SessionEvent.Tool.Input.Started, { ...tool, name: "fixture" }],
        [SessionEvent.Tool.Input.Ended, { ...tool, text: "{}" }],
        [SessionEvent.Tool.Called, { ...tool, input: {}, executed: true }],
        [SessionEvent.Step.Failed, { ...base, error }],
        [SessionEvent.Step.Started, { ...base, agent, model, started: 1 }],
        [
          SessionEvent.Step.Started,
          { sessionID: id, assistantMessageID: SessionMessage.ID.make("msg_newer"), agent, model, started: 2 },
        ],
        [SessionEvent.Tool.Success, { ...tool, content: [{ type: "text", text: "late result" }], executed: true }],
        [SessionEvent.Tool.Input.Started, { ...tool, id: "failed", name: "fixture" }],
        [SessionEvent.Tool.Input.Ended, { ...tool, id: "failed", text: "{}" }],
        [SessionEvent.Tool.Called, { ...tool, id: "failed", input: {}, executed: true }],
        [SessionEvent.Tool.Failed, { ...tool, id: "failed", error, executed: true }],
        [SessionEvent.MessageContentUpdated, { sessionID: id, messageID: assistantMessageID, content: [] }],
        [SessionEvent.RetryScheduled, { ...base, attempt: 1, at: 1, error }],
        [SessionEvent.Step.Ended, { ...base, finish: "stop", cost, tokens }],
        [SessionEvent.Shell.Started, { sessionID: id, shell }],
        [
          SessionEvent.Shell.Ended,
          {
            sessionID: id,
            shell: { ...shell, status: "exited", time: { started: 0, completed: 1 } },
            output: { output: "done", cursor: 4, size: 4, truncated: false },
          },
        ],
        [SessionEvent.Compaction.Started, { sessionID: id, reason: "auto" }],
        [SessionEvent.Compaction.RetryScheduled, { sessionID: id, attempt: 1, at: 1, error }],
        [SessionEvent.Compaction.Failed, { sessionID: id, reason: "auto", error }],
        [SessionEvent.Compaction.Started, { sessionID: id, reason: "auto" }],
        [SessionEvent.Compaction.Ended, { sessionID: id, reason: "auto", model, text: "summary", cost, tokens }],
        [SessionEvent.Execution.Succeeded, { sessionID: id }],
        [SessionEvent.Execution.Failed, { sessionID: id, error }],
        [SessionEvent.Execution.Interrupted, { sessionID: id, reason: "user" }],
      ]
      const noRows = [
        "session.renamed",
        "session.metadata.updated",
        "session.permissions",
        "session.viewed",
        "session.archived",
        "session.unarchived",
        "session.usage.recorded",
        "session.inbox.enqueued",
        "session.inbox.cancelled",
        "session.inbox.delivery.changed",
        "session.execution.started",
        "session.revert.staged",
        "session.revert.cleared",
      ]
      const lifecycle = [
        SessionEvent.Created.type,
        SessionEvent.Forked.type,
        SessionEvent.Deleted.type,
        SessionEvent.RevertEvent.Committed.type,
      ]
      expect(Array.from(new Set([...matrix.map(([event]) => event.type), ...noRows, ...lifecycle])).sort()).toEqual(
        SessionEvent.DurableDefinitions.map((event) => event.type).sort(),
      )
      const replica: Replica = { rows: new Map() }
      yield* check(replica)
      for (const [definition, data] of matrix) {
        yield* bus.publish(definition, data)
        yield* check(replica)
        if (definition === SessionEvent.Tool.Success)
          expect(JSON.stringify(replica.rows.get(assistantMessageID))).toContain("late result")
      }
      yield* bus.publish(SessionEvent.InstructionsUpdated, { sessionID: id, delta: {}, text: "refresh retires this" })
      const refreshed = (yield* check(replica)).entries[0].message.id
      yield* bus.publish(SessionEvent.InstructionsRefreshed, { sessionID: id })
      expect(
        (yield* check(replica)).entries.find((row) => row.message.id === refreshed)?.message.metadata,
      ).toHaveProperty("instructionsRebaselined")
      yield* bus.publish(SessionEvent.InstructionsUpdated, { sessionID: id, delta: {}, text: "undo this marker" })
      const instruction = (yield* check(replica)).entries[0].message.id
      yield* bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "revert boundary" })
      const boundary = (yield* check(replica)).entries[0].message.id
      yield* bus.publish(SessionEvent.InstructionsRebaselined, { sessionID: id })
      expect((yield* check(replica)).entries.some((row) => row.message.id === instruction)).toBe(true)
      const life = JSON.parse(replica.revision!).life
      yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: id, to: boundary })
      const reset = yield* check(replica)
      expect(reset.reset).toBe(true)
      expect(JSON.parse(reset.revision).life).toBe(life)
      expect(reset.entries.find((row) => row.message.id === instruction)?.message.metadata).not.toHaveProperty(
        "instructionsRebaselined",
      )
      const random = { value: 79 }
      for (const index of Array.from({ length: 8 }, (_, index) => index)) {
        random.value = (Math.imul(random.value, 1664525) + 1013904223) >>> 0
        if (index % 4 === 3) {
          const last = (yield* (yield* SessionStore.Service).messages({ sessionID: id, order: "asc" })).at(-1)!
          yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: id, to: last.id })
        } else
          for (const [definition, data] of (random.value % 3
            ? matrix
            : [[SessionEvent.Synthetic, { sessionID: id, text: String(index) }]]) as Bus.PublishInput[]) {
            const input: Record<string, unknown> = { ...(data as Record<string, unknown>) }
            for (const key of ["assistantMessageID", "messageID", "inboxID"]) {
              if (typeof input[key] === "string") input[key] = SessionMessage.ID.make(`${input[key]}_${index}`)
            }
            yield* bus.publish(definition, input)
            yield* check(replica)
          }
        yield* check(replica)
      }
    }),
  )

  it.effect("T14.4/8/13 gapped batch fork, next insert, live-cleanup negative and absent cleanup positive", () =>
    Effect.gen(function* () {
      const { db, bus, store } = yield* seed()
      yield* Bus.reserveSequence(db, id, 40)
      yield* bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "prefix" })
      yield* bus.publish(SessionEvent.Renamed, { sessionID: id, title: "gap" })
      yield* bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "boundary" })
      const rows = yield* store.messages({ sessionID: id, order: "asc" })
      const child = Session.ID.make("ses_child")
      yield* bus.publishAll([
        [SessionEvent.Forked, { sessionID: child, parentID: id, boundary: { type: "through", messageID: rows[1].id } }],
      ])
      expect(yield* Bus.latestSequence(db, child)).toBe(43)
      const replica: Replica = { rows: new Map() }
      const inherited = yield* check(replica, child)
      expect(inherited.entries.map((entry) => entry.seq)).toEqual([41, 43])
      expect(JSON.parse(inherited.revision).life).not.toBe("initial")
      expect(JSON.parse(inherited.revision).life).not.toBe(
        JSON.parse((yield* store.changes({ sessionID: id })).revision).life,
      )
      expect((yield* check(replica, child)).entries).toEqual([])
      yield* bus.publish(SessionEvent.Synthetic, { sessionID: child, text: "after" })
      expect((yield* check(replica, child)).entries.map((entry) => entry.seq)).toEqual([44])
      const before = yield* Bus.latestSequence(db, child)
      const events = yield* db.select().from(EventTable).where(eq(EventTable.aggregate_id, child)).all()
      yield* bus.remove(child)
      expect(yield* Bus.latestSequence(db, child)).toBe(before)
      expect(yield* db.select().from(EventTable).where(eq(EventTable.aggregate_id, child)).all()).toEqual(events)
      const boundary = (yield* store.messages({ sessionID: child, order: "asc" }))[1].id
      yield* SessionChangeLog.updated(db, child, [boundary], before)
      expect(yield* db.all(sql`SELECT id FROM _acf_message_update WHERE id=${boundary}`)).toHaveLength(1)
      yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: child, to: boundary })
      expect((yield* check(replica, child)).reset).toBe(true)
      expect(yield* db.all(sql`SELECT id FROM _acf_message_update WHERE id=${boundary}`)).toEqual([])
      yield* bus.publish(SessionEvent.Deleted, { sessionID: child })
      yield* bus.remove(child)
      expect(yield* Bus.latestSequence(db, child)).toBe(-1)
      expect(yield* db.all(sql`SELECT * FROM _acf_session_history WHERE session_id=${child}`)).toEqual([])
      yield* Bus.reserveSequence(db, "non-session", 3)
      yield* bus.remove("non-session")
      expect(yield* Bus.latestSequence(db, "non-session")).toBe(-1)
    }),
  )

  it.effect("T14.5/14 decoding and stamp failure are visible and roll back single and batch writes", () =>
    Effect.gen(function* () {
      const { db, bus, store } = yield* seed()
      const assistantMessageID = SessionMessage.ID.make("msg_failure")
      yield* bus.publish(SessionEvent.Step.Started, { sessionID: id, assistantMessageID, agent, model, started: 0 })
      const original = yield* store.changes({ sessionID: id })
      const sequence = yield* Bus.latestSequence(db, id)
      const events = yield* db.select().from(EventTable).all()
      const notified: string[] = []
      yield* bus.listen((event) =>
        Effect.sync(() => {
          notified.push(event.type)
        }),
      )
      yield* db.run(
        sql`CREATE TRIGGER fail_stamp BEFORE INSERT ON _acf_message_update BEGIN SELECT RAISE(ABORT, 'stamp fixture'); END`,
      )
      const input = { sessionID: id, messageID: assistantMessageID, content: [] }
      for (const write of [
        bus.publish(SessionEvent.MessageContentUpdated, input).pipe(Effect.asVoid),
        bus.publishAll([[SessionEvent.MessageContentUpdated, input]]).pipe(Effect.asVoid),
      ]) {
        expect(Exit.isFailure(yield* write.pipe(Effect.exit))).toBe(true)
        expect(yield* Bus.latestSequence(db, id)).toBe(sequence)
        expect(yield* store.changes({ sessionID: id })).toEqual(original)
        expect(yield* db.select().from(EventTable).all()).toEqual(events)
        expect(yield* db.all(sql`SELECT * FROM _acf_message_update`)).toEqual([])
        expect(notified).toEqual([])
      }
      yield* db.run(sql`DROP TRIGGER fail_stamp`)
      yield* db
        .update(SessionMessageTable)
        .set({ data: sql`'{}'` })
        .where(eq(SessionMessageTable.id, assistantMessageID))
        .run()
      expect(Exit.isFailure(yield* store.changes({ sessionID: id }).pipe(Effect.exit))).toBe(true)
      yield* db.run(
        sql`CREATE TRIGGER fail_generation BEFORE INSERT ON _acf_session_history BEGIN SELECT RAISE(ABORT, 'generation fixture'); END`,
      )
      const missing = Session.ID.make("ses_rolled_back")
      expect(
        Exit.isFailure(
          yield* bus
            .publish(SessionEvent.Created, {
              sessionID: missing,
              projectID: Project.ID.global,
              location: { directory },
              slug: "same",
              version: "fixture",
            })
            .pipe(Effect.exit),
        ),
      ).toBe(true)
      expect(yield* db.select().from(SessionTable).where(eq(SessionTable.id, missing)).get()).toBeUndefined()
      expect(yield* Bus.latestSequence(db, missing)).toBe(-1)
      yield* db.run(sql`DROP TRIGGER fail_generation`)
      yield* db.run(sql`DROP TABLE _acf_message_update`)
      yield* db.run(sql`PRAGMA query_only=ON`)
      expect(
        Exit.isFailure(yield* Layer.build(Layer.effectDiscard(SessionChangeLog.ensure(db))).pipe(Effect.exit)),
      ).toBe(true)
      yield* db.run(sql`PRAGMA query_only=OFF`)
    }),
  )

  it.effect("T14.5c/d incomplete phases never reuse revisions; another database issuer always resets", () =>
    Effect.gen(function* () {
      const { db, store } = yield* seed()
      const completed = yield* store.changes({ sessionID: id })
      for (const phase of [
        { status: "required" },
        { status: "running", progress: { label: "fixture" } },
        { status: "error", error: "fixture" },
      ] as const) {
        const stub = spyOn(V1Migration, "status").mockImplementation(() => Effect.succeed(phase))
        yield* Effect.gen(function* () {
          const a = yield* store.changes({ sessionID: id, after: completed.revision })
          const b = yield* store.changes({ sessionID: id, after: a.revision })
          expect(a.reset).toBe(true)
          expect(b.reset).toBe(true)
          expect(a.revision).not.toBe(b.revision)
          stub.mockRestore()
          expect((yield* store.changes({ sessionID: id, after: b.revision })).reset).toBe(true)
        }).pipe(Effect.ensuring(Effect.sync(() => stub.mockRestore())))
      }
      const other = new Proxy(db, {})
      expect((yield* SessionChangeLog.read(other, id, completed.revision))?.reset).toBe(true)
      expect((yield* store.changes({ sessionID: id, after: completed.revision })).reset).toBe(false)
    }),
  )

  it.effect("T14.10 split plans reject OR's confusable full-session scan and keep zero delta empty at scale", () =>
    Effect.gen(function* () {
      const { db, store } = yield* seed()
      const bus = yield* Bus.Service
      for (const count of [1000, 20000]) {
        yield* db.delete(SessionMessageTable).where(eq(SessionMessageTable.session_id, id)).run()
        yield* db.run(sql`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<${count})
      INSERT INTO session_message(id,session_id,type,seq,time_created,time_updated,data)
      SELECT 'msg_'||x,${id},'synthetic',x,0,0,'{"text":"fixture","time":{"created":0}}' FROM n`)
        yield* Bus.reserveSequence(db, id, count)
        const first = yield* store.changes({ sessionID: id })
        expect(first.entries).toHaveLength(count)
        expect((yield* store.changes({ sessionID: id, after: first.revision })).entries).toEqual([])
        const queries: SQL[] = []
        const watched = observe(db, (query) =>
          Effect.sync(() => {
            if (!("getSQL" in query) || typeof query.getSQL !== "function") throw new Error("Observed read without SQL")
            queries.push(query.getSQL())
          }),
        )
        const initial = (yield* SessionChangeLog.read(watched, id))!
        queries.length = 0
        expect((yield* SessionChangeLog.read(watched, id, initial.revision))?.rows).toEqual([])
        expect(queries).toHaveLength(2)
        const actual = yield* Effect.forEach(queries, (query) =>
          db
            .all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${query}`)
            .pipe(Effect.map((rows) => rows.map((row) => row.detail).join("\n"))),
        )
        expect(actual[0]).toContain("session_id=? AND seq>?")
        expect(actual[1]).toContain("session_id=? AND seq>?")
        expect(actual[1]).toMatch(/\(id=\?\)/)
        const plan = (statement: string) =>
          db
            .all<{ detail: string }>(sql.raw(`EXPLAIN QUERY PLAN ${statement}`))
            .pipe(Effect.map((rows) => rows.map((row) => row.detail).join("\n")))
        const bad = yield* plan(
          "SELECT * FROM session_message WHERE session_id='ses_changes' AND (seq>20000 OR id IN (SELECT id FROM _acf_message_update WHERE session_id='ses_changes' AND seq>20000))",
        )
        expect(bad.split("\n")[0]).not.toContain("seq>?")
        const assistantMessageID = SessionMessage.ID.make("msg_scale")
        yield* bus.publish(SessionEvent.Step.Started, { sessionID: id, assistantMessageID, agent, model, started: 0 })
        const inserted = yield* store.changes({ sessionID: id, after: first.revision })
        expect(inserted.entries).toHaveLength(1)
        yield* bus.publish(SessionEvent.MessageContentUpdated, {
          sessionID: id,
          messageID: assistantMessageID,
          content: [],
        })
        const changed = yield* store.changes({ sessionID: id, after: inserted.revision })
        expect(changed.entries).toHaveLength(1)
        expect(changed.entries[0].seq).toBe(inserted.entries[0].seq)
      }
      yield* DatabaseMigration.apply(db)
      yield* SessionChangeLog.ensure(db)
      expect(yield* db.all(sql`PRAGMA foreign_key_check`)).toEqual([])
    }),
  )
})

test("T14.9 actual S14 read holds one snapshot across an independently connected commit", async () => {
  await using tmp = await tmpdir("cp079-snapshot-")
  const filename = path.join(tmp.path, "snapshot.db")
  const graph = AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, SessionProjector.node, SessionStore.node]),
    [
      Database.node.replace(Database.configured({ path: filename })),
      Bus.node.replace(Bus.configured({ persist: true })),
    ],
  )
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { db, bus } = yield* seed()
        yield* bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "before" })
        const writer = new SQLite(filename)
        const gate = { armed: false }
        const watched = observe(db, () => {
          if (!gate.armed) return Effect.void
          gate.armed = false
          return Effect.sync(() => {
            writer
              .transaction(() => {
                writer.run("INSERT INTO session_message VALUES ('msg_concurrent','ses_changes','synthetic',2,0,0,?)", [
                  JSON.stringify({ text: "concurrent", time: { created: 0 } }),
                ])
                writer.run("UPDATE event_sequence SET seq=2 WHERE aggregate_id='ses_changes'")
              })
              .immediate()
          })
        })
        yield* Effect.gen(function* () {
          const before = (yield* SessionChangeLog.read(watched, id))!
          gate.armed = true
          const during = (yield* SessionChangeLog.read(watched, id, before.revision))!
          expect(gate.armed).toBe(false)
          expect(during.revision).toBe(before.revision)
          expect(during.rows).toEqual([])
          const after = (yield* SessionChangeLog.read(watched, id, during.revision))!
          expect(after.reset).toBe(false)
          expect(after.rows.map((row) => row.id)).toEqual([SessionMessage.ID.make("msg_concurrent")])
        }).pipe(Effect.ensuring(Effect.sync(() => writer.close())))
      }).pipe(Effect.provide(graph)),
    ),
  )
})

test("T14.9b S14 copies part-backed media under the revision snapshot, not after its commit", async () => {
  await using tmp = await tmpdir("m0-parts-snapshot-")
  const filename = path.join(tmp.path, "parts.db")
  const graph = AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, SessionProjector.node, SessionStore.node]),
    [
      Database.node.replace(Database.configured({ path: filename })),
      Bus.node.replace(Bus.configured({ persist: true })),
    ],
  )
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { db, bus, store } = yield* seed()
        const messageID = SessionMessage.ID.make("msg_parts_snapshot")
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID: id, assistantMessageID: messageID, agent, model, started: 0,
        })
        const bytes = Buffer.from("old part media")
        const hash = SessionBlob.hashBytes(bytes)
        const part = (uri: string): (typeof SessionPartTable.$inferInsert)["data"] => ({
          type: "tool" as const, id: "shot", name: "screenshot", executed: true as const,
          state: { status: "completed" as const, input: {}, content: [{ type: "file" as const, uri, mime: "image/png" }] },
          time: { created: 0, ran: 0, completed: 0 },
        })
        yield* db.insert(BlobTable).values({ hash, mime: "image/png", bytes: bytes.length, data: bytes }).run()
        yield* db.insert(SessionPartTable).values({
          message_id: messageID, session_id: id, ordinal: 0, type: "tool", call_id: "shot",
          time_created: 0, time_updated: 0, data: part(SessionStored.ref(hash)),
        }).run()
        const before = yield* store.changes({ sessionID: id })
        const writer = new SQLite(filename)
        const gate = { armed: false, writes: 0 }
        const watched = observe(db, () => {
          if (!gate.armed) return Effect.void
          gate.armed = false
          return Effect.sync(() => {
            writer.transaction(() => {
              writer.run("UPDATE session_part SET data=? WHERE message_id=?", [
                JSON.stringify(part("data:image/png;base64,bmV3IHBhcnQgbWVkaWE=")), messageID,
              ])
              // A compatible writer has retired the old ref. Its deletion must not leak into this older read.
              writer.run("DELETE FROM blob WHERE hash=?", [hash])
              const next = JSON.parse(before.revision).seq + 1
              writer.run("UPDATE event_sequence SET seq=? WHERE aggregate_id=?", [next, id])
              writer.run("INSERT INTO _acf_message_update(id,session_id,seq) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET seq=excluded.seq", [messageID, id, next])
            }).immediate()
            gate.writes++
          })
        })
        yield* Effect.gen(function* () {
          // The observing DB proxy has its own issuer scope; compare revisions through that same reader.
          const revision = (yield* SessionChangeLog.read(watched, id))!.revision
          gate.armed = true
          const during = (yield* SessionChangeLog.read(watched, id))!
          expect(gate.writes).toBe(1)
          expect(during.revision).toBe(revision)
          expect(during.rows).toMatchObject([{ data: { content: [part(`data:image/png;base64,${bytes.toString("base64")}`)] } }])
          const after = (yield* SessionChangeLog.read(watched, id, during.revision))!
          expect(after.reset).toBe(false)
          expect(after.revision).not.toBe(during.revision)
          expect(after.rows).toHaveLength(1)
          expect(after.rows[0]).toMatchObject({ data: { content: [part("data:image/png;base64,bmV3IHBhcnQgbWVkaWE=")] } })
          const decoded = (yield* store.changes({ sessionID: id })).entries[0].message
          expect(Schema.encodeSync(SessionMessage.Info)(decoded)).toMatchObject({ content: [part("data:image/png;base64,bmV3IHBhcnQgbWVkaWE=")] })
          expect(yield* db.select().from(BlobTable).all()).toEqual([])
        }).pipe(Effect.ensuring(Effect.sync(() => writer.close())))
      }).pipe(Effect.provide(graph)),
    ),
  )
})

const native = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      Session.node,
      SessionTransfer.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      CoreProject.node.replace(globalProjectNode),
      LocationServiceMap.node.replace(promptLocationNode),
      SessionExecution.node.replace(SessionExecution.noopLayer),
    ],
  ),
)
native.live("T14.5 deletion between the outer existence check and S14 snapshot fails, never empty success", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const store = yield* SessionStore.Service
    const bus = yield* Bus.Service
    const session = yield* sessions.create({ location: { directory } })
    const get = store.get
    const stub = spyOn(store, "get").mockImplementation((sessionID) =>
      get(sessionID).pipe(Effect.tap(() => bus.publish(SessionEvent.Deleted, { sessionID }))),
    )
    yield* Effect.gen(function* () {
      expect(yield* sessions.changes({ sessionID: session.id }).pipe(Effect.flip)).toBeInstanceOf(Session.NotFoundError)
    }).pipe(Effect.ensuring(Effect.sync(() => stub.mockRestore())))
  }),
)
native.live("T14.5b/13 production transfer repeats display fields; late old cleanup cannot erase replacement", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const transfer = yield* SessionTransfer.Service
    const bus = yield* Bus.Service
    const db = (yield* Database.Service).db
    const session = yield* sessions.create({ location: { directory }, title: "same identity fixture" })
    const original = yield* db.select().from(SessionTable).where(eq(SessionTable.id, session.id)).get()
    yield* bus.publish(SessionEvent.Synthetic, { sessionID: session.id, text: "before" })
    const exported = yield* transfer.export({ sessionID: session.id })
    const before = yield* sessions.changes({ sessionID: session.id })
    yield* bus.publish(SessionEvent.Deleted, { sessionID: session.id })
    // Serial deletion gives the same imported watermark; repeat display fields deliberately.
    yield* bus.remove(session.id)
    const text = exported.messages.map((row) => (row.type === "synthetic" ? { ...row, text: "replacement" } : row))
    yield* transfer.import({ location: session.location, data: { ...exported, messages: text } })
    yield* db.update(SessionTable).set({ slug: original!.slug }).where(eq(SessionTable.id, session.id)).run()
    const replacement = yield* sessions.changes({ sessionID: session.id })
    expect(JSON.parse(replacement.revision).life).not.toBe(JSON.parse(before.revision).life)
    expect((yield* sessions.changes({ sessionID: session.id, after: before.revision })).reset).toBe(true)
    expect(JSON.parse(replacement.revision).seq).toBe(JSON.parse(before.revision).seq)
    yield* bus.publish(SessionEvent.Deleted, { sessionID: session.id })
    // This time the original remover has NOT reached cleanup when the replacement is imported.
    yield* transfer.import({ location: session.location, data: { ...exported, messages: text } })
    const current = yield* sessions.changes({ sessionID: session.id })
    const seq = yield* Bus.latestSequence(db, session.id)
    yield* bus.remove(session.id)
    expect(yield* Bus.latestSequence(db, session.id)).toBe(seq)
    expect(yield* sessions.changes({ sessionID: session.id, after: current.revision })).toEqual({
      ...current,
      reset: false,
      entries: [],
    })
    yield* bus.publish(SessionEvent.Synthetic, { sessionID: session.id, text: "after cleanup" })
    expect((yield* sessions.changes({ sessionID: session.id, after: current.revision })).entries).toHaveLength(1)
  }),
)
