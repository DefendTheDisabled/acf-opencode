import { expect } from "bun:test"
import { eq, sql } from "drizzle-orm"
import { Cause, Deferred, Effect, Exit, Fiber, Schema } from "effect"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import type { CommitInput } from "@opencode/plugin/effect/acf-context"
import { Bus } from "@opencode/core/bus"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextStore } from "@opencode/core/acf/context/store"
import { ContextContent } from "@opencode/core/acf/context/content"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextRecordTable } from "@opencode/core/acf/context/sql"
import { SessionMessageTable, SessionPartTable } from "@opencode/core/session/sql"
import { SessionHistory } from "@opencode/core/session/history"
import { ContextFixture } from "./fixture"
import { equal, fixtureRows } from "./suite"
import { drain } from "../../lib/clock"
import { testEffect } from "../../lib/effect"

const it = testEffect(ContextFixture.layer)
const setup = Effect.fn(function* (
  invalidate: (
    sessionID: Parameters<ContextCommit.Interface["commit"]>[1],
    reason: string,
  ) => Effect.Effect<void> = () => Effect.void,
) {
  const fixture = yield* ContextFixture.seed()
  const state = yield* ContextFixture.enroll(fixture)
  const commits = yield* ContextCommit.make(invalidate).pipe(
    Effect.provideService(ContextOwners.Service, fixture.owners),
  )
  const input: CommitInput = { base: state.revision, author: { kind: "operator" }, records: [] }
  return { ...fixture, state, commits, batch: input }
})

it.effect(
  "commit binds the registered plugin, publishes resolved records, and rejects stale or foreign callers without effects",
  () =>
    Effect.gen(function* () {
      const calls: string[] = []
      const fixture = yield* setup((_, reason) =>
        Effect.sync(() => {
          calls.push(reason)
        }),
      )
      const target = SessionMessage.ID.fromEvent(fixture.first.id)
      const batch: CommitInput = {
        ...fixture.batch,
        records: [
          {
            id: "omit",
            kind: "omit",
            intervals: [{ lo: fixture.first.durable.seq, hi: fixture.first.durable.seq }],
            unit: "carrier",
          },
          { id: "carrier", kind: "carrier", anchor: target, text: "summary" },
        ],
      }
      expect(yield* fixture.commits.commit("icm", fixture.id, batch)).toEqual({
        ok: false,
        rejected: [{ code: "not-owner" }],
      })
      const result = yield* fixture.commits.commit("plugin", fixture.id, batch)
      expect(result.ok).toBe(true)
      expect(calls).toEqual(["context.committed"])
      const records = yield* fixture.store.records(fixture.id, { bodies: true })
      expect(records.map((record) => record.id)).toEqual(["omit", "carrier"])
      expect(records[0]?.unit).toBe("carrier")
      expect(records[0]?.anchorSeq).toBe(fixture.first.durable.seq)
      expect(records[0]?.record).toEqual(batch.records[0])
      const before = {
        state: yield* fixture.store.session(fixture.id),
        records,
        commits: yield* fixture.store.commits(fixture.id),
      }
      expect(yield* fixture.commits.commit("plugin", fixture.id, batch)).toEqual({
        ok: false,
        rejected: [{ code: "stale-base" }],
      })
      expect({
        state: yield* fixture.store.session(fixture.id),
        records: yield* fixture.store.records(fixture.id, { bodies: true }),
        commits: yield* fixture.store.commits(fixture.id),
      }).toEqual(before)
      expect(calls).toHaveLength(1)
    }),
)

it.effect(
  "state-only commits persist false/null without invalidating; rejection collects errors and leaves every table unchanged",
  () =>
    Effect.gen(function* () {
      const calls: string[] = []
      const fixture = yield* setup((_, reason) =>
        Effect.sync(() => {
          calls.push(reason)
        }),
      )
      const state = yield* fixture.commits.commit("plugin", fixture.id, {
        ...fixture.batch,
        state: { version: 1, blob: false },
        delta: null,
      })
      expect(state.ok).toBe(true)
      expect(state).toMatchObject({ normalized: [], closure: [] })
      expect(calls).toHaveLength(0)
      expect((yield* fixture.store.session(fixture.id))?.state).toEqual({ version: 1, blob: false })
      expect((yield* fixture.store.commits(fixture.id))[0]?.delta).toBeNull()
      const before = yield* fixture.store.session(fixture.id)
      const invalid = yield* fixture.commits.commit("plugin", fixture.id, {
        ...fixture.batch,
        base: before!.revision,
        records: [{ id: "bad", kind: "carrier", anchor: SessionMessage.ID.make("msg_missing"), text: "" }],
      })
      expect(invalid.ok).toBe(false)
      if (!invalid.ok)
        expect(invalid.rejected.map((item) => item.code).sort()).toEqual(["anchor-absent", "empty-carrier"])
      expect(yield* fixture.store.session(fixture.id)).toEqual(before)
      expect(yield* fixture.store.records(fixture.id)).toEqual([])
      expect(yield* fixture.store.commits(fixture.id)).toHaveLength(1)
      expect(calls).toHaveLength(0)
    }),
)

for (const author of [undefined, null])
  it.effect(`malformed author ${author} returns a schema rejection before bound-seq dispatch`, () =>
    Effect.gen(function* () {
      const calls: string[] = []
      const f = yield* setup((_, reason) => Effect.sync(() => void calls.push(reason)))
      const malformed = { base: f.state.revision, records: [], author } as unknown as CommitInput
      expect(yield* f.commits.commit("plugin", f.id, malformed, f.second.durable.seq)).toEqual({
        ok: false,
        rejected: [{ code: "schema" }],
      })
      expect(yield* f.store.session(f.id)).toEqual(f.state)
      expect(yield* f.store.records(f.id)).toEqual([])
      expect(yield* f.store.commits(f.id)).toEqual([])
      expect(calls).toEqual([])
    }),
  )

it.effect(
  "commit waits for invalidation and keeps the session mutex through it; a queued same-base commit is stale",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const finished = { first: false, second: false, calls: 0 }
      const fixture = yield* setup(() =>
        Effect.sync(() => {
          finished.calls++
        }).pipe(Effect.andThen(Deferred.succeed(entered, undefined)), Effect.andThen(Deferred.await(release))),
      )
      const batch: CommitInput = {
        ...fixture.batch,
        records: [{ id: "a", kind: "carrier", anchor: SessionMessage.ID.fromEvent(fixture.first.id), text: "summary" }],
      }
      const first = yield* Effect.forkChild(
        fixture.commits.commit("plugin", fixture.id, batch).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              finished.first = true
            }),
          ),
        ),
      )
      yield* Deferred.await(entered)
      const second = yield* Effect.forkChild(
        fixture.commits.commit("plugin", fixture.id, { ...batch, records: [] }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              finished.second = true
            }),
          ),
        ),
      )
      yield* Effect.yieldNow
      expect(finished.first).toBe(false)
      expect(finished.second).toBe(false)
      expect((yield* fixture.store.session(fixture.id))?.revision).not.toBe(fixture.state.revision)
      yield* Deferred.succeed(release, undefined)
      expect((yield* Fiber.join(first)).ok).toBe(true)
      expect(yield* Fiber.join(second)).toEqual({ ok: false, rejected: [{ code: "stale-base" }] })
      expect(finished).toEqual({ first: true, second: true, calls: 1 })
    }),
)

it.effect("only the projector's tagged stale-base defect becomes a rejection; its transaction has no new record", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const race = { pending: true }
    const bus: Bus.Interface = {
      ...fixture.bus,
      publish: (definition, data, options) =>
        Effect.gen(function* () {
          if (definition.type === AcfContextEvent.Committed.type && race.pending) {
            race.pending = false
            yield* fixture.bus.publish(AcfContextEvent.Committed, {
              sessionID: fixture.id,
              owner: "icm",
              base: fixture.state.revision,
              author: {
                kind: "operator",
                messageID: SessionMessage.ID.fromEvent(fixture.second.id),
                seq: fixture.second.durable.seq,
              },
              records: [],
              retire: [],
              closure: [],
              supersede: [],
              normalized: [],
            })
          }
          return yield* fixture.bus.publish(definition, data, options)
        }),
    }
    const commits = yield* ContextCommit.make(() => Effect.die(new Error("must not invalidate rejected commit"))).pipe(
      Effect.provideService(ContextOwners.Service, fixture.owners),
      Effect.provideService(Bus.Service, bus),
    )
    const result = yield* commits.commit("plugin", fixture.id, {
      ...fixture.batch,
      records: [
        { id: "never", kind: "carrier", anchor: SessionMessage.ID.fromEvent(fixture.first.id), text: "summary" },
      ],
    })
    expect(result).toEqual({ ok: false, rejected: [{ code: "stale-base" }] })
    expect(yield* fixture.store.records(fixture.id)).toEqual([])
    expect(yield* fixture.store.commits(fixture.id)).toHaveLength(1) // only the competing event survived
    const broken: Bus.Interface = { ...fixture.bus, publish: () => Effect.die(new Error("unrelated defect")) }
    const unrelated = yield* ContextCommit.make(() => Effect.void).pipe(
      Effect.provideService(ContextOwners.Service, fixture.owners),
      Effect.provideService(Bus.Service, broken),
    )
    const current = yield* fixture.store.session(fixture.id)
    const exit = yield* unrelated
      .commit("plugin", fixture.id, { ...fixture.batch, base: current!.revision })
      .pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("unrelated defect")
  }),
)

it.effect("retired IDs remain known and permanent retirements remain permanent across a real redundant commit", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    // The permanent stamp comes from a real upstream content rewrite of the carrier's anchor, which the native hash
    // guard retires as content-changed. It used to come from release, which no longer exists.
    const source = fixtureRows().find(
      (row) =>
        row.message.type === "assistant" &&
        row.message.content.some((item) => item.type === "tool" && item.state.status === "completed"),
    )
    if (!source || source.message.type !== "assistant") throw new Error("Missing real-schema assistant fixture")
    yield* ContextFixture.rows(fixture.id, [{ ...source, seq: 100 }])
    const record = { id: "old", kind: "carrier", anchor: source.message.id, text: "summary" } as const
    const first = yield* fixture.commits.commit("plugin", fixture.id, { ...fixture.batch, records: [record] })
    if (!first.ok) throw new Error("Expected initial commit")
    const changed = yield* fixture.bus.publish(SessionEvent.MessageContentUpdated, {
      sessionID: fixture.id,
      messageID: source.message.id,
      content: Schema.encodeSync(SessionMessage.Assistant)(source.message).content.filter(
        (item) => item.type !== "tool",
      ),
    })
    // Let the observer's follow-on event settle before reading the revision used as the next commit base.
    yield* drain
    const retired = (yield* fixture.store.records(fixture.id))[0]!.retired
    expect(retired).toEqual({ reason: "content-changed", rev: changed.durable.seq })
    const current = yield* fixture.store.session(fixture.id)
    const duplicate = yield* fixture.commits.commit("plugin", fixture.id, {
      ...fixture.batch,
      base: current!.revision,
      records: [record],
    })
    expect(duplicate.ok).toBe(false)
    if (!duplicate.ok) expect(duplicate.rejected.some((item) => item.code === "duplicate-id")).toBe(true)
    const result = yield* fixture.commits.commit("plugin", fixture.id, {
      ...fixture.batch,
      base: current!.revision,
      retire: ["old"],
    })
    expect(result.ok).toBe(true)
    expect((yield* fixture.store.records(fixture.id))[0]?.retired).toEqual(retired)
  }),
)

it.effect(
  "native split-part seeding is lossless, its wrong-part control fails, and hashes use the decoded stored item",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup()
      const selected = fixtureRows()
        .filter(
          (row) =>
            row.message.type === "assistant" &&
            row.message.content.some((item) => item.type === "tool" && item.state.status === "completed"),
        )
        .slice(0, 1)
      const source = selected[0]
      if (!source || source.message.type !== "assistant") throw new Error("Missing real-schema tool fixture")
      // Keep fixture row seq above this test's existing real rows.
      yield* ContextFixture.rows(fixture.id, [{ ...source, seq: 100 }])
      const loaded = yield* fixture.raw.message(source.message.id)
      equal(loaded?.message, source.message, "native split-part seed fidelity")
      const tool = source.message.content.find((item) => item.type === "tool" && item.state.status === "completed")
      if (!tool || tool.type !== "tool") throw new Error("Missing terminal tool")
      const original = yield* fixture.db
        .select()
        .from(SessionPartTable)
        .where(eq(SessionPartTable.message_id, source.message.id))
        .all()
      const part = original.find((part) => part.call_id === tool.id)!
      if (part.data.type !== "tool" || part.data.state.status !== "completed") throw new Error("Wrong tool part")
      yield* fixture.db
        .update(SessionPartTable)
        .set({ data: { ...part.data, state: { ...part.data.state, input: { wrong: true } } } })
        .where(eq(SessionPartTable.ordinal, part.ordinal))
        .run()
      const wrong = yield* fixture.raw.message(source.message.id)
      expect(() => equal(wrong?.message, source.message, "wrong-but-valid seed")).toThrow()
      yield* fixture.db
        .update(SessionPartTable)
        .set({ data: part.data })
        .where(eq(SessionPartTable.ordinal, part.ordinal))
        .run()
      const state = yield* fixture.store.session(fixture.id)
      const result = yield* fixture.commits.commit("plugin", fixture.id, {
        ...fixture.batch,
        base: state!.revision,
        records: [
          {
            id: "tool-output",
            kind: "replace",
            target: { messageID: source.message.id, callID: tool.id },
            field: "tool.output",
            value: "short",
          },
        ],
      })
      expect(result.ok).toBe(true)
      const stored = yield* fixture.db
        .select()
        .from(ContextRecordTable)
        .where(eq(ContextRecordTable.id, "tool-output"))
        .get()
      const target = { messageID: source.message.id, callID: tool.id }
      expect(stored?.content_hash?.[0]?.hash).toBe(ContextContent.hash(source.message, target))
      const envelope = yield* fixture.db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.id, source.message.id))
        .get()
      expect(envelope && "content" in envelope.data && envelope.data.content).toEqual([])
      expect(stored?.content_hash?.[0]?.hash).not.toBe(ContextContent.hash({ ...source.message, content: [] }, target))
    }),
)

it.effect("blob hydration changes the item hash but commit records the decoded externalized representation", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const source = fixtureRows().find((row) => row.message.id === "msg_files")
    if (!source || source.message.type !== "assistant") throw new Error("Missing C0 file-result fixture")
    yield* ContextFixture.rows(fixture.id, [source], true)
    const loaded = yield* fixture.raw.message(source.message.id)
    equal(loaded?.message, source.message, "file fixture raw read fidelity")
    const raw = yield* fixture.db
      .select()
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.id, source.message.id))
      .get()
    if (!raw) throw new Error("Missing stored file row")
    const parts = yield* SessionHistory.withParts(fixture.db, [raw])
    const canonical = ContextContent.decode(parts[0]!)
    expect(
      canonical.type === "assistant" &&
        canonical.content.some(
          (item) =>
            item.type === "tool" &&
            "content" in item.state &&
            item.state.content?.some((value) => value.type === "file" && value.uri.startsWith("media:")),
        ),
    ).toBe(true)
    const target = { messageID: source.message.id, callID: "plain" }
    const expected = ContextContent.hash(canonical, target)
    const hydrated = ContextContent.hash(loaded!.message, target)
    expect(expected).toBeDefined()
    expect(expected).not.toBe(hydrated) // confusable negative: hashing a normal hydrated raw read is wrong
    const current = yield* fixture.store.session(fixture.id)
    const result = yield* fixture.commits.commit("plugin", fixture.id, {
      ...fixture.batch,
      base: current!.revision,
      records: [{ id: "file-output", kind: "replace", target, field: "tool.output", value: "short" }],
    })
    expect(result.ok).toBe(true)
    const record = yield* fixture.db
      .select()
      .from(ContextRecordTable)
      .where(eq(ContextRecordTable.id, "file-output"))
      .get()
    expect(record?.content_hash?.[0]?.hash).toBe(expected)
  }),
)

it.effect(
  "goal facts preserve false and zero as distinct IDs rather than conflating SQLite booleans and integers",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup()
      const values = [false, 0, false, 0]
      for (const goalID of values) {
        const event = yield* fixture.bus.publish(SessionEvent.Synthetic, {
          sessionID: fixture.id,
          text: "goal",
          metadata: { source: "goal", goalID },
        })
        expect(event.durable.seq).toBeGreaterThan(0)
      }
      const result = yield* ContextCommit.prepare(fixture.db, fixture.id, "icm", {
        ...fixture.batch,
        records: [{ id: "all-goals", kind: "omit", intervals: [{ lo: 0, hi: 1000 }] }],
      })
      // The interval itself is invalid after-author; normalization must still collect both groups' endpoints.
      expect(result.validation.normalized[0]?.kept).toHaveLength(4)
      const conflated = yield* fixture.db.all<{ goal: number }>(
        sql`SELECT json_extract(data,'$.metadata.goalID') AS goal FROM session_message WHERE session_id=${fixture.id} AND json_extract(data,'$.metadata.source')='goal'`,
      )
      expect(new Set(conflated.map((row) => String(row.goal))).size).toBe(1)
    }),
)

it.effect("retiring a masker loads the assistant item classes of the records it unmasks", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const source = fixtureRows().find(
      (row) =>
        row.message.type === "assistant" && row.message.content.filter((item) => item.type === "text").length >= 2,
    )
    if (!source || source.message.type !== "assistant") throw new Error("Missing multiple-text C0 fixture")
    const ordinals = source.message.content.flatMap((item, ordinal) => (item.type === "text" ? [ordinal] : []))
    yield* ContextFixture.rows(fixture.id, [source])
    const initial = yield* fixture.store.session(fixture.id)
    const first = yield* fixture.commits.commit("plugin", fixture.id, {
      ...fixture.batch,
      base: initial!.revision,
      records: ordinals.slice(0, 2).map((ordinal, index) => ({
        id: `o${index}`,
        kind: "replace" as const,
        target: { messageID: source.message.id, ordinal },
        field: "text" as const,
        value: "short",
      })),
    })
    expect(first.ok).toBe(true)
    // A different, later settled row is the retiring commit's bound author: R must be fetched as a sibling,
    // not accidentally via the bound-row read.
    yield* fixture.bus.publish(SessionEvent.Synthetic, { sessionID: fixture.id, text: "later author" })
    const masked = yield* fixture.commits.commit("plugin", fixture.id, {
      ...fixture.batch,
      base: (yield* fixture.store.session(fixture.id))!.revision,
      records: [{ id: "mask", kind: "carrier", anchor: SessionMessage.ID.fromEvent(fixture.first.id), text: "mask" }],
      supersede: [{ by: "mask", ids: ["o0", "o1"] }],
    })
    expect(masked.ok).toBe(true)
    const result = yield* fixture.commits.commit("plugin", fixture.id, {
      ...fixture.batch,
      base: (yield* fixture.store.session(fixture.id))!.revision,
      retire: ["mask"],
    })
    expect(result).toMatchObject({ ok: true, normalized: [], closure: [] })
    expect((yield* fixture.store.selections(fixture.id)).map((record) => [record.id, record.masked])).toEqual([
      ["o0", false],
      ["o1", false],
    ])
  }),
)

it.effect(
  "validation's entry read omits large metadata columns, while malformed metadata still fails the ordinary view",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup()
      const result = yield* fixture.commits.commit("plugin", fixture.id, {
        ...fixture.batch,
        records: [{ id: "old", kind: "carrier", anchor: SessionMessage.ID.fromEvent(fixture.first.id), text: "body" }],
      })
      expect(result.ok).toBe(true)
      yield* fixture.db
        .update(ContextRecordTable)
        .set({ targets: sql`'{broken'`, meta: sql`'{broken'`, omission: sql`'{broken'` })
        .where(eq(ContextRecordTable.id, "old"))
        .run()
      const prepared = yield* ContextCommit.prepare(fixture.db, fixture.id, "icm", {
        ...fixture.batch,
        base: (yield* fixture.store.session(fixture.id))!.revision,
      })
      expect(prepared.validation.rejected).toEqual([])
      expect(
        Exit.isFailure(yield* ContextStore.records(fixture.db, fixture.id, { bodies: true }).pipe(Effect.exit)),
      ).toBe(true)
    }),
)

it.effect("M3 imports through the shared commit service without rebinding the outer anchor to an operator author", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const result = yield* fixture.commits.commit("plugin", fixture.id, {
      ...fixture.batch,
      author: { kind: "import", anchor: SessionMessage.ID.fromEvent(fixture.first.id) },
      groups: [],
    })
    expect(result.ok).toBe(true)
    expect((yield* fixture.store.commits(fixture.id))[0]).toMatchObject({
      authorKind: "import",
      authorMessageID: SessionMessage.ID.fromEvent(fixture.first.id),
      authorSeq: fixture.first.durable.seq,
    })
  }),
)

it.effect("infrastructure invalidation failure is a defect AFTER commit, never a false rolled-back rejection", () =>
  Effect.gen(function* () {
    const fixture = yield* setup(() => Effect.die(new Error("invalidator unavailable")))
    const batch: CommitInput = {
      ...fixture.batch,
      records: [{ id: "a", kind: "carrier", anchor: SessionMessage.ID.fromEvent(fixture.first.id), text: "summary" }],
    }
    expect(Exit.isFailure(yield* fixture.commits.commit("plugin", fixture.id, batch).pipe(Effect.exit))).toBe(true)
    expect((yield* fixture.store.session(fixture.id))!.revision).toBeGreaterThan(batch.base)
    expect((yield* fixture.store.records(fixture.id)).map((record) => record.id)).toEqual(["a"])
    expect(yield* fixture.commits.commit("plugin", fixture.id, batch)).toEqual({
      ok: false,
      rejected: [{ code: "stale-base" }],
    })
  }),
)
