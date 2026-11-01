import { expect } from "bun:test"
import { and, eq, sql, type SQL } from "drizzle-orm"
import { SQLiteDialect } from "drizzle-orm/sqlite-core"
import { Cause, DateTime, Deferred, Effect, Exit, Fiber, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import { SessionEvent } from "@opencode/schema/session-event"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import type { CommitInput, LifecycleEvent } from "@opencode/plugin/effect/acf-context"
import { TokenUsage } from "@opencode/schema/token-usage"
import { LanguageModel } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols"
import { Agent } from "@opencode/core/agent"
import { Instructions } from "@opencode/core/instructions/index"
import { Bus } from "@opencode/core/bus"
import { ContextStore } from "@opencode/core/acf/context/store"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextContent } from "@opencode/core/acf/context/content"
import { Money } from "@opencode/schema/money"
import { ContextHooks } from "@opencode/core/acf/context/hooks"
import { ContextLifecycle } from "@opencode/core/acf/context/lifecycle"
import { ContextNotice } from "@opencode/core/acf/context/notice"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextReadings } from "@opencode/core/acf/context/readings"
import { ContextRelease } from "@opencode/core/acf/context/release"
import { ContextReadingTable, ContextLabelTable, ContextRecordTable } from "@opencode/core/acf/context/sql"
import { SessionInboxTable, SessionMessageTable, SessionPartTable } from "@opencode/core/session/sql"
import { SessionHistory } from "@opencode/core/session/history"
import { ContextFixture } from "./fixture"
import { equal, fixtureRows } from "./suite"
import { advance, drain } from "../../lib/clock"
import { testEffect } from "../../lib/effect"

const it = testEffect(ContextFixture.layer)
const observe = <T extends object>(value: T, queries: SQL[]): T =>
  new Proxy(value, {
    get(target, key) {
      const method = Reflect.get(target, key, target)
      if (typeof method !== "function") return method
      return (...args: unknown[]) => {
        const result = Reflect.apply(method, target, args)
        if (key === "get" || key === "all")
          return Effect.sync(() => {
            const getSQL = Reflect.get(target, "getSQL")
            if (typeof getSQL !== "function") throw new Error("Observed terminal without SQL")
            queries.push(Reflect.apply(getSQL, target, []))
          }).pipe(Effect.andThen(result))
        return result &&
          typeof result === "object" &&
          (typeof result.all === "function" || typeof result.from === "function")
          ? observe(result, queries)
          : result
      }
    },
  })
const setup = Effect.fn(function* (id?: Session.ID) {
  const fixture = yield* ContextFixture.seed(id)
  yield* ContextFixture.enroll(fixture)
  const commits = yield* ContextCommit.make(() => Effect.void).pipe(
    Effect.provideService(ContextOwners.Service, fixture.owners),
  )
  const events: LifecycleEvent[] = []
  yield* fixture.owners.register(
    "plugin",
    ContextFixture.registration({
      hooks: {
        ...ContextFixture.hooks,
        lifecycle: (event) =>
          Effect.sync(() => {
            events.push(event)
          }),
      },
    }),
  )
  const hooks = yield* ContextHooks.make().pipe(Effect.provideService(ContextOwners.Service, fixture.owners))
  const release = yield* ContextRelease.make().pipe(
    Effect.provideService(ContextOwners.Service, fixture.owners),
    Effect.provideService(ContextHooks.Service, hooks),
  )
  const commit = (input: Omit<CommitInput, "base" | "author">) =>
    Effect.gen(function* () {
      const state = yield* fixture.store.session(fixture.id)
      const result = yield* commits.commit("plugin", fixture.id, {
        base: state!.revision,
        author: { kind: "operator" },
        ...input,
      })
      if (!result.ok) throw new Error(JSON.stringify(result))
      return result
    })
  return { ...fixture, commit, hooks, release, events }
})
const assistant = () => {
  const source = fixtureRows().find(
    (row) =>
      row.message.type === "assistant" &&
      row.message.content.some((item) => item.type === "tool" && item.state.status === "completed"),
  )
  if (!source || source.message.type !== "assistant") throw new Error("No native terminal-tool fixture")
  return { seq: 100, message: source.message }
}
const fork = (
  fixture: Effect.Success<ReturnType<typeof setup>>,
  through: SessionMessage.ID,
  id = Session.ID.make("ses_child"),
) =>
  fixture.bus.publish(SessionEvent.Forked, {
    sessionID: id,
    parentID: fixture.id,
    boundary: { type: "through", messageID: through },
  })

it.effect("unenrolled fork revert and update keep upstream rows and each context gate costs exactly one PK read", () =>
  Effect.gen(function* () {
    const f = yield* ContextFixture.seed()
    const row = assistant()
    yield* ContextFixture.rows(f.id, [row])
    const copied = yield* f.bus.publish(SessionEvent.Forked, {
      sessionID: Session.ID.make("ses_stock_child"),
      parentID: f.id,
      boundary: { type: "through", messageID: row.message.id },
    })
    const raw = yield* f.raw.context(copied.data.sessionID)
    expect(raw.map((message) => message.id)).toEqual(
      [f.first.durable.seq, f.second.durable.seq, 100].map((seq) =>
        SessionMessage.ID.make(`${SessionMessage.ID.fromEvent(copied.id)}_${seq}`),
      ),
    )
    equal(raw[2], { ...row.message, id: raw[2]!.id }, "stock fork content")
    const queries: SQL[] = []
    const db = observe(f.db, queries)
    yield* ContextLifecycle.fork(db, copied)
    expect(queries).toHaveLength(1)
    const primary = new SQLiteDialect().sqlToQuery(queries[0]!).sql
    expect(primary).toContain('"_acf_context_session"')
    expect(primary).toContain('"session_id" = ?')
    queries.length = 0
    expect(yield* ContextLifecycle.beforeRevert(db, f.id, 100)).toBeUndefined()
    expect(queries).toHaveLength(1)
    queries.length = 0
    const content = Schema.encodeSync(SessionMessage.Assistant)(row.message).content
    const event = yield* f.bus.publish(SessionEvent.MessageContentUpdated, {
      sessionID: f.id,
      messageID: row.message.id,
      content,
    })
    yield* ContextLifecycle.update(db, event, row.message, 100)
    expect(queries).toHaveLength(1)
    equal((yield* f.raw.message(row.message.id))?.message, row.message, "stock update content")
    yield* f.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: f.id, to: row.message.id })
    expect((yield* f.raw.context(f.id)).map((message) => message.id)).toEqual([
      SessionMessage.ID.fromEvent(f.first.id),
      SessionMessage.ID.fromEvent(f.second.id),
    ])
    // Confusable positive: an enrolled target reaches a second query; the counter is not merely silent.
    const active = yield* setup(Session.ID.make("ses_active"))
    yield* ContextFixture.rows(active.id, [
      { ...row, message: { ...row.message, id: SessionMessage.ID.make("msg_active") } },
    ])
    yield* active.commit({
      records: [{ id: "c", kind: "carrier", anchor: SessionMessage.ID.fromEvent(active.first.id), text: "summary" }],
    })
    const counts: SQL[] = []
    yield* ContextLifecycle.update(
      observe(active.db, counts),
      { ...event, data: { ...event.data, sessionID: active.id } },
      { ...row.message, id: SessionMessage.ID.make("msg_active") },
      100,
    )
    expect(counts.length).toBeGreaterThan(1)
  }),
)

it.effect(
  "single-stamp mid-step fork limit is visible: skipped earlier retiring author can make the child show more",
  () =>
    Effect.gen(function* () {
      const f = yield* setup()
      yield* f.commit({
        records: [{ id: "r", kind: "carrier", anchor: SessionMessage.ID.fromEvent(f.first.id), text: "summary" }],
      })
      const row = assistant()
      yield* ContextFixture.rows(f.id, [row])
      const retiring = yield* f.commit({ records: [], retire: ["r"] })
      const note = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.id, text: "mid-step note" })
      yield* f.commit({ records: [], retire: ["r"] })
      expect((yield* f.store.records(f.id))[0]?.retired?.rev).toBe(retiring.revision)
      yield* f.bus.publish(SessionEvent.Step.Started, {
        sessionID: f.id,
        assistantMessageID: row.message.id,
        agent: ContextFixture.agent,
        model: ContextFixture.model,
        started: DateTime.toEpochMillis(row.message.time.created),
      })
      const event = yield* fork(f, SessionMessage.ID.fromEvent(note.id))
      expect((yield* f.store.records(event.data.sessionID))[0]?.retired).toBeUndefined()
      expect((yield* f.store.records(f.id))[0]?.retired?.rev).toBe(retiring.revision)
    }),
)

it.effect(
  "fork copies author-closed history, verbatim ordinals/state, child IDs and fork fact; child revert restores masked predecessor",
  () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const target = SessionMessage.ID.fromEvent(f.first.id)
      yield* f.commit({
        records: [{ id: "old", kind: "carrier", anchor: target, text: "old", meta: { keep: target } }],
      })
      const author = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.id, text: "new author" })
      const second = yield* f.commit({
        records: [{ id: "new", kind: "carrier", anchor: target, text: "new" }],
        supersede: [{ by: "new", ids: ["old"] }],
      })
      yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.id, text: "future" })
      yield* f.commit({ records: [], state: { version: 1, blob: { latest: 999 } } })
      const event = yield* fork(f, SessionMessage.ID.fromEvent(author.id))
      const child = event.data.sessionID
      const records = yield* f.store.records(child, { bodies: true })
      const id = (seq: number) => SessionMessage.ID.make(`${SessionMessage.ID.fromEvent(event.id)}_${seq}`)
      expect(records.map((r) => [r.id, r.commitOrdinal, r.masked])).toEqual([
        ["old", 0, true],
        ["new", 0, false],
      ])
      expect(records[0]!.record).toEqual({
        kind: "carrier",
        id: "old",
        anchor: id(f.first.durable.seq),
        text: "old",
        meta: { keep: target },
      })
      expect((yield* f.store.session(child))?.fork).toEqual({ parent: f.id, through: author.durable.seq })
      expect((yield* f.store.session(child))?.state).toEqual({ version: 1, blob: { latest: 999 } })
      expect((yield* f.store.session(child))?.revision).toBe(second.revision)
      yield* f.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: child, to: id(author.durable.seq) })
      expect((yield* f.store.records(child)).map((r) => [r.id, r.masked])).toEqual([["old", false]])
      const next = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: child, text: "next" })
      expect(next.durable.seq).toBeGreaterThan(second.revision)
      yield* advance(() => f.events.some((e) => e.type === "fork"))
      expect(f.events.find((e) => e.type === "fork")).toEqual({
        type: "fork",
        sessionID: child,
        parentID: f.id,
        rows: [
          [target, id(f.first.durable.seq)],
          [SessionMessage.ID.fromEvent(f.second.id), id(f.second.durable.seq)],
          [SessionMessage.ID.fromEvent(author.id), id(author.durable.seq)],
        ],
      })
    }),
)

it.effect(
  "owner retirement is copied only with its retiring author; child revert un-retires it, release never revives",
  () =>
    Effect.gen(function* () {
      const f = yield* setup()
      yield* f.commit({
        records: [{ id: "r", kind: "carrier", anchor: SessionMessage.ID.fromEvent(f.first.id), text: "summary" }],
      })
      const later = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.id, text: "retirer" })
      yield* f.commit({ records: [], retire: ["r"] })
      const early = yield* fork(f, SessionMessage.ID.fromEvent(f.second.id), Session.ID.make("ses_early"))
      expect((yield* f.store.records(early.data.sessionID))[0]?.retired).toBeUndefined()
      const full = yield* fork(f, SessionMessage.ID.fromEvent(later.id))
      expect((yield* f.store.records(full.data.sessionID))[0]?.retired?.reason).toBe("owner")
      const boundary = SessionMessage.ID.make(`${SessionMessage.ID.fromEvent(full.id)}_${later.durable.seq}`)
      yield* f.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: full.data.sessionID, to: boundary })
      expect((yield* f.store.records(full.data.sessionID))[0]?.retired).toBeUndefined()
      yield* f.release.release(f.id)
      const released = yield* fork(f, SessionMessage.ID.fromEvent(later.id), Session.ID.make("ses_released"))
      yield* f.bus.publish(SessionEvent.RevertEvent.Committed, {
        sessionID: released.data.sessionID,
        to: SessionMessage.ID.make(`${SessionMessage.ID.fromEvent(released.id)}_${later.durable.seq}`),
      })
      expect((yield* f.store.records(released.data.sessionID))[0]?.retired?.reason).toBe("released")
      expect((yield* f.store.session(released.data.sessionID))?.releasedSeq).toBeDefined()
    }),
)

it.effect("fork unit is all-or-none when an anchor or linked target is not among upstream's settled rows", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const first = SessionMessage.ID.fromEvent(f.first.id)
    yield* f.commit({ records: [{ kind: "carrier", id: "other", anchor: first, text: "independent" }] })
    const row = assistant()
    yield* ContextFixture.rows(f.id, [row])
    equal((yield* f.raw.message(row.message.id))?.message, row.message, "native seed fidelity")
    const tool = row.message.content.find((item) => item.type === "tool")!
    const author = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.id, text: "settled author" })
    yield* f.commit({
      records: [
        { kind: "carrier", id: "c", anchor: first, text: "summary" },
        { kind: "omit", id: "o", intervals: [{ lo: 1, hi: 1 }], unit: "c" },
        { kind: "dropItem", id: "p", target: { messageID: row.message.id, callID: tool.id }, unit: "c" },
      ],
    })
    const complete = yield* fork(f, SessionMessage.ID.fromEvent(author.id), Session.ID.make("ses_complete"))
    expect((yield* f.store.records(complete.data.sessionID)).map((r) => r.id)).toEqual(["other", "c", "o", "p"])
    const before = yield* f.store.records(f.id, { bodies: true })
    const reopened = yield* f.bus.publish(SessionEvent.Step.Started, {
      sessionID: f.id,
      assistantMessageID: row.message.id,
      agent: ContextFixture.agent,
      model: ContextFixture.model,
      started: 1000,
    })
    expect(ContextLifecycle.fact(reopened)).toBeUndefined()
    expect(yield* f.store.records(f.id, { bodies: true })).toEqual(before)
    const tail = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.id, text: "settled mid-step note" })
    const partial = yield* fork(f, SessionMessage.ID.fromEvent(tail.id), Session.ID.make("ses_partial"))
    expect((yield* f.store.records(partial.data.sessionID)).map((r) => r.id)).toEqual(["other"])
    expect((yield* f.store.session(partial.data.sessionID))?.fork?.through).toBe(tail.durable.seq)
  }),
)

it.effect(
  "readings keep native tokens without a binding; fork drops stale bindings and preserves withholding and labels",
  () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const source = assistant()
      const row = {
        ...source,
        message: {
          ...source.message,
          tokens: TokenUsage.Info.make({ input: 17, output: 4, reasoning: 2, cache: { read: 3, write: 1 } }),
        },
      }
      yield* ContextFixture.rows(f.id, [row])
      equal((yield* f.raw.message(row.message.id))?.message, row.message, "tokens seed fidelity")
      yield* f.db
        .insert(ContextReadingTable)
        .values({ session_id: f.id, assistant_message_id: row.message.id, revision: 1, attempt: 2 })
        .run()
      yield* f.db
        .insert(ContextLabelTable)
        .values({ session_id: f.id, message_id: row.message.id, ordinal: 777, seq: row.seq })
        .run()
      const tool = row.message.content.find((item) => item.type === "tool")!
      yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.id, text: "uncopied author" })
      const committed = yield* f.commit({
        records: [
          {
            id: "withheld",
            kind: "replace",
            field: "tool.output",
            target: { messageID: row.message.id, callID: tool.id },
            value: "short",
            recoverable: true,
          },
        ],
      })
      const reading = yield* ContextReadings.read(f.db, f.id, { since: 99 })
      expect(reading).toEqual([
        { assistantMessageID: row.message.id, seq: 100, tokens: row.message.tokens, revision: 1, attempt: 2 },
      ])
      expect(yield* ContextReadings.read(f.db, f.id, { since: 100 })).toEqual([])
      const event = yield* fork(f, row.message.id)
      const childID = SessionMessage.ID.make(`${SessionMessage.ID.fromEvent(event.id)}_100`)
      expect(yield* f.release.readings(event.data.sessionID, {})).toEqual([
        { assistantMessageID: childID, seq: 100, tokens: row.message.tokens },
      ])
      expect(yield* f.store.labels(event.data.sessionID)).toEqual([{ messageID: childID, ordinal: 777 }])
      expect((yield* f.store.records(event.data.sessionID, { bodies: true }))[0]).toMatchObject({
        id: "withheld",
        record: { target: { messageID: childID, callID: tool.id } },
      })
      const next = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: event.data.sessionID, text: "next" })
      expect(next.durable.seq).toBeGreaterThan(committed.revision)
    }),
)

it.effect(
  "compaction completion retains records, reports its stored boundary, and reverting it restores raw range",
  () =>
    Effect.gen(function* () {
      const f = yield* setup()
      yield* f.commit({
        records: [{ id: "c", kind: "carrier", anchor: SessionMessage.ID.fromEvent(f.first.id), text: "summary" }],
      })
      const before = yield* f.store.records(f.id, { bodies: true })
      const row = fixtureRows().find((row) => row.message.type === "compaction" && row.message.status === "completed")
      if (!row || row.message.type !== "compaction" || row.message.status !== "completed")
        throw new Error("Missing native compaction fixture")
      const message = row.message
      const event = yield* f.bus.publish(SessionEvent.Compaction.Ended, {
        sessionID: f.id,
        reason: "manual",
        text: "checkpoint",
        model: message.model,
        native: message.native,
        cost: message.cost,
        tokens: message.tokens,
      })
      expect(yield* f.store.records(f.id, { bodies: true })).toEqual(before)
      expect(ContextLifecycle.fact(event)).toEqual({ type: "compaction", sessionID: f.id, boundary: event.durable.seq })
      yield* advance(() => f.events.some((value) => value.type === "compaction"))
      yield* f.bus.publish(SessionEvent.RevertEvent.Committed, {
        sessionID: f.id,
        to: SessionMessage.ID.fromEvent(event.id),
      })
      expect(yield* f.store.records(f.id, { bodies: true })).toEqual(before)
    }),
)

it.effect("release and reenroll work without a loaded owner; nonreleased and never-enrolled calls change nothing", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* f.commit({
      records: [{ id: "c", kind: "carrier", anchor: SessionMessage.ID.fromEvent(f.first.id), text: "summary" }],
    })
    const registration = yield* f.owners.register("plugin", ContextFixture.registration())
    yield* registration.dispose()
    expect((yield* f.release.status(f.id)).status).toBe("absent")
    yield* f.release.release(f.id)
    expect((yield* f.store.records(f.id))[0]?.retired?.reason).toBe("released")
    expect((yield* f.release.status(f.id)).released).toBe(true)
    expect(f.events).toEqual([])
    expect(yield* f.release.reenroll(f.id)).toEqual({ ok: true })
    const before = yield* f.store.session(f.id)
    expect(yield* f.release.reenroll(f.id)).toEqual({ ok: false, reason: "not-released" })
    expect(yield* f.store.session(f.id)).toEqual(before)
    expect(yield* f.release.reenroll(Session.ID.make("ses_unknown"))).toEqual({ ok: false, reason: "not-released" })
  }),
)

it.effect("release preview is raw and read-only even before the session's first preparation", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const text = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.id, text: "raw material ".repeat(3000) })
    yield* f.commit({ records: [{ id: "omitted", kind: "omit", intervals: [{ lo: 1, hi: text.durable.seq }] }] })
    const session = yield* f.raw.get(f.id)
    if (!session) throw new Error("Missing session")
    const selection = {
      session,
      agent: { id: ContextFixture.agent, info: Agent.Info.default(ContextFixture.agent) },
      instructions: Instructions.combine([]),
      tools: { definitions: [], execute: () => Effect.die("preview must not execute tools") },
    }
    const model = SessionRunnerModel.resolved(
      LanguageModel.make({ id: "raw-preview", provider: "fixture", route: OpenAIChat.route }),
      {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        limit: { context: 200000, input: 180000, output: 32000 },
        cost: [],
      },
    )
    const measured = assistant()
    yield* ContextFixture.rows(f.id, [
      {
        ...measured,
        message: {
          ...measured.message,
          model: model.ref,
          tokens: TokenUsage.Info.make({ input: 17, output: 4, reasoning: 0, cache: { read: 0, write: 0 } }),
        },
      },
    ])
    const before = { state: yield* f.store.session(f.id), messages: yield* f.raw.context(f.id) }
    const anchored = SessionCompaction.estimatePrompt({ ...selection, model, initial: [], messages: before.messages })
    expect(anchored.measured).toBeGreaterThan(0)
    expect(anchored.measured + anchored.estimated).toBeLessThan(100)
    const preview = yield* ContextRelease.preview(f.db, selection, model)
    // Independent raw reader: turning the preview loader into a presented loader must fail this witness too.
    const raw = before.messages.map((message) =>
      message.type === "assistant" ? { ...message, tokens: undefined } : message,
    )
    const estimate = SessionCompaction.estimatePrompt({ ...selection, model, initial: [], messages: raw })
    expect(preview.tokens).toBe(estimate.measured + estimate.estimated)
    expect(preview.tokens).toBeGreaterThan(1000)
    expect(preview.limit).toBe(180000)
    expect(preview.warning).toContain("too large to send")
    expect({ state: yield* f.store.session(f.id), messages: yield* f.raw.context(f.id) }).toEqual(before)
  }),
)

it.effect(
  "content change retires a whole unit and already-retired consumers permanently, with one postcommit event",
  () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const row = assistant()
      yield* ContextFixture.rows(f.id, [row])
      const tool = row.message.content.find((item) => item.type === "tool")!
      yield* f.commit({
        records: [
          { id: "c", kind: "carrier", anchor: SessionMessage.ID.fromEvent(f.first.id), text: "summary" },
          { id: "o", kind: "omit", intervals: [{ lo: 1, hi: 1 }], unit: "c" },
          { id: "p", kind: "dropItem", target: { messageID: row.message.id, callID: tool.id }, unit: "c" },
        ],
      })
      yield* f.commit({
        records: [
          { id: "consumer", kind: "carrier", anchor: SessionMessage.ID.fromEvent(f.first.id), text: "consumed" },
        ],
        supersede: [{ by: "consumer", ids: ["c"] }],
      })
      yield* f.commit({ records: [], retire: ["consumer"] })
      const original = Schema.encodeSync(SessionMessage.Assistant)(row.message).content
      // Same canonical split-part representation: a no-op is a positive preservation control.
      const state = yield* f.store.session(f.id)
      yield* f.bus.publish(SessionEvent.MessageContentUpdated, {
        sessionID: f.id,
        messageID: row.message.id,
        content: original,
      })
      expect(yield* f.store.session(f.id)).toEqual(state)
      const event = yield* f.bus.publish(SessionEvent.MessageContentUpdated, {
        sessionID: f.id,
        messageID: row.message.id,
        content: original.filter((item) => item.type !== "tool"),
      })
      expect((yield* f.store.records(f.id)).every((r) => r.retired?.reason === "content-changed")).toBe(true)
      expect((yield* f.store.session(f.id))?.revision).toBeGreaterThanOrEqual(event.durable.seq)
      yield* advance(() => f.events.some((e) => e.type === "retired"))
      expect(f.events.filter((e) => e.type === "retired")).toHaveLength(1)
      expect(f.events.find((e) => e.type === "retired")).toMatchObject({
        ids: ["c", "o", "p", "consumer"],
        reason: "content-changed",
      })
      const before = (yield* f.store.records(f.id)).map((record) => record.id)
      expect(before).toHaveLength(4)
      const later = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.id, text: "later revert boundary" })
      yield* f.bus.publish(SessionEvent.RevertEvent.Committed, {
        sessionID: f.id,
        to: SessionMessage.ID.fromEvent(later.id),
      })
      const surviving = yield* f.store.records(f.id)
      expect(surviving.map((record) => record.id)).toEqual(before)
      expect(surviving.every((r) => r.retired?.reason === "content-changed")).toBe(true)
    }),
)

it.effect("failed projected update rolls back row, retirements and sequence and never publishes follow-on facts", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const row = assistant()
    yield* ContextFixture.rows(f.id, [row])
    const tool = row.message.content.find((item) => item.type === "tool")!
    yield* f.commit({
      records: [{ id: "p", kind: "dropItem", target: { messageID: row.message.id, callID: tool.id } }],
    })
    const before = yield* f.store.session(f.id)
    yield* f.bus.project(SessionEvent.MessageContentUpdated, () => Effect.die(new Error("rollback after context step")))
    const result = yield* f.bus
      .publish(SessionEvent.MessageContentUpdated, { sessionID: f.id, messageID: row.message.id, content: [] })
      .pipe(Effect.exit)
    expect(Exit.isFailure(result)).toBe(true)
    expect(yield* f.store.session(f.id)).toEqual(before)
    expect((yield* f.store.records(f.id))[0]?.retired).toBeUndefined()
    equal((yield* f.raw.message(row.message.id))?.message, row.message, "rolled-back raw content")
    yield* drain
    expect(f.events).toEqual([])
  }),
)

it.effect("revert removes bindings in one cleanup and reports assistant IDs collected before cascading delete", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const row = assistant()
    yield* ContextFixture.rows(f.id, [row])
    yield* f.db
      .insert(ContextReadingTable)
      .values([
        { session_id: f.id, assistant_message_id: row.message.id, revision: 2, attempt: 1 },
        {
          session_id: f.id,
          assistant_message_id: SessionMessage.ID.make("msg_never_written"),
          revision: 2,
          attempt: 2,
        },
      ])
      .run()
    const event = yield* f.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: f.id, to: row.message.id })
    expect(yield* f.db.select().from(ContextReadingTable).all()).toEqual([])
    expect(ContextLifecycle.fact(event)).toEqual({
      type: "revert",
      sessionID: f.id,
      boundary: row.seq,
      deletedAssistantIDs: [row.message.id],
      droppedSyntheticIDs: [],
    })
  }),
)

it.effect(
  "revert captures dropped native waiting synthetics in enqueue order across producers, not user or controls",
  () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const earlier = SessionMessage.ID.make("msg_notice_earlier")
      yield* f.bus.publish(SessionEvent.InboxEnqueued, {
        sessionID: f.id,
        inboxID: earlier,
        item: { type: "synthetic", delivery: "queue", payload: { text: "earlier notice" } },
      })
      const row = assistant()
      yield* ContextFixture.rows(f.id, [row])
      const first = SessionMessage.ID.make("msg_z_notice")
      const second = SessionMessage.ID.make("msg_a_notice")
      yield* f.bus.publish(SessionEvent.InboxEnqueued, {
        sessionID: f.id,
        inboxID: first,
        item: { type: "synthetic", delivery: "queue", payload: { text: "ICM", metadata: { producer: "icm" } } },
      })
      yield* f.bus.publish(SessionEvent.InboxEnqueued, {
        sessionID: f.id,
        inboxID: SessionMessage.ID.make("msg_waiting_user"),
        item: { type: "user", delivery: "queue", payload: { text: "user" } },
      })
      yield* f.bus.publish(SessionEvent.InboxEnqueued, {
        sessionID: f.id,
        inboxID: SessionMessage.ID.make("msg_waiting_control"),
        item: { type: "compaction", delivery: "queue", payload: {} },
      })
      yield* f.bus.publish(SessionEvent.InboxEnqueued, {
        sessionID: f.id,
        inboxID: second,
        item: { type: "synthetic", delivery: "queue", payload: { text: "other", metadata: { producer: "other" } } },
      })
      const event = yield* f.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: f.id, to: row.message.id })
      expect(ContextLifecycle.fact(event)).toEqual({
        type: "revert",
        sessionID: f.id,
        boundary: row.seq,
        deletedAssistantIDs: [row.message.id],
        droppedSyntheticIDs: [first, second],
      })
      const waiting = yield* f.db.select({ id: SessionInboxTable.id }).from(SessionInboxTable).all()
      expect(waiting).toEqual([{ id: earlier }])
    }),
)

it.effect("bounded lifecycle timeout sets failing, reconciles on next preparation, then success returns active", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const calls: string[] = []
    const started = yield* Deferred.make<void>()
    const slow = { value: true }
    yield* f.owners.register(
      "plugin",
      ContextFixture.registration({
        hooks: {
          ...ContextFixture.hooks,
          lifecycle: (event) =>
            Effect.gen(function* () {
              calls.push(event.type)
              yield* Deferred.succeed(started, undefined)
              if (slow.value) yield* Effect.never
            }),
        },
      }),
    )
    const state = (yield* f.store.session(f.id))!
    const fiber = yield* Effect.forkChild(f.hooks.lifecycle({ type: "compaction", sessionID: f.id, boundary: 1 }), {
      startImmediately: true,
    })
    yield* Deferred.await(started)
    yield* Effect.yieldNow
    yield* TestClock.adjust("1001 millis")
    yield* Fiber.join(fiber)
    expect(f.owners.status(state)).toBe("failing")
    slow.value = false
    yield* f.hooks.reconcile(state)
    expect(calls).toEqual(["compaction", "reconcile"])
    expect(f.owners.status(state)).toBe("active")
    yield* f.hooks.reconcile(state)
    expect(calls).toHaveLength(2)
    const failed = yield* f.hooks.call(state, "project", () => Effect.die(new Error("owner threw")))
    expect(Option.isNone(failed)).toBe(true)
    expect(f.owners.status(state)).toBe("failing")
    expect(Option.isSome(yield* f.hooks.call(state, "prepared", () => Effect.void))).toBe(true)
    expect(f.owners.status(state)).toBe("active")
  }),
)

it.effect("notice is stored once per inactive status, only with live records, and reused responses defer", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* f.commit({
      records: [{ id: "c", kind: "carrier", anchor: SessionMessage.ID.fromEvent(f.first.id), text: "summary" }],
    })
    const state = (yield* f.store.session(f.id))!
    expect((yield* ContextNotice.store(f.db, f.bus, f.owners, state, { reused: false })).status).toBe("skipped")
    f.owners.failed(f.id)
    expect((yield* ContextNotice.store(f.db, f.bus, f.owners, state, { reused: true })).status).toBe("deferred")
    const first = yield* ContextNotice.store(f.db, f.bus, f.owners, state, { reused: false })
    expect(first.status).toBe("stored")
    if (first.status === "stored")
      expect(first.row.type === "synthetic" && first.row.text).toContain("Earlier management stays in force")
    expect((yield* ContextNotice.store(f.db, f.bus, f.owners, state, { reused: false })).status).toBe("existing")
    f.owners.succeeded(f.id)
    expect((yield* ContextNotice.store(f.db, f.bus, f.owners, state, { reused: false })).status).toBe("skipped")
    f.owners.failed(f.id)
    expect((yield* ContextNotice.store(f.db, f.bus, f.owners, state, { reused: false })).status).toBe("existing")
    yield* f.commit({ records: [], state: { version: 1, blob: "later management" } })
    const revised = (yield* f.store.session(f.id))!
    expect(revised.revision).toBeGreaterThan(state.revision)
    expect((yield* ContextNotice.store(f.db, f.bus, f.owners, revised, { reused: false })).status).toBe("stored")
    if (first.status !== "stored") throw new Error("Expected the first stored notice")
    yield* f.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: f.id, to: first.row.id })
    yield* drain
    f.owners.failed(f.id)
    expect(
      (yield* ContextNotice.store(f.db, f.bus, f.owners, yield* f.store.session(f.id), { reused: false })).status,
    ).toBe("stored")
    const absent: ContextOwners.Interface = { ...f.owners, status: () => "absent" }
    expect(
      (yield* ContextNotice.store(f.db, f.bus, absent, yield* f.store.session(f.id), { reused: false })).status,
    ).toBe("stored")
    yield* f.release.release(f.id)
    expect(
      (yield* ContextNotice.store(f.db, f.bus, f.owners, yield* f.store.session(f.id), { reused: false })).status,
    ).toBe("skipped")
    expect(yield* f.release.reenroll(f.id)).toEqual({ ok: true })
    expect(yield* f.release.reenroll(f.id)).toEqual({ ok: false, reason: "not-released" })
  }),
)

it.effect("released sessions receive only release, never later fork/revert/compaction or ordinary owner hooks", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* f.commit({
      records: [{ id: "c", kind: "carrier", anchor: SessionMessage.ID.fromEvent(f.first.id), text: "summary" }],
    })
    const later = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.id, text: "later" })
    yield* f.release.release(f.id)
    expect(f.events.map((event) => event.type)).toEqual(["release"])
    const child = yield* fork(f, SessionMessage.ID.fromEvent(later.id))
    yield* f.bus.publish(SessionEvent.RevertEvent.Committed, {
      sessionID: f.id,
      to: SessionMessage.ID.fromEvent(later.id),
    })
    yield* f.hooks.lifecycle({ type: "compaction", sessionID: f.id, boundary: 1 })
    yield* f.hooks.lifecycle({ type: "retired", sessionID: f.id, ids: ["c"], reason: "content-changed" })
    const state = (yield* f.store.session(f.id))!
    const called = { value: false }
    expect(
      Option.isNone(
        yield* f.hooks.call(state, "preRender", () =>
          Effect.sync(() => {
            called.value = true
          }),
        ),
      ),
    ).toBe(true)
    yield* f.hooks.reconcile(state)
    yield* drain
    expect(called.value).toBe(false)
    expect(f.events.map((event) => event.type)).toEqual(["release"])
    expect(f.owners.status(state)).toBe("released")
    expect(f.owners.status(yield* f.store.session(child.data.sessionID))).toBe("released")
  }),
)

it.effect("a failed lifecycle delivery leaves the subscriber alive and queues that session for reconcile", () =>
  Effect.gen(function* () {
    const f = yield* ContextFixture.seed()
    yield* ContextFixture.enroll(f)
    const calls: LifecycleEvent[] = []
    yield* f.owners.register(
      "plugin",
      ContextFixture.registration({
        hooks: {
          ...ContextFixture.hooks,
          lifecycle: (event) =>
            Effect.sync(() => {
              calls.push(event)
            }),
        },
      }),
    )
    const first = Session.ID.make("ses_delivery_first")
    const fault = { value: true }
    const store: ContextStore.Interface = {
      ...f.store,
      session: (id) =>
        Effect.suspend(() => {
          if (id === first && fault.value) {
            fault.value = false
            return Effect.die(new Error("one delivery read failed"))
          }
          return f.store.session(id)
        }),
    }
    const hooks = yield* ContextHooks.make().pipe(
      Effect.provideService(ContextOwners.Service, f.owners),
      Effect.provideService(ContextStore.Service, store),
    )
    const child = (id: Session.ID) =>
      f.bus.publish(SessionEvent.Forked, {
        sessionID: id,
        parentID: f.id,
        boundary: { type: "through", messageID: SessionMessage.ID.fromEvent(f.second.id) },
      })
    yield* child(first)
    const state = (yield* f.store.session(first))!
    yield* advance(() => f.owners.status(state) === "failing")
    yield* child(Session.ID.make("ses_delivery_second"))
    yield* advance(() => calls.some((event) => event.type === "fork" && event.sessionID === "ses_delivery_second"))
    yield* hooks.reconcile(state)
    expect(calls.map((event) => event.type)).toEqual(["fork", "reconcile"])
    expect(f.owners.status(state)).toBe("active")
  }),
)

it.effect("a failed retirement follow-on does not stop the next committed content-change event", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const row = assistant()
    yield* ContextFixture.rows(f.id, [row])
    const tool = row.message.content.find((item) => item.type === "tool")!
    const attempts = { value: 0 }
    const sent: string[] = []
    const publish: Bus.Interface["publish"] = (definition, data, options) => {
      attempts.value++
      if (attempts.value === 1) return Effect.die(new Error("one follow-on publish failed"))
      return f.bus.publish(definition, data, options).pipe(
        Effect.tap((event) =>
          Effect.sync(() => {
            sent.push(event.type)
          }),
        ),
      )
    }
    // Additional observer with a fault at its publish boundary; the ordinary global observer remains unmodified.
    yield* ContextLifecycle.observe(f.db, { ...f.bus, publish })
    const original = Schema.encodeSync(SessionMessage.Assistant)(row.message).content
    const edit = (content: typeof original) =>
      f.bus.publish(SessionEvent.MessageContentUpdated, { sessionID: f.id, messageID: row.message.id, content })
    const changed = original.filter((item) => item.type !== "tool")
    yield* f.commit({
      records: [{ id: "one", kind: "dropItem", target: { messageID: row.message.id, callID: tool.id } }],
    })
    yield* edit(changed)
    yield* advance(() => attempts.value === 1)
    yield* edit(original)
    yield* f.commit({
      records: [{ id: "two", kind: "dropItem", target: { messageID: row.message.id, callID: tool.id } }],
    })
    yield* edit(changed)
    yield* advance(() => sent.length === 1)
    expect(attempts.value).toBe(2)
    expect(sent).toEqual(["context.retired"])
  }),
)

it.effect("mixed owner defects and incidental interrupts become failing; caller cancellation stays cancellation", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const state = (yield* f.store.session(f.id))!
    const mixed = Cause.combine(Cause.die(new Error("owner defect")), Cause.interrupt(42))
    expect(Option.isNone(yield* f.hooks.call(state, "project", () => Effect.failCause(mixed)))).toBe(true)
    expect(f.owners.status(state)).toBe("failing")
    yield* f.hooks.call(state, "prepared", () => Effect.void)
    const waiting = yield* Effect.forkChild(
      f.hooks.call(state, "project", () => Effect.never),
      { startImmediately: true },
    )
    yield* Fiber.interrupt(waiting)
    expect(f.owners.status(state)).toBe("active")
  }),
)

it.effect("an enrolled fork does not decode a malformed untargeted row that stock copies", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* f.commit({
      records: [{ id: "c", kind: "carrier", anchor: SessionMessage.ID.fromEvent(f.first.id), text: "summary" }],
    })
    const id = SessionMessage.ID.make("msg_untargeted_bad")
    const data = { text: { invalid: "not a string" }, time: { created: 0 } }
    yield* f.db
      .insert(SessionMessageTable)
      .values({
        id,
        session_id: f.id,
        type: "user",
        seq: 100,
        time_created: 0,
        data: sql`json(${JSON.stringify(data)})`,
      })
      .run()
    const raw = yield* f.db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, id)).get()
    expect(() => ContextContent.decode(raw!)).toThrow()
    const event = yield* fork(f, id)
    const copied = yield* f.db
      .select()
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.session_id, event.data.sessionID))
      .all()
    expect(JSON.stringify(copied.find((row) => row.seq === 100)?.data)).toBe(JSON.stringify(data))
    expect((yield* f.store.records(event.data.sessionID)).map((record) => record.id)).toEqual(["c"])
  }),
)

it.effect("a fork child's canonical hashes preserve an unchanged rewrite and retire its unit only on a real edit", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const row = assistant()
    yield* ContextFixture.rows(f.id, [row])
    const author = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.id, text: "settled author" })
    const tool = row.message.content.find((item) => item.type === "tool")!
    yield* f.commit({
      records: [
        { id: "c", kind: "carrier", anchor: row.message.id, text: "summary" },
        { id: "p", kind: "dropItem", unit: "c", target: { messageID: row.message.id, callID: tool.id } },
      ],
    })
    const event = yield* fork(f, SessionMessage.ID.fromEvent(author.id))
    const child = event.data.sessionID
    const target = SessionMessage.ID.make(`${SessionMessage.ID.fromEvent(event.id)}_${row.seq}`)
    const content = Schema.encodeSync(SessionMessage.Assistant)(row.message).content
    const before = yield* f.store.session(child)
    const noop = yield* f.bus.publish(SessionEvent.MessageContentUpdated, {
      sessionID: child,
      messageID: target,
      content,
    })
    expect(ContextLifecycle.fact(noop)).toBeUndefined()
    expect(yield* f.store.session(child)).toEqual(before)
    expect((yield* f.store.records(child)).map((record) => [record.id, record.retired])).toEqual([
      ["c", undefined],
      ["p", undefined],
    ])
    const changed = yield* f.bus.publish(SessionEvent.MessageContentUpdated, {
      sessionID: child,
      messageID: target,
      content: content.filter((item) => item.type !== "tool"),
    })
    expect(ContextLifecycle.fact(changed)).toMatchObject({ type: "retired", sessionID: child, ids: ["c", "p"] })
    expect((yield* f.store.records(child)).map((record) => record.retired?.reason)).toEqual([
      "content-changed",
      "content-changed",
    ])
    expect((yield* f.store.records(f.id)).map((record) => record.retired)).toEqual([undefined, undefined])
  }),
)

it.effect("native assistant content change reports only changed stamps and preserves already released consumers", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const row = assistant()
    yield* ContextFixture.rows(f.id, [row])
    yield* f.commit({ records: [{ id: "old", kind: "carrier", anchor: row.message.id, text: "old enrollment" }] })
    yield* f.release.release(f.id)
    const stamp = (yield* f.store.records(f.id))[0]!.retired
    expect(yield* f.release.reenroll(f.id)).toEqual({ ok: true })
    yield* f.owners.enroll(f.input)
    yield* f.commit({
      records: [
        { id: "r", kind: "omit", intervals: [{ lo: row.seq, hi: row.seq }] },
        { id: "live", kind: "carrier", anchor: row.message.id, text: "live consumer" },
      ],
    })
    const content = Schema.encodeSync(SessionMessage.Assistant)(row.message).content
    const event = yield* f.bus.publish(SessionEvent.MessageContentUpdated, {
      sessionID: f.id,
      messageID: row.message.id,
      content: content.filter((item) => item.type !== "tool"),
    })
    expect(ContextLifecycle.fact(event)).toMatchObject({
      type: "retired",
      ids: ["r", "live"],
      reason: "content-changed",
    })
    yield* advance(() => f.events.some((event) => event.type === "retired"))
    expect((yield* f.store.records(f.id)).map((record) => [record.id, record.retired?.reason])).toEqual([
      ["old", "released"],
      ["r", "content-changed"],
      ["live", "content-changed"],
    ])
    expect((yield* f.store.records(f.id))[0]?.retired).toEqual(stamp)
    expect(f.events.filter((event) => event.type === "retired")).toEqual([
      { type: "retired", sessionID: f.id, ids: ["r", "live"], reason: "content-changed" },
    ])
  }),
)

it.effect("real reopen and settle producers keep an unchanged unit; a later content edit retires it", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const row = assistant()
    yield* ContextFixture.rows(f.id, [row])
    const tool = row.message.content.find((item) => item.type === "tool")!
    yield* f.commit({
      records: [
        { id: "c", kind: "carrier", anchor: row.message.id, text: "summary" },
        { id: "o", kind: "omit", intervals: [{ lo: row.seq, hi: row.seq }], unit: "c" },
        { id: "p", kind: "dropItem", target: { messageID: row.message.id, callID: tool.id }, unit: "c" },
      ],
    })
    const before = { state: yield* f.store.session(f.id), records: yield* f.store.records(f.id, { bodies: true }) }
    const opened = yield* f.bus.publish(SessionEvent.Step.Started, {
      sessionID: f.id,
      assistantMessageID: row.message.id,
      agent: ContextFixture.agent,
      model: ContextFixture.model,
      started: 1000,
    })
    expect(ContextLifecycle.fact(opened)).toBeUndefined()
    const message = (yield* f.raw.message(row.message.id))?.message
    if (message?.type !== "assistant") throw new Error("Missing reopened assistant")
    expect(message.time.completed).toBeUndefined()
    expect(message.content).toEqual(row.message.content)
    const ended = yield* f.bus.publish(SessionEvent.Step.Ended, {
      sessionID: f.id,
      assistantMessageID: row.message.id,
      finish: "stop",
      cost: Money.USD.make(1),
      tokens: TokenUsage.Info.make({ input: 99, output: 9, reasoning: 0, cache: { read: 0, write: 0 } }),
    })
    expect(ContextLifecycle.fact(ended)).toBeUndefined()
    expect({ state: yield* f.store.session(f.id), records: yield* f.store.records(f.id, { bodies: true }) }).toEqual(
      before,
    )
    const changed = yield* f.bus.publish(SessionEvent.MessageContentUpdated, {
      sessionID: f.id,
      messageID: row.message.id,
      content: [],
    })
    expect(ContextLifecycle.fact(changed)).toMatchObject({ type: "retired", ids: ["c", "o", "p"] })
    expect((yield* f.store.records(f.id)).map((record) => record.retired?.reason)).toEqual([
      "content-changed",
      "content-changed",
      "content-changed",
    ])
  }),
)

it.effect("fork copies a retired record's digest verbatim, so a child revert cannot launder stale content", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const row = assistant()
    yield* ContextFixture.rows(f.id, [row])
    yield* f.commit({ records: [{ id: "c", kind: "carrier", anchor: row.message.id, text: "old decision" }] })
    const author = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.id, text: "retiring author" })
    yield* f.commit({ records: [], retire: ["c"] })
    const saved = (yield* f.db.select().from(ContextRecordTable).where(eq(ContextRecordTable.session_id, f.id)).get())!
      .content_hash!
    const original = Schema.encodeSync(SessionMessage.Assistant)(row.message).content
    const content = [...original, { type: "text" as const, text: "changed while the old decision was retired" }]
    const change = yield* f.bus.publish(SessionEvent.MessageContentUpdated, {
      sessionID: f.id,
      messageID: row.message.id,
      content,
    })
    expect(ContextLifecycle.fact(change)).toBeUndefined()
    const event = yield* fork(f, SessionMessage.ID.fromEvent(author.id))
    const child = event.data.sessionID
    const hash = (yield* f.db.select().from(ContextRecordTable).where(eq(ContextRecordTable.session_id, child)).get())!
      .content_hash!
    const target = SessionMessage.ID.make(`${SessionMessage.ID.fromEvent(event.id)}_${row.seq}`)
    expect(hash).toEqual(saved.map((item) => ({ ...item, target: { ...item.target, messageID: target } })))
    yield* f.bus.publish(SessionEvent.RevertEvent.Committed, {
      sessionID: child,
      to: SessionMessage.ID.make(`${SessionMessage.ID.fromEvent(event.id)}_${author.durable.seq}`),
    })
    expect((yield* f.store.records(child))[0]?.retired).toBeUndefined()
    const checked = yield* f.bus.publish(SessionEvent.MessageContentUpdated, {
      sessionID: child,
      messageID: target,
      content,
    })
    expect(ContextLifecycle.fact(checked)).toMatchObject({ type: "retired", sessionID: child, ids: ["c"] })
    expect((yield* f.store.records(child))[0]?.retired?.reason).toBe("content-changed")
    expect((yield* f.store.records(f.id))[0]?.retired?.reason).toBe("owner")
  }),
)

it.effect("fork preserves an active parent's stale digest when test-local setup bypasses the update hook", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const row = assistant()
    yield* ContextFixture.rows(f.id, [row])
    yield* f.commit({
      records: [{ id: "c", kind: "carrier", anchor: row.message.id, text: "decision on old content" }],
    })
    const saved = (yield* f.db.select().from(ContextRecordTable).where(eq(ContextRecordTable.session_id, f.id)).get())!
      .content_hash!
    // Test-only stale-parent arrangement: bypass updateMessage/retirement, changing the real split stored text.
    yield* f.db
      .update(SessionPartTable)
      .set({ data: sql`json_set(${SessionPartTable.data}, '$.text', 'test-local changed parent content')` })
      .where(and(eq(SessionPartTable.message_id, row.message.id), eq(SessionPartTable.type, "text")))
      .run()
    expect((yield* f.store.records(f.id))[0]?.retired).toBeUndefined()
    const event = yield* fork(f, row.message.id)
    const child = event.data.sessionID
    const target = SessionMessage.ID.make(`${SessionMessage.ID.fromEvent(event.id)}_${row.seq}`)
    const record = (yield* f.db
      .select()
      .from(ContextRecordTable)
      .where(eq(ContextRecordTable.session_id, child))
      .get())!
    const stored = (yield* f.db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, target)).get())!
    const [parts] = yield* SessionHistory.withParts(f.db, [stored])
    const message = ContextContent.decode(parts!)
    expect(record.retired_reason).toBeNull()
    expect(record.content_hash).toEqual(
      saved.map((item) => ({ ...item, target: { ...item.target, messageID: target } })),
    )
    expect(record.content_hash![0]!.hash).not.toBe(ContextContent.hash(message, record.content_hash![0]!.target))
  }),
)
