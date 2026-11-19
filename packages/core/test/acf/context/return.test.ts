import { expect } from "bun:test"
import { Effect } from "effect"
import { eq } from "drizzle-orm"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { ContextSessionTable } from "@opencode/core/acf/context/tables"
import { ContextFixture } from "./fixture"
import { testEffect } from "../../lib/effect"

const it = testEffect(ContextFixture.layer)

it.effect("same-owner Enrolled returns atomically with new revision/floor and preserved state/template", () =>
  Effect.gen(function* () {
    const f = yield* ContextFixture.seed()
    const template = { emit: true, separator: " ", open: "[", prefix: "m", blockPrefix: "b", minDigits: 1, close: "]" }
    yield* f.bus.publish(AcfContextEvent.Enrolled, {
      sessionID: f.id,
      owner: "icm",
      api: 1,
      template,
      source: "old-source",
    })
    const first = (yield* f.store.session(f.id))!
    yield* f.db
      .update(ContextSessionTable)
      .set({
        handover_id: SessionMessage.ID.fromEvent(f.second.id),
        state_version: 7,
        state: false,
      })
      .where(eq(ContextSessionTable.session_id, f.id))
      .run()
    const event = yield* f.bus.publish(AcfContextEvent.Enrolled, {
      sessionID: f.id,
      owner: "icm",
      api: 1,
      template: null,
      source: "new-source",
    })
    const returned = (yield* f.store.session(f.id))!
    expect(returned.handoverID).toBeUndefined()
    expect(returned.ownerSource).toBe("new-source")
    expect(returned.state).toEqual({ version: 7, blob: false })
    expect(returned.template).toEqual(template)
    expect(returned.revision).toBe(event.durable.seq)
    expect(returned.enrolledSeq).toBe(event.durable.seq)
    expect(returned.enrolledSeq).toBeGreaterThan(first.enrolledSeq)
    const refresh = yield* f.bus.publish(AcfContextEvent.Enrolled, {
      sessionID: f.id,
      owner: "icm",
      api: 1,
      template: null,
      source: "third-source",
    })
    const current = (yield* f.store.session(f.id))!
    expect(current.ownerSource).toBe("third-source")
    expect(current.enrolledSeq).toBe(returned.enrolledSeq)
    expect(current.revision).toBe(refresh.durable.seq)
    expect(current.state).toEqual(returned.state)
    expect(current.template).toEqual(template)
    yield* f.bus.publish(AcfContextEvent.Enrolled, {
      sessionID: f.id,
      owner: "icm",
      api: 1,
      template: null,
      source: null,
    })
    const unknown = (yield* f.store.session(f.id))!
    expect(unknown.ownerSource).toBeUndefined()
    expect(unknown.enrolledSeq).toBe(current.enrolledSeq)
    yield* f.bus.publish(AcfContextEvent.Enrolled, { sessionID: f.id, owner: "icm", api: 1, template: null })
    const historical = (yield* f.store.session(f.id))!
    expect(historical.ownerSource).toBeUndefined()
    yield* f.bus.publish(AcfContextEvent.Enrolled, {
      sessionID: f.id,
      owner: "other",
      api: 1,
      template: null,
      source: "other-source",
    })
    expect(yield* f.store.session(f.id)).toEqual(historical)
  }),
)
