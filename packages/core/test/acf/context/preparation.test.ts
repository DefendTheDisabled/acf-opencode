import { expect } from "bun:test"
import { Effect, Fiber, Option } from "effect"
import { TestClock } from "effect/testing"
import { SQLiteDialect } from "drizzle-orm/sqlite-core"
import type { SQL } from "drizzle-orm"
import { HOOK_BUDGETS, type CommitInput, type FloorResult, type OwnerHooks } from "@opencode/plugin/effect/acf-context"
import { SessionMessage } from "@opencode/schema/session-message"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextFloor } from "@opencode/core/acf/context/floor"
import { ContextHooks } from "@opencode/core/acf/context/hooks"
import { ContextNotice } from "@opencode/core/acf/context/notice"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextPrepare } from "@opencode/core/acf/context/prepare"
import { ContextReadingTable } from "@opencode/core/acf/context/sql"
import { ContextStore } from "@opencode/core/acf/context/store"
import { SessionHistory } from "@opencode/core/session/history"
import { ContextFixture } from "./fixture"
import { drain } from "../../lib/clock"
import { testEffect } from "../../lib/effect"
import { facts } from "./suite"
import { observe } from "./real-fixture"

const it = testEffect(ContextFixture.layer)
const setup = Effect.fn(function* (overrides: Partial<OwnerHooks> = {}) {
  const f = yield* ContextFixture.seed()
  yield* f.owners.register("plugin", ContextFixture.registration({ hooks: { ...ContextFixture.hooks, ...overrides } }))
  const state = (yield* f.owners.enroll(f.input))!
  const hooks = yield* ContextHooks.make().pipe(Effect.provideService(ContextOwners.Service, f.owners))
  const invalidations: string[] = []
  const commits = yield* ContextCommit.make((_id, reason) =>
    Effect.sync(() => {
      invalidations.push(reason)
    }),
  ).pipe(Effect.provideService(ContextOwners.Service, f.owners))
  const commit = (input: Omit<CommitInput, "author">) =>
    commits.commit("plugin", f.id, { ...input, author: { kind: "preparation" } })
  return { ...f, state, hooks, commit, invalidations }
})

it.effect(
  "an unenrolled preparation has no owner hooks or reading writes, and keeps exactly M1's one load PK probe",
  () =>
    Effect.gen(function* () {
      const f = yield* ContextFixture.seed()
      const hooks = yield* ContextHooks.make().pipe(Effect.provideService(ContextOwners.Service, f.owners))
      const commits = yield* ContextCommit.make(() => Effect.void).pipe(
        Effect.provideService(ContextOwners.Service, f.owners),
      )
      const preparation = yield* ContextPrepare.make(commits, {
        get: () => undefined,
        set: () => Effect.die("stock figure write"),
      }).pipe(
        Effect.provideService(ContextOwners.Service, f.owners),
        Effect.provideService(ContextHooks.Service, hooks),
      )
      const calls: string[] = []
      yield* f.owners.register(
        "not-owner",
        ContextFixture.registration({
          owns: () => Effect.succeed(false),
          hooks: {
            preRender: () =>
              Effect.sync(() => {
                calls.push("preRender")
              }),
            project: () =>
              Effect.sync(() => {
                calls.push("project")
                return { figure: 0, overTrigger: false }
              }),
            floor: () =>
              Effect.sync(() => {
                calls.push("floor")
                return {}
              }),
            prepared: () =>
              Effect.sync(() => {
                calls.push("prepared")
              }),
            lifecycle: () =>
              Effect.sync(() => {
                calls.push("lifecycle")
              }),
          },
        }),
      )
      yield* preparation.before(facts(0, f.id))
      const captured: SQL[] = []
      const loaded = yield* SessionHistory.loadPresentedEntries(observe(f.db, captured), f.id, "latest")
      expect(loaded.presentation).toBeUndefined()
      const dialect = new SQLiteDialect()
      const queries = captured.map((query) => dialect.sqlToQuery(query).sql)
      expect(queries.filter((query) => query.includes('from "_acf_context_session"'))).toHaveLength(1)
      expect(queries.some((query) => query.includes('"_acf_context_reading"'))).toBe(false)
      expect(queries.some((query) => query.includes('"_acf_context_record"'))).toBe(false)
      expect(yield* f.db.select().from(ContextReadingTable).all()).toEqual([])
      expect(calls).toEqual([])
    }),
)

it.effect("XR-1 before does zero stored-state reads with an empty owner registry", () =>
  Effect.gen(function* () {
    const f = yield* ContextFixture.seed()
    const store = yield* ContextStore.Service
    const reads: string[] = []
    const hooks = yield* ContextHooks.make().pipe(Effect.provideService(ContextOwners.Service, f.owners))
    const commits = yield* ContextCommit.make(() => Effect.void).pipe(
      Effect.provideService(ContextOwners.Service, f.owners),
    )
    const preparation = yield* ContextPrepare.make(commits, {
      get: () => undefined,
      set: () => Effect.die("no owner figure"),
    }).pipe(
      Effect.provideService(ContextOwners.Service, f.owners),
      Effect.provideService(ContextHooks.Service, hooks),
      Effect.provideService(ContextStore.Service, {
        ...store,
        session: (sessionID) => {
          reads.push(sessionID)
          return store.session(sessionID)
        },
      }),
    )
    yield* preparation.before(facts(0, f.id))
    expect(reads).toEqual([])
  }),
)

for (const name of ["preRender", "project", "floor", "prepared"] as const)
  it.effect(`${name} wait ends at its budget; only a preRender timeout leaves the status active`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const fiber = yield* f.hooks
        .call(f.state, name, () => Effect.never)
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* drain
      yield* TestClock.adjust(HOOK_BUDGETS[name] + 1)
      expect(Option.isNone(yield* Fiber.join(fiber))).toBe(true)
      expect(f.owners.status(f.state)).toBe(name === "preRender" ? "active" : "failing")
      expect(Option.isNone(yield* f.hooks.call(f.state, name, () => Effect.die("throw")))).toBe(true)
      expect(f.owners.status(f.state)).toBe("failing")
      expect(Option.isSome(yield* f.hooks.call(f.state, name, () => Effect.void))).toBe(true)
      expect(f.owners.status(f.state)).toBe("active")
    }),
  )

it.effect("an overrunning preRender stores no inactive notice, while a throwing preRender does", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* f.commit({
      base: f.state.revision,
      records: [{ id: "carrier", kind: "carrier", anchor: SessionMessage.ID.fromEvent(f.first.id), text: "summary" }],
    })
    const state = (yield* f.store.session(f.id))!
    const fiber = yield* f.hooks
      .call(state, "preRender", () => Effect.never)
      .pipe(Effect.forkChild({ startImmediately: true }))
    yield* drain
    yield* TestClock.adjust(51)
    yield* Fiber.join(fiber)
    expect(f.owners.status(state)).toBe("active")
    expect((yield* ContextNotice.store(f.db, f.bus, f.owners, state, { reused: false })).status).toBe("skipped")
    yield* f.hooks.call(state, "preRender", () => Effect.die("owner throw"))
    expect(f.owners.status(state)).toBe("failing")
    expect((yield* ContextNotice.store(f.db, f.bus, f.owners, state, { reused: false })).status).toBe("stored")
  }),
)

it.effect("a Promise-form preRender commit after timeout is shown only by the next load", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const services = yield* Effect.context<Effect.Services<ReturnType<typeof f.commit>>>()
    const pending: { resolve?: () => void } = {}
    const ready = new Promise<void>((resolve) => {
      pending.resolve = resolve
    })
    const commit = ready.then(() =>
      Effect.runPromiseWith(services)(
        f.commit({
          base: f.state.revision,
          records: [
            {
              id: "late",
              kind: "replace",
              target: { messageID: SessionMessage.ID.fromEvent(f.first.id) },
              field: "text",
              value: "late replacement",
            },
          ],
        }),
      ),
    )
    const fiber = yield* f.hooks
      .call(f.state, "preRender", () => Effect.promise(() => commit))
      .pipe(Effect.forkChild({ startImmediately: true }))
    yield* drain
    yield* TestClock.adjust(51)
    expect(Option.isNone(yield* Fiber.join(fiber))).toBe(true)
    const before = yield* SessionHistory.loadPresented(f.db, f.id, "latest")
    pending.resolve!()
    expect((yield* Effect.promise(() => commit)).ok).toBe(true)
    const after = yield* SessionHistory.loadPresented(f.db, f.id, "latest")
    expect(before.some((row) => row.type === "synthetic" && row.text === "target")).toBe(true)
    expect(before.some((row) => row.type === "synthetic" && row.text === "late replacement")).toBe(false)
    expect(after.some((row) => row.type === "synthetic" && row.text === "late replacement")).toBe(true)
    expect(f.owners.status(f.state)).toBe("active")
  }),
)

for (const mode of ["primary", "fallback", "rejected"] as const)
  it.effect(`floor commits at most one batch and attempts fallback only on rejection: ${mode}`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const records = [
        { id: "floor", kind: "carrier", anchor: SessionMessage.ID.fromEvent(f.first.id), text: "floor summary" },
      ] as const
      const batch = { base: f.state.revision, records }
      const bad = { ...batch, base: -1 }
      const result: FloorResult = {
        commit: mode === "primary" ? batch : bad,
        fallback: mode === "rejected" ? bad : batch,
      }
      const calls: number[] = []
      yield* f.owners.register(
        "plugin",
        ContextFixture.registration({ hooks: { ...ContextFixture.hooks, floor: () => Effect.succeed(result) } }),
      )
      const outcome = yield* ContextFloor.run({
        state: f.state,
        hooks: f.hooks,
        facts: {
          sessionID: f.id,
          revision: f.state.revision,
          projected: 100,
          tailSeq: f.second.durable.seq,
          mode: "prepare",
        },
        commit: (batch) =>
          Effect.sync(() => {
            calls.push(batch.base)
          }).pipe(Effect.andThen(f.commit(batch))),
      })
      expect(outcome.accepted).toBe(mode === "primary" ? "commit" : mode === "fallback" ? "fallback" : "none")
      expect(calls).toHaveLength(mode === "primary" ? 1 : 2)
      expect(outcome.rejected?.map((item) => item.batch) ?? []).toEqual(
        mode === "primary" ? [] : mode === "fallback" ? ["commit"] : ["commit", "fallback"],
      )
      expect((yield* f.store.records(f.id)).length).toBe(mode === "rejected" ? 0 : 1)
      expect(f.invalidations).toHaveLength(mode === "rejected" ? 0 : 1)
    }),
  )
