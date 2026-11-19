import { expect, test } from "bun:test"
import { eq, sql } from "drizzle-orm"
import { Effect, Exit } from "effect"
import type { ImportCommitInput, StoredRow } from "@opencode/plugin/effect/acf-context"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { Event } from "@opencode/schema/event"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionEvent } from "@opencode/schema/session-event"
import { Bus } from "@opencode/core/bus"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextView } from "@opencode/core/acf/context/view"
import { ContextLabelTable } from "@opencode/core/acf/context/tables"
import { EventSequenceTable, EventTable } from "@opencode/core/event/sql"
import { SessionHistory } from "@opencode/core/session/history"
import { ContextFixture } from "./fixture"
import { M1cAdapter } from "./m1c-adapter"
import { fakeAdapter } from "./fake-adapter"
import { equal, fixtureRows, runContracts } from "./suite"
import { drain } from "../../lib/clock"
import { testEffect } from "../../lib/effect"

const it = testEffect(ContextFixture.layer)
const contracts = M1cAdapter.sources.flatMap((source) => source.cases.filter((item) => item.slice === "M3"))
const selected = () =>
  fixtureRows().filter((row) =>
    ["msg_user", "msg_text", "msg_tools", "msg_notice", "msg_tail", "msg_apply"].includes(row.message.id),
  )
const id = SessionMessage.ID.make
const batch = (base: number): ImportCommitInput => ({
  base,
  author: { kind: "import", anchor: id("msg_tail") },
  records: [{ kind: "carrier", id: "a", anchor: id("msg_user"), text: "old summary" }],
  groups: [{ author: { legacy: "own-row" }, records: ["a"] }],
  labelMap: [
    { messageID: id("msg_user"), ordinal: 42 },
    { messageID: id("msg_notice"), ordinal: 91 },
  ],
  state: { version: 2, blob: { imported: true } },
  delta: { tokens: -900 },
})
const snapshot = Effect.fn(function* (host: M1cAdapter.Host) {
  return {
    ...(yield* M1cAdapter.snapshot(host)),
    labels: yield* host.db.select().from(ContextLabelTable).all(),
    events: yield* host.db.select().from(EventTable).all(),
    invalidations: [...host.invalidations],
    callbacks: [...host.events],
  }
})

test("M3 census: every frozen case (7+7+1+8), with no skipped/arranged import", () => {
  expect(M1cAdapter.sources.map((source) => source.cases.filter((item) => item.slice === "M3").length)).toEqual([
    7, 7, 1, 8,
  ])
  expect(contracts).toHaveLength(23)
})
test("M3 frozen expectations also pass on the unchanged C0 fake", async () => {
  expect((await runContracts(fakeAdapter(), "M3")).passed).toHaveLength(23)
})
for (const fixture of contracts)
  it.effect(`real-Core M3 frozen/${fixture.name}`, () => M1cAdapter.run(fixture, { assembly: true }))

it.effect(
  "import enrollment uses the registered plugin caller, not owns; exactly one event and no import lifecycle",
  () =>
    Effect.gen(function* () {
      const host = yield* M1cAdapter.create(selected(), false)
      const owner = host.owners.get("icm")!
      const predicates = { count: 0 }
      yield* host.owners.register(M1cAdapter.caller, {
        ...owner.input,
        owns: () =>
          Effect.sync(() => {
            predicates.count++
            return false
          }),
      })
      const before = yield* host.db
        .select()
        .from(EventSequenceTable)
        .where(eq(EventSequenceTable.aggregate_id, host.id))
        .get()
      const result = yield* host.commits.commit(M1cAdapter.caller, host.id, batch(0))
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error("Expected import")
      const state = yield* host.store.session(host.id)
      expect(state?.owner).toBe("icm")
      expect(state?.enrolledSeq).toBe(result.revision)
      for (const presented of [false, true])
        expect(yield* ContextView.view(host.db, host.id, { presented, boundary: "latest" })).toMatchObject({
          owner: "icm",
          enrolledSeq: result.revision,
        })
      expect(state?.state).toEqual(batch(0).state)
      expect(state?.template).toEqual(owner.input.labels ?? null)
      expect(
        (yield* host.db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, host.id)).get())
          ?.seq,
      ).toBe(before!.seq + 1)
      expect((yield* host.store.commits(host.id))[0]).toMatchObject({
        authorKind: "import",
        authorMessageID: "msg_tail",
        authorSeq: 24,
        delta: batch(0).delta,
      })
      expect(host.invalidations).toHaveLength(1)
      expect(predicates.count).toBe(0)
      yield* drain
      expect(host.events).toEqual([])
      yield* M1cAdapter.integrity(host)
    }),
)

it.effect(
  "dry run matches real rejections, returns the current revision, and changes no table, event, enrollment or invalidation",
  () =>
    Effect.gen(function* () {
      const host = yield* M1cAdapter.create(selected(), false)
      const before = yield* snapshot(host)
      const input = { ...batch(0), dryRun: true }
      expect(yield* host.commits.commit(M1cAdapter.caller, host.id, input)).toEqual({
        ok: true,
        revision: 0,
        normalized: [],
        closure: [],
      })
      equal(yield* snapshot(host), before, "dry run exact durable equality")
      const invalid: ImportCommitInput = {
        ...input,
        groups: [{ author: { messageID: id("msg_tools"), callID: "wrong" }, records: ["a"] }],
      }
      const dry = yield* host.commits.commit(M1cAdapter.caller, host.id, invalid)
      const real = yield* host.commits.commit(M1cAdapter.caller, host.id, { ...invalid, dryRun: false })
      expect(dry).toEqual(real)
      expect(dry).toMatchObject({ ok: false, rejected: [{ code: "unknown-author", record: "a" }] })
      equal(yield* snapshot(host), before, "rejected dry/real exact durable equality")
      const applied = yield* host.commits.commit(M1cAdapter.caller, host.id, { ...input, dryRun: false })
      expect(applied.ok).toBe(true)
      expect((yield* snapshot(host)).records).toHaveLength(1)
      yield* drain
      expect(host.events).toEqual([])
    }),
)

it.effect(
  "import is atomic through a late label insert failure: enrollment, records, state, commit and sequence all roll back",
  () =>
    Effect.gen(function* () {
      const host = yield* M1cAdapter.create(selected(), false)
      yield* host.db.run(
        sql`CREATE TRIGGER import_control BEFORE INSERT ON _acf_context_label BEGIN SELECT RAISE(ABORT, 'late import control'); END`,
      )
      const before = yield* snapshot(host)
      expect(Exit.isFailure(yield* host.commits.commit(M1cAdapter.caller, host.id, batch(0)).pipe(Effect.exit))).toBe(
        true,
      )
      equal(yield* snapshot(host), before, "late import rollback")
      yield* host.db.run(sql`DROP TRIGGER import_control`)
      expect((yield* host.commits.commit(M1cAdapter.caller, host.id, batch(0))).ok).toBe(true)
      expect(yield* host.store.labels(host.id)).toHaveLength(2)
      yield* M1cAdapter.integrity(host)
    }),
)

it.effect("projector CAS refuses an import after a different enrollment wins between validation and publication", () =>
  Effect.gen(function* () {
    const host = yield* M1cAdapter.create(selected(), false)
    const raced = { once: false }
    const bus: Bus.Interface = {
      ...host.bus,
      publish: (definition, data, options) =>
        Effect.gen(function* () {
          if (definition.type === AcfContextEvent.Committed.type && !raced.once) {
            raced.once = true
            yield* host.bus.publish(AcfContextEvent.Enrolled, {
              sessionID: host.id,
              owner: "other",
              api: 1,
              template: null,
            })
          }
          return yield* host.bus.publish(definition, data, options)
        }),
    }
    const commits = yield* ContextCommit.make(() => Effect.die(new Error("a stale import must not invalidate"))).pipe(
      Effect.provideService(ContextOwners.Service, host.owners),
      Effect.provideService(Bus.Service, bus),
    )
    expect(yield* commits.commit(M1cAdapter.caller, host.id, batch(0))).toEqual({
      ok: false,
      rejected: [{ code: "stale-base" }],
    })
    expect((yield* host.store.session(host.id))?.owner).toBe("other")
    expect(yield* host.store.records(host.id)).toEqual([])
    expect(yield* host.store.commits(host.id)).toEqual([])
    expect(yield* host.store.labels(host.id)).toEqual([])
  }),
)

it.effect("live records forbid re-import even after their outer import commit is reverted", () =>
  Effect.gen(function* () {
    const host = yield* M1cAdapter.create(selected(), false)
    expect((yield* host.commits.commit(M1cAdapter.caller, host.id, batch(0))).ok).toBe(true)
    yield* host.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: host.id, to: id("msg_tail") })
    expect(yield* host.store.commits(host.id)).toEqual([])
    expect(yield* host.store.records(host.id)).toHaveLength(1)
    const before = yield* snapshot(host)
    const input: ImportCommitInput = {
      base: before.view.revision,
      author: { kind: "import", anchor: id("msg_text") },
      records: [],
      groups: [],
    }
    expect(yield* host.commits.commit(M1cAdapter.caller, host.id, input)).toEqual({
      ok: false,
      rejected: [{ code: "import-not-empty" }],
    })
    equal(yield* snapshot(host), before, "live-record import rejection")
  }),
)

it.effect("an already enrolled empty session imports without re-enrollment and honors an explicit null template", () =>
  Effect.gen(function* () {
    const host = yield* M1cAdapter.create(selected())
    const current = (yield* host.store.session(host.id))!
    const applied = yield* host.commits.commit(M1cAdapter.caller, host.id, { ...batch(current.revision), labels: null })
    expect(applied.ok).toBe(true)
    expect((yield* host.store.session(host.id))?.enrolledSeq).toBe(current.enrolledSeq)
    expect((yield* host.store.session(host.id))?.template).toBeNull()
  }),
)

it.effect("import preserves each group's native author lifetime; the outer anchor authors only the commit row", () =>
  Effect.gen(function* () {
    const host = yield* M1cAdapter.create(selected(), false)
    const input: ImportCommitInput = {
      ...batch(0),
      records: [
        ...batch(0).records,
        { kind: "carrier", id: "b", anchor: id("msg_notice"), text: "later" },
        {
          kind: "replace",
          id: "call",
          target: { messageID: id("msg_tools"), callID: "c1" },
          field: "tool.output",
          value: "call authored",
        },
        {
          kind: "replace",
          id: "row",
          target: { messageID: id("msg_text"), ordinal: 0 },
          field: "text",
          value: "row authored",
        },
        {
          kind: "replace",
          id: "prune",
          target: { messageID: id("msg_tools"), callID: "c2" },
          field: "tool.output",
          value: "legacy prune",
        },
      ],
      groups: [
        ...batch(0).groups,
        { author: { legacy: "own-row" }, records: ["b"] },
        { author: { messageID: id("msg_apply"), callID: "execute" }, records: ["call"] },
        { author: { messageID: id("msg_text") }, records: ["row"] },
        { author: { legacy: "own-row" }, records: ["prune"] },
      ],
    }
    const result = yield* host.commits.commit(M1cAdapter.caller, host.id, input)
    if (!result.ok) throw new Error(JSON.stringify(result))
    expect(
      (yield* host.store.records(host.id)).map((record) => [
        record.id,
        record.authorMessageID,
        record.authorSeq,
        record.createdSeq,
      ]),
    ).toEqual([
      ["a", "msg_user", 1, result.revision],
      ["b", "msg_notice", 5, result.revision],
      ["call", "msg_apply", 33, result.revision],
      ["row", "msg_text", 2, result.revision],
      ["prune", "msg_tools", 3, result.revision],
    ])
    yield* host.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: host.id, to: id("msg_apply") })
    expect((yield* host.store.records(host.id)).map((row) => row.id)).toEqual(["a", "b", "row", "prune"])
    yield* host.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: host.id, to: id("msg_notice") })
    expect((yield* host.store.records(host.id)).map((row) => row.id)).toEqual(["a", "row", "prune"])
    expect(yield* host.store.commits(host.id)).toEqual([])
    yield* M1cAdapter.integrity(host)
  }),
)

it.effect(
  "imported label map survives a real fork and continues from the retained maximum; no import means raw equality",
  () =>
    Effect.gen(function* () {
      const host = yield* M1cAdapter.create(selected(), false)
      expect(yield* SessionHistory.loadPresented(host.db, host.id, "latest")).toEqual(
        yield* SessionHistory.load(host.db, host.id, "latest"),
      )
      expect((yield* host.commits.commit(M1cAdapter.caller, host.id, batch(0))).ok).toBe(true)
      const child = (yield* M1cAdapter.fork(host, {
        sessionID: Session.ID.make("ses_m3_child"),
        eventID: Event.ID.make("evt_m3_fork"),
        through: 24,
      })).host
      const map = yield* child.store.labels(child.id)
      expect(map.toSorted((a, b) => a.ordinal - b.ordinal)).toEqual([
        { messageID: id("msg_m3_fork_1"), ordinal: 42 },
        { messageID: id("msg_m3_fork_5"), ordinal: 91 },
      ])
      const next: StoredRow = {
        ...selected().find((row) => row.message.id === "msg_tail")!,
        seq: 100,
        message: { ...selected().find((row) => row.message.id === "msg_tail")!.message, id: id("msg_m3_next") },
      }
      yield* ContextFixture.rows(child.id, [next])
      const view = yield* ContextView.view(child.db, child.id, { presented: false })
      expect(view.rows.find((row) => row.id === next.message.id)?.ordinal).toBe(93)
    }),
)
