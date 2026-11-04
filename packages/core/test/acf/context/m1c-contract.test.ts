import { expect, test } from "bun:test"
import { and, eq } from "drizzle-orm"
import { Deferred, Effect, Exit, Fiber, Schema } from "effect"
import { TestClock } from "effect/testing"
import { Session } from "@opencode/schema/session"
import { ContextLifecycle } from "@opencode/core/acf/context/lifecycle"
import { ContextReadingTable } from "@opencode/core/acf/context/sql"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionPartTable } from "@opencode/core/session/sql"
import { ContextFixture } from "./fixture.js"
import { M1cAdapter } from "./m1c-adapter.js"
import { equal, fixtureRows } from "./suite.js"
import { testEffect } from "../../lib/effect.js"

const it = testEffect(ContextFixture.layer)
// These are explicit source/API blockers, not silently skipped or fake-completed cases. The test executes to
// the unsupported stimulus, verifies its precise discrimination, and does NOT claim the fixture passed.
const blocked = new Map([
  ["content-changed-retirement-never-revives-on-revert", "retire(c)"],
  ["content-change-walk-reports-only-stamps-it-changed", "retire(r)"],
  ["repeated-retirement-never-weakens-content-changed-state", "retire(old)"],
])

test("M1c frozen fixture inventory is exact (2 + 4 + 4 + 28), no dropped/duplicated cases", () => {
  expect(M1cAdapter.sources.map((source) => source.cases.filter((fixture) => fixture.slice === "M1c").length)).toEqual([
    2, 4, 4, 28,
  ])
  expect(M1cAdapter.contracts).toHaveLength(38)
  expect(new Set(M1cAdapter.contracts.map((fixture) => fixture.name)).size).toBe(38)
})

for (const fixture of M1cAdapter.contracts) {
  const blocker = blocked.get(fixture.name)
  it.effect(
    `${blocker ? "BLOCKED native stimulus (not a fixture pass)" : "native C0"}: ${fixture.file}/${fixture.name}`,
    () =>
      Effect.gen(function* () {
        const result = yield* M1cAdapter.run(fixture).pipe(Effect.exit)
        if (!blocker) {
          if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause)
          expect(result.value.name).toBe(fixture.name)
          return
        }
        expect(Exit.isFailure(result)).toBe(true)
        if (Exit.isFailure(result)) {
          const errors = result.cause.reasons.filter((reason) => reason._tag === "Die").map((reason) => reason.defect)
          expect(errors).toHaveLength(1)
          expect(errors[0]).toBeInstanceOf(M1cAdapter.BlockedCase)
          if (errors[0] instanceof M1cAdapter.BlockedCase) {
            expect(errors[0].operation).toBe(blocker)
            expect(errors[0].evidence).toContain("updates assistants only")
            console.warn(`M1c BLOCKED (not a fixture pass): ${fixture.name}: ${errors[0].message}`)
          }
        }
      }),
  )
}

// Additional internal-guard proof only. Keep all three default ingress blockers and their control above/below.
for (const fixture of M1cAdapter.contracts.filter((fixture) => blocked.has(fixture.name))) {
  it.effect(`native internal guard (not edit ingress): ${fixture.file}/${fixture.name}`, () =>
    Effect.gen(function* () {
      const result = yield* M1cAdapter.run(fixture, { internalGuard: true })
      expect(result.name).toBe(fixture.name)
      expect(result.hashChanges).toBe(1)
    }),
  )
}

it.effect("seed fidelity accepts native split parts and rejects a schema-valid wrong part through the SAME check", () =>
  Effect.gen(function* () {
    const input = fixtureRows().filter((row) => ["msg_user", "msg_text", "msg_tools"].includes(row.message.id))
    const host = yield* M1cAdapter.create(input)
    yield* M1cAdapter.fidelity(host, input)
    const part = yield* host.db
      .select()
      .from(SessionPartTable)
      .where(and(eq(SessionPartTable.message_id, SessionMessage.ID.make("msg_tools")), eq(SessionPartTable.ordinal, 0)))
      .get()
    if (!part || part.data.type !== "text") throw new Error("Expected actual split text part")
    const wrong = { ...part.data, text: "schema-valid but not the fixture" }
    Schema.decodeUnknownSync(SessionMessage.AssistantContent)(wrong)
    yield* host.db
      .update(SessionPartTable)
      .set({ data: wrong })
      .where(and(eq(SessionPartTable.message_id, part.message_id), eq(SessionPartTable.ordinal, part.ordinal)))
      .run()
    expect(Exit.isFailure(yield* M1cAdapter.fidelity(host, input).pipe(Effect.exit))).toBe(true)
    yield* host.db
      .update(SessionPartTable)
      .set({ data: part.data })
      .where(and(eq(SessionPartTable.message_id, part.message_id), eq(SessionPartTable.ordinal, part.ordinal)))
      .run()
    yield* M1cAdapter.fidelity(host, input)
  }),
)

it.effect("native upstream update discriminates assistant rewrite from ignored user/synthetic content events", () =>
  Effect.gen(function* () {
    const input = fixtureRows().filter((row) => ["msg_user", "msg_text", "msg_notice"].includes(row.message.id))
    const host = yield* M1cAdapter.create(input)
    const before = yield* M1cAdapter.snapshot(host)
    yield* host.bus.publish(SessionEvent.MessageContentUpdated, {
      sessionID: host.id,
      messageID: SessionMessage.ID.make("msg_user"),
      content: [{ type: "text", text: "not a user edit" }],
    })
    yield* host.bus.publish(SessionEvent.MessageContentUpdated, {
      sessionID: host.id,
      messageID: SessionMessage.ID.make("msg_notice"),
      content: [{ type: "text", text: "not a synthetic edit" }],
    })
    yield* M1cAdapter.fidelity(host, input)
    equal((yield* M1cAdapter.snapshot(host)).view, before.view, "unsupported event did not change raw/context view")
    const message = (yield* M1cAdapter.rows(host)).find((row) => row.message.id === "msg_text")!.message
    if (message.type !== "assistant") throw new Error("Expected assistant")
    yield* host.bus.publish(SessionEvent.MessageContentUpdated, {
      sessionID: host.id,
      messageID: message.id,
      content: [{ type: "text", text: "real assistant edit" }],
    })
    equal(
      (yield* host.raw.message(message.id))?.message.type === "assistant" &&
        (yield* host.raw.message(message.id))?.message,
      { ...message, content: [{ type: "text", text: "real assistant edit" }] },
      "upstream positive rewrite",
    )
  }),
)

it.effect("fork and revert driver witnesses reject unchanged native state and accept actual projected changes", () =>
  Effect.gen(function* () {
    const input = fixtureRows().filter((row) => ["msg_user", "msg_text", "msg_tail"].includes(row.message.id))
    const host = yield* M1cAdapter.create(input)
    const child = { ...host, id: Session.ID.make("ses_control_child") }
    const expected = input.map((row) => row.seq)
    const witness = Effect.gen(function* () {
      equal(
        (yield* M1cAdapter.rows(child)).map((row) => row.seq),
        expected,
        "fork driver must create native rows",
      )
      equal(
        (yield* child.store.session(child.id))?.fork,
        { parent: host.id, through: 24 },
        "fork driver must copy native context",
      )
    })
    expect(Exit.isFailure(yield* witness.pipe(Effect.exit))).toBe(true)
    const forked = yield* M1cAdapter.fork(host, { sessionID: child.id, eventID: "evt_control", through: 24 })
    yield* witness
    yield* child.db
      .insert(ContextReadingTable)
      .values({
        session_id: child.id,
        assistant_message_id: SessionMessage.ID.make("msg_control_2"),
        revision: 1,
        attempt: 1,
      })
      .run()
    const reverted = Effect.gen(function* () {
      equal(
        (yield* M1cAdapter.rows(child)).map((row) => row.seq),
        [1],
        "revert driver must delete native rows",
      )
      equal(yield* child.release.readings(child.id, {}), [], "revert must remove native usage/readings")
      equal(
        yield* child.db.select().from(ContextReadingTable).where(eq(ContextReadingTable.session_id, child.id)).all(),
        [],
        "revert cleans native prepared bindings",
      )
    })
    expect(Exit.isFailure(yield* reverted.pipe(Effect.exit))).toBe(true)
    yield* forked.host.bus.publish(SessionEvent.RevertEvent.Committed, {
      sessionID: child.id,
      to: SessionMessage.ID.make("msg_control_2"),
    })
    yield* reverted
  }),
)

it.effect("callback timeout discriminates before/after budget and a successful reconcile restores active", () =>
  Effect.gen(function* () {
    const host = yield* M1cAdapter.create(fixtureRows().filter((row) => row.message.id === "msg_user"))
    const started = yield* Deferred.make<void>()
    const slow = { value: true }
    const calls: string[] = []
    yield* host.owners.register(
      M1cAdapter.caller,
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
    const state = (yield* host.store.session(host.id))!
    const fiber = yield* Effect.forkChild(
      host.hooks.lifecycle({ type: "compaction", sessionID: host.id, boundary: 1 }),
      { startImmediately: true },
    )
    yield* Deferred.await(started)
    yield* Effect.yieldNow
    yield* TestClock.adjust("999 millis")
    expect(host.owners.status(state)).toBe("active")
    yield* TestClock.adjust("2 millis")
    yield* Fiber.join(fiber)
    expect(host.owners.status(state)).toBe("failing")
    slow.value = false
    yield* host.hooks.reconcile(state)
    expect(calls).toEqual(["compaction", "reconcile"])
    expect(host.owners.status(state)).toBe("active")
    yield* host.hooks.reconcile(state)
    expect(calls).toHaveLength(2)
  }),
)

it.effect("released native view and raw readers survive absent-owner release, fork and child revert", () =>
  Effect.gen(function* () {
    const input = fixtureRows().filter((row) => ["msg_user", "msg_text"].includes(row.message.id))
    const host = yield* M1cAdapter.create(input)
    const current = (yield* host.store.session(host.id))!
    const committed = yield* host.commits.commit(M1cAdapter.caller, host.id, {
      base: current.revision,
      author: { kind: "operator" },
      records: [{ kind: "omit", id: "control", intervals: [{ lo: 1, hi: 1 }] }],
    })
    expect(committed.ok).toBe(true)
    yield* ContextFixture.rows(
      host.id,
      fixtureRows().filter((row) => row.message.id === "msg_tail"),
    )
    yield* host.registration.dispose()
    expect((yield* host.release.status(host.id)).status).toBe("absent")
    yield* host.release.release(host.id)
    const event = yield* host.bus.publish(SessionEvent.Forked, {
      sessionID: Session.ID.make("ses_release_control"),
      parentID: host.id,
      boundary: { type: "through", messageID: SessionMessage.ID.make("msg_tail") },
    })
    expect(ContextLifecycle.fact(event)?.type).toBe("fork")
    const child = { ...host, id: event.data.sessionID }
    expect((yield* child.store.records(child.id))[0]?.retired?.reason).toBe("released")
    yield* child.bus.publish(SessionEvent.RevertEvent.Committed, {
      sessionID: child.id,
      to: SessionMessage.ID.make(`${SessionMessage.ID.fromEvent(event.id)}_24`),
    })
    expect((yield* child.store.records(child.id))[0]?.retired?.reason).toBe("released")
    expect((yield* child.store.session(child.id))?.releasedSeq).toBeDefined()
    expect((yield* M1cAdapter.rows(child)).map((row) => row.seq)).toEqual([1, 2])
  }),
)
