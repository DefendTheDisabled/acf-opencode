import { expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionEvent } from "@opencode/schema/session-event"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextRelease } from "@opencode/core/acf/context/release"
import { ContextRecordTable, ContextSessionTable } from "@opencode/core/acf/context/tables"
import { ContextView } from "@opencode/core/acf/context/view"
import { ContextFixture } from "./fixture"
import { testEffect } from "../../lib/effect"

const it = testEffect(ContextFixture.layer)

it.effect("legacy released rows stay owned and their stored released retirements remain permanent", () =>
  Effect.gen(function* () {
    const host = yield* ContextFixture.seed()
    const enrolled = yield* ContextFixture.enroll(host, "icm")
    const commits = yield* ContextCommit.make(() => Effect.void).pipe(
      Effect.provideService(ContextOwners.Service, host.owners),
    )
    const committed = yield* commits.commit("icm", host.id, {
      base: enrolled.revision,
      author: { kind: "operator" },
      records: [{ kind: "carrier", id: "legacy", anchor: SessionMessage.ID.fromEvent(host.first.id), text: "retired" }],
    })
    expect(committed.ok).toBe(true)
    const state = (yield* host.store.session(host.id))!
    // Historical stored bytes, not a replacement release operation or retirement stimulus.
    yield* host.db
      .update(ContextSessionTable)
      .set({ released_seq: state.revision })
      .where(eq(ContextSessionTable.session_id, host.id))
      .run()
    yield* host.db
      .update(ContextRecordTable)
      .set({ retired_rev: state.revision, retired_reason: "released" })
      .where(eq(ContextRecordTable.session_id, host.id))
      .run()
    const readers = yield* ContextRelease.make().pipe(Effect.provideService(ContextOwners.Service, host.owners))
    expect(Object.hasOwn(readers, "release")).toBe(false)
    expect(Object.hasOwn(readers, "reenroll")).toBe(false)
    expect(yield* readers.status(host.id)).toMatchObject({ enrolled: true, owner: "icm", status: "active" })
    expect(Object.hasOwn(yield* readers.status(host.id), "released")).toBe(false)
    expect(yield* host.owners.enroll(host.input)).toEqual(state)
    const view = yield* ContextView.view(host.db, host.id, { presented: true, boundary: "local", bodies: true })
    expect(Object.hasOwn(view, "released")).toBe(false)
    expect(view.owner).toBe("icm")
    expect(view.records[0]?.retired?.reason).toBe("released")
    expect(view.rows.some((row) => row.id === "ctx_legacy")).toBe(false)
    const later = yield* host.bus.publish(SessionEvent.Synthetic, { sessionID: host.id, text: "later row" })
    yield* host.bus.publish(SessionEvent.RevertEvent.Committed, {
      sessionID: host.id,
      to: SessionMessage.ID.fromEvent(later.id),
    })
    expect((yield* host.store.records(host.id))[0]?.retired).toEqual({ reason: "released", rev: state.revision })
    expect(yield* readers.readings(host.id, {})).toEqual([])
  }),
)
