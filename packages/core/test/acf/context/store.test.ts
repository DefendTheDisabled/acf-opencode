import { expect, test } from "bun:test"
import { asc, eq, sql, type SQL } from "drizzle-orm"
import { SQLiteDialect } from "drizzle-orm/sqlite-core"
import { DateTime, Effect, Exit, Stream } from "effect"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { Durable } from "@opencode/schema/durable-event-manifest"
import { EventManifest } from "@opencode/schema/event-manifest"
import { Event } from "@opencode/schema/event"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionEvent } from "@opencode/schema/session-event"
import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/schema/schema"
import type { ContextRecord, LabelTemplate } from "@opencode/plugin/effect/acf-context"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { DatabaseMigration } from "@opencode/core/database/migration"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { SessionMessageTable } from "@opencode/core/session/sql"
import { ProjectTable } from "@opencode/core/project/sql"
import { EventTable } from "@opencode/core/event/sql"
import { ContextStore } from "@opencode/core/acf/context/store"
import { ContextStaleBase } from "@opencode/core/acf/context/projector"
import {
  ContextCommitTable,
  ContextLabelTable,
  ContextReadingTable,
  ContextRecordTable,
} from "@opencode/core/acf/context/sql"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { testEffect } from "../../lib/effect"
import { tmpdir } from "../../fixture/tmpdir"

const group = LayerNode.group([
  Global.node,
  Database.node,
  Bus.node,
  SessionProjector.node,
  SessionStore.node,
  ContextStore.node,
])
const graph = AppNodeBuilder.build(group, [Bus.node.replace(Bus.configured({ persist: true }))])
const it = testEffect(graph)
const standalone = testEffect(AppNodeBuilder.build(LayerNode.group([Global.node, Database.node, ContextStore.node])))
const unlogged = testEffect(AppNodeBuilder.build(group))
const id = Session.ID.make("ses_context")
const directory = AbsolutePath.make("C:/cp097")
const template: LabelTemplate = {
  emit: false,
  separator: " ",
  open: "[",
  prefix: "m",
  blockPrefix: "b",
  minDigits: 3,
  close: "]",
}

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
    slug: "fixture",
    version: "fixture",
  })
  const first = yield* bus.publish(SessionEvent.Synthetic, { sessionID, text: "target" })
  const second = yield* bus.publish(SessionEvent.Synthetic, { sessionID, text: "author" })
  return {
    db,
    bus,
    store: yield* ContextStore.Service,
    raw: yield* SessionStore.Service,
    target: { id: SessionMessage.ID.fromEvent(first.id), seq: first.durable.seq },
    author: { id: SessionMessage.ID.fromEvent(second.id), seq: second.durable.seq },
  }
})
const enrolled = Effect.fn(function* () {
  const fixture = yield* seed()
  const event = yield* fixture.bus.publish(AcfContextEvent.Enrolled, { sessionID: id, owner: "icm", api: 1, template })
  return { ...fixture, revision: event.durable.seq }
})
const input = (
  base: number,
  author: { id: SessionMessage.ID; seq: number },
  records: readonly {
    record: ContextRecord
    targets?: readonly SessionMessage.ID[]
    anchorSeq?: number
    anchorTime?: DateTime.Utc
  }[] = [],
): typeof AcfContextEvent.Committed.data.Type => ({
  sessionID: id,
  owner: "icm",
  base,
  author: { kind: "operator", messageID: author.id, seq: author.seq },
  records: records.map((item) => ({
    id: item.record.id,
    kind: item.record.kind,
    body: item.record,
    targets: item.targets ?? [],
    authorMessageID: author.id,
    authorSeq: author.seq,
    anchorSeq: item.anchorSeq,
    anchorTime: item.anchorTime,
  })),
  retire: [],
  closure: [],
  supersede: [],
  normalized: [],
})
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
            if (typeof getSQL !== "function") throw new Error("Observed terminal without getSQL")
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

standalone.effect("context store layer independently ensures all five tables and foreign keys", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const store = yield* ContextStore.Service
    expect(yield* store.session(id)).toBeUndefined()
    expect(
      (yield* db.all<{ name: string }>(
        sql`SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '_acf_context_%'`,
      ))
        .map((row) => row.name)
        .sort(),
    ).toEqual([
      "_acf_context_commit",
      "_acf_context_label",
      "_acf_context_reading",
      "_acf_context_record",
      "_acf_context_session",
    ])
    expect(yield* db.get(sql`PRAGMA foreign_keys`)).toEqual({ foreign_keys: 1 })
    for (const name of ["session", "record", "commit", "reading", "label"]) {
      const keys = yield* db.all<{ table: string; from: string; to: string; on_delete: string }>(
        sql.raw(`PRAGMA foreign_key_list(_acf_context_${name})`),
      )
      expect(
        keys.some(
          (key) =>
            key.table === "session_v2" && key.from === "session_id" && key.to === "id" && key.on_delete === "CASCADE",
        ),
      ).toBe(true)
      if (name === "reading") expect(keys).toHaveLength(1)
    }
    const indexes = yield* db.all<{ name: string; sql: string }>(
      sql`SELECT name,sql FROM sqlite_master WHERE type='index' AND name IN ('_acf_context_record_author_idx','_acf_context_record_target_idx')`,
    )
    expect(indexes).toHaveLength(2)
    expect(indexes.some((row) => row.sql.endsWith("(session_id, author_seq)"))).toBe(true)
    expect(indexes.some((row) => row.sql.endsWith("(session_id, target_message_id)"))).toBe(true)
    yield* ContextStore.ensure(db)
    yield* DatabaseMigration.apply(db)
    expect(yield* db.all(sql`PRAGMA foreign_key_check`)).toEqual([])
  }),
)

test("all context events are durable and none is in the public event manifests", () => {
  for (const event of AcfContextEvent.DurableDefinitions) {
    expect(Durable.get(Event.versionedType(event.type, event.durable.version))).toBe(event)
    expect(EventManifest.Latest.has(event.type)).toBe(false)
    expect(EventManifest.Server.has(event.type)).toBe(false)
  }
  expect(EventManifest.Server.has(SessionEvent.Synthetic.type)).toBe(true)
})

it.effect("stock readers stay raw and an unenrolled session check is one indexed PK read", () =>
  Effect.gen(function* () {
    const fixture = yield* seed()
    const before = yield* fixture.raw.messages({ sessionID: id, order: "asc" })
    const queries: SQL[] = []
    expect(yield* ContextStore.session(observe(fixture.db, queries), id)).toBeUndefined()
    expect(queries).toHaveLength(1)
    const plan = yield* fixture.db.all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${queries[0]!}`)
    const discriminate = (rows: readonly { detail: string }[]) =>
      rows.some((row) => /SEARCH .*\(session_id=\?\)/.test(row.detail))
    expect(discriminate(plan)).toBe(true)
    const bad = yield* fixture.db.all<{ detail: string }>(sql`EXPLAIN QUERY PLAN SELECT * FROM _acf_context_session`)
    expect(discriminate(bad)).toBe(false)
    expect(yield* fixture.raw.context(id)).toEqual(before)
    expect(yield* fixture.raw.messages({ sessionID: id, order: "asc" })).toEqual(before)
    expect(yield* fixture.store.session(id)).toBeUndefined()
    expect(yield* fixture.store.records(id, { bodies: true })).toEqual([])
    expect(yield* fixture.store.labels(id)).toEqual([])
  }),
)

it.effect("committed records read metadata and optional exact bodies in one indexed query", () =>
  Effect.gen(function* () {
    const fixture = yield* enrolled()
    const omit: ContextRecord = { id: "omit", kind: "omit", intervals: [{ lo: 1, hi: 2 }], meta: null }
    const carrier: ContextRecord = {
      id: "carrier",
      kind: "carrier",
      anchor: fixture.target.id,
      text: "frozen summary",
      meta: { name: "summary" },
    }
    const replace: ContextRecord = {
      id: "replace",
      kind: "replace",
      target: { messageID: fixture.target.id },
      field: "text",
      value: "replacement",
    }
    const drop: ContextRecord = {
      id: "drop",
      kind: "dropItem",
      target: { messageID: fixture.target.id, callID: "fixture" },
    }
    const hide: ContextRecord = { id: "hide", kind: "hideCarrier", carrier: "carrier" }
    const payload = {
      ...input(fixture.revision, fixture.author, [
        { record: omit, targets: [fixture.target.id] },
        {
          record: carrier,
          targets: [fixture.target.id],
          anchorSeq: fixture.target.seq,
          anchorTime: DateTime.makeUnsafe(123),
        },
        { record: replace, targets: [fixture.target.id] },
        { record: drop, targets: [fixture.target.id] },
        { record: hide },
      ]),
      normalized: [{ record: "omit", kept: [fixture.author.id] }],
      state: { version: 4, blob: null },
      delta: null,
    }
    const event = yield* fixture.bus.publish(AcfContextEvent.Committed, payload)
    const state = yield* fixture.store.session(id)
    expect(state).toMatchObject({
      owner: "icm",
      revision: event.durable.seq,
      schemaVersion: 1,
      apiVersion: 1,
      enrolledSeq: fixture.revision,
      template,
      state: { version: 4, blob: null },
    })
    expect((yield* fixture.store.commits(id))[0]).toMatchObject({
      revision: event.durable.seq,
      authorKind: "operator",
      authorMessageID: fixture.author.id,
      authorSeq: fixture.author.seq,
      delta: null,
      deltaStale: true,
      normalized: payload.normalized,
    })
    for (const bodies of [false, true]) {
      const queries: SQL[] = []
      const records = yield* ContextStore.records(observe(fixture.db, queries), id, { bodies })
      expect(queries).toHaveLength(1)
      const text = new SQLiteDialect().sqlToQuery(queries[0]!).sql
      expect(text.includes('"body"')).toBe(bodies)
      const plan = yield* fixture.db.all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${queries[0]!}`)
      expect(plan.some((row) => /SEARCH .*\(session_id=\?\)/.test(row.detail))).toBe(true)
      expect(records.map((record) => record.id)).toEqual(["omit", "carrier", "replace", "drop", "hide"])
      expect(records.map((record) => record.commitOrdinal)).toEqual([0, 1, 2, 3, 4])
      expect(records.find((record) => record.id === "omit")?.meta).toBeNull()
      expect(
        records.every(
          (record) =>
            record.masked === false &&
            record.createdSeq === event.durable.seq &&
            record.commitRev === event.durable.seq,
        ),
      ).toBe(true)
      expect(records.every((record) => "record" in record === bodies && "entry" in record === bodies)).toBe(true)
      if (bodies) {
        expect(records.find((record) => record.id === "omit")?.record).toEqual(omit)
        expect(records.find((record) => record.id === "omit")?.entry?.effective).toEqual({
          ...omit,
          keep: [fixture.author.id],
        })
        expect(records.find((record) => record.id === "carrier")?.entry?.anchorTime).toEqual(DateTime.makeUnsafe(123))
        expect(records.map((record) => record.record)).toEqual([omit, carrier, replace, drop, hide])
      }
    }
    const queries: SQL[] = []
    expect(yield* ContextStore.session(observe(fixture.db, queries), id)).toEqual(state)
    expect(queries).toHaveLength(1)
    yield* ContextStore.ensure(fixture.db)
    expect(yield* fixture.store.session(id)).toEqual(state)
    expect((yield* fixture.store.records(id, { bodies: true })).find((record) => record.id === "omit")?.record).toEqual(
      omit,
    )
  }),
)

it.effect("supersession masks are derived and retiring a consumer unmasks its predecessor", () =>
  Effect.gen(function* () {
    const fixture = yield* enrolled()
    const original: ContextRecord = {
      kind: "replace",
      id: "old",
      target: { messageID: fixture.target.id },
      field: "text",
      value: "old",
    }
    const event = yield* fixture.bus.publish(
      AcfContextEvent.Committed,
      input(fixture.revision, fixture.author, [{ record: original }]),
    )
    yield* fixture.bus.publish(AcfContextEvent.Committed, {
      ...input(event.durable.seq, fixture.author, [{ record: { ...original, id: "new", value: "new" } }]),
      supersede: [{ by: "new", ids: ["old"] }],
    })
    expect((yield* fixture.store.records(id, { bodies: true })).map((row) => [row.id, row.masked, row.record])).toEqual(
      [
        ["old", true, original],
        ["new", false, { ...original, id: "new", value: "new" }],
      ],
    )
    const retired = yield* fixture.bus.publish(AcfContextEvent.Retired, {
      sessionID: id,
      ids: ["new"],
      reason: "content-changed",
    })
    const rows = yield* fixture.store.records(id, { bodies: true })
    expect(rows[0]!.masked).toBe(false)
    expect(rows[1]!.retired).toEqual({ reason: "content-changed", rev: retired.durable.seq })
    expect((yield* fixture.store.session(id))?.revision).toBe(retired.durable.seq)
  }),
)

it.effect("release overrides every old retirement and reenroll clears ownership, state and template", () =>
  Effect.gen(function* () {
    const fixture = yield* enrolled()
    const record: ContextRecord = { kind: "omit", id: "a", intervals: [{ lo: 1, hi: 1 }] }
    const committed = yield* fixture.bus.publish(AcfContextEvent.Committed, {
      ...input(fixture.revision, fixture.author, [
        { record },
        { record: { ...record, id: "b" } },
        { record: { ...record, id: "c" } },
      ]),
      state: { version: 1, blob: { active: true } },
    })
    const retired = yield* fixture.bus.publish(AcfContextEvent.Committed, {
      ...input(committed.durable.seq, fixture.author),
      retire: ["a"],
      closure: ["a", "b"],
    })
    expect((yield* fixture.store.records(id)).map((row) => row.retired?.reason)).toEqual([
      "owner",
      "closure",
      undefined,
    ])
    const released = yield* fixture.bus.publish(AcfContextEvent.Released, { sessionID: id, owner: "icm" })
    expect(released.durable.seq).toBeGreaterThan(retired.durable.seq)
    expect(
      (yield* fixture.store.records(id)).every(
        (row) => row.retired?.reason === "released" && row.retired.rev === released.durable.seq,
      ),
    ).toBe(true)
    expect(yield* fixture.store.session(id)).toEqual({
      sessionID: id,
      owner: "icm",
      schemaVersion: 1,
      apiVersion: 1,
      revision: released.durable.seq,
      template: null,
      releasedSeq: released.durable.seq,
      enrolledSeq: fixture.revision,
    })
    const reset = yield* fixture.bus.publish(AcfContextEvent.Reenrolled, { sessionID: id, owner: "icm" })
    expect(yield* fixture.store.session(id)).toEqual({
      sessionID: id,
      schemaVersion: 1,
      apiVersion: 1,
      revision: reset.durable.seq,
      template: null,
      enrolledSeq: fixture.revision,
    })
    const next = yield* fixture.bus.publish(AcfContextEvent.Enrolled, {
      sessionID: id,
      owner: "other",
      api: 7,
      template,
    })
    expect(yield* fixture.store.session(id)).toMatchObject({
      owner: "other",
      revision: next.durable.seq,
      apiVersion: 7,
      enrolledSeq: next.durable.seq,
      template,
    })
    expect((yield* fixture.store.records(id)).every((row) => row.retired?.reason === "released")).toBe(true)
    yield* fixture.bus.publish(AcfContextEvent.Enrolled, { sessionID: id, owner: "wrong", api: 99, template: null })
    expect((yield* fixture.store.session(id))?.owner).toBe("other")
  }),
)

it.effect(
  "foreign keys follow ordinary authors, withholding targets, session deletion and first-attempt readings",
  () =>
    Effect.gen(function* () {
      const fixture = yield* enrolled()
      const normal: ContextRecord = {
        kind: "replace",
        id: "ordinary",
        target: { messageID: fixture.target.id },
        field: "text",
        value: "ordinary",
      }
      const withholding: ContextRecord = { ...normal, id: "withholding", recoverable: true }
      yield* fixture.bus.publish(
        AcfContextEvent.Committed,
        input(fixture.revision, fixture.author, [
          { record: normal, targets: [fixture.target.id] },
          { record: withholding, targets: [fixture.target.id] },
        ]),
      )
      const missing = SessionMessage.ID.make("msg_not_started")
      yield* fixture.db
        .insert(ContextReadingTable)
        .values({ session_id: id, assistant_message_id: missing, revision: fixture.revision, attempt: 0 })
        .run()
      expect(
        Exit.isFailure(
          yield* fixture.db
            .insert(ContextReadingTable)
            .values({
              session_id: Session.ID.make("ses_absent"),
              assistant_message_id: missing,
              revision: 0,
              attempt: 0,
            })
            .run()
            .pipe(Effect.exit),
        ),
      ).toBe(true)
      yield* fixture.db
        .insert(ContextLabelTable)
        .values({ session_id: id, message_id: fixture.target.id, ordinal: 43 })
        .run()
      expect(yield* fixture.store.labels(id)).toEqual([{ messageID: fixture.target.id, ordinal: 43 }])
      const stored = yield* fixture.db.select().from(ContextRecordTable).orderBy(asc(ContextRecordTable.id)).all()
      expect(stored[0]!.author_message_id).toBe(fixture.author.id)
      expect(stored[0]!.target_message_id).toBe(fixture.target.id)
      expect(stored[1]!.author_message_id).toBeNull()
      expect(stored[1]!.target_message_id).toBe(fixture.target.id)
      yield* fixture.db.delete(SessionMessageTable).where(eq(SessionMessageTable.id, fixture.author.id)).run()
      const remaining = yield* fixture.store.records(id, { bodies: true })
      expect(remaining).toHaveLength(1)
      expect(remaining[0]!.id).toBe("withholding")
      expect("authorMessageID" in remaining[0]!).toBe(false)
      expect("authorSeq" in remaining[0]!).toBe(false)
      expect(remaining[0]!.entry?.authorMessageID).toBe(fixture.author.id)
      expect(remaining[0]!.record).toEqual(withholding)
      expect(yield* fixture.store.commits(id)).toEqual([])
      yield* fixture.db.delete(SessionMessageTable).where(eq(SessionMessageTable.id, fixture.target.id)).run()
      expect(yield* fixture.store.records(id)).toEqual([])
      expect(yield* fixture.store.labels(id)).toEqual([])
      expect(yield* fixture.db.select().from(ContextReadingTable).all()).toHaveLength(1)
      yield* fixture.bus.publish(SessionEvent.Deleted, { sessionID: id })
      for (const name of ["session", "record", "commit", "reading", "label"])
        expect(yield* fixture.db.all(sql.raw(`SELECT * FROM _acf_context_${name}`))).toEqual([])
      expect(yield* fixture.db.all(sql`PRAGMA foreign_key_check`)).toEqual([])
    }),
)

it.effect(
  "ContextStaleBase is a tagged defect and the immediate transaction rolls back single and batched writes",
  () =>
    Effect.gen(function* () {
      const fixture = yield* enrolled()
      const before = yield* fixture.store.session(id)
      const sequence = yield* Bus.latestSequence(fixture.db, id)
      const events = yield* fixture.db.select().from(EventTable).all()
      const notified: string[] = []
      yield* fixture.bus.listen((event) =>
        Effect.sync(() => {
          notified.push(event.type)
        }),
      )
      const record: ContextRecord = { kind: "omit", id: "rollback", intervals: [{ lo: 1, hi: 1 }] }
      const stale = input(fixture.revision - 1, fixture.author, [{ record }])
      const tagged = yield* fixture.bus
        .publish(AcfContextEvent.Committed, stale)
        .pipe(
          Effect.catchDefect((error) =>
            error instanceof ContextStaleBase ? Effect.succeed(error) : Effect.die(error),
          ),
        )
      expect(tagged).toBeInstanceOf(ContextStaleBase)
      expect(tagged).toMatchObject({ _tag: "ContextStaleBase", base: stale.base, revision: fixture.revision })
      // The first member writes records and state; the second forces rollback of that work as well.
      expect(
        Exit.isFailure(
          yield* fixture.bus
            .publishAll([
              [
                AcfContextEvent.Committed,
                {
                  ...input(fixture.revision, fixture.author, [{ record }]),
                  state: { version: 1, blob: "must roll back" },
                },
              ],
              [AcfContextEvent.Committed, input(fixture.revision, fixture.author)],
            ])
            .pipe(Effect.exit),
        ),
      ).toBe(true)
      expect(yield* fixture.store.session(id)).toEqual(before)
      expect(yield* fixture.store.records(id, { bodies: true })).toEqual([])
      expect(yield* fixture.db.select().from(ContextCommitTable).all()).toEqual([])
      expect(yield* fixture.db.select().from(EventTable).all()).toEqual(events)
      expect(yield* Bus.latestSequence(fixture.db, id)).toBe(sequence)
      expect(notified).toEqual([])
    }),
)

unlogged.effect("tables remain durable truth when Bus event payload persistence is disabled", () =>
  Effect.gen(function* () {
    const fixture = yield* enrolled()
    const record: ContextRecord = { kind: "omit", id: "durable", intervals: [{ lo: 1, hi: 1 }] }
    yield* fixture.bus.publish(AcfContextEvent.Committed, input(fixture.revision, fixture.author, [{ record }]))
    expect((yield* fixture.store.records(id, { bodies: true }))[0]!.record).toEqual(record)
    expect(yield* fixture.db.select().from(EventTable).all()).toEqual([])
  }),
)

it.effect("the durable manifest decodes context events on historical log reads", () =>
  Effect.gen(function* () {
    const fixture = yield* enrolled()
    yield* fixture.bus.publish(AcfContextEvent.Committed, input(fixture.revision, fixture.author))
    const events = yield* fixture.bus.log({ aggregateID: id, follow: false }).pipe(Stream.runCollect)
    expect(events.filter((event) => event.type.startsWith("context.")).map((event) => event.type)).toEqual([
      "context.enrolled",
      "context.committed",
    ])
  }),
)

it.effect("state-only commits bump revision and preserve opaque false/null values without inventing records", () =>
  Effect.gen(function* () {
    const fixture = yield* enrolled()
    const event = yield* fixture.bus.publish(AcfContextEvent.Committed, {
      ...input(fixture.revision, fixture.author),
      state: { version: 2, blob: false },
      labels: null,
      delta: false,
    })
    expect(yield* fixture.store.session(id)).toMatchObject({
      revision: event.durable.seq,
      template: null,
      state: { version: 2, blob: false },
    })
    expect(yield* fixture.store.records(id, { bodies: true })).toEqual([])
    expect((yield* fixture.store.commits(id))[0]).toMatchObject({ delta: false, deltaStale: false, normalized: [] })
  }),
)

it.effect("later owner and closure retirements never downgrade released or content-changed records", () =>
  Effect.gen(function* () {
    const fixture = yield* enrolled()
    const record: ContextRecord = { kind: "omit", id: "changed", intervals: [{ lo: 1, hi: 1 }] }
    yield* fixture.bus.publish(
      AcfContextEvent.Committed,
      input(fixture.revision, fixture.author, [
        { record },
        { record: { ...record, id: "released-a" } },
        { record: { ...record, id: "released-b" } },
      ]),
    )
    const changed = yield* fixture.bus.publish(AcfContextEvent.Retired, {
      sessionID: id,
      ids: ["changed"],
      reason: "content-changed",
    })
    yield* fixture.bus.publish(AcfContextEvent.Committed, {
      ...input(changed.durable.seq, fixture.author),
      retire: ["changed"],
    })
    expect((yield* fixture.store.records(id)).find((row) => row.id === "changed")?.retired).toEqual({
      reason: "content-changed",
      rev: changed.durable.seq,
    })
    const released = yield* fixture.bus.publish(AcfContextEvent.Released, { sessionID: id, owner: "icm" })
    yield* fixture.bus.publish(AcfContextEvent.Reenrolled, { sessionID: id, owner: "icm" })
    const next = yield* fixture.bus.publish(AcfContextEvent.Enrolled, { sessionID: id, owner: "icm", api: 1, template })
    yield* fixture.bus.publish(AcfContextEvent.Committed, {
      ...input(next.durable.seq, fixture.author),
      retire: ["released-a"],
      closure: ["released-b"],
    })
    yield* fixture.bus.publish(AcfContextEvent.Retired, {
      sessionID: id,
      ids: ["released-a", "released-b"],
      reason: "owner",
    })
    expect(
      (yield* fixture.store.records(id)).every(
        (row) => row.retired?.reason === "released" && row.retired.rev === released.durable.seq,
      ),
    ).toBe(true)
  }),
)

it.effect("every message child-key lookup uses its leading index and the scan control fails the same check", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const cases = [
      ["_acf_context_record", "author_message_id", "_acf_context_record_author_message_idx"],
      ["_acf_context_record", "target_message_id", "_acf_context_record_target_message_idx"],
      ["_acf_context_commit", "author_message_id", "_acf_context_commit_author_idx"],
      ["_acf_context_label", "message_id", "_acf_context_label_message_idx"],
    ] as const
    const search = (rows: readonly { detail: string }[], column: string) =>
      rows.some((row) => row.detail.includes("SEARCH") && row.detail.includes(`(${column}=?)`))
    for (const [table, column, index] of cases) {
      const query = sql.raw(`EXPLAIN QUERY PLAN SELECT rowid FROM ${table} WHERE ${column}='msg_fixture'`)
      const actual = yield* db.all<{ detail: string }>(query)
      expect(search(actual, column)).toBe(true)
      expect(actual.some((row) => row.detail.includes(index))).toBe(true)
      const scan = sql.raw(`EXPLAIN QUERY PLAN SELECT rowid FROM ${table} NOT INDEXED WHERE ${column}='msg_fixture'`)
      expect(search(yield* db.all<{ detail: string }>(scan), column)).toBe(false)
    }
  }),
)

it.effect("record ordinals preserve submission order through subsequent commits and VACUUM", () =>
  Effect.gen(function* () {
    const fixture = yield* enrolled()
    const first: ContextRecord = { kind: "omit", id: "o", intervals: [{ lo: 1, hi: 1 }] }
    const second: ContextRecord = { kind: "carrier", id: "b", anchor: fixture.target.id, text: "summary" }
    const event = yield* fixture.bus.publish(
      AcfContextEvent.Committed,
      input(fixture.revision, fixture.author, [
        { record: first },
        { record: second, anchorSeq: fixture.target.seq, anchorTime: DateTime.makeUnsafe(9) },
      ]),
    )
    yield* fixture.bus.publish(
      AcfContextEvent.Committed,
      input(event.durable.seq, fixture.author, [
        { record: { ...second, id: "c" }, anchorSeq: fixture.target.seq, anchorTime: DateTime.makeUnsafe(10) },
      ]),
    )
    yield* fixture.db.run(sql`VACUUM`)
    expect((yield* fixture.store.records(id)).map((row) => [row.id, row.commitOrdinal])).toEqual([
      ["o", 0],
      ["b", 1],
      ["c", 0],
    ])
  }),
)

it.effect("load APIs read unretired metadata and only selected body entries without extra full-history reads", () =>
  Effect.gen(function* () {
    const fixture = yield* enrolled()
    const record: ContextRecord = { kind: "omit", id: "old", intervals: [{ lo: 1, hi: 1 }] }
    const first = yield* fixture.bus.publish(
      AcfContextEvent.Committed,
      input(fixture.revision, fixture.author, [{ record }, { record: { ...record, id: "retired" } }]),
    )
    yield* fixture.bus.publish(AcfContextEvent.Committed, {
      ...input(first.durable.seq, fixture.author, [{ record: { ...record, id: "new" } }]),
      retire: ["retired"],
      supersede: [{ by: "new", ids: ["old"] }],
    })
    const queries: SQL[] = []
    const db = observe(fixture.db, queries)
    const metadata = yield* ContextStore.records(db, id, { unretired: true })
    expect(metadata.map((row) => [row.id, row.masked])).toEqual([
      ["old", true],
      ["new", false],
    ])
    expect(queries).toHaveLength(1)
    const rendered = new SQLiteDialect().sqlToQuery(queries[0]!).sql
    expect(rendered).not.toContain('"body"')
    expect(rendered).not.toContain('"content_hash"')
    queries.length = 0
    expect((yield* ContextStore.entries(db, id, ["new"])).map((entry) => entry.record.id)).toEqual(["new"])
    expect(queries).toHaveLength(1)
    const plan = yield* fixture.db.all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${queries[0]!}`)
    expect(plan.some((row) => row.detail.includes("SEARCH") && row.detail.includes("session_id=? AND id=?"))).toBe(true)
    const selected = new SQLiteDialect().sqlToQuery(queries[0]!).sql
    expect(selected).toContain('"body"')
    expect(selected).not.toContain('"targets"')
    expect(selected).not.toContain('"content_hash"')
    queries.length = 0
    expect(yield* ContextStore.entries(db, id, [])).toEqual([])
    expect(queries).toHaveLength(0)
    expect((yield* fixture.store.records(id, { bodies: true })).map((row) => row.id)).toEqual(["old", "retired", "new"])
  }),
)

it.effect("stale reenroll events cannot reset an active or never-enrolled session", () =>
  Effect.gen(function* () {
    const fixture = yield* enrolled()
    const record: ContextRecord = { kind: "omit", id: "active", intervals: [{ lo: 1, hi: 1 }] }
    yield* fixture.bus.publish(AcfContextEvent.Committed, {
      ...input(fixture.revision, fixture.author, [{ record }]),
      state: { version: 1, blob: "active" },
    })
    const before = yield* fixture.store.session(id)
    const records = yield* fixture.store.records(id, { bodies: true })
    yield* fixture.bus.publish(AcfContextEvent.Reenrolled, { sessionID: id, owner: "icm" })
    expect(yield* fixture.store.session(id)).toEqual(before)
    expect(yield* fixture.store.records(id, { bodies: true })).toEqual(records)
    const never = Session.ID.make("ses_never")
    yield* seed(never)
    yield* fixture.bus.publish(AcfContextEvent.Reenrolled, { sessionID: never, owner: "icm" })
    expect(yield* fixture.store.session(never)).toBeUndefined()
  }),
)

test("context state, exact bodies and label map survive an actual cold database reopen", async () => {
  await using tmp = await tmpdir("cx-")
  const graph = AppNodeBuilder.build(group, [
    Database.node.replace(Database.configured({ path: `${tmp.path}/context.db` })),
  ])
  const first = await Effect.gen(function* () {
    const fixture = yield* enrolled()
    const record: ContextRecord = {
      kind: "carrier",
      id: "cold",
      anchor: fixture.target.id,
      text: "summary",
      meta: { cold: true },
    }
    yield* fixture.bus.publish(AcfContextEvent.Committed, {
      ...input(fixture.revision, fixture.author, [
        { record, anchorSeq: fixture.target.seq, anchorTime: DateTime.makeUnsafe(7) },
      ]),
      state: { version: 3, blob: { restored: true } },
    })
    yield* fixture.db
      .insert(ContextLabelTable)
      .values({ session_id: id, message_id: fixture.target.id, ordinal: 92 })
      .run()
    return {
      session: yield* fixture.store.session(id),
      records: yield* fixture.store.records(id, { bodies: true }),
      labels: yield* fixture.store.labels(id),
    }
  }).pipe(Effect.scoped, Effect.provide(graph), Effect.runPromise)
  const second = await Effect.gen(function* () {
    const store = yield* ContextStore.Service
    return {
      session: yield* store.session(id),
      records: yield* store.records(id, { bodies: true }),
      labels: yield* store.labels(id),
    }
  }).pipe(Effect.scoped, Effect.provide(graph), Effect.runPromise)
  expect(second).toEqual(first)
  const record = second.records[0]!.record
  if (record?.kind !== "carrier") throw new Error("Missing cold carrier body")
  expect(second.labels).toEqual([{ messageID: record.anchor, ordinal: 92 }])
})
