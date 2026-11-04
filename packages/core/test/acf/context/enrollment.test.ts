import { expect } from "bun:test"
import { Effect } from "effect"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionEvent } from "@opencode/schema/session-event"
import { Money } from "@opencode/schema/money"
import { ContextView } from "@opencode/core/acf/context/view"
import { ContextFixture } from "./fixture"
import { M1cAdapter } from "./m1c-adapter"
import { fixtureRows, tokens } from "./suite"
import { testEffect } from "../../lib/effect"

const it = testEffect(ContextFixture.layer)
const rows = () => fixtureRows().filter((row) => ["msg_user", "msg_text", "msg_tail"].includes(row.message.id))

// Lost evidence: this control used to drive release -> re-enroll -> cold re-enroll and then require the SECOND
// enrollment's enrolledSeq to be past the first and to equal its revision, with earlier readings below it and a
// delayed usage update unable to move an old row into it. Release and re-enroll are removed (CP-ocp-097 17.5), and
// the only remaining way to enroll a second time is the P2-1 return (new enrolledSeq, owner state kept). That
// second-enrollment readback is therefore owed to the return coverage in P2-1/P2-2, not invented here.
it.effect("Q-AK readback follows the first enrollment and a cold restart without filtering readings", () =>
  Effect.gen(function* () {
    const host = yield* M1cAdapter.create(rows(), false)
    const check = Effect.fn(function* (enrolledSeq?: number) {
      for (const presented of [false, true]) {
        const view = yield* ContextView.view(host.db, host.id, { presented, boundary: "latest" })
        expect(Object.hasOwn(view, "owner")).toBe(enrolledSeq !== undefined)
        expect(Object.hasOwn(view, "enrolledSeq")).toBe(enrolledSeq !== undefined)
        expect(view.owner).toBe(enrolledSeq === undefined ? undefined : "icm")
        expect(view.enrolledSeq).toBe(enrolledSeq)
      }
    })
    const usage = (assistantMessageID: SessionMessage.ID) =>
      host.bus.publish(SessionEvent.Step.Ended, {
        sessionID: host.id,
        assistantMessageID,
        finish: "stop",
        cost: Money.USD.make(0),
        tokens: tokens(100),
      })
    const append = Effect.fn(function* (id: string) {
      const assistantMessageID = SessionMessage.ID.make(id)
      yield* host.bus.publish(SessionEvent.Step.Started, {
        sessionID: host.id,
        assistantMessageID,
        agent: ContextFixture.agent,
        model: ContextFixture.model,
        started: 0,
      })
      yield* usage(assistantMessageID)
      return assistantMessageID
    })
    yield* check()
    yield* usage(SessionMessage.ID.make("msg_text"))
    const first = yield* host.owners.enroll(host.input)
    if (!first) throw new Error("Expected first enrollment")
    expect(first.enrolledSeq).toBe(first.revision)
    yield* check(first.enrolledSeq)
    const measured = yield* append("msg_qak_first_reading")
    const before = yield* host.release.readings(host.id, {})
    expect(before.find((reading) => reading.assistantMessageID === "msg_text")!.seq).toBeLessThan(first.enrolledSeq)
    expect(before.find((reading) => reading.assistantMessageID === measured)!.seq).toBeGreaterThan(first.enrolledSeq)
    // A cold restart reads the same durable enrollment and the same readings, none filtered by enrollment.
    const cold = yield* M1cAdapter.restart(host)
    yield* check(first.enrolledSeq)
    expect(yield* cold.release.readings(cold.id, {})).toEqual(before)
    // A delayed usage update does not move its old row into the enrollment.
    yield* usage(SessionMessage.ID.make("msg_text"))
    expect(
      (yield* cold.release.readings(cold.id, {})).find((reading) => reading.assistantMessageID === "msg_text")!.seq,
    ).toBeLessThan(first.enrolledSeq)
    const current = yield* append("msg_qak_cold_reading")
    expect(
      (yield* cold.release.readings(cold.id, {}))
        .filter((reading) => reading.seq > first.enrolledSeq)
        .map((reading) => reading.assistantMessageID),
    ).toEqual([measured, current])
    yield* check(first.enrolledSeq)
  }),
)

it.effect(
  "Q-AK fork reserves a later parent enrollment before the child's first row, without changing inherited revision",
  () =>
    Effect.gen(function* () {
      const host = yield* M1cAdapter.create(rows())
      const parent = (yield* host.store.session(host.id))!
      expect(parent.enrolledSeq).toBeGreaterThan(2)
      expect(yield* host.store.commits(host.id)).toEqual([])
      expect(yield* host.store.records(host.id)).toEqual([])
      const forked = yield* M1cAdapter.fork(host, {
        sessionID: Session.ID.make("ses_qak_fork"),
        eventID: "evt_qak_fork",
        through: 2,
      })
      const child = (yield* host.store.session(forked.host.id))!
      expect(child.enrolledSeq).toBe(parent.enrolledSeq)
      expect(child.revision).toBe(0)
      const appended = yield* host.bus.publish(SessionEvent.Synthetic, {
        sessionID: forked.host.id,
        text: "first child row, with no preceding child commit or append",
      })
      expect(appended.durable.seq).toBeGreaterThan(child.enrolledSeq)
      const raw = yield* M1cAdapter.rows(forked.host)
      expect(raw.at(-1)?.seq).toBe(appended.durable.seq)
      expect((yield* host.store.session(forked.host.id))!.revision).toBe(0)
    }),
)
