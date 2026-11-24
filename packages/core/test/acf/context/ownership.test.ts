import { expect } from "bun:test"
import { Effect, Scope } from "effect"
import { eq, sql } from "drizzle-orm"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { ContextOwnership } from "@opencode/core/acf/context/ownership"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextLoad } from "@opencode/core/acf/context/load"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextSessionTable } from "@opencode/core/acf/context/tables"
import { ContextFixture } from "./fixture"
import { testEffect } from "../../lib/effect"

const it = testEffect(ContextFixture.layer)
const snapshot = (complete = true, requested: readonly string[] = [], loaded: readonly string[] = []) => ({
  complete,
  requested: new Set(requested),
  loaded: new Set(loaded),
  ...(complete ? {} : { reason: "request-list evidence incomplete" }),
})
const setup = Effect.fn(function* (source: string | undefined = "icm-package") {
  const f = yield* ContextFixture.seed()
  const registration = yield* f.owners.register("icm", ContextFixture.registration(), source)
  yield* f.owners.enroll(f.input)
  const current = { inventory: snapshot(), before: Effect.void }
  const calls: Parameters<ContextOwnership.Handover>[1][] = []
  const handover: ContextOwnership.Handover = (sessionID, input) =>
    Effect.gen(function* () {
      calls.push(input)
      yield* current.before
      if (!(yield* input.check)) return "stale" as const
      const boundary = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID, text: "recording handover double" })
      yield* f.db
        .update(ContextSessionTable)
        .set({
          handover_id: SessionMessage.ID.fromEvent(boundary.id),
          revision: boundary.durable.seq,
        })
        .where(eq(ContextSessionTable.session_id, sessionID))
        .run()
        .pipe(Effect.orDie)
      return "handed-over" as const
    })
  const owner = ContextOwnership.make({
    db: f.db,
    store: f.store,
    owners: f.owners,
    inventory: () => current.inventory,
    handover,
  })
  return { ...f, registration, current, calls, owner }
})

for (const scenario of [
  { name: "explicit entry deliberately removed", inventory: snapshot(), count: 1 },
  { name: "removed while an unrelated plugin fails", inventory: snapshot(true, ["unrelated"], []), count: 1 },
  { name: "removed while a TUI-only plugin is skipped", inventory: snapshot(true, ["tui-only"], []), count: 1 },
  { name: "folder-discovered owner folder deleted (disclosed residual)", inventory: snapshot(), count: 1 },
  { name: "rebuild empties an explicit output folder", inventory: snapshot(true, ["icm-package"]), count: 0 },
  { name: "half-saved configuration document", inventory: snapshot(false), count: 0 },
  { name: "malformed own plugin-list entry", inventory: snapshot(false), count: 0 },
  { name: "configuration read failure", inventory: snapshot(false), count: 0 },
  { name: "plugin-folder read failure", inventory: snapshot(false), count: 0 },
  { name: "activation-wide error", inventory: snapshot(false), count: 0 },
  {
    name: "explicit entry remains while its directory is deleted",
    inventory: snapshot(true, ["icm-package"]),
    count: 0,
  },
  {
    name: "unrelated experimental block leaves the entry requested",
    inventory: snapshot(true, ["icm-package"]),
    count: 0,
  },
  { name: "own setup fails", inventory: snapshot(true, ["icm-package"]), count: 0 },
  { name: "module fails before declaring an ID", inventory: snapshot(true, ["icm-package"]), count: 0 },
  { name: "loaded inactive without registration", inventory: snapshot(true, [], ["icm"]), count: 0 },
  {
    name: "registration refused due to incompatible API",
    inventory: snapshot(true, ["icm-package"], ["icm"]),
    count: 0,
  },
  {
    name: "registration refused due to owner mismatch or conflict",
    inventory: snapshot(true, ["icm-package"], ["icm"]),
    count: 0,
  },
  { name: "registration disposed after setup failure", inventory: snapshot(true, ["icm-package"], ["icm"]), count: 0 },
  { name: "late registration after activation", inventory: snapshot(true, [], ["icm"]), count: 0 },
  { name: "package install pending", inventory: snapshot(false, ["icm-package"]), count: 0 },
  {
    name: "package upgrade fails but its stable package name remains",
    inventory: snapshot(true, ["icm-package"]),
    count: 0,
  },
  { name: "activation has not completed", inventory: snapshot(false), count: 0 },
  {
    name: "loaded old owner ID at a different source (positive-ID guard)",
    inventory: snapshot(true, ["moved-local-path"], ["icm"]),
    count: 0,
  },
])
  it.effect(`resolve discriminates ${scenario.name}`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      yield* f.registration.dispose()
      f.current.inventory = scenario.inventory
      expect(yield* f.owner.resolve(f.input)).toBe(scenario.count ? "native" : "managed")
      expect(f.calls).toHaveLength(scenario.count)
      expect(yield* f.owner.resolve(f.input)).toBe(scenario.count ? "native" : "managed")
      expect(f.calls).toHaveLength(scenario.count)
      if (!scenario.count) expect(f.owners.reason(f.id)).toBeDefined()
    }),
  )

it.effect(
  "unknown source never proves uninstall and a listed missing directory tells the user to remove the entry",
  () =>
    Effect.gen(function* () {
      const f = yield* setup()
      yield* f.db
        .update(ContextSessionTable)
        .set({ owner_source: null })
        .where(eq(ContextSessionTable.session_id, f.id))
        .run()
      yield* f.registration.dispose()
      expect(yield* f.owner.resolve(f.input)).toBe("managed")
      expect(f.calls).toHaveLength(0)
      expect(f.owners.reason(f.id)).toContain("not recorded")
      yield* f.db
        .update(ContextSessionTable)
        .set({ owner_source: "icm-package" })
        .where(eq(ContextSessionTable.session_id, f.id))
        .run()
      f.current.inventory = snapshot(true, ["icm-package"])
      yield* f.owner.resolve(f.input)
      expect(f.owners.reason(f.id)).toContain("remove its configuration entry")
    }),
)

it.effect("a successful reload to an unknown source clears stale provenance before any later uninstall check", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const registration = yield* f.owners.register("icm", ContextFixture.registration())
    expect(yield* f.owner.resolve(f.input)).toBe("managed")
    expect((yield* f.store.session(f.id))?.ownerSource).toBeUndefined()
    yield* registration.dispose()
    expect(yield* f.owner.resolve(f.input)).toBe("managed")
    expect(f.calls).toHaveLength(0)
    expect(f.owners.reason(f.id)).toContain("not recorded")
  }),
)

it.effect("reload and failed reload keep the accepting current owner despite incomplete inventory", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    f.current.inventory = snapshot(false)
    yield* f.owners.register("icm", ContextFixture.registration())
    yield* f.registration.dispose()
    expect(yield* f.owner.resolve(f.input)).toBe("managed")
    const failed = yield* f.owners.register("icm", ContextFixture.registration({ api: 2 })).pipe(Effect.exit)
    expect(failed._tag).toBe("Failure")
    expect(yield* f.owner.resolve(f.input)).toBe("managed")
    expect(f.calls).toHaveLength(0)
  }),
)

it.effect(
  "a current explicit decline hands over once; resumed assistant retries remain managed until the next step",
  () =>
    Effect.gen(function* () {
      const f = yield* setup()
      yield* f.owners.register("icm", ContextFixture.registration({ owns: () => Effect.succeed(false) }))
      expect(yield* f.owner.resolve({ ...f.input, resumed: true })).toBe("managed")
      expect(f.owners.mode(yield* f.store.session(f.id), f.id)).toBe("managed")
      expect(f.calls).toHaveLength(0)
      expect(yield* f.owner.resolve(f.input)).toBe("native")
      expect(f.calls).toHaveLength(1)
      expect(yield* f.owner.resolve(f.input)).toBe("native")
      expect(f.calls).toHaveLength(1)
    }),
)

it.effect("a synchronous late false cannot hand over an enrolled session; an in-budget false does once", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const clock = { value: 0, late: true, calls: 0 }
    yield* f.owners.register(
      "icm",
      ContextFixture.registration({
        owns: () =>
          Effect.sync(() => {
            clock.calls++
            clock.value = clock.late ? 51 : 49
            return false
          }),
      }),
      "icm-package",
    )
    const original = Object.getOwnPropertyDescriptor(performance, "now")
    Object.defineProperty(performance, "now", { configurable: true, value: () => clock.value })
    yield* Effect.gen(function* () {
      expect(yield* f.owner.resolve(f.input)).toBe("managed")
      expect(f.calls).toHaveLength(0)
      expect(f.owners.status(yield* f.store.session(f.id))).toBe("active")
      clock.value = 0
      clock.late = false
      expect(yield* f.owner.resolve(f.input)).toBe("native")
      expect(f.calls).toHaveLength(1)
      expect(yield* f.owner.resolve(f.input)).toBe("native")
      expect(f.calls).toHaveLength(1)
      expect(clock.calls).toBe(2)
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

for (const trigger of ["decline", "uninstall"] as const)
  it.effect(
    `the ${trigger} signal is rechecked after the presentation read and stale publication remains managed`,
    () =>
      Effect.gen(function* () {
        const f = yield* setup()
        const scope = yield* Scope.Scope
        if (trigger === "decline") {
          yield* f.owners.register("icm", ContextFixture.registration({ owns: () => Effect.succeed(false) }))
          f.current.before = f.owners
            .register("icm", ContextFixture.registration())
            .pipe(Scope.provide(scope), Effect.asVoid, Effect.orDie)
        }
        if (trigger === "uninstall") {
          yield* f.registration.dispose()
          f.current.before = Effect.sync(() => {
            f.current.inventory = snapshot(true, ["icm-package"])
          })
        }
        expect(yield* f.owner.resolve(f.input)).toBe("managed")
        expect(f.calls).toHaveLength(1)
        expect((yield* f.store.session(f.id))?.handoverID).toBeUndefined()
      }),
  )

it.effect(
  "an undecodable live record refuses presentation and reports incompatible instead of silently dropping it",
  () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const commits = yield* ContextCommit.make(() => Effect.void).pipe(
        Effect.provideService(ContextOwners.Service, f.owners),
      )
      const state = (yield* f.store.session(f.id))!
      const committed = yield* commits.commit("icm", f.id, {
        base: state.revision,
        author: { kind: "operator" },
        records: [{ id: "future", kind: "carrier", anchor: SessionMessage.ID.fromEvent(f.first.id), text: "valid" }],
      })
      expect(committed.ok).toBe(true)
      yield* f.db.run(sql`UPDATE _acf_context_record SET kind='future-kind' WHERE session_id=${f.id}`)
      expect((yield* ContextLoad.open(f.db, f.id).pipe(Effect.exit))._tag).toBe("Failure")
      expect(f.owners.status(yield* f.store.session(f.id))).toBe("incompatible")
      yield* f.db.run(
        sql`UPDATE _acf_context_record SET kind='carrier', body='{"record":{"kind":"carrier","id":"future"}}' WHERE session_id=${f.id}`,
      )
      expect((yield* f.store.entries(f.id).pipe(Effect.exit))._tag).toBe("Failure")
      expect(f.owners.status(yield* f.store.session(f.id))).toBe("incompatible")
      yield* f.db.run(sql`DELETE FROM _acf_context_record WHERE session_id=${f.id}`)
      yield* ContextLoad.open(f.db, f.id)
      expect(f.owners.status(yield* f.store.session(f.id))).toBe("active")
    }),
)

for (const reader of ["entries", "records"] as const)
  for (const failure of ["json", "storage"] as const)
    it.effect(
      `${reader} identifies ${failure === "json" ? "undecodable stored JSON" : "an unrelated storage failure without incompatibility"}`,
      () =>
        Effect.gen(function* () {
          const f = yield* setup()
          const commits = yield* ContextCommit.make(() => Effect.void).pipe(
            Effect.provideService(ContextOwners.Service, f.owners),
          )
          const state = (yield* f.store.session(f.id))!
          const committed = yield* commits.commit("icm", f.id, {
            base: state.revision,
            author: { kind: "operator" },
            records: [
              { id: "syntax", kind: "carrier", anchor: SessionMessage.ID.fromEvent(f.first.id), text: "valid" },
            ],
          })
          expect(committed.ok).toBe(true)
          expect(f.owners.status(state)).toBe("active")
          if (failure === "json") yield* f.db.run(sql`UPDATE _acf_context_record SET body='{' WHERE session_id=${f.id}`)
          if (failure === "storage") yield* f.db.run(sql`DROP TABLE _acf_context_record`)
          const action =
            reader === "entries"
              ? f.store.entries(f.id).pipe(Effect.asVoid)
              : f.store.records(f.id, { bodies: true }).pipe(Effect.asVoid)
          const result = yield* action.pipe(Effect.exit)
          expect(result._tag).toBe("Failure")
          expect(f.owners.status(state)).toBe(failure === "json" ? "incompatible" : "active")
        }),
    )

for (const failure of ["supersedes", "omission", "storage"] as const)
  it.effect(`presentation identifies ${failure} JSON or an unrelated storage failure accurately`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const commits = yield* ContextCommit.make(() => Effect.void).pipe(
        Effect.provideService(ContextOwners.Service, f.owners),
      )
      const state = (yield* f.store.session(f.id))!
      const committed = yield* commits.commit("icm", f.id, {
        base: state.revision,
        author: { kind: "operator" },
        records: [{ id: "metadata", kind: "carrier", anchor: SessionMessage.ID.fromEvent(f.first.id), text: "valid" }],
      })
      expect(committed.ok).toBe(true)
      expect(f.owners.status(state)).toBe("active")
      if (failure === "supersedes")
        yield* f.db.run(sql`UPDATE _acf_context_record SET supersedes='{' WHERE session_id=${f.id}`)
      if (failure === "omission")
        yield* f.db.run(sql`UPDATE _acf_context_record SET omission='{' WHERE session_id=${f.id}`)
      if (failure === "storage") yield* f.db.run(sql`DROP TABLE _acf_context_record`)
      expect((yield* ContextLoad.open(f.db, f.id).pipe(Effect.exit))._tag).toBe("Failure")
      expect(f.owners.status(state)).toBe(failure === "storage" ? "active" : "incompatible")
    }),
  )
