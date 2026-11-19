import { expect } from "bun:test"
import { asc, eq } from "drizzle-orm"
import { Effect, Schema } from "effect"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { AcfContextTransfer } from "@opencode/schema/acf-context-transfer"
import { Session as SessionSchema } from "@opencode/schema/session"
import { SessionEvent } from "@opencode/schema/session-event"
import { Session } from "@opencode/core/session"
import { SessionTransfer } from "@opencode/core/session/transfer"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessageTable } from "@opencode/core/session/sql"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { SessionExecution } from "@opencode/core/session/execution"
import { ContextHandover } from "@opencode/core/acf/context/handover"
import { ContextHandoverUnit } from "@opencode/core/acf/context/handover-unit"
import { ContextLifecycle } from "@opencode/core/acf/context/lifecycle"
import { ContextSnapshot } from "@opencode/core/acf/context/snapshot"
import { ContextStore } from "@opencode/core/acf/context/store"
import { ContextSessionTable } from "@opencode/core/acf/context/tables"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { Project } from "@opencode/core/project"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { ContextFixture } from "./fixture"
import { equal } from "./suite"
import { testEffect } from "../../lib/effect"
import { globalProjectNode } from "../../lib/project"
import { promptLocationNode } from "../../fixture/prompt-location"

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
  yield* f.bus.publish(AcfContextEvent.Enrolled, {
    sessionID: f.id,
    owner: "icm",
    source: "icm-package",
    api: 1,
    template,
  })
  yield* f.db
    .update(ContextSessionTable)
    .set({
      state_version: 3,
      state: { normalizationsAdoptedThrough: 7, importedCompanions: ["x"] },
    })
    .where(eq(ContextSessionTable.session_id, f.id))
    .run()
  const before = yield* SessionHistory.loadPresentedEntries(f.db, f.id, "local")
  expect(
    yield* ContextHandover.handover(f.id, {
      owner: "icm",
      revision: before.presentation!.revision,
      newestSeq: before.presentation!.watermark,
      check: Effect.succeed(true),
    }),
  ).toBe("handed-over")
  const rows = yield* f.db
    .select()
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, f.id))
    .orderBy(asc(SessionMessageTable.seq))
    .all()
  const state = (yield* f.store.session(f.id))!
  const boundary = rows.find((row) => row.id === state.handoverID)!
  const unit = rows.filter((row) => row.seq >= boundary.seq)
  return { ...f, rows, boundary, unit, state }
})

for (const cut of ["before", "boundary", "inside"] as const)
  it.effect(`a native fork ${cut} the handover copies exactly a whole unit and reserves its high-water`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const childID = SessionSchema.ID.create()
      const event = yield* f.bus.publish(SessionEvent.Forked, {
        sessionID: childID,
        parentID: f.id,
        boundary: {
          type: cut === "before" ? "before" : "through",
          messageID: cut === "inside" ? f.unit[1]!.id : f.boundary.id,
        },
      })
      const child = yield* f.db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, childID))
        .orderBy(asc(SessionMessageTable.seq))
        .all()
      const expected = cut === "before" ? f.rows.filter((row) => row.seq < f.boundary.seq) : f.rows
      expect(child.map((row) => row.seq)).toEqual(expected.map((row) => row.seq))
      const snapshot = (yield* ContextSnapshot.read(f.db, childID))!
      expect(snapshot.session.owner_source).toBe("icm-package")
      expect(snapshot.session.state).toEqual(f.state.state!.blob)
      expect(snapshot.session.template).toEqual(template)
      expect(snapshot.session.handover_id).toBe(
        cut === "before" ? null : child.find((row) => row.seq === f.boundary.seq)!.id,
      )
      expect(ContextLifecycle.fact(event)).toBeUndefined()
      const appended = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: childID, text: "after fork" })
      expect(appended.durable.seq).toBeGreaterThan(expected.at(-1)!.seq)
      expect(appended.durable.seq).toBeGreaterThan(snapshot.session.enrolled_seq)
      expect((yield* f.store.session(f.id))!.handoverID).toBe(f.boundary.id)
    }),
  )

for (const at of ["boundary", "inside", "before"] as const)
  it.effect(`a revert ${at} the unit clears its FK but retains owner state and template`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const target = at === "before" ? f.rows[1]! : at === "inside" ? f.unit[1]! : f.boundary
      const normalized = yield* ContextHandoverUnit.normalize(f.db, f.id, target.id)
      expect(normalized!.id).toBe(at === "before" ? target.id : f.boundary.id)
      yield* f.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: f.id, to: target.id })
      const rows = yield* f.raw.messages({ sessionID: f.id, order: "asc" })
      expect(rows.some((row) => f.unit.some((member) => member.id === row.id))).toBe(false)
      const state = (yield* f.store.session(f.id))!
      expect(state.handoverID).toBeUndefined()
      expect(state.owner).toBe("icm")
      expect(state.ownerSource).toBe("icm-package")
      expect(state.state).toEqual(f.state.state)
      expect(state.template).toEqual(template)
      const shown = yield* SessionHistory.loadPresentedEntries(f.db, f.id, "local")
      expect(shown.presentation!.labels.length).toBeGreaterThan(0)
      // The absence trigger may hand it over again; stale administrative rows are not left behind.
      expect(
        yield* ContextHandover.handover(f.id, {
          owner: "icm",
          revision: state.revision,
          newestSeq: shown.presentation!.watermark,
          check: Effect.succeed(true),
        }),
      ).toBe("handed-over")
      expect((yield* f.store.session(f.id))!.handoverID).not.toBe(f.boundary.id)
    }),
  )

it.effect("handover, return, revert uses historical unit marks after the active pointer is cleared", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    // Exercise P2-1's native writer, not a fixture-only SQL clear. Resolve remains the assembly's seam.
    const event = yield* f.bus.publish(AcfContextEvent.Enrolled, {
      sessionID: f.id,
      owner: "icm",
      source: "icm-package",
      api: 1,
      template: null,
    })
    const returned = (yield* f.store.session(f.id))!
    expect(returned.handoverID).toBeUndefined()
    expect(returned.revision).toBe(event.durable.seq)
    expect(returned.enrolledSeq).toBe(event.durable.seq)
    expect(returned.state).toEqual(f.state.state)
    expect(returned.template).toEqual(template)
    expect(
      (yield* SessionHistory.loadPresentedEntries(f.db, f.id, "local")).presentation!.labels.length,
    ).toBeGreaterThan(0)
    yield* f.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: f.id, to: f.unit[1]!.id })
    expect((yield* f.raw.messages({ sessionID: f.id, order: "asc" })).map((row) => row.id)).toEqual(
      f.rows.filter((row) => row.seq < f.boundary.seq).map((row) => row.id),
    )
    expect((yield* f.store.session(f.id))!.state).toEqual(f.state.state)
  }),
)

it.effect("native handover survives a complete transfer codec round trip", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const transfer = yield* SessionTransfer.Service
    const sessions = yield* Session.Service
    const before = yield* transfer.export({ sessionID: f.id })
    expect(before.acfContext!.session.handover_id).toBe(f.boundary.id)
    expect(before.acfContext!.session.owner_source).toBe("icm-package")
    const codec = Schema.fromJsonString(SessionTransfer.Data)
    const data = Schema.decodeUnknownSync(codec)(Schema.encodeSync(codec)(before))
    yield* sessions.remove(f.id)
    yield* transfer.import({ data, location: data.info.location })
    equal(
      yield* ContextSnapshot.read(f.db, f.id),
      before.acfContext,
      "handover transfer preserves full context snapshot",
    )
    const shown = yield* SessionHistory.loadPresentedEntries(f.db, f.id, "local")
    expect(shown.presentation).toBeUndefined()
    expect(shown.entries[0]!.message.id).toBe(f.boundary.id)
    const appended = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.id, text: "after transfer" })
    expect(appended.durable.seq).toBeGreaterThan(f.unit.at(-1)!.seq)
    const old = Schema.encodeSync(AcfContextTransfer.Snapshot)(before.acfContext!)
    const { owner_source: _source, handover_id: _handover, ...legacy } = old.session
    const restored = Schema.decodeUnknownSync(AcfContextTransfer.Snapshot)({ ...old, session: legacy })
    expect(restored.session.owner_source).toBeNull()
    expect(restored.session.handover_id).toBeNull()
  }),
)
