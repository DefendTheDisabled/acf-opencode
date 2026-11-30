import { describe, expect, spyOn, test } from "bun:test"
import { Database as SQLite } from "bun:sqlite"
import path from "node:path"
import { Cause, Duration, Effect, Exit, Schema } from "effect"
import { eq, sql, type SQL } from "drizzle-orm"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Database } from "@opencode/core/database/database"
import { LockWait } from "@opencode/core/database/lock-wait"
import { V1Migration } from "@opencode/core/database/v1-migration"
import { Bus } from "@opencode/core/bus"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionProjector } from "@opencode/core/session/projector"
import { Session } from "@opencode/core/session"
import { SessionTransfer } from "@opencode/core/session/transfer"
import { SessionExecution } from "@opencode/core/session/execution"
import { Project } from "@opencode/core/project"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { SessionStore } from "@opencode/core/session/store"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionChangeLog } from "@opencode/core/session/change-log"
import { SessionMessageTable, SessionPartTable } from "@opencode/core/session/sql"
import { settleStaleTools } from "@opencode/core/session/runner/llm"
import { StaleTools } from "@opencode/core/acf/stale-tools"
import { ContextStore } from "@opencode/core/acf/context/store"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionEvent } from "@opencode/schema/session-event"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath } from "@opencode/schema/schema"
import { Money } from "@opencode/schema/money"
import { it } from "../lib/effect"
import { globalProjectNode } from "../lib/project"
import { promptLocationNode } from "../fixture/prompt-location"
import { tmpdir } from "../fixture/tmpdir"

const graph = () =>
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionProjector.node, SessionStore.node]), [
    Bus.node.replace(Bus.configured({ persist: true })),
  ])
const id = Session.ID.make("ses_stlocal")
const directory = AbsolutePath.make("C:/stlocal-fixture")
const agent = Agent.ID.make("build")
const model = { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }
const tokens = { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
const ended = { finish: "stop" as const, cost: Money.USD.make(0), tokens }
const first = SessionMessage.ID.make("msg_first")
const second = SessionMessage.ID.make("msg_second")

const seed = Effect.fn(function* () {
  const db = (yield* Database.Service).db
  const bus = yield* Bus.Service
  const store = yield* SessionStore.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
    .onConflictDoNothing()
    .run()
  yield* bus.publish(SessionEvent.Created, {
    sessionID: id,
    projectID: Project.ID.global,
    location: { directory },
    slug: "fixture",
    version: "fixture",
  })
  return { db, bus, store }
})
const start = (bus: Bus.Interface, messageID = first, sessionID = id) =>
  bus.publish(SessionEvent.Step.Started, {
    sessionID,
    assistantMessageID: messageID,
    agent,
    model,
    started: 0,
  })
const running = Effect.fn(function* (
  bus: Bus.Interface,
  messageID = first,
  callID = "call",
  name = "fixture",
  sessionID = id,
) {
  const tool = { sessionID, assistantMessageID: messageID, id: callID }
  yield* bus.publish(SessionEvent.Tool.Input.Started, { ...tool, name })
  yield* bus.publish(SessionEvent.Tool.Input.Ended, { ...tool, text: '{"retained":"input"}' })
  yield* bus.publish(SessionEvent.Tool.Called, { ...tool, input: { retained: "input" }, executed: true })
})
type Fixture = Effect.Success<ReturnType<typeof seed>>
const full = (store: SessionStore.Interface): SessionStore.Interface => ({
  ...store,
  prepareStaleTools: (sessionID) =>
    store.staleTools(sessionID).pipe(Effect.map((messages) => ({ messages, complete: Effect.void }))),
})
const scope = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.scoped(effect.pipe(Effect.provide(graph())))
const settle = (f: Fixture) => settleStaleTools(f.store, f.bus, id)
type Drain = (sessionID?: Session.ID) => Effect.Effect<void, unknown>
const oracle = (scenario: (f: Fixture, drain: Drain) => Effect.Effect<void, unknown>, baseline: boolean) =>
  scope(
    Effect.gen(function* () {
      const f = yield* seed()
      const events: unknown[] = []
      const reader = baseline ? full(f.store) : f.store
      const publishing: Bus.Interface = {
        ...f.bus,
        publish: (...args) =>
          Effect.gen(function* () {
            if (args[0].type === SessionEvent.Tool.Failed.type) {
              const data = Schema.decodeUnknownSync(SessionEvent.Tool.Failed.fields.data)(args[1])
              const row = yield* f.db
                .select({ seq: SessionMessageTable.seq })
                .from(SessionMessageTable)
                .where(eq(SessionMessageTable.id, data.assistantMessageID))
                .get()
                .pipe(Effect.orDie)
              events.push({ ...data, assistantMessageID: `position:${row?.seq}` })
            }
            return yield* f.bus.publish(...args)
          }),
      }
      const drain = (sessionID = id) => settleStaleTools(reader, publishing, sessionID)
      yield* scenario(f, drain)
      return events
    }),
  )

describe("CP-ocp-097 e-local differential", () => {
  const cases: Record<string, (f: Fixture, drain: Drain) => Effect.Effect<void, unknown>> = {
    "append, old Step reuse, hosted/retry residue and instruction-state": (f, drain) =>
      Effect.gen(function* () {
        yield* start(f.bus)
        yield* drain()
        yield* start(f.bus, second)
        yield* f.bus.publish(SessionEvent.Step.Ended, { sessionID: id, assistantMessageID: first, ...ended })
        yield* start(f.bus)
        yield* running(f.bus)
        yield* f.bus.publish(SessionEvent.RetryScheduled, {
          sessionID: id,
          assistantMessageID: first,
          attempt: 1,
          at: 1,
          error: { type: "unknown", message: "retry interrupted before sweep" },
        })
        yield* f.bus.publish(SessionEvent.InstructionsUpdated, { sessionID: id, delta: {}, text: "instructions" })
        yield* f.bus.publish(SessionEvent.InstructionsRefreshed, { sessionID: id })
        yield* running(f.bus, second, "hosted")
        yield* drain()
        yield* drain()
      }),
    // v2.4.3: a message reads as its parts then its inline content (upstream's mixed-row rule), so the inline running
    // call beside the stored part settles on the first drain and the later call on the second.
    "existing parts and inline content both count; data.type and parent ID own selection": (f, drain) =>
      Effect.gen(function* () {
        yield* start(f.bus)
        yield* running(f.bus)
        const row = (yield* f.db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, first)).get())!
        if (!("content" in row.data)) throw new Error("missing content")
        const part = row.data.content[0]
        if (part.type !== "tool") throw new Error("expected tool")
        const other = Session.ID.make("ses_wrong_part_column")
        yield* f.bus.publish(SessionEvent.Created, {
          sessionID: other,
          projectID: Project.ID.global,
          location: { directory },
          slug: "other",
          version: "fixture",
        })
        yield* f.db
          .insert(SessionPartTable)
          .values({
            message_id: first,
            session_id: other,
            ordinal: 0,
            type: "text",
            call_id: "call",
            data: {
              ...part,
              state: { status: "completed", input: {}, content: [{ type: "text", text: "done" }] },
              time: { created: 0, ran: 0, completed: 0 },
            },
            time_created: 0,
            time_updated: 0,
          })
          .run()
        yield* drain()
        yield* running(f.bus, first, "new")
        yield* drain()
      }),
    "MessageContentUpdated and deep valid 1100 input": (f, drain) =>
      Effect.gen(function* () {
        yield* start(f.bus)
        yield* drain()
        yield* running(f.bus)
        const message = (yield* f.store.messages({ sessionID: id }))[0]
        if (message.type !== "assistant") throw new Error("expected assistant")
        const deep = Array.from({ length: 1100 }).reduce<unknown>((value) => ({ nest: value }), "bottom")
        yield* f.bus.publish(SessionEvent.MessageContentUpdated, {
          sessionID: id,
          messageID: first,
          content: message.content.map((content) => {
            const part = SessionHistory.encodePart(content)
            return part.type === "tool" && part.state.status === "running"
              ? { ...part, state: { ...part.state, input: { deep }, metadata: { retained: "metadata" } } }
              : part
          }),
        })
        yield* drain()
      }),
    "compaction forward, inclusive window and proper revert": (f, drain) =>
      Effect.gen(function* () {
        yield* start(f.bus)
        yield* running(f.bus)
        yield* f.bus.publish(SessionEvent.Compaction.Started, { sessionID: id, reason: "auto" })
        yield* f.bus.publish(SessionEvent.Compaction.Ended, {
          sessionID: id,
          reason: "auto",
          model,
          text: "summary",
          cost: ended.cost,
          tokens,
        })
        yield* drain()
        yield* start(f.bus, second)
        yield* running(f.bus, second, "new")
        yield* drain()
        const compaction = (yield* f.store.messages({ sessionID: id, order: "asc" })).find(
          (m) => m.type === "compaction",
        )!
        yield* f.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: id, to: compaction.id })
        yield* drain()
      }),
    "subagent child lookup and streaming input": (f, drain) =>
      Effect.gen(function* () {
        yield* start(f.bus)
        yield* drain()
        yield* f.bus.publish(SessionEvent.Tool.Input.Started, {
          sessionID: id,
          assistantMessageID: first,
          id: "child",
          name: "subagent",
        })
        yield* f.bus.publish(SessionEvent.Tool.Input.Ended, {
          sessionID: id,
          assistantMessageID: first,
          id: "child",
          text: '{"sessionID":"ses_continued"}',
        })
        yield* f.bus.publish(SessionEvent.Created, {
          sessionID: Session.ID.make("ses_child"),
          parentID: id,
          metadata: { subagent_call: { messageID: first, callID: "other-child" } },
          projectID: Project.ID.global,
          location: { directory },
          slug: "child",
          version: "fixture",
        })
        yield* running(f.bus, first, "other-child", "subagent")
        yield* drain()
      }),
    "fork creates a fresh life with copied running residue in a completed envelope": (f, drain) =>
      Effect.gen(function* () {
        yield* start(f.bus)
        yield* running(f.bus)
        yield* f.bus.publish(SessionEvent.Step.Ended, { sessionID: id, assistantMessageID: first, ...ended })
        const child = Session.ID.make("ses_fork")
        yield* f.bus.publish(SessionEvent.Forked, {
          sessionID: child,
          parentID: id,
          boundary: { type: "through", messageID: first },
        })
        yield* drain(child)
        yield* drain(child)
        yield* drain()
      }),
    "handover writes copied running tools above the captured high-water": (f, drain) =>
      Effect.gen(function* () {
        yield* start(f.bus)
        yield* drain()
        yield* running(f.bus)
        const message = (yield* f.store.messages({ sessionID: id }))[0]
        const template = {
          emit: true,
          separator: "\n",
          open: "[",
          prefix: "msg",
          blockPrefix: "b",
          minDigits: 4,
          close: "]",
        }
        yield* f.bus.publish(AcfContextEvent.Enrolled, { sessionID: id, owner: "fixture", api: 1, template })
        const state = (yield* ContextStore.session(f.db, id))!
        const row = (yield* f.db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, first)).get())!
        yield* f.bus.publish(AcfContextEvent.HandedOver, {
          sessionID: id,
          owner: "fixture",
          base: state.revision,
          newestSeq: row.seq,
          summary: "handover",
          model,
          rows: [{ ...message, id: SessionMessage.ID.make("msg_copy") }],
        })
        yield* drain()
        yield* drain()
      }),
    "V1 import-incomplete reset covers an unlogged historical replacement": (f, drain) =>
      Effect.gen(function* () {
        yield* start(f.bus)
        yield* running(f.bus)
        const saved = (yield* f.db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, first)).get())!
        yield* drain()
        yield* drain()
        yield* f.db.update(SessionMessageTable).set({ data: saved.data }).where(eq(SessionMessageTable.id, first)).run()
        // The real importer performs unlogged bulk writes. Isolate its existing status contract, not its data conversion.
        const phase = spyOn(V1Migration, "status").mockImplementation(() => Effect.succeed({ status: "required" }))
        yield* drain().pipe(Effect.ensuring(Effect.sync(() => phase.mockRestore())))
      }),
  }
  for (const [name, scenario] of Object.entries(cases))
    it.effect(name, () =>
      Effect.gen(function* () {
        // Each arm builds its own database, writer history and marks. Never settle the same seed twice.
        const expected = yield* oracle(scenario, true)
        const actual = yield* oracle(scenario, false)
        expect(actual).toEqual(expected)
        expect(actual.length).toBeGreaterThan(0)
        if (name.startsWith("existing parts")) expect(actual).toHaveLength(2)
      }),
    )
})

// ACF: upstream v2.4.3 reads a mixed-storage row as its part rows then its inline content. The candidate predicate must
// find an unfinished call in either store, on the cold scan and on the warm S14 delta, and settlement must persist.
for (const cold of [true, false])
  for (const settledCall of [false, true])
    it.effect(
      `mixed storage: ${settledCall ? "a settled" : "an unfinished"} inline call beside a stored part (${cold ? "cold scan" : "warm delta"})`,
      () =>
        scope(
          Effect.gen(function* () {
            const f = yield* seed()
            const reader = cold ? full(f.store) : f.store
            const failed: string[] = []
            const publishing: Bus.Interface = {
              ...f.bus,
              publish: (...args) =>
                Effect.gen(function* () {
                  if (args[0].type === SessionEvent.Tool.Failed.type)
                    failed.push(String((args[1] as { id: string }).id))
                  return yield* f.bus.publish(...args)
                }),
            }
            yield* start(f.bus)
            yield* settleStaleTools(reader, publishing, id)
            yield* running(f.bus)
            if (settledCall)
              yield* f.bus.publish(SessionEvent.Tool.Success, {
                sessionID: id,
                assistantMessageID: first,
                id: "call",
                content: [{ type: "text", text: "done" }],
                executed: true,
              })
            // An older build's split part beside the inline content, written outside the change log.
            yield* f.db
              .insert(SessionPartTable)
              .values({
                message_id: first,
                session_id: id,
                ordinal: 0,
                type: "text",
                call_id: null,
                data: { type: "text", text: "stored part" },
                time_created: 0,
                time_updated: 0,
              })
              .run()
            yield* settleStaleTools(reader, publishing, id)
            const message = (yield* f.store.messages({ sessionID: id }))[0]
            const states =
              message?.type === "assistant"
                ? message.content.map((part) => (part.type === "tool" ? part.state.status : part.type))
                : []
            expect(failed).toEqual(settledCall ? [] : ["call"])
            expect(states).toEqual(["text", settledCall ? "completed" : "error"])
          }),
        ),
    )

it.effect("early-mark mutant: failed publication must leave the first scan uncompleted", () =>
  scope(
    Effect.gen(function* () {
      const f = yield* seed()
      yield* start(f.bus)
      yield* running(f.bus)
      const failing: Bus.Interface = {
        ...f.bus,
        publish: (...args) =>
          args[0].type === SessionEvent.Tool.Failed.type ? Effect.die("publication fixture") : f.bus.publish(...args),
      }
      expect(Exit.isFailure(yield* settleStaleTools(f.store, failing, id).pipe(Effect.exit))).toBe(true)
      yield* settle(f)
      const messages = yield* f.store.messages({ sessionID: id })
      expect(JSON.stringify(messages)).toContain('"status":"error"')
    }),
  ),
)

it.effect("late-token mutant: a logged old-row update during body decode is caught next time", () =>
  scope(
    Effect.gen(function* () {
      const f = yield* seed()
      yield* start(f.bus)
      const decode = SessionHistory.decodeMessageRows
      const gate = { armed: true }
      const stub = spyOn(SessionHistory, "decodeMessageRows").mockImplementation((...args) =>
        Effect.gen(function* () {
          if (gate.armed) {
            gate.armed = false
            yield* running(f.bus)
          }
          return yield* decode(...args)
        }),
      )
      yield* settle(f).pipe(Effect.ensuring(Effect.sync(() => stub.mockRestore())))
      yield* settle(f)
      expect(JSON.stringify(yield* f.store.messages({ sessionID: id }))).toContain('"status":"error"')
    }),
  ),
)

it.effect("boundary mutant: RAW DELETE reveals an old tool without an S14 reset", () =>
  scope(
    Effect.gen(function* () {
      const f = yield* seed()
      yield* start(f.bus)
      yield* running(f.bus)
      yield* f.bus.publish(SessionEvent.Compaction.Started, { sessionID: id, reason: "auto" })
      yield* f.bus.publish(SessionEvent.Compaction.Ended, {
        sessionID: id,
        reason: "auto",
        model,
        text: "summary",
        cost: ended.cost,
        tokens,
      })
      yield* settle(f)
      const revision = (yield* f.store.changesRevision({ sessionID: id })).revision
      yield* f.db.delete(SessionMessageTable).where(eq(SessionMessageTable.type, "compaction")).run()
      expect((yield* SessionChangeLog.inspect(f.db, id, revision))?.reset).toBe(false)
      yield* settle(f)
      expect(JSON.stringify(yield* f.store.messages({ sessionID: id }))).toContain('"status":"error"')
    }),
  ),
)

it.effect("S14-arm mutant: mutation below H needs update EVENTseq, not row seq", () =>
  scope(
    Effect.gen(function* () {
      const f = yield* seed()
      yield* start(f.bus)
      yield* start(f.bus, second)
      yield* settle(f)
      yield* running(f.bus)
      yield* settle(f)
      expect(JSON.stringify(yield* f.store.messages({ sessionID: id }))).toContain('"status":"error"')
    }),
  ),
)

it.effect("reset mutant: incomplete V1 import forces full fallback over unlogged replacement", () =>
  scope(
    Effect.gen(function* () {
      const f = yield* seed()
      yield* start(f.bus)
      yield* running(f.bus)
      const saved = (yield* f.db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, first)).get())!
      yield* settle(f)
      yield* settle(f) // consume settlement's own S14 update, then restore without a log
      yield* f.db.update(SessionMessageTable).set({ data: saved.data }).where(eq(SessionMessageTable.id, first)).run()
      const stub = spyOn(V1Migration, "status").mockImplementation(() => Effect.succeed({ status: "required" }))
      yield* settle(f).pipe(Effect.ensuring(Effect.sync(() => stub.mockRestore())))
      expect(JSON.stringify(yield* f.store.messages({ sessionID: id }))).toContain('"status":"error"')
    }),
  ),
)

it.effect("shared-session mutant: warm marks belong to each session, not one shared slot", () =>
  scope(
    Effect.gen(function* () {
      const f = yield* seed()
      const other = Session.ID.make("ses_other")
      yield* f.bus.publish(SessionEvent.Created, {
        sessionID: other,
        projectID: Project.ID.global,
        location: { directory },
        slug: "other",
        version: "fixture",
      })
      const original = SessionHistory.staleTools
      const calls: string[] = []
      const stub = spyOn(SessionHistory, "staleTools").mockImplementation((db, sessionID) => {
        calls.push(sessionID)
        return original(db, sessionID)
      })
      yield* Effect.gen(function* () {
        yield* settle(f)
        yield* settleStaleTools(f.store, f.bus, other)
        yield* settle(f)
        yield* settleStaleTools(f.store, f.bus, other)
        expect(calls).toEqual([id, other]) // A foreign token can safely reset but violates per-session reuse.
      }).pipe(Effect.ensuring(Effect.sync(() => stub.mockRestore())))
    }),
  ),
)

// ACF (w1-db B1): the warm mark is captured in a pure-read transaction tagged deferred. While another connection holds
// the write lock it still reads the committed snapshot, so the next preparation reuses the warm delta. A capture that
// waited for the write lock would run out of budget, fall back to a full scan without a mark, and the next
// preparation would scan in full again; settlement alone cannot tell the two apart.
test("ACF: the warm mark is captured while another connection holds the write lock", async () => {
  await using tmp = await tmpdir("b1-held-stale-")
  const filename = path.join(tmp.path, "held.db")
  const held = AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, SessionProjector.node, SessionStore.node]),
    [
      Database.node.replace(Database.configured({ path: filename })),
      Bus.node.replace(Bus.configured({ persist: true })),
    ],
  )
  const holder = new SQLite(filename)
  const original = SessionHistory.staleTools
  const scans: string[] = []
  const stub = spyOn(SessionHistory, "staleTools").mockImplementation((db, sessionID, boundary) => {
    scans.push(sessionID)
    return original(db, sessionID, boundary)
  })
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* seed()
        yield* start(f.bus)
        yield* running(f.bus)
        holder.run("BEGIN IMMEDIATE")
        holder.run("INSERT INTO session_message VALUES ('msg_uncommitted',?,'synthetic',99,0,0,?)", [
          id,
          JSON.stringify({ text: "uncommitted", time: { created: 0 } }),
        ])
        const cold = yield* Effect.gen(function* () {
          const prepared = yield* f.store.prepareStaleTools(id)
          yield* prepared.complete
          return prepared.messages.map((message) => message.id)
        }).pipe(
          Effect.provideService(LockWait.Budget, Duration.millis(300)),
          Effect.ensuring(Effect.sync(() => holder.run("ROLLBACK"))),
        )
        // Nothing changed since the mark, so the warm delta has no candidates; the call is deliberately left running.
        const warm = yield* f.store.prepareStaleTools(id)
        return { cold, warm: warm.messages.map((message) => message.id) }
      }).pipe(Effect.provide(held)),
    ),
  ).finally(() => {
    stub.mockRestore()
    holder.close(true)
  })

  expect(result.cold).toEqual([first])
  expect(scans).toEqual([id])
  expect(result.warm).toEqual([])
})

it.effect("disclosed limit: an unrecorded old-row writer is invisible until reset", () =>
  scope(
    Effect.gen(function* () {
      const f = yield* seed()
      yield* start(f.bus)
      yield* running(f.bus)
      const saved = (yield* f.db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, first)).get())!
      yield* settle(f)
      yield* settle(f)
      yield* f.db.update(SessionMessageTable).set({ data: saved.data }).where(eq(SessionMessageTable.id, first)).run()
      yield* settle(f)
      expect(JSON.stringify(yield* f.store.messages({ sessionID: id }))).toContain('"status":"running"')
      yield* settleStaleTools(full(f.store), f.bus, id)
      expect(JSON.stringify(yield* f.store.messages({ sessionID: id }))).toContain('"status":"error"')
    }),
  ),
)

it.effect("empty delta still raises malformed compaction; corrupt unrelated user stays unhydrated", () =>
  scope(
    Effect.gen(function* () {
      const f = yield* seed()
      yield* start(f.bus)
      yield* settle(f)
      yield* f.db.run(sql`INSERT INTO session_message VALUES ('msg_unrelated',${id},'user',90,0,0,'not json')`)
      yield* Bus.reserveSequence(f.db, id, 90)
      yield* settle(f)
      yield* f.db.run(
        sql`INSERT INTO session_message VALUES ('msg_bad_compaction',${id},'compaction',91,0,0,'not json')`,
      )
      yield* Bus.reserveSequence(f.db, id, 91)
      expect(Exit.isFailure(yield* settle(f).pipe(Effect.exit))).toBe(true)
    }),
  ),
)

it.effect("metadata/delta failure falls back; original decode and pure interrupts propagate", () =>
  scope(
    Effect.gen(function* () {
      const f = yield* seed()
      yield* start(f.bus)
      yield* settle(f)
      const inspect = spyOn(SessionChangeLog, "inspect").mockImplementation(() => Effect.die("metadata unavailable"))
      yield* running(f.bus)
      yield* settle(f).pipe(Effect.ensuring(Effect.sync(() => inspect.mockRestore())))
      expect(JSON.stringify(yield* f.store.messages({ sessionID: id }))).toContain('"status":"error"')
      const interrupt = spyOn(SessionChangeLog, "inspect").mockImplementation(() => Effect.interrupt)
      const exit = yield* settle(f).pipe(Effect.exit, Effect.ensuring(Effect.sync(() => interrupt.mockRestore())))
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
      yield* f.db.run(sql`DROP TABLE _acf_message_update`)
      yield* settle(f) // statement failure is not an availability dependency
      yield* f.db.run(sql`UPDATE session_message SET data='not json' WHERE id=${first}`)
      expect(Exit.isFailure(yield* settle(f).pipe(Effect.exit))).toBe(true)
    }),
  ),
)

it.effect("new issuer resets and completion is once-only and scan-bound", () =>
  scope(
    Effect.gen(function* () {
      const f = yield* seed()
      yield* start(f.bus)
      const a = yield* f.store.prepareStaleTools(id)
      yield* a.complete
      yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "new position" })
      const b = yield* f.store.prepareStaleTools(id)
      yield* b.complete
      yield* a.complete // cannot overwrite b with a shared pending slot or repeated completion
      const expected = (yield* f.store.changesRevision({ sessionID: id })).revision
      const inspect = SessionChangeLog.inspect
      const observed: (string | undefined)[] = []
      const token = spyOn(SessionChangeLog, "inspect").mockImplementation((...args) => {
        observed.push(args[2])
        return inspect(...args)
      })
      yield* f.store.prepareStaleTools(id).pipe(Effect.ensuring(Effect.sync(() => token.mockRestore())))
      expect(observed).toEqual([expected])
      const original = SessionHistory.staleTools
      const stub = spyOn(SessionHistory, "staleTools").mockImplementation(original)
      yield* Effect.gen(function* () {
        yield* StaleTools.make(new Proxy(f.db, {}))(id)
        expect(stub).toHaveBeenCalledTimes(1)
      }).pipe(Effect.ensuring(Effect.sync(() => stub.mockRestore())))
    }),
  ),
)

it.effect("overlapping scans complete their own snapshots; an old winner only causes rescanning", () =>
  scope(
    Effect.gen(function* () {
      const f = yield* seed()
      yield* start(f.bus)
      const old = (yield* f.store.changesRevision({ sessionID: id })).revision
      const a = yield* f.store.prepareStaleTools(id)
      yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "new position" })
      const b = yield* f.store.prepareStaleTools(id)
      yield* b.complete
      yield* a.complete
      const inspect = SessionChangeLog.inspect
      const observed: (string | undefined)[] = []
      const stub = spyOn(SessionChangeLog, "inspect").mockImplementation((...args) => {
        observed.push(args[2])
        return inspect(...args)
      })
      yield* f.store.prepareStaleTools(id).pipe(Effect.ensuring(Effect.sync(() => stub.mockRestore())))
      expect(observed).toEqual([old])
    }),
  ),
)

it.effect("boundary capture and full fallback use the same window across a concurrent completed compaction", () =>
  Effect.gen(function* () {
    const run = (baseline: boolean) =>
      scope(
        Effect.gen(function* () {
          const f = yield* seed()
          yield* start(f.bus)
          yield* running(f.bus)
          const reader = baseline ? full(f.store) : f.store
          const events: unknown[] = []
          const publishing: Bus.Interface = {
            ...f.bus,
            publish: (...args) => {
              if (args[0].type === SessionEvent.Tool.Failed.type) events.push(args[1])
              return f.bus.publish(...args)
            },
          }
          const latest = SessionHistory.latestCompaction
          const gate = { armed: true }
          const stub = spyOn(SessionHistory, "latestCompaction").mockImplementation((...args) =>
            Effect.gen(function* () {
              const boundary = yield* latest(...args)
              if (gate.armed) {
                gate.armed = false
                yield* f.bus.publish(SessionEvent.Compaction.Started, { sessionID: id, reason: "auto" })
                yield* f.bus.publish(SessionEvent.Compaction.Ended, {
                  sessionID: id,
                  reason: "auto",
                  model,
                  text: "concurrent summary",
                  cost: ended.cost,
                  tokens,
                })
              }
              return boundary
            }),
          )
          yield* settleStaleTools(reader, publishing, id).pipe(Effect.ensuring(Effect.sync(() => stub.mockRestore())))
          yield* f.db.delete(SessionMessageTable).where(eq(SessionMessageTable.type, "compaction")).run()
          yield* settleStaleTools(reader, publishing, id)
          return events
        }),
      )
    const expected = yield* run(true)
    expect(expected).toHaveLength(1)
    expect(yield* run(false)).toEqual(expected)
  }),
)

it.effect("transfer differential: same ID replacement has a new life and unfinished assistants survive", () =>
  Effect.gen(function* () {
    const run = (baseline: boolean) =>
      Effect.scoped(
        Effect.gen(function* () {
          const f = yield* seed()
          const transfer = yield* SessionTransfer.Service
          const reader = baseline ? full(f.store) : f.store
          yield* start(f.bus)
          yield* settleStaleTools(reader, f.bus, id)
          yield* running(f.bus)
          const exported = yield* transfer.export({ sessionID: id })
          expect(exported.messages.some((row) => row.type === "assistant" && !row.time.completed)).toBe(true)
          const revision = (yield* f.store.changesRevision({ sessionID: id })).revision
          yield* f.bus.publish(SessionEvent.Deleted, { sessionID: id })
          yield* f.bus.remove(id)
          yield* transfer.import({ location: { directory }, data: exported })
          expect((yield* SessionChangeLog.inspect(f.db, id, revision))?.reset).toBe(true)
          const payloads: unknown[] = []
          const publishing: Bus.Interface = {
            ...f.bus,
            publish: (...args) => {
              if (args[0].type === SessionEvent.Tool.Failed.type) payloads.push(args[1])
              return f.bus.publish(...args)
            },
          }
          yield* settleStaleTools(reader, publishing, id)
          return payloads
        }).pipe(
          Effect.provide(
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
                Project.node.replace(globalProjectNode),
                LocationServiceMap.node.replace(promptLocationNode),
                SessionExecution.node.replace(SessionExecution.noopLayer),
              ],
            ),
          ),
        ),
      )
    const expected = yield* run(true)
    expect(yield* run(false)).toEqual(expected)
    expect(expected).toHaveLength(1)
  }),
)

it.effect("partial publication leaves the mark unchanged for untouched older rows", () =>
  scope(
    Effect.gen(function* () {
      const f = yield* seed()
      yield* start(f.bus)
      yield* running(f.bus)
      yield* start(f.bus, second)
      yield* running(f.bus, second, "second")
      const count = { failed: 0 }
      const failing: Bus.Interface = {
        ...f.bus,
        publish: (...args) => {
          if (args[0].type === SessionEvent.Tool.Failed.type && ++count.failed === 2)
            return Effect.die("second publication failed")
          return f.bus.publish(...args)
        },
      }
      expect(Exit.isFailure(yield* settleStaleTools(f.store, failing, id).pipe(Effect.exit))).toBe(true)
      yield* settle(f)
      const messages = yield* f.store.messages({ sessionID: id })
      expect(
        messages.filter(
          (m) => m.type === "assistant" && m.content.some((p) => p.type === "tool" && p.state.status === "error"),
        ),
      ).toHaveLength(2)
    }),
  ),
)

for (const corrupt of ["bare-string", "bad-schema", "bad-parts", "compaction"] as const)
  it.effect(`error differential: ${corrupt}`, () =>
    Effect.gen(function* () {
      const run = (baseline: boolean) =>
        scope(
          Effect.gen(function* () {
            const f = yield* seed()
            yield* start(f.bus)
            const reader = baseline ? full(f.store) : f.store
            yield* settleStaleTools(reader, f.bus, id)
            yield* running(f.bus)
            if (corrupt === "bare-string")
              yield* f.db.run(
                sql`UPDATE session_message SET data=json_set(data,'$.content',json('["not JSON"]')) WHERE id=${first}`,
              )
            if (corrupt === "bad-schema")
              yield* f.db.run(sql`UPDATE session_message SET data=json_remove(data,'$.agent') WHERE id=${first}`)
            if (corrupt === "bad-parts")
              yield* f.db.run(
                sql`INSERT INTO session_part(message_id,session_id,ordinal,type,data,time_created,time_updated) VALUES (${first},${id},0,'tool','not JSON',0,0)`,
              )
            if (corrupt === "compaction")
              yield* f.db.run(sql`INSERT INTO session_message VALUES ('msg_bad',${id},'compaction',90,0,0,'not JSON')`)
            const exit = yield* settleStaleTools(reader, f.bus, id).pipe(Effect.exit)
            expect(Exit.isFailure(exit)).toBe(true)
            return Exit.isFailure(exit)
              ? Cause.prettyErrors(exit.cause).map((e) => ({ name: e.name, message: e.message }))
              : []
          }),
        )
      expect(yield* run(false)).toEqual(yield* run(true))
    }),
  )

it.effect("actual positive delta plan materializes candidates before PK recheck, before/after ANALYZE", () =>
  scope(
    Effect.gen(function* () {
      const f = yield* seed()
      yield* start(f.bus)
      yield* f.db.run(sql`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1000)
      INSERT INTO session_message(id,session_id,type,seq,time_created,time_updated,data)
      SELECT 'msg_plan_'||x,${id},'synthetic',x+1,0,0,'{"text":"history","time":{"created":0}}' FROM n`)
      yield* Bus.reserveSequence(f.db, id, 1001)
      yield* SessionChangeLog.updated(
        f.db,
        id,
        Array.from({ length: 1000 }, (_, n) => SessionMessage.ID.make(`msg_plan_${n + 1}`)),
        1001,
      )
      yield* settle(f)
      yield* running(f.bus)
      yield* start(f.bus, second)
      yield* running(f.bus, second, "new")
      const queries: SQL[] = []
      const observe = <T extends object>(value: T): T =>
        new Proxy(value, {
          get(target, key) {
            // oxlint-disable-next-line no-restricted-globals -- Proxy forwarding: the property is chosen at run time.
            const method = Reflect.get(target, key, target)
            if (typeof method !== "function") return method
            return (...args: unknown[]) => {
              if (key === "all") {
                if (!("getSQL" in target) || typeof target.getSQL !== "function") throw new Error("Missing statement")
                queries.push(target.getSQL())
              }
              const result = method.apply(target, args)
              return result &&
                typeof result === "object" &&
                (typeof result.from === "function" || typeof result.all === "function")
                ? observe(result)
                : result
            }
          },
        })
      const select = f.db.select
      const stub = spyOn(f.db, "select").mockImplementation((...args: unknown[]) =>
        // oxlint-disable-next-line no-restricted-globals -- One stand-in for every overload of select forwards its arguments as given.
        observe(Reflect.apply(select, f.db, args)),
      )
      yield* Effect.gen(function* () {
        for (const analyzed of [false, true]) {
          if (analyzed) yield* f.db.run(sql`ANALYZE`)
          queries.length = 0
          const scan = yield* f.store.prepareStaleTools(id)
          expect(scan.messages.map((m) => m.id)).toEqual([first, second])
          const plans = yield* Effect.forEach(queries, (query) =>
            f.db
              .all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${query}`)
              .pipe(Effect.map((rows) => rows.map((row) => row.detail).join("\n"))),
          )
          const plan = plans.find((text) => text.includes("MATERIALIZE candidates"))
          expect(plan).toBeDefined()
          expect(plan).toContain("_acf_message_update_session_seq_idx")
          expect(plan).toContain("session_id=? AND seq>?")
          expect(plan).toMatch(/SEARCH session_message USING INDEX .*\(id=\?\)/)
          const lookup = plan!.match(/SEARCH session_message USING INDEX .*\(id=\?\)/)![0]
          expect(plan!.indexOf("SCAN candidates")).toBeLessThan(plan!.indexOf(lookup))
        }
      }).pipe(Effect.ensuring(Effect.sync(() => stub.mockRestore())))
    }),
  ),
)

it.effect("metadata H cannot exceed captured event sequence; missing and invalid answers stay full", () =>
  scope(
    Effect.gen(function* () {
      const f = yield* seed()
      yield* start(f.bus)
      yield* settle(f)
      const original = SessionChangeLog.inspect
      const fullscan = SessionHistory.staleTools
      const scans = { full: 0 }
      const counted = spyOn(SessionHistory, "staleTools").mockImplementation((...args) => {
        scans.full++
        return fullscan(...args)
      })
      yield* Effect.gen(function* () {
        for (const seq of [-2, -1, Number.NaN]) {
          const stub = spyOn(SessionChangeLog, "inspect").mockImplementation((...args) =>
            original(...args).pipe(Effect.map((value) => value && { ...value, token: { ...value.token, seq } })),
          )
          yield* settle(f).pipe(Effect.ensuring(Effect.sync(() => stub.mockRestore())))
        }
        const absent = spyOn(SessionChangeLog, "inspect").mockImplementation(() => Effect.succeed(undefined))
        yield* settle(f).pipe(Effect.ensuring(Effect.sync(() => absent.mockRestore())))
        expect(scans.full).toBe(4)
      }).pipe(Effect.ensuring(Effect.sync(() => counted.mockRestore())))
    }),
  ),
)
