import { expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Scope } from "effect"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Session } from "@opencode/schema/session"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextStore } from "@opencode/core/acf/context/store"
import { ContextFixture } from "./fixture"
import { testEffect } from "../../lib/effect"

const it = testEffect(ContextFixture.layer)

it.effect("an empty owner registry performs no session lookup; a history load supplies the stock lookup", () =>
  Effect.gen(function* () {
    const fixture = yield* ContextFixture.seed()
    const reads = { count: 0 }
    const store: ContextStore.Interface = {
      ...fixture.store,
      session: (id) => Effect.sync(() => reads.count++).pipe(Effect.andThen(fixture.store.session(id))),
    }
    const owners = yield* ContextOwners.make().pipe(Effect.provideService(ContextStore.Service, store))
    const before = yield* fixture.raw.context(fixture.id)
    expect(yield* owners.enroll(fixture.input)).toBeUndefined()
    expect(reads.count).toBe(0)
    expect(yield* fixture.raw.context(fixture.id)).toEqual(before)
    yield* owners.register("plugin", ContextFixture.registration())
    reads.count = 0
    const enrolled = yield* owners.enroll(fixture.input)
    expect(enrolled?.owner).toBe("icm")
    expect(reads.count).toBe(2) // positive control: initial read plus authoritative readback, not a broken counter
    reads.count = 0
    expect(yield* owners.enroll(fixture.input)).toEqual(enrolled)
    expect(reads.count).toBe(1)
  }),
)

it.effect("negative owns cache keys session agent and model, and every registration or disposal clears it", () =>
  Effect.gen(function* () {
    const fixture = yield* ContextFixture.seed()
    const calls = { count: 0 }
    const registration = yield* fixture.owners.register(
      "plugin",
      ContextFixture.registration({
        owns: () =>
          Effect.sync(() => {
            calls.count++
            return false
          }),
      }),
    )
    yield* fixture.owners.enroll(fixture.input)
    yield* fixture.owners.enroll(fixture.input)
    expect(calls.count).toBe(1)
    yield* fixture.owners.enroll({ ...fixture.input, agent: Agent.ID.make("plan") })
    yield* fixture.owners.enroll({ ...fixture.input, model: { ...fixture.input.model, id: Model.ID.make("other") } })
    yield* fixture.owners.enroll({
      ...fixture.input,
      model: { ...fixture.input.model, variant: Model.VariantID.make("high") },
    })
    yield* fixture.owners.enroll({ ...fixture.input, sessionID: Session.ID.make("ses_other") })
    expect(calls.count).toBe(5)
    const other = yield* fixture.owners.register(
      "other",
      ContextFixture.registration({ owner: "other", owns: () => Effect.succeed(false) }),
    )
    yield* fixture.owners.enroll(fixture.input)
    expect(calls.count).toBe(6)
    yield* other.dispose()
    yield* fixture.owners.enroll(fixture.input)
    expect(calls.count).toBe(7)
    yield* registration.dispose()
    expect(fixture.owners.owned("plugin", "icm")).toBe(false)
  }),
)

it.effect("a cached negative skips the PK read, while registration and disposal recheck durable state", () =>
  Effect.gen(function* () {
    const fixture = yield* ContextFixture.seed()
    const reads = { count: 0 }
    const store: ContextStore.Interface = {
      ...fixture.store,
      session: (id) => Effect.sync(() => reads.count++).pipe(Effect.andThen(fixture.store.session(id))),
    }
    const owners = yield* ContextOwners.make().pipe(Effect.provideService(ContextStore.Service, store))
    yield* owners.register("plugin", ContextFixture.registration({ owns: () => Effect.succeed(false) }))
    expect(yield* owners.enroll(fixture.input)).toBeUndefined()
    expect(reads.count).toBe(1)
    reads.count = 0
    expect(yield* owners.enroll(fixture.input)).toBeUndefined()
    expect(reads.count).toBe(0)
    const other = yield* owners.register(
      "other",
      ContextFixture.registration({ owner: "other", owns: () => Effect.succeed(false) }),
    )
    yield* owners.enroll(fixture.input)
    expect(reads.count).toBe(1)
    reads.count = 0
    yield* other.dispose()
    yield* owners.enroll(fixture.input)
    expect(reads.count).toBe(1)
  }),
)

it.effect(
  "first registered matching owner wins, registration is scoped, and old disposal cannot remove its replacement",
  () =>
    Effect.gen(function* () {
      const fixture = yield* ContextFixture.seed()
      const calls = { later: 0 }
      const old = yield* fixture.owners.register("first-plugin", ContextFixture.registration({ owner: "first" }))
      yield* fixture.owners.register(
        "later-plugin",
        ContextFixture.registration({
          owner: "later",
          owns: () =>
            Effect.sync(() => {
              calls.later++
              return true
            }),
        }),
      )
      expect((yield* fixture.owners.enroll(fixture.input))?.owner).toBe("first")
      expect(calls.later).toBe(0)
      yield* fixture.owners.register("replacement", ContextFixture.registration({ owner: "first" }))
      yield* old.dispose()
      expect(fixture.owners.owned("replacement", "first")).toBe(true)
      const scope = yield* Scope.make()
      yield* fixture.owners
        .register("scoped", ContextFixture.registration({ owner: "scoped" }))
        .pipe(Scope.provide(scope))
      expect(fixture.owners.get("scoped")).toBeDefined()
      yield* Scope.close(scope, Exit.succeed(undefined))
      expect(fixture.owners.get("scoped")).toBeUndefined()
    }),
)

it.effect("incompatible absent failing active and released statuses reflect registry and per-session state", () =>
  Effect.gen(function* () {
    const fixture = yield* ContextFixture.seed()
    const state = yield* ContextFixture.enroll(fixture)
    expect(fixture.owners.status(state)).toBe("active")
    fixture.owners.failed(fixture.id)
    expect(fixture.owners.status(state)).toBe("failing")
    fixture.owners.succeeded(fixture.id)
    expect(fixture.owners.status(state)).toBe("active")
    const active = fixture.owners.get("icm")!
    // Replace then close its scope to leave an enrolled-but-absent session.
    const scope = yield* Scope.make()
    yield* fixture.owners.register(active.caller, active.input).pipe(Scope.provide(scope))
    yield* Scope.close(scope, Exit.succeed(undefined))
    expect(fixture.owners.status(state)).toBe("absent")
    const mismatch = yield* fixture.owners.register("plugin", ContextFixture.registration({ api: 2 })).pipe(
      Effect.match({
        onFailure: (error) => ({ core: error.core, plugin: error.plugin, tag: error._tag }),
        onSuccess: () => undefined,
      }),
    )
    expect(mismatch).toEqual({ core: 1, plugin: 2, tag: "ContextApiIncompatible" })
    expect(fixture.owners.status(state)).toBe("incompatible")
    yield* fixture.owners.register("plugin", ContextFixture.registration())
    expect(fixture.owners.status(state)).toBe("active")
    yield* ContextFixture.release(fixture)
    expect(fixture.owners.status(yield* fixture.store.session(fixture.id))).toBe("released")
  }),
)

it.effect("enrollment never claims a disposed owner after an awaited owns predicate", () =>
  Effect.gen(function* () {
    const fixture = yield* ContextFixture.seed()
    const started = yield* Deferred.make<void>()
    const finish = yield* Deferred.make<boolean>()
    const registration = yield* fixture.owners.register(
      "plugin",
      ContextFixture.registration({
        owns: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish))),
      }),
    )
    const fiber = yield* Effect.forkChild(fixture.owners.enroll(fixture.input))
    yield* Deferred.await(started)
    yield* registration.dispose()
    yield* Deferred.succeed(finish, true)
    expect(yield* Fiber.join(fiber)).toBeUndefined()
    expect(yield* fixture.store.session(fixture.id)).toBeUndefined()
  }),
)

it.effect("reenrollment applies only to released sessions and readback preserves old released records", () =>
  Effect.gen(function* () {
    const fixture = yield* ContextFixture.seed()
    expect(yield* fixture.owners.reenroll(fixture.id)).toEqual({ ok: false, reason: "not-released" })
    const state = yield* ContextFixture.enroll(fixture)
    const commits = yield* ContextCommit.make(() => Effect.void).pipe(
      Effect.provideService(ContextOwners.Service, fixture.owners),
    )
    const event = yield* commits.commit("plugin", fixture.id, {
      base: state.revision,
      author: { kind: "operator" },
      records: [
        { id: "old", kind: "omit", intervals: [{ lo: fixture.first.durable.seq, hi: fixture.first.durable.seq }] },
      ],
      state: { version: 1, blob: false },
    })
    expect(event.ok).toBe(true)
    expect(yield* fixture.owners.reenroll(fixture.id)).toEqual({ ok: false, reason: "not-released" })
    if (event.ok) expect((yield* fixture.store.session(fixture.id))?.revision).toBe(event.revision)
    yield* ContextFixture.release(fixture)
    expect(yield* fixture.owners.reenroll(fixture.id)).toEqual({ ok: true })
    const reset = yield* fixture.store.session(fixture.id)
    expect(reset?.owner).toBeUndefined()
    expect(reset?.releasedSeq).toBeUndefined()
    expect(reset?.state).toBeUndefined()
    expect((yield* fixture.owners.enroll(fixture.input))?.owner).toBe("icm")
    expect((yield* fixture.store.records(fixture.id))[0]?.retired?.reason).toBe("released")
  }),
)

it.effect("a replacement during awaited owns cannot inherit a negative answer that was never asked of it", () =>
  Effect.gen(function* () {
    const fixture = yield* ContextFixture.seed()
    const started = yield* Deferred.make<void>()
    const answer = yield* Deferred.make<boolean>()
    const first = yield* fixture.owners.register(
      "plugin",
      ContextFixture.registration({
        owns: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(answer))),
      }),
    )
    const pending = yield* Effect.forkChild(fixture.owners.enroll(fixture.input))
    yield* Deferred.await(started)
    const calls = { count: 0 }
    yield* fixture.owners.register(
      "plugin",
      ContextFixture.registration({
        owns: () =>
          Effect.sync(() => {
            calls.count++
            return true
          }),
      }),
    )
    yield* first.dispose()
    yield* Deferred.succeed(answer, true)
    expect(yield* Fiber.join(pending)).toBeUndefined()
    expect((yield* fixture.owners.enroll(fixture.input))?.owner).toBe("icm")
    expect(calls.count).toBe(1)
  }),
)

it.effect("a released reset clears negatives from the previous policy lifetime", () =>
  Effect.gen(function* () {
    const fixture = yield* ContextFixture.seed()
    const enabled = { value: false, calls: 0 }
    yield* fixture.owners.register(
      "plugin",
      ContextFixture.registration({
        owns: () =>
          Effect.sync(() => {
            enabled.calls++
            return enabled.value
          }),
      }),
    )
    expect(yield* fixture.owners.enroll(fixture.input)).toBeUndefined()
    enabled.value = true
    expect((yield* fixture.owners.enroll({ ...fixture.input, agent: Agent.ID.make("other") }))?.owner).toBe("icm")
    yield* ContextFixture.release(fixture)
    expect(yield* fixture.owners.reenroll(fixture.id)).toEqual({ ok: true })
    expect((yield* fixture.owners.enroll(fixture.input))?.owner).toBe("icm")
    expect(enabled.calls).toBe(3)
  }),
)
