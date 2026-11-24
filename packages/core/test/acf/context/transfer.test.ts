import { expect } from "bun:test"
import { asc, eq } from "drizzle-orm"
import { DateTime, Deferred, Effect, Fiber, Schema } from "effect"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionTransfer } from "@opencode/core/session/transfer"
import { SessionHistory } from "@opencode/core/session/history"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { SessionMessageTable } from "@opencode/core/session/sql"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { SessionExecution } from "@opencode/core/session/execution"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextView } from "@opencode/core/acf/context/view"
import { ContextSnapshot } from "@opencode/core/acf/context/snapshot"
import { ContextStore } from "@opencode/core/acf/context/store"
import { ContextTransfer } from "@opencode/core/acf/context/transfer"
import { ContextLabelTable, ContextReadingTable } from "@opencode/core/acf/context/tables"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { Project } from "@opencode/core/project"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { ContextFixture } from "./fixture"
import { equal } from "./suite"
import { testEffect } from "../../lib/effect"
import { drain } from "../../lib/clock"
import { globalProjectNode } from "../../lib/project"
import { promptLocationNode } from "../../fixture/prompt-location"
import { convert } from "./a1"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      Session.node,
      SessionTransfer.node,
      ContextStore.node,
    ]),
    [
      Project.node.replace(globalProjectNode),
      LocationServiceMap.node.replace(promptLocationNode),
      SessionExecution.node.replace(SessionExecution.noopLayer),
    ],
  ),
)
const template = { emit: true, separator: "\n", open: "[", prefix: "msg", blockPrefix: "b", minDigits: 4, close: "]" }
const setup = Effect.fn(function* () {
  const f = yield* ContextFixture.seed()
  yield* f.owners.register("icm", ContextFixture.registration())
  yield* f.bus.publish(AcfContextEvent.Enrolled, { sessionID: f.id, owner: "icm", api: 1, template })
  const commits = yield* ContextCommit.make(() => Effect.void).pipe(
    Effect.provideService(ContextOwners.Service, f.owners),
  )
  const result = yield* commits.commit("icm", f.id, {
    base: (yield* f.store.session(f.id))!.revision,
    author: { kind: "operator" },
    records: [
      { kind: "carrier", id: "c", anchor: SessionMessage.ID.fromEvent(f.first.id), text: "summary" },
      { kind: "omit", id: "o", intervals: [{ lo: f.first.durable.seq, hi: f.first.durable.seq }], unit: "c" },
    ],
    state: { version: 1, blob: { through: f.second.durable.seq } },
  })
  expect(result.ok).toBe(true)
  const first = SessionMessage.ID.fromEvent(f.first.id)
  yield* f.db
    .insert(ContextLabelTable)
    .values({ session_id: f.id, message_id: first, ordinal: 777, seq: f.first.durable.seq })
    .run()
  const tail = SessionMessage.ID.make("msg_tail")
  yield* ContextFixture.rows(f.id, [
    {
      seq: 50,
      message: {
        id: tail,
        type: "assistant",
        agent: ContextFixture.agent,
        model: ContextFixture.model,
        content: [{ type: "text", text: "unfinished evidence" }],
        time: { created: DateTime.makeUnsafe(10) },
      },
    },
  ])
  yield* f.db
    .insert(ContextReadingTable)
    .values({ session_id: f.id, assistant_message_id: tail, revision: result.ok ? result.revision : 0, attempt: 0 })
    .run()
  return { ...f, transfer: yield* SessionTransfer.Service, sessions: yield* Session.Service, first, tail }
})

for (const sanitize of [false, true])
  it.effect(
    `Q-AT actual transfer round trip preserves note classification and ordinary synthetic input (sanitize=${sanitize})`,
    () =>
      Effect.gen(function* () {
        const f = yield* ContextFixture.seed()
        const sessions = yield* Session.Service
        const transfer = yield* SessionTransfer.Service
        const event = yield* f.bus.publish(SessionEvent.Synthetic, {
          sessionID: f.id,
          description: "QAT transfer title",
          text: "QAT transfer body sentinel",
          metadata: { acf: { userOnly: true, private: "not safe metadata" }, extra: "not safe either" },
        })
        const id = SessionMessage.ID.fromEvent(event.id)
        const source = yield* transfer.export({ sessionID: f.id, sanitize })
        const note = source.messages.find((message) => message.id === id)
        expect(note?.metadata?.acf).toEqual(
          sanitize ? { userOnly: true } : { userOnly: true, private: "not safe metadata" },
        )
        if (sanitize) {
          expect(note?.metadata).not.toHaveProperty("extra")
          expect(note).not.toHaveProperty("text", "QAT transfer body sentinel")
          expect(note).not.toHaveProperty("description", "QAT transfer title")
        }
        const original = yield* sessions.get(f.id)
        const codec = Schema.fromJsonString(SessionTransfer.Data)
        const data = Schema.decodeUnknownSync(codec)(Schema.encodeSync(codec)(source))
        yield* sessions.remove(f.id)
        yield* transfer.import({ data, location: original.location })
        const raw = yield* f.raw.messages({ sessionID: f.id, order: "asc" })
        const restored = raw.find((message) => message.id === id)
        expect(restored?.metadata?.acf).toEqual(note?.metadata?.acf)
        const view = yield* ContextView.view(f.db, f.id, { presented: false })
        expect(view.rows.find((row) => row.id === id)).toMatchObject({ userOnly: true })
        expect(view.rows.find((row) => row.id === id)?.ordinal).toBeUndefined()
        if (restored?.type !== "synthetic") throw new Error("Expected restored note")
        const control = raw.find((message) => message.id === SessionMessage.ID.fromEvent(f.first.id))
        if (control?.type !== "synthetic") throw new Error("Expected ordinary synthetic control")
        const sent = JSON.stringify(toLLMMessages(raw, f.input.model))
        expect(sent).not.toContain(restored.text)
        expect(sent).toContain(control.text)
      }),
  )

it.effect("M2 assembly roundtrips M3 records and nonmonotonic map, then forks with correct C-6 label bounds", () =>
  Effect.gen(function* () {
    const f = yield* ContextFixture.seed()
    const sessions = yield* Session.Service
    const transfer = yield* SessionTransfer.Service
    const first = SessionMessage.ID.fromEvent(f.first.id)
    const second = SessionMessage.ID.fromEvent(f.second.id)
    const last = SessionMessage.ID.make("msg_imported_tail")
    const prototype = (yield* f.raw.context(f.id))[0]!
    if (prototype.type !== "synthetic") throw new Error("wrong native fixture")
    yield* ContextFixture.rows(f.id, [{ seq: 50, message: { ...prototype, id: last, text: "post-map tail" } }])
    yield* f.owners.register("icm", ContextFixture.registration({ labels: template }))
    const commits = yield* ContextCommit.make(() => Effect.void).pipe(
      Effect.provideService(ContextOwners.Service, f.owners),
    )
    const imported = yield* commits.commit("icm", f.id, {
      base: 0,
      author: { kind: "import", anchor: last },
      records: [
        { kind: "carrier", id: "m3c", anchor: first, text: "M3 summary" },
        { kind: "omit", id: "m3o", intervals: [{ lo: f.first.durable.seq, hi: f.first.durable.seq }], unit: "m3c" },
      ],
      groups: [{ author: { messageID: last }, records: ["m3c", "m3o"] }],
      labelMap: [
        { messageID: first, ordinal: 777 },
        { messageID: second, ordinal: 42 },
      ],
      state: { version: 3, blob: { through: 50, imported: true } },
      delta: { tokens: -50 },
    })
    expect(imported.ok).toBe(true)
    const before = yield* SessionHistory.loadPresentedEntries(f.db, f.id, "latest")
    const presentation = before.presentation!
    const sourcebytes = JSON.stringify(
      convert({ rows: before.entries, labels: presentation.labels, items: presentation.items, model: f.input.model })
        .messages,
    )
    expect(presentation.labels.find((label) => label.messageID === last)?.text).toBe("\n[msg0778]")
    const source = yield* transfer.export({ sessionID: f.id })
    const enrolledSeq = source.acfContext!.session.enrolled_seq
    for (const presented of [false, true])
      expect(yield* ContextView.view(f.db, f.id, { presented, boundary: "latest" })).toMatchObject({
        owner: "icm",
        enrolledSeq,
      })
    expect(source.acfContext?.records.map((record) => [record.id, record.unit, record.anchor_seq])).toEqual([
      ["m3c", null, f.first.durable.seq],
      ["m3o", "m3c", f.first.durable.seq],
    ])
    const codec = Schema.fromJsonString(SessionTransfer.Data)
    const data = Schema.decodeUnknownSync(codec)(Schema.encodeSync(codec)(source))
    yield* sessions.remove(f.id)
    yield* transfer.import({ data, location: data.info.location })
    for (const presented of [false, true])
      expect(yield* ContextView.view(f.db, f.id, { presented, boundary: "latest" })).toMatchObject({
        owner: "icm",
        enrolledSeq,
      })
    equal(
      yield* ContextSnapshot.read(f.db, f.id),
      source.acfContext,
      "M3 transfer preserves seqs/records/units/anchors/map/state",
    )
    const after = yield* SessionHistory.loadPresentedEntries(f.db, f.id, "latest")
    const restored = after.presentation!
    const restoredbytes = JSON.stringify(
      convert({ rows: after.entries, labels: restored.labels, items: restored.items, model: f.input.model }).messages,
    )
    expect(restoredbytes).toBe(sourcebytes)
    expect(restoredbytes).not.toBe(sourcebytes.replace("M3 summary", "wrong M3 summary"))
    const child = yield* sessions.fork({ sessionID: f.id })
    const childrows = yield* ContextView.view(f.db, child.id, { presented: false })
    expect(childrows.rows.map((row) => [row.seq, row.ordinal])).toEqual([
      [f.first.durable.seq, 777],
      [f.second.durable.seq, 42],
      [50, 778],
    ])
    const appended = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: child.id, text: "after fork" })
    const childview = yield* ContextView.view(f.db, child.id, { presented: false })
    expect(childview.rows.find((row) => row.id === SessionMessage.ID.fromEvent(appended.id))?.ordinal).toBe(779)
    equal(
      (yield* ContextSnapshot.read(f.db, f.id))?.labels,
      source.acfContext?.labels,
      "fork leaves original M3 label map unchanged",
    )
  }),
)

it.effect("D-4 roundtrip retains unit, carrier, seq gaps, unsettled assistant, labels and kept slice", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const checkpoint = SessionMessage.ID.make("msg_checkpoint")
    yield* ContextFixture.rows(f.id, [
      {
        seq: 100,
        message: {
          id: checkpoint,
          type: "compaction",
          status: "completed",
          reason: "manual",
          summary: "checkpoint",
          metadata: { keepID: f.first },
          time: { created: DateTime.makeUnsafe(100) },
        },
      },
    ])
    const commits = yield* ContextCommit.make(() => Effect.void).pipe(
      Effect.provideService(ContextOwners.Service, f.owners),
    )
    const newer = yield* commits.commit("icm", f.id, {
      base: (yield* f.store.session(f.id))!.revision,
      author: { kind: "operator" },
      records: [
        { kind: "carrier", id: "newer", anchor: SessionMessage.ID.fromEvent(f.second.id), text: "later summary" },
      ],
    })
    expect(newer.ok).toBe(true)
    if (!newer.ok) throw new Error(JSON.stringify(newer.rejected))
    const prototype = (yield* f.raw.message(f.tail))!.message
    const recent = SessionMessage.ID.make("msg_recent_reading")
    yield* ContextFixture.rows(f.id, [{ seq: 75, message: { ...prototype, id: recent } }])
    yield* f.db
      .insert(ContextReadingTable)
      .values({ session_id: f.id, assistant_message_id: recent, revision: newer.revision, attempt: 8 })
      .run()
    const native = (yield* ContextSnapshot.read(f.db, f.id))!
    expect(native.readings).toHaveLength(2)
    expect(
      native.readings.some((row) => row.revision < Math.max(...native.records.map((record) => record.created_seq))),
    ).toBe(true)
    expect(native.session.revision).toBe(newer.revision)
    const before = yield* SessionHistory.loadPresentedEntries(f.db, f.id, "latest")
    expect(JSON.stringify(before.entries)).toContain("summary")
    const source = yield* f.transfer.export({ sessionID: f.id })
    expect(source.acfContext?.readings).toEqual(native.readings)
    expect(source.acfContext?.session.revision).toBe(native.session.revision)
    expect(source.acfContext?.commits).toEqual(native.commits)
    expect(source.acfContext?.seqs.some((row) => row.seq === 50)).toBe(true)
    expect(source.messages.find((row) => row.id === f.tail)).not.toHaveProperty("time.completed")
    const codec = Schema.fromJsonString(SessionTransfer.Data)
    const data = Schema.decodeUnknownSync(codec)(Schema.encodeSync(codec)(source))
    expect(data.acfContext?.records.map((row) => row.id)).toEqual(["c", "o", "newer"])
    yield* f.sessions.remove(f.id)
    const imported = yield* f.transfer.import({ data, location: source.info.location })
    expect(imported.id).toBe(source.info.id)
    expect((yield* f.sessions.messages({ sessionID: f.id, order: "asc" })).map((row) => row.id)).toEqual(
      source.messages.map((row) => row.id),
    )
    const after = yield* SessionHistory.loadPresentedEntries(f.db, f.id, "latest")
    equal(after.entries, before.entries, "transferred kept slice")
    equal(after.presentation?.labels, before.presentation?.labels, "transferred labels")
    equal(yield* ContextSnapshot.read(f.db, f.id), source.acfContext, "transferred unit and durable snapshot")
    expect((yield* ContextSnapshot.read(f.db, f.id))?.readings).toEqual(native.readings)
    expect((yield* f.store.session(f.id))?.revision).toBe(native.session.revision)
    expect((yield* f.store.session(f.id))?.state).toEqual({ version: 1, blob: { through: f.second.durable.seq } })
    expect(yield* f.store.labels(f.id)).toEqual([{ messageID: f.first, ordinal: 777 }])
    const next = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.id, text: "next" })
    expect(next.durable.seq).toBeGreaterThan(100)
  }),
)

for (const managed of [false, true])
  it.effect(`XR-4 export keeps stock outside a transaction and managed data consistent; managed=${managed}`, () =>
    Effect.gen(function* () {
      const f = yield* ContextFixture.seed()
      const sessions = yield* Session.Service
      if (managed) {
        yield* f.owners.register("icm", ContextFixture.registration())
        yield* f.owners.enroll(f.input)
      }
      const initial = yield* f.store.session(f.id)
      const requested = yield* Deferred.make<void>()
      const started = yield* Deferred.make<void>()
      const committed: { ok?: boolean } = {}
      const commits = yield* ContextCommit.make(() => Effect.void).pipe(
        Effect.provideService(ContextOwners.Service, f.owners),
      )
      // Fork before entering export's transaction, so this writer cannot inherit its connection context.
      const writer = managed
        ? yield* Deferred.await(requested).pipe(
            Effect.andThen(Deferred.succeed(started, undefined)),
            Effect.andThen(
              commits.commit("icm", f.id, {
                base: initial!.revision,
                author: { kind: "operator" },
                records: [],
                state: { version: 1, blob: "after export" },
              }),
            ),
            Effect.tap((result) =>
              Effect.sync(() => {
                committed.ok = result.ok
              }),
            ),
            Effect.forkChild({ startImmediately: true }),
          )
        : undefined
      const transactions: string[] = []
      const observed = new Proxy(f.db, {
        get(target, property, receiver) {
          // oxlint-disable-next-line no-restricted-globals -- Proxy forwarding requires receiver-aware property access.
          if (property !== "transaction") return Reflect.get(target, property, receiver)
          return (...args: Parameters<typeof target.transaction>) => {
            transactions.push("transaction")
            return target.transaction(...args)
          }
        },
      })
      const exported = yield* ContextTransfer.exportData(
        observed,
        { sessionID: f.id },
        () =>
          Effect.gen(function* () {
            const data = {
              info: yield* sessions.get(f.id),
              messages: yield* sessions.messages({ sessionID: f.id, order: "asc" }),
            }
            if (managed) {
              yield* Deferred.succeed(requested, undefined)
              yield* Deferred.await(started)
              yield* drain
              expect(committed.ok).toBeUndefined()
            }
            return data
          }),
        (data) => data,
      )
      expect(transactions).toHaveLength(managed ? 1 : 0)
      expect(Object.hasOwn(exported, "acfContext")).toBe(managed)
      if (writer) {
        expect(exported.acfContext?.session.revision).toBe(initial!.revision)
        expect((yield* Fiber.join(writer)).ok).toBe(true)
        expect((yield* f.store.session(f.id))!.revision).toBeGreaterThan(initial!.revision)
      }
    }),
  )

it.effect("D-4 drops a unit when its target or author was not exported; sanitize omits snapshot", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const data = yield* f.transfer.export({ sessionID: f.id })
    const snapshot = data.acfContext!
    const without = (id: SessionMessage.ID) =>
      ContextSnapshot.select(snapshot, new Set(data.messages.filter((row) => row.id !== id).map((row) => row.id)))
    expect(without(f.first).records).toEqual([])
    expect(without(SessionMessage.ID.fromEvent(f.second.id)).records).toEqual([])
    const sanitized = yield* f.transfer.export({ sessionID: f.id, sanitize: true })
    expect(Object.hasOwn(sanitized, "acfContext")).toBe(false)
    expect(JSON.stringify(Schema.encodeSync(Schema.toCodecJson(SessionTransfer.Data))(sanitized))).not.toContain(
      "summary",
    )
    yield* f.sessions.remove(f.id)
    yield* f.transfer.import({
      data: { ...data, messages: data.messages.filter((row) => row.id !== f.first) },
      location: data.info.location,
    })
    expect(yield* f.store.records(f.id)).toEqual([])
  }),
)

it.effect(
  "no-field imports keep the dense upstream sequence and export bytes; malformed managed seqs refuse atomically",
  () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const source = yield* f.transfer.export({ sessionID: f.id })
      yield* f.sessions.remove(f.id)
      const bad = yield* f.transfer
        .import({
          data: { ...source, acfContext: { ...source.acfContext!, seqs: [] } },
          location: source.info.location,
        })
        .pipe(Effect.flip)
      expect(bad._tag).toBe("ContextTransfer.InvalidContext")
      expect(yield* f.raw.get(f.id)).toBeUndefined()
      const data = { info: source.info, messages: source.messages }
      yield* f.transfer.import({ data, location: source.info.location })
      const rows = yield* f.db
        .select({ seq: SessionMessageTable.seq })
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, f.id))
        .orderBy(asc(SessionMessageTable.seq))
        .all()
      expect(rows.map((row) => row.seq)).toEqual(data.messages.map((_, i) => i + 1))
      expect(yield* f.store.session(f.id)).toBeUndefined()
      const exported = yield* f.transfer.export({ sessionID: f.id })
      expect(Object.hasOwn(exported, "acfContext")).toBe(false)
      equal(exported.messages, source.messages, "stock transferred message bytes")
    }),
)
