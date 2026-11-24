import { expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Option, Scope } from "effect"
import { TestClock, TestConsole } from "effect/testing"
import { eq } from "drizzle-orm"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Session } from "@opencode/schema/session"
import { SessionEvent } from "@opencode/schema/session-event"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { HOOK_BUDGETS } from "@opencode/plugin/effect/acf-context"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextStore } from "@opencode/core/acf/context/store"
import { ContextSessionTable } from "@opencode/core/acf/context/tables"
import { ContextFixture } from "./fixture"
import { testEffect } from "../../lib/effect"

const it = testEffect(ContextFixture.layer)

it.effect("no registered owner does not read or enroll and leaves stock mode native", () =>
  Effect.gen(function* () {
    const fixture = yield* ContextFixture.seed()
    const reads = { count: 0 }
    const store: ContextStore.Interface = {
      ...fixture.store,
      session: (id) => Effect.sync(() => reads.count++).pipe(Effect.andThen(fixture.store.session(id))),
    }
    const owners = yield* ContextOwners.make().pipe(Effect.provideService(ContextStore.Service, store))
    expect(yield* owners.enroll(fixture.input)).toBeUndefined()
    expect(owners.mode(undefined, fixture.id)).toBe("native")
    expect(reads.count).toBe(0)
    yield* owners.register("icm", ContextFixture.registration(), "icm-plugin")
    expect(owners.status(undefined, fixture.id)).toBe("active")
    expect(yield* fixture.store.session(fixture.id)).toBeUndefined()
    const enrolled = yield* owners.enroll(fixture.input)
    expect(enrolled).toMatchObject({ owner: "icm", ownerSource: "icm-plugin" })
    // Initial read, post-callback durable currentness, then the enrolled row.
    expect(reads.count).toBe(3)
    expect(owners.mode(enrolled, fixture.id)).toBe("managed")
  }),
)

it.effect(
  "the caller must own its declared ID, the first registration wins, and a reload replaces even the same object",
  () =>
    Effect.gen(function* () {
      const fixture = yield* ContextFixture.seed()
      const input = ContextFixture.registration()
      const mismatch = yield* fixture.owners.register("wrong", input).pipe(Effect.flip)
      expect(mismatch).toMatchObject({ _tag: "ContextOwnerMismatch", caller: "wrong", owner: "icm" })
      expect(fixture.owners.current()).toBeUndefined()
      const first = yield* fixture.owners.register("icm", input)
      const original = fixture.owners.current()
      const conflict = yield* fixture.owners
        .register("other", ContextFixture.registration({ owner: "other" }))
        .pipe(Effect.flip)
      expect(conflict).toMatchObject({ _tag: "ContextOwnerConflict", owner: "other", current: "icm" })
      expect(fixture.owners.current()).toBe(original)
      const replacement = yield* fixture.owners.register("icm", input)
      expect(fixture.owners.current()).not.toBe(original)
      yield* first.dispose()
      expect(fixture.owners.owned("icm", "icm")).toBe(true)
      yield* replacement.dispose()
      expect(fixture.owners.registered()).toBe(false)
      const scope = yield* Scope.make()
      yield* fixture.owners.register("icm", input).pipe(Scope.provide(scope))
      yield* Scope.close(scope, Exit.void)
      expect(fixture.owners.registered()).toBe(false)
    }),
)

it.effect("major and required feature errors do not destroy the current registration", () =>
  Effect.gen(function* () {
    const fixture = yield* ContextFixture.seed()
    const bad = yield* fixture.owners.register("icm", ContextFixture.registration({ api: 2 })).pipe(Effect.flip)
    expect(bad).toMatchObject({ _tag: "ContextApiIncompatible", core: 1, plugin: 2 })
    const old = yield* fixture.owners.register("icm", ContextFixture.registration())
    const owner = fixture.owners.current()
    const missing = yield* fixture.owners
      .register("icm", ContextFixture.registration({ requires: ["future"] }))
      .pipe(Effect.flip)
    expect(missing).toMatchObject({ _tag: "ContextApiIncompatible", missing: ["future"] })
    expect(fixture.owners.current()).toBe(owner)
    expect(fixture.owners.status(undefined, fixture.id)).toBe("active")
    yield* old.dispose()
    expect(fixture.owners.registered()).toBe(false)
  }),
)

it.effect("incompatible absent failing and active statuses reflect registry and per-session state", () =>
  Effect.gen(function* () {
    const fixture = yield* ContextFixture.seed()
    const registration = yield* fixture.owners.register("icm", ContextFixture.registration())
    const state = yield* fixture.owners.enroll(fixture.input)
    expect(fixture.owners.status(state)).toBe("active")
    fixture.owners.failed(fixture.id, "project")
    expect(fixture.owners.status(state)).toBe("active")
    fixture.owners.failed(fixture.id, "project")
    expect(fixture.owners.status(state)).toBe("failing")
    fixture.owners.succeeded(fixture.id, "project")
    expect(fixture.owners.status(state)).toBe("active")
    yield* registration.dispose()
    expect(fixture.owners.status(state)).toBe("absent")
    expect(
      yield* fixture.owners.register("icm", ContextFixture.registration({ api: 2 })).pipe(Effect.flip),
    ).toMatchObject({ _tag: "ContextApiIncompatible", core: 1, plugin: 2 })
    expect(fixture.owners.status(state)).toBe("incompatible")
    yield* fixture.owners.register("icm", ContextFixture.registration())
    expect(fixture.owners.status(state)).toBe("active")
  }),
)

it.effect(
  "both owns answers are cached per registration session agent and model, including already-enrolled rows",
  () =>
    Effect.gen(function* () {
      const fixture = yield* ContextFixture.seed()
      const calls = { count: 0 }
      const registration = ContextFixture.registration({
        owns: (_session, agent) =>
          Effect.sync(() => {
            calls.count++
            return agent !== Agent.ID.make("excluded")
          }),
      })
      const old = yield* fixture.owners.register("icm", registration)
      const enrolled = yield* fixture.owners.enroll(fixture.input)
      yield* fixture.owners.enroll(fixture.input)
      expect(calls.count).toBe(1)
      const declined = { ...fixture.input, agent: Agent.ID.make("excluded") }
      const no = yield* fixture.owners.decide(declined, "icm")
      expect(no?.answer).toEqual(Option.some(false))
      yield* fixture.owners.decide(declined, "icm")
      expect(calls.count).toBe(2)
      yield* fixture.owners.decide({ ...fixture.input, model: { ...fixture.input.model, id: Model.ID.make("other") } })
      yield* fixture.owners.decide({
        ...fixture.input,
        model: { ...fixture.input.model, variant: Model.VariantID.make("high") },
      })
      yield* fixture.owners.decide({ ...fixture.input, sessionID: Session.ID.make("ses_other") })
      expect(calls.count).toBe(5)
      yield* fixture.owners.register("icm", registration)
      expect(no?.current()).toBe(false)
      yield* old.dispose()
      yield* fixture.owners.enroll(fixture.input)
      expect(calls.count).toBe(6)
      expect(fixture.owners.mode(enrolled, fixture.id)).toBe("managed")
    }),
)

it.effect("owns throw gates an unenrolled session without a row and is retried instead of cached", () =>
  Effect.gen(function* () {
    const fixture = yield* ContextFixture.seed()
    const calls = { count: 0 }
    yield* fixture.owners.register(
      "icm",
      ContextFixture.registration({
        owns: () =>
          Effect.suspend(() => {
            calls.count++
            return calls.count === 1 ? Effect.die(new Error("recoverable")) : Effect.succeed(true)
          }),
      }),
    )
    expect(yield* fixture.owners.enroll(fixture.input)).toBeUndefined()
    expect(yield* fixture.store.session(fixture.id)).toBeUndefined()
    expect(fixture.owners.mode(undefined, fixture.id)).toBe("managed")
    expect(fixture.owners.status(undefined, fixture.id)).toBe("failing")
    expect((yield* fixture.owners.enroll(fixture.input))?.owner).toBe("icm")
    expect(calls.count).toBe(2)
    expect(fixture.owners.status(yield* fixture.store.session(fixture.id))).toBe("active")
  }),
)

it.effect("an external enrollment forgets only that session's owns answers and invalidates its old decision", () =>
  Effect.gen(function* () {
    const f = yield* ContextFixture.seed()
    const calls = { count: 0, imported: false }
    yield* f.owners.register(
      "icm",
      ContextFixture.registration({
        owns: () =>
          Effect.sync(() => {
            calls.count++
            return calls.imported
          }),
      }),
    )
    const other = { ...f.input, sessionID: Session.ID.make("ses_other") }
    yield* f.owners.enroll(f.input)
    yield* f.owners.enroll(other)
    const old = yield* f.owners.decide(f.input)
    expect(calls.count).toBe(2)
    calls.imported = true
    yield* f.bus.publish(AcfContextEvent.Enrolled, {
      sessionID: f.id,
      owner: "icm",
      api: 1,
      template: null,
    })
    const state = (yield* f.store.session(f.id))!
    f.owners.refresh(state, f.id)
    expect(old?.current()).toBe(false)
    yield* f.owners.enroll(other)
    expect(calls.count).toBe(2)
    yield* f.owners.enroll(f.input)
    yield* f.owners.enroll(f.input)
    expect(calls.count).toBe(3)
    expect(f.owners.allowed(state)).toBe(true)
  }),
)

it.effect("owns uses the exported 50ms deadline, warns without failure, and discards a late answer", () =>
  Effect.gen(function* () {
    const fixture = yield* ContextFixture.seed()
    const started = yield* Deferred.make<void>()
    const finish: { resolve?: (value: boolean) => void; calls: number } = { calls: 0 }
    const registration = yield* fixture.owners.register(
      "icm",
      ContextFixture.registration({
        owns: () => {
          finish.calls++
          return Deferred.succeed(started, undefined).pipe(
            Effect.andThen(
              Effect.promise(
                () =>
                  new Promise<boolean>((resolve) => {
                    finish.resolve = resolve
                  }),
              ),
            ),
          )
        },
      }),
    )
    const pending = yield* Effect.forkChild(fixture.owners.enroll(fixture.input))
    yield* Deferred.await(started)
    expect(HOOK_BUDGETS.owns).toBe(50)
    yield* TestClock.adjust(49)
    expect(pending.pollUnsafe()).toBeUndefined()
    yield* TestClock.adjust(1)
    expect(pending.pollUnsafe()).toBeDefined()
    expect(yield* Fiber.join(pending)).toBeUndefined()
    expect(fixture.owners.mode(undefined, fixture.id)).toBe("managed")
    expect(fixture.owners.status(undefined, fixture.id)).toBe("active")
    finish.resolve?.(true)
    yield* Effect.yieldNow
    expect(yield* fixture.store.session(fixture.id)).toBeUndefined()
    yield* registration.dispose()
    expect(fixture.owners.mode(undefined, fixture.id)).toBe("native")
  }),
)

for (const answer of [true, false])
  for (const failing of [false, true])
    it.effect(
      `synchronous late owns ${answer} is used and cached before enrollment, recovering ${failing ? "failing" : "active"} status`,
      () =>
        Effect.gen(function* () {
          const fixture = yield* ContextFixture.seed()
          const clock = { value: 0, late: true, calls: 0, failure: failing }
          yield* fixture.owners.register(
            "icm",
            ContextFixture.registration({
              owns: () =>
                Effect.sync(() => {
                  clock.calls++
                  if (clock.failure) {
                    clock.failure = false
                    throw new Error("prior owns failure")
                  }
                  clock.value = clock.late ? 51 : 50
                  return answer
                }),
            }),
          )
          if (failing) {
            expect(yield* fixture.owners.enroll(fixture.input)).toBeUndefined()
            expect(fixture.owners.status(undefined, fixture.id)).toBe("failing")
            clock.calls = 0
          }
          const reason = fixture.owners.reason(fixture.id)
          const original = Object.getOwnPropertyDescriptor(performance, "now")
          Object.defineProperty(performance, "now", { configurable: true, value: () => clock.value })
          yield* Effect.gen(function* () {
            const warnings = (yield* TestConsole.logLines).length
            const state = yield* fixture.owners.enroll(fixture.input)
            expect(state?.owner).toBe(answer ? "icm" : undefined)
            expect(fixture.owners.mode(state, fixture.id)).toBe(answer ? "managed" : "native")
            expect(fixture.owners.status(state, fixture.id)).toBe("active")
            expect(fixture.owners.reason(fixture.id)).toBe(reason)
            expect(JSON.stringify((yield* TestConsole.logLines).slice(warnings))).toContain("hook over budget")
            clock.value = 0
            clock.late = false
            yield* fixture.owners.enroll(fixture.input)
            yield* fixture.owners.enroll(fixture.input)
            expect(clock.calls).toBe(1)
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (original) Object.defineProperty(performance, "now", original)
                // Without an own original, deleting the override uncovers the inherited method.
                const own: { now?: unknown } = performance
                if (!original) delete own.now
              }),
            ),
          )
        }),
    )

it.effect("cached inputs update the no-row failure gate and stale disposal never clears it", () =>
  Effect.gen(function* () {
    const fixture = yield* ContextFixture.seed()
    const calls = { count: 0 }
    const old = yield* fixture.owners.register(
      "icm",
      ContextFixture.registration({ owns: () => Effect.succeed(false) }),
    )
    const current = yield* fixture.owners.register(
      "icm",
      ContextFixture.registration({
        owns: (_session, agent) =>
          Effect.suspend(() => {
            calls.count++
            return agent === Agent.ID.make("failing") ? Effect.die("broken") : Effect.succeed(false)
          }),
      }),
    )
    yield* fixture.owners.enroll(fixture.input)
    expect(fixture.owners.mode(undefined, fixture.id)).toBe("native")
    yield* fixture.owners.enroll({ ...fixture.input, agent: Agent.ID.make("failing") })
    expect(fixture.owners.mode(undefined, fixture.id)).toBe("managed")
    yield* old.dispose()
    expect(fixture.owners.mode(undefined, fixture.id)).toBe("managed")
    yield* fixture.owners.enroll(fixture.input)
    expect(calls.count).toBe(2)
    expect(fixture.owners.mode(undefined, fixture.id)).toBe("native")
    yield* fixture.owners.enroll({ ...fixture.input, agent: Agent.ID.make("failing") })
    yield* current.dispose()
    expect(fixture.owners.mode(undefined, fixture.id)).toBe("native")
  }),
)

for (const answer of ["true", "false", "throw"] as const)
  for (const replace of [false, true])
    it.effect(
      `stale owns ${answer} after ${replace ? "replacement" : "disposal"} cannot settle status or a no-row gate`,
      () =>
        Effect.gen(function* () {
          const fixture = yield* ContextFixture.seed()
          const started = yield* Deferred.make<void>()
          const finish = yield* Deferred.make<void>()
          const old = yield* fixture.owners.register(
            "icm",
            ContextFixture.registration({
              owns: () =>
                Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(finish)),
                  Effect.andThen(answer === "throw" ? Effect.die("stale failure") : Effect.succeed(answer === "true")),
                ),
            }),
          )
          const pending = yield* Effect.forkChild(fixture.owners.enroll(fixture.input))
          yield* Deferred.await(started)
          const replacement = { failure: answer !== "throw" }
          if (replace)
            yield* fixture.owners.register(
              "icm",
              ContextFixture.registration({
                owns: () =>
                  Effect.sync(() => {
                    if (replacement.failure) {
                      replacement.failure = false
                      throw new Error("new registration owns failure")
                    }
                    return true
                  }),
              }),
            )
          if (replace && answer !== "throw") expect(yield* fixture.owners.enroll(fixture.input)).toBeUndefined()
          yield* old.dispose()
          yield* Deferred.succeed(finish, undefined)
          expect(yield* Fiber.join(pending)).toBeUndefined()
          expect(yield* fixture.store.session(fixture.id)).toBeUndefined()
          expect(fixture.owners.mode(undefined, fixture.id)).toBe(replace && answer !== "throw" ? "managed" : "native")
          expect(fixture.owners.status(undefined, fixture.id)).toBe(
            replace ? (answer === "throw" ? "active" : "failing") : "absent",
          )
          if (replace) {
            expect((yield* fixture.owners.enroll(fixture.input))?.owner).toBe("icm")
            expect(fixture.owners.status(yield* fixture.store.session(fixture.id))).toBe("active")
          }
        }),
    )

it.effect(
  "return advances enrollment but keeps owner state and template; a source refresh keeps the enrollment floor",
  () =>
    Effect.gen(function* () {
      const fixture = yield* ContextFixture.seed()
      yield* fixture.owners.register("icm", ContextFixture.registration(), "old-source")
      const first = yield* fixture.owners.enroll(fixture.input)
      const event = yield* fixture.bus.publish(SessionEvent.Synthetic, {
        sessionID: fixture.id,
        text: "handover boundary",
      })
      const boundary = SessionMessage.ID.fromEvent(event.id)
      const template = {
        emit: true,
        separator: " ",
        open: "[",
        prefix: "m",
        blockPrefix: "b",
        minDigits: 1,
        close: "]",
      }
      yield* fixture.db
        .update(ContextSessionTable)
        .set({
          handover_id: boundary,
          state_version: 7,
          state: false,
          template,
        })
        .where(eq(ContextSessionTable.session_id, fixture.id))
        .run()
      expect(fixture.owners.mode(yield* fixture.store.session(fixture.id), fixture.id)).toBe("native")
      yield* fixture.owners.register("icm", ContextFixture.registration({ labels: null }), "new-source")
      const returned = yield* fixture.owners.enroll(fixture.input)
      expect(returned).toMatchObject({
        owner: "icm",
        ownerSource: "new-source",
        state: { version: 7, blob: false },
        template,
      })
      expect(returned?.handoverID).toBeUndefined()
      expect(returned!.enrolledSeq).toBeGreaterThan(first!.enrolledSeq)
      expect(returned!.revision).toBe(returned!.enrolledSeq)
      yield* fixture.owners.register("icm", ContextFixture.registration(), "third-source")
      const refreshed = yield* fixture.owners.enroll(fixture.input)
      expect(refreshed?.ownerSource).toBe("third-source")
      expect(refreshed?.enrolledSeq).toBe(returned?.enrolledSeq)
      expect(refreshed?.state).toEqual(returned?.state)
      expect(refreshed?.template).toEqual(template)
    }),
)
