// CP-ocp-097 A7 S-1. Based on Associate-Opus's synchronous-prefix and Effect.never probes.
import { expect } from "bun:test"
import { Effect, Option } from "effect"
import { TestConsole } from "effect/testing"
import { HOOK_BUDGETS } from "@opencode/plugin/effect/acf-context"
import { SessionMessage } from "@opencode/schema/session-message"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextHooks } from "@opencode/core/acf/context/hooks"
import { ContextNotice } from "@opencode/core/acf/context/notice"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { SessionMessageTable } from "@opencode/core/session/sql"
import { ContextFixture } from "./fixture"
import { testEffect } from "../../lib/effect"

const it = testEffect(ContextFixture.layer)
const busy = (ms: number) => {
  const end = performance.now() + ms
  while (performance.now() < end) {}
}

for (const form of ["effect-sync", "promise-sync", "sync-then-await", "control-never"] as const)
  for (const name of ["preRender", "project"] as const)
    for (const status of ["active", "failing"] as const)
      it.live(`A7 ${form} ${name} reports its budget without misclassifying a ${status} owner`, () =>
        Effect.gen(function* () {
          const f = yield* ContextFixture.seed()
          yield* f.owners.register("icm", ContextFixture.registration())
          const state = (yield* f.owners.enroll(f.input))!
          const hooks = yield* ContextHooks.make().pipe(Effect.provideService(ContextOwners.Service, f.owners))
          if (status === "failing") {
            f.owners.failed(f.id, name)
            f.owners.failed(f.id, name)
          }
          const value = name === "project" ? { figure: 1, overTrigger: false } : undefined
          const before = (yield* TestConsole.logLines).length
          // Wall-clock work is the stimulus, not a speed assertion: the timeout cannot preempt this prefix.
          const result = yield* hooks.call(state, name, () => {
            if (form === "control-never") return Effect.never
            if (form === "effect-sync") return Effect.sync(() => (busy(3 * HOOK_BUDGETS[name]), value))
            if (form === "promise-sync")
              return Effect.promise(
                () =>
                  new Promise<typeof value>((resolve) => {
                    busy(3 * HOOK_BUDGETS[name])
                    resolve(value)
                  }),
              )
            return Effect.promise(async () => {
              busy(3 * HOOK_BUDGETS[name])
              await new Promise((resolve) => setTimeout(resolve, 1))
              return value
            })
          })
          const lines = (yield* TestConsole.logLines).slice(before).map((line) => JSON.stringify(line))
          const warnings = lines.filter((line) => line.includes("context-owner hook"))
          const logged = JSON.stringify(lines)
          expect(warnings).toHaveLength(1)
          expect(logged).toContain(f.id)
          expect(logged).toContain("icm")
          expect(logged).toContain(name)
          expect(logged).toContain(String(HOOK_BUDGETS[name]))
          if (form === "control-never") {
            expect(Option.isNone(result)).toBe(true)
            expect(warnings[0]).toContain("context-owner hook unavailable")
            expect(f.owners.status(state)).toBe(status)
            return
          }
          expect(Option.isSome(result)).toBe(true)
          if (Option.isSome(result)) expect(result.value).toEqual(value)
          expect(warnings[0]).toContain("context-owner hook over budget")
          expect(logged).toContain("elapsed")
          expect(f.owners.status(state)).toBe("active")
        }),
      )

it.live("A7 D-1 slow successful preRender recovers a failing owner without storing an inactive notice", () =>
  Effect.gen(function* () {
    const f = yield* ContextFixture.seed()
    const state = yield* ContextFixture.enroll(f)
    const hooks = yield* ContextHooks.make().pipe(Effect.provideService(ContextOwners.Service, f.owners))
    const commits = yield* ContextCommit.make(() => Effect.void).pipe(
      Effect.provideService(ContextOwners.Service, f.owners),
    )
    expect(
      yield* commits.commit("icm", f.id, {
        base: state.revision,
        author: { kind: "preparation" },
        records: [{ id: "carrier", kind: "carrier", anchor: SessionMessage.ID.fromEvent(f.first.id), text: "summary" }],
      }),
    ).toMatchObject({ ok: true })
    const current = (yield* f.store.session(f.id))!
    expect(Option.isNone(yield* hooks.call(current, "preRender", () => Effect.die("prior owner failure")))).toBe(true)
    expect(f.owners.status(current)).toBe("active")
    expect(Option.isNone(yield* hooks.call(current, "preRender", () => Effect.die("prior owner failure")))).toBe(true)
    expect(f.owners.status(current)).toBe("failing")
    const before = yield* f.db.select({ id: SessionMessageTable.id }).from(SessionMessageTable).all()
    const result = yield* hooks.call(current, "preRender", () => Effect.sync(() => busy(3 * HOOK_BUDGETS.preRender)))
    expect(Option.isSome(result)).toBe(true)
    // The runner checks this after loading; the same hook's late success has recovered its own failure.
    const notice = yield* ContextNotice.store(f.db, f.bus, f.owners, current, { reused: false })
    expect(yield* f.db.select({ id: SessionMessageTable.id }).from(SessionMessageTable).all()).toEqual(before)
    expect(notice.status).toBe("skipped")
    expect(f.owners.status(current)).toBe("active")
  }),
)
