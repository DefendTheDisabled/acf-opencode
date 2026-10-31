import { expect } from "bun:test"
import { eq, sql } from "drizzle-orm"
import { Effect, Exit } from "effect"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import type { CommitInput } from "@opencode/plugin/effect/acf-context"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { SessionMessageTable, SessionPartTable } from "@opencode/core/session/sql"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextRecords } from "@opencode/core/acf/context/records"
import { ContextStore } from "@opencode/core/acf/context/store"
import { goals, validate } from "@opencode/core/acf/context/validate"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { testEffect } from "../../lib/effect"

// WIP commit-input reader tests; no claim of a wired commit service or owner/hold handling yet.
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Global.node,
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      ContextStore.node,
    ]),
  ),
)
const id = Session.ID.make("ses_prepare")
const agent = Agent.ID.make("build")
const model = { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }
const seed = Effect.fn(function* () {
  const db = (yield* Database.Service).db
  const bus = yield* Bus.Service
  const directory = AbsolutePath.make("C:/cp097")
  yield* db.insert(ProjectTable).values({ id: Project.ID.global, worktree: directory, sandboxes: [] }).run()
  yield* bus.publish(SessionEvent.Created, {
    sessionID: id,
    projectID: Project.ID.global,
    location: { directory },
    slug: "fixture",
    version: "fixture",
  })
  const first = yield* bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "target" })
  const second = yield* bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "author" })
  const enrolled = yield* bus.publish(AcfContextEvent.Enrolled, { sessionID: id, owner: "icm", api: 1, template: null })
  return {
    db,
    bus,
    raw: yield* SessionStore.Service,
    store: yield* ContextStore.Service,
    first,
    second,
    revision: enrolled.durable.seq,
  }
})

it.effect(
  "prepare binds outside an unfinished assistant and decodes its real stored tool parts for a call author",
  () =>
    Effect.gen(function* () {
      const fixture = yield* seed()
      const assistantMessageID = SessionMessage.ID.make("msg_running_author")
      yield* fixture.bus.publish(SessionEvent.Step.Started, {
        sessionID: id,
        assistantMessageID,
        agent,
        model,
        started: 0,
      })
      yield* fixture.bus.publish(SessionEvent.Tool.Input.Started, {
        sessionID: id,
        assistantMessageID,
        id: "call",
        name: "compress",
      })
      yield* fixture.bus.publish(SessionEvent.Tool.Called, {
        sessionID: id,
        assistantMessageID,
        id: "call",
        input: {},
        executed: false,
      })
      // Fresh assistants can be inline. Seed the migrated layout losslessly, then let the real projector update it.
      const before = yield* fixture.raw.message(assistantMessageID)
      expect(before).toBeDefined()
      const original = yield* fixture.db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.id, assistantMessageID))
        .get()
      if (!original || !("content" in original.data)) throw new Error("Missing inline assistant seed")
      const item = original.data.content[0]
      if (item?.type !== "tool" || item.state.status !== "running") throw new Error("Missing running tool seed")
      yield* fixture.db
        .insert(SessionPartTable)
        .values({
          message_id: assistantMessageID,
          session_id: id,
          ordinal: 0,
          type: item.type,
          call_id: item.id,
          data: item,
          time_created: original.time_created,
          time_updated: original.time_updated,
        })
        .run()
      yield* fixture.db
        .update(SessionMessageTable)
        .set({ data: sql`json_set(${SessionMessageTable.data}, '$.content', json('[]'))` })
        .where(eq(SessionMessageTable.id, assistantMessageID))
        .run()
      expect(yield* fixture.raw.message(assistantMessageID)).toEqual(before)
      yield* fixture.db
        .update(SessionPartTable)
        .set({ data: { ...item, state: { ...item.state, input: { wrong: "seed" } } } })
        .where(eq(SessionPartTable.message_id, assistantMessageID))
        .run()
      expect(yield* fixture.raw.message(assistantMessageID)).not.toEqual(before)
      yield* fixture.db
        .update(SessionPartTable)
        .set({ data: item })
        .where(eq(SessionPartTable.message_id, assistantMessageID))
        .run()
      expect(yield* fixture.raw.message(assistantMessageID)).toEqual(before)
      yield* fixture.bus.publish(SessionEvent.Tool.Called, {
        sessionID: id,
        assistantMessageID,
        id: "call",
        input: { stored: true },
        executed: false,
      })
      const input: CommitInput = {
        base: fixture.revision,
        author: { kind: "operator" },
        records: [
          { id: "o", kind: "omit", intervals: [{ lo: fixture.first.durable.seq, hi: fixture.second.durable.seq }] },
        ],
      }
      const operator = yield* ContextCommit.prepare(fixture.db, id, "icm", input)
      expect(operator.validation.rejected).toEqual([])
      expect(operator.author?.message.id).toBe(SessionMessage.ID.fromEvent(fixture.second.id))
      const called = yield* ContextCommit.prepare(fixture.db, id, "icm", {
        ...input,
        author: { kind: "tool-call", messageID: assistantMessageID, callID: "call" },
      })
      expect(called.validation.rejected).toEqual([])
      expect(called.author?.message).toMatchObject({
        id: assistantMessageID,
        content: [{ type: "tool", id: "call", state: { status: "running", input: { stored: true } } }],
      })
      const stored = yield* fixture.db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.id, assistantMessageID))
        .get()
      expect(stored && "content" in stored.data ? stored.data.content : undefined).toEqual([])
      expect(
        yield* fixture.db
          .select()
          .from(SessionPartTable)
          .where(eq(SessionPartTable.message_id, assistantMessageID))
          .all(),
      ).toHaveLength(1)
      const forged = yield* ContextCommit.prepare(fixture.db, id, "icm", {
        ...input,
        author: { kind: "tool-call", messageID: assistantMessageID, callID: "forged" },
      })
      expect(forged.validation.rejected.some((rejection) => rejection.code === "unknown-author")).toBe(true)
      yield* fixture.bus.publish(SessionEvent.Step.Failed, {
        sessionID: id,
        assistantMessageID,
        error: { type: "unknown", message: "fixture" },
      })
      const failed = yield* ContextCommit.prepare(fixture.db, id, "icm", {
        base: fixture.revision,
        author: { kind: "preparation" },
        records: [],
        state: { version: 1, blob: null },
      })
      expect(failed.author?.message.id).toBe(assistantMessageID)
      expect(failed.validation.rejected).toEqual([])
    }),
)

it.effect("prepare supplies old live sibling row classes even for a state-only batch", () =>
  Effect.gen(function* () {
    const fixture = yield* seed()
    const assistantMessageID = SessionMessage.ID.make("msg_two_texts")
    const started = yield* fixture.bus.publish(SessionEvent.Step.Started, {
      sessionID: id,
      assistantMessageID,
      agent,
      model,
      started: 0,
    })
    for (const ordinal of [0, 1]) {
      yield* fixture.bus.publish(SessionEvent.Text.Started, { sessionID: id, assistantMessageID, ordinal })
      yield* fixture.bus.publish(SessionEvent.Text.Ended, {
        sessionID: id,
        assistantMessageID,
        ordinal,
        text: `text ${ordinal}`,
      })
    }
    yield* fixture.bus.publish(SessionEvent.Step.Failed, {
      sessionID: id,
      assistantMessageID,
      error: { type: "unknown", message: "fixture" },
    })
    const initial = yield* ContextCommit.prepare(fixture.db, id, "icm", {
      base: fixture.revision,
      author: { kind: "operator" },
      records: [0, 1].map((ordinal) => ({
        id: `r${ordinal}`,
        kind: "replace",
        target: { messageID: assistantMessageID, ordinal },
        field: "text",
        value: `replacement ${ordinal}`,
      })),
    })
    expect(initial.validation.rejected).toEqual([])
    const committed = yield* fixture.bus.publish(AcfContextEvent.Committed, {
      sessionID: id,
      owner: "icm",
      base: fixture.revision,
      author: { kind: "operator", messageID: assistantMessageID, seq: started.durable.seq },
      records: ContextRecords.resolve(initial.validation.records, initial.rows),
      retire: [],
      closure: [],
      supersede: [],
      normalized: initial.validation.normalized,
    })
    const tail = yield* fixture.bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "different tail" })
    const input: CommitInput = {
      base: committed.durable.seq,
      author: { kind: "operator" },
      records: [],
      state: { version: 1, blob: false },
    }
    const prepared = yield* ContextCommit.prepare(fixture.db, id, "icm", input)
    expect(prepared.validation.rejected).toEqual([])
    expect(prepared.rows.some((row) => row.message.id === assistantMessageID)).toBe(true)
    const negative = validate(input, {
      owner: "icm",
      rows: prepared.rows.filter((row) => row.message.id !== assistantMessageID),
      entries: (yield* fixture.store.records(id, { bodies: true })).map((row) => row.entry!),
      newest: tail.durable.seq,
      bound: prepared.author,
      goals: [],
      commits: 1,
    })
    expect(negative.rejected.some((rejection) => rejection.code === "duplicate-sibling")).toBe(true)
  }),
)

it.effect("prepare uses session-wide goal facts while decoding only targets, keeps, anchors and authors", () =>
  Effect.gen(function* () {
    const fixture = yield* seed()
    const kickoff = yield* fixture.bus.publish(SessionEvent.Synthetic, {
      sessionID: id,
      text: "kickoff",
      metadata: { source: "goal", goalID: "g" },
    })
    const middle = yield* fixture.bus.publish(SessionEvent.Synthetic, {
      sessionID: id,
      text: "old update",
      metadata: { source: "goal", goalID: "g" },
    })
    const newest = yield* fixture.bus.publish(SessionEvent.Synthetic, {
      sessionID: id,
      text: "newest update",
      metadata: { source: "goal", goalID: "g" },
    })
    const tail = yield* fixture.bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "tail" })
    const unrelated = SessionMessage.ID.fromEvent(fixture.first.id)
    yield* fixture.db
      .update(SessionMessageTable)
      .set({ data: sql`'{}'` })
      .where(eq(SessionMessageTable.id, unrelated))
      .run()
    expect(Exit.isFailure(yield* fixture.raw.message(unrelated).pipe(Effect.exit))).toBe(true)
    const input: CommitInput = {
      base: fixture.revision,
      author: { kind: "operator" },
      records: [{ id: "goals", kind: "omit", intervals: [{ lo: kickoff.durable.seq, hi: middle.durable.seq }] }],
    }
    const prepared = yield* ContextCommit.prepare(fixture.db, id, "icm", input)
    expect(prepared.validation.rejected).toEqual([])
    expect(prepared.validation.normalized).toEqual([
      { record: "goals", kept: [SessionMessage.ID.fromEvent(kickoff.id)] },
    ])
    expect(prepared.rows.some((row) => row.message.id === SessionMessage.ID.fromEvent(newest.id))).toBe(false)
    expect(prepared.rows.some((row) => row.message.id === unrelated)).toBe(false)
    const negative = validate(input, {
      rows: prepared.rows,
      entries: [],
      owner: "icm",
      newest: tail.durable.seq,
      bound: prepared.author,
      goals: goals(prepared.rows),
      commits: 0,
    })
    expect(negative.normalized).toEqual([
      { record: "goals", kept: [SessionMessage.ID.fromEvent(kickoff.id), SessionMessage.ID.fromEvent(middle.id)] },
    ])
    const corrupt = yield* ContextCommit.prepare(fixture.db, id, "icm", {
      ...input,
      records: [
        { id: "bad", kind: "omit", intervals: [{ lo: fixture.first.durable.seq, hi: fixture.first.durable.seq }] },
      ],
    }).pipe(Effect.exit)
    expect(Exit.isFailure(corrupt)).toBe(true)
  }),
)

it.effect("malformed top-level batches stay on the frozen validator's schema rejection path", () =>
  Effect.gen(function* () {
    const fixture = yield* seed()
    const malformed = { records: "not an array" } as unknown as CommitInput
    const result = yield* ContextCommit.prepare(fixture.db, id, "icm", malformed)
    expect(result.validation.rejected).toEqual([{ code: "schema" }])
    expect(result.rows).toEqual([])
  }),
)
