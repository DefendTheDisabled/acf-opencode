import { expect } from "bun:test"
import { Cause, Effect, Exit, Scope } from "effect"
import type { ContextDomain, View } from "@opencode/plugin/effect/acf-context"
import { ContextBinding } from "@opencode/core/acf/context/binding"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextFixture } from "./fixture"
import { testEffect } from "../../lib/effect"

const it = testEffect(ContextFixture.layer)

// Complete TEST implementations of the reader/lifecycle pieces, not production M1b/M1c acceptance.
const view: View = { revision: 0, released: false, rows: [], records: [], commits: [], template: null }
const shared: ContextBinding.Input["shared"] = {
  view: () => Effect.succeed(view),
  bodies: () => Effect.succeed([]),
  readings: () => Effect.succeed([]),
  release: () => Effect.void,
}

const complete = (input: ContextBinding.Input) => {
  // @ts-expect-error Joint M1 composition must supply the release implementation too, not a partial facade.
  const missing: ContextBinding.Input["shared"] = {
    view: input.shared.view,
    bodies: input.shared.bodies,
    readings: input.shared.readings,
  }
  return missing
}
void complete

it.effect("per-plugin binding uses actual caller authority and activation scope over real Core owners/commits", () =>
  Effect.gen(function* () {
    const fixture = yield* ContextFixture.seed()
    const scope = yield* Effect.acquireRelease(Scope.make(), (scope) => Scope.close(scope, Exit.void))
    const other = yield* Effect.acquireRelease(Scope.make(), (scope) => Scope.close(scope, Exit.void))
    const commits = yield* ContextCommit.make(() => Effect.void).pipe(
      Effect.provideService(ContextOwners.Service, fixture.owners),
    )
    const bind = ContextBinding.make({ owners: fixture.owners, commits, shared })
    const owner = bind("actual-plugin-a", scope)
    const foreign = bind("actual-plugin-b", other)
    // Closing this ambient child scope must NOT dispose the activation-owned registration.
    yield* owner.register(ContextFixture.registration()).pipe(Effect.scoped)
    expect(fixture.owners.owned("actual-plugin-a", "icm")).toBe(true)
    expect(fixture.owners.owned("actual-plugin-b", "icm")).toBe(false)
    const enrolled = yield* fixture.owners.enroll(fixture.input)
    expect(enrolled?.owner).toBe("icm")
    const input = {
      base: enrolled!.revision,
      author: { kind: "operator" },
      records: [],
      state: { version: 1, blob: 1 },
    } as const
    expect(yield* foreign.commit(fixture.id, input)).toEqual({ ok: false, rejected: [{ code: "not-owner" }] })
    expect((yield* fixture.store.session(fixture.id))?.revision).toBe(input.base)
    expect((yield* owner.commit(fixture.id, input)).ok).toBe(true)
    const active = yield* fixture.store.session(fixture.id)
    expect(active?.state).toEqual({ version: 1, blob: 1 })
    yield* Scope.close(scope, Exit.void)
    expect(fixture.owners.get("icm")).toBeUndefined()
    expect(yield* owner.commit(fixture.id, { ...input, base: active!.revision })).toEqual({
      ok: false,
      rejected: [{ code: "not-owner" }],
    })
  }),
)

it.effect("binding forwards complete reader/lifecycle methods unchanged and reenrolls through actual owners", () =>
  Effect.gen(function* () {
    const fixture = yield* ContextFixture.seed()
    const scope = yield* Effect.acquireRelease(Scope.make(), (scope) => Scope.close(scope, Exit.void))
    const commits = yield* ContextCommit.make(() => Effect.void).pipe(
      Effect.provideService(ContextOwners.Service, fixture.owners),
    )
    const domain: ContextDomain = ContextBinding.make({ owners: fixture.owners, commits, shared })("plugin", scope)
    expect(domain.view).toBe(shared.view)
    expect(domain.bodies).toBe(shared.bodies)
    expect(domain.readings).toBe(shared.readings)
    expect(domain.release).toBe(shared.release)
    expect(domain.reenroll).toBe(fixture.owners.reenroll)
    yield* domain.register(ContextFixture.registration())
    yield* fixture.owners.enroll(fixture.input)
    expect(yield* domain.reenroll(fixture.id)).toEqual({ ok: false, reason: "not-released" })
    yield* ContextFixture.release(fixture)
    expect(yield* domain.reenroll(fixture.id)).toEqual({ ok: true })
    expect((yield* fixture.store.session(fixture.id))?.owner).toBeUndefined()
    expect((yield* fixture.store.session(fixture.id))?.releasedSeq).toBeUndefined()
  }),
)

it.effect("a late registration from a closed activation cannot remove its live replacement", () =>
  Effect.gen(function* () {
    const fixture = yield* ContextFixture.seed()
    const old = yield* Effect.acquireRelease(Scope.make(), (scope) => Scope.close(scope, Exit.void))
    const live = yield* Effect.acquireRelease(Scope.make(), (scope) => Scope.close(scope, Exit.void))
    const commits = yield* ContextCommit.make(() => Effect.void).pipe(
      Effect.provideService(ContextOwners.Service, fixture.owners),
    )
    const bind = ContextBinding.make({ owners: fixture.owners, commits, shared })
    const stale = bind("same-plugin", old)
    yield* stale.register(ContextFixture.registration())
    yield* Scope.close(old, Exit.void)
    const input = ContextFixture.registration()
    yield* bind("same-plugin", live).register(input)
    expect(fixture.owners.get("icm")?.input).toBe(input)
    const exit = yield* stale.register(ContextFixture.registration()).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("closed activation")
    expect(fixture.owners.get("icm")?.input).toBe(input)
    expect(fixture.owners.owned("same-plugin", "icm")).toBe(true)
  }),
)
