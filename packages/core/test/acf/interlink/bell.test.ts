// Why boot's after-recovery step rings the bell of an active recipient (CP-ocp-103 §2.14; CP-ocp-111 V2-M01). These
// drive the real run coordinator with a drain shaped like the runner's: it reads the waiting inputs and checks the
// inbox one last time before it returns (`runner/llm.ts:117-119,258`). An input admitted after that check is read
// only if its admission rang the bell (`run-coordinator.ts:102-113,193-203`).
import { describe, expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { SessionRunCoordinator } from "@opencode/core/session/run-coordinator"
import { testEffect } from "../../lib/effect"

const it = testEffect(Layer.empty)

/**
 * One session's inbox and the coordinator that drains it. `pause` holds the first drain after its last inbox check, as
 * a turn ending is held between that check and settlement. `owed` stands for an attached result the run still waits
 * for: with it set, the hold policy waits (`attached-return.ts:198`); clearing it is a Job change that bumps the
 * version the hold listens to (`execution.ts:123-127`).
 */
const fixture = (hold: boolean) =>
  Effect.gen(function* () {
    const inbox: string[] = []
    const read: string[] = []
    const checked = yield* Deferred.make<void>()
    const pause = yield* Deferred.make<void>()
    const held = yield* Deferred.make<void>()
    const state = { drains: 0, owed: hold, version: 0, bump: Deferred.makeUnsafe<void>() }
    const coordinator = yield* SessionRunCoordinator.make<string, never>({
      drain: () =>
        Effect.gen(function* () {
          state.drains++
          while (inbox.length > 0) read.push(inbox.shift()!)
          if (state.drains !== 1 || hold) return
          yield* Deferred.succeed(checked, undefined)
          yield* Deferred.await(pause)
        }),
      ...(hold
        ? {
            hold: {
              version: () => state.version,
              changed: (since: number) =>
                Effect.suspend(() => (state.version !== since ? Effect.void : Deferred.await(state.bump))),
              decide: () =>
                Effect.gen(function* () {
                  if (state.owed) {
                    yield* Deferred.succeed(held, undefined)
                    return "wait" as const
                  }
                  return inbox.length > 0 ? ("drain" as const) : ("end" as const)
                }),
            },
          }
        : {}),
    })
    const complete = Effect.sync(() => {
      state.owed = false
      state.version++
      const bump = state.bump
      state.bump = Deferred.makeUnsafe<void>()
      Deferred.doneUnsafe(bump, Exit.void)
    })
    return { inbox, read, checked, pause, held, coordinator, complete }
  })

const settle = Effect.gen(function* () {
  for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow
})

describe("the bell for an input admitted to an active session", () => {
  for (const bell of [false, true])
    it.effect(
      `a drain past its last inbox check ${bell ? "reads it again when the bell rings" : "ends without it"}`,
      () =>
        Effect.gen(function* () {
          const f = yield* fixture(false)
          f.inbox.push("first")
          yield* f.coordinator.wake("session")
          yield* Deferred.await(f.checked)
          // Admitted after the drain's last check, while the execution is active: what boot's collection then sees.
          f.inbox.push("late")
          expect(yield* f.coordinator.isActive("session")).toBe(true)
          if (bell) yield* f.coordinator.wake("session")
          yield* Deferred.succeed(f.pause, undefined)
          yield* f.coordinator.awaitIdle("session")
          expect(yield* f.coordinator.isActive("session")).toBe(false)
          expect(f.read).toEqual(bell ? ["first", "late"] : ["first"])
          expect(f.inbox).toEqual(bell ? [] : ["late"])
        }),
    )

  for (const bell of [false, true])
    it.effect(
      `a held run ${bell ? "reads it while still waiting when the bell rings" : "reads it only at the next Job change"}`,
      () =>
        Effect.gen(function* () {
          const f = yield* fixture(true)
          f.inbox.push("first")
          const run = yield* f.coordinator.run("session").pipe(Effect.forkChild)
          yield* Deferred.await(f.held)
          yield* settle
          f.inbox.push("message")
          if (bell) yield* f.coordinator.wake("session")
          yield* settle
          // The attached result is still owed: the run is held, not finished.
          expect(yield* f.coordinator.isActive("session")).toBe(true)
          expect(f.read).toEqual(bell ? ["first", "message"] : ["first"])
          yield* f.complete
          yield* Fiber.join(run)
          expect(f.read).toEqual(["first", "message"])
          expect(yield* f.coordinator.isActive("session")).toBe(false)
        }),
    )
})
