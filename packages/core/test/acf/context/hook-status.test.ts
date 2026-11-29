// CP-ocp-097 17.40 Q-AW. Owner status is per session and per hook: a hook stands failed after two consecutive
// failures of that hook with no success of that same hook between, and the owner is failing while any hook stands
// failed. A throw of any hook and a timeout of project or lifecycle each count once; a preRender, prepared or floor
// timeout is neutral; a completed over-budget run is a success. owns keeps its immediate gate.
// These drive the real ContextHooks.call -> ContextInvoke -> ContextOwners path. runner.test.ts holds the cases that
// observe the stored notice through real prompts.
import { expect } from "bun:test"
import { Deferred, Effect, Fiber, Option } from "effect"
import { TestClock, TestConsole } from "effect/testing"
import {
  HOOK_BUDGETS,
  type LifecycleEvent,
  type OwnerHooks,
  type Projection,
} from "@opencode/plugin/effect/acf-context"
import { Agent } from "@opencode/schema/agent"
import { Session } from "@opencode/schema/session"
import { ContextHooks } from "@opencode/core/acf/context/hooks"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextFixture } from "./fixture"
import { testEffect } from "../../lib/effect"
import { drain } from "../../lib/clock"

const it = testEffect(ContextFixture.layer)
type Hook = keyof OwnerHooks
const all: readonly Hook[] = ["preRender", "project", "floor", "prepared", "lifecycle"]

const setup = Effect.fn(function* (owner: Partial<OwnerHooks> = {}) {
  const f = yield* ContextFixture.seed()
  yield* f.owners.register("icm", ContextFixture.registration({ hooks: { ...ContextFixture.hooks, ...owner } }))
  const state = yield* f.owners.enroll(f.input)
  if (!state) throw new Error("Q-AW fixture enrollment failed")
  const hooks = yield* ContextHooks.make().pipe(Effect.provideService(ContextOwners.Service, f.owners))
  return { ...f, state, hooks }
})
type Fixture = Effect.Success<ReturnType<typeof setup>>
const status = (f: Fixture) => f.owners.status(f.state)

// A real owner throw in the hook's own position.
const throws = (f: Fixture, hook: Hook) =>
  f.hooks.call(f.state, hook, () => Effect.die(new Error(`Q-AW ${hook} threw`)))
const succeeds = (f: Fixture, hook: Hook) => f.hooks.call(f.state, hook, () => Effect.void)
// Every hook except the named one succeeds once.
const unrelated = Effect.fn(function* (f: Fixture, hook: Hook) {
  for (const other of all) if (other !== hook) expect(Option.isSome(yield* succeeds(f, other))).toBe(true)
})
// A hook that never answers: wait until it has started, then move the virtual clock past its budget.
const timesOut = Effect.fn(function* (f: Fixture, hook: Hook) {
  const started = yield* Deferred.make<void>()
  const fiber = yield* f.hooks
    .call(f.state, hook, () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)))
    .pipe(Effect.forkChild({ startImmediately: true }))
  yield* Deferred.await(started)
  yield* Effect.yieldNow
  yield* TestClock.adjust(HOOK_BUDGETS[hook] + 1)
  return yield* Fiber.join(fiber)
})
// A run that completes after its budget. The timeout cannot pre-empt it, and no speed is asserted: the clock the
// invoker reads is replaced for this one call and restored afterwards.
const overBudget = (f: Fixture, hook: Hook) =>
  Effect.suspend(() => {
    const clock = { value: 0 }
    const original = Object.getOwnPropertyDescriptor(performance, "now")
    Object.defineProperty(performance, "now", { configurable: true, value: () => clock.value })
    return f.hooks
      .call(f.state, hook, () =>
        Effect.sync(() => {
          clock.value = HOOK_BUDGETS[hook] + 1
        }),
      )
      .pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (original) Object.defineProperty(performance, "now", original)
            // Without an own original, deleting the override uncovers the inherited method.
            const own: { now?: unknown } = performance
            if (!original) delete own.now
          }),
        ),
      )
  })

for (const hook of all)
  it.effect(`Q-AW ${hook}: one throw counts once, two in a row fail, only its own success clears`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      // One throw is one failure. For project, floor and lifecycle the invoker used to report it twice.
      expect(Option.isNone(yield* throws(f, hook))).toBe(true)
      expect(status(f)).toBe("active")
      // Its own success resets the count: a count that is not reset stands failed at the third assertion.
      expect(Option.isSome(yield* succeeds(f, hook))).toBe(true)
      expect(status(f)).toBe("active")
      expect(Option.isNone(yield* throws(f, hook))).toBe(true)
      expect(status(f)).toBe("active")
      // Another hook's success is not a success of this one: it cannot reset the count or clear the failure.
      yield* unrelated(f, hook)
      expect(status(f)).toBe("active")
      expect(Option.isNone(yield* throws(f, hook))).toBe(true)
      expect(status(f)).toBe("failing")
      yield* unrelated(f, hook)
      expect(status(f)).toBe("failing")
      expect(Option.isSome(yield* succeeds(f, hook))).toBe(true)
      expect(status(f)).toBe("active")
    }),
  )

for (const hook of ["project", "lifecycle"] as const)
  it.effect(`Q-AW a ${hook} timeout counts once, together with a throw of the same hook`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      expect(Option.isNone(yield* timesOut(f, hook))).toBe(true)
      expect(status(f)).toBe("active")
      expect(Option.isNone(yield* throws(f, hook))).toBe(true)
      expect(status(f)).toBe("failing")
      expect(Option.isSome(yield* succeeds(f, hook))).toBe(true)
      expect(status(f)).toBe("active")
    }),
  )

it.effect("Q-AW late project results cannot reset a transient count or clear a standing failure", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const arrivals = { value: 0 }
    for (const attempt of [1, 2]) {
      const started = yield* Deferred.make<void>()
      const completion = { resolve: (_value: Projection) => {} }
      const pending = new Promise<Projection>((resolve) => {
        completion.resolve = resolve
      })
      const arrived = pending.then(() => void arrivals.value++)
      const fiber = yield* f.hooks
        .call(f.state, "project", () =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.promise(() => pending))),
        )
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(started)
      yield* Effect.yieldNow
      yield* TestClock.adjust(HOOK_BUDGETS.project + 1)
      expect(Option.isNone(yield* Fiber.join(fiber))).toBe(true)
      // A late first answer must not erase count one: the second timeout must reach the threshold.
      if (attempt === 2) expect(status(f)).toBe("failing")
      completion.resolve({ figure: 0, overTrigger: false })
      yield* Effect.promise(() => arrived)
      yield* drain
      expect(arrivals.value).toBe(attempt)
      // A late second answer must not clear the standing failure either.
      if (attempt === 2) expect(status(f)).toBe("failing")
    }
    expect(Option.isSome(yield* succeeds(f, "project"))).toBe(true)
    expect(status(f)).toBe("active")
  }),
)

for (const hook of ["preRender", "prepared", "floor"] as const)
  it.effect(`Q-AW a ${hook} timeout is neutral: it never fails the owner and neither counts nor resets`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      // An overrun of these hooks only warns. A tree that counts floor timeouts is failing at the first status check.
      expect(Option.isNone(yield* timesOut(f, hook))).toBe(true)
      expect(Option.isNone(yield* timesOut(f, hook))).toBe(true)
      expect(Option.isNone(yield* timesOut(f, hook))).toBe(true)
      expect(status(f)).toBe("active")
      // A timeout between two throws is not a success of the hook, so the second throw is still the second failure.
      expect(Option.isNone(yield* throws(f, hook))).toBe(true)
      expect(Option.isNone(yield* timesOut(f, hook))).toBe(true)
      expect(status(f)).toBe("active")
      expect(Option.isNone(yield* throws(f, hook))).toBe(true)
      expect(status(f)).toBe("failing")
      // Nor can a timeout clear the standing failure.
      expect(Option.isNone(yield* timesOut(f, hook))).toBe(true)
      expect(status(f)).toBe("failing")
      expect(Option.isSome(yield* succeeds(f, hook))).toBe(true)
      expect(status(f)).toBe("active")
    }),
  )

for (const hook of ["preRender", "project"] as const)
  it.effect(`Q-AW a completed over-budget ${hook} is a success that resets the count and clears a failure`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      expect(Option.isNone(yield* throws(f, hook))).toBe(true)
      expect(status(f)).toBe("active")
      const before = (yield* TestConsole.logLines).length
      expect(Option.isSome(yield* overBudget(f, hook))).toBe(true)
      // The stimulus took effect: the run really was reported over budget, yet it counts as a success.
      expect(JSON.stringify((yield* TestConsole.logLines).slice(before))).toContain("hook over budget")
      expect(status(f)).toBe("active")
      // Reset: this throw is the first again. An over-budget run that leaves the count alone fails here.
      expect(Option.isNone(yield* throws(f, hook))).toBe(true)
      expect(status(f)).toBe("active")
      expect(Option.isNone(yield* throws(f, hook))).toBe(true)
      expect(status(f)).toBe("failing")
      expect(Option.isSome(yield* overBudget(f, hook))).toBe(true)
      expect(status(f)).toBe("active")
    }),
  )

it.effect("Q-AW a real pending reconcile clears two lifecycle failures but not another failed hook", () =>
  Effect.gen(function* () {
    const calls: string[] = []
    const mode = { lifecycle: "fail" as "fail" | "pass" }
    const f = yield* setup({
      lifecycle: (event) =>
        Effect.suspend(() => {
          calls.push(event.type)
          return mode.lifecycle === "fail" ? Effect.die(new Error("Q-AW lifecycle threw")) : Effect.void
        }),
    })
    const retired: LifecycleEvent = { type: "retired", sessionID: f.id, ids: ["stale"], reason: "content-changed" }
    yield* f.hooks.lifecycle(retired)
    expect(status(f)).toBe("active")
    yield* f.hooks.lifecycle(retired)
    expect(status(f)).toBe("failing")
    // Project stands failed too, so the reconcile has another failure it must not clear.
    yield* throws(f, "project")
    yield* throws(f, "project")
    mode.lifecycle = "pass"
    yield* f.hooks.reconcile(f.state)
    // The reconcile is a real lifecycle delivery to the owner, not a shortcut around it.
    expect(calls).toEqual(["retired", "retired", "reconcile"])
    expect(status(f)).toBe("failing")
    // Project's own success then leaves nothing failed, so the reconcile had cleared lifecycle.
    expect(Option.isSome(yield* succeeds(f, "project"))).toBe(true)
    expect(status(f)).toBe("active")
  }),
)

it.effect("Q-AW a registration replacement or disposal drops every count and standing failure", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* throws(f, "floor")
    yield* throws(f, "floor")
    expect(status(f)).toBe("failing")
    // A reload registers the same owner again: what failed belongs to the registration that is gone.
    const replacement = yield* f.owners.register("icm", ContextFixture.registration())
    expect(status(f)).toBe("active")
    // The count restarted from zero, not from the old two.
    yield* throws(f, "floor")
    expect(status(f)).toBe("active")
    yield* throws(f, "floor")
    expect(status(f)).toBe("failing")
    yield* replacement.dispose()
    expect(status(f)).toBe("absent")
    yield* f.owners.register("icm", ContextFixture.registration())
    expect(status(f)).toBe("active")
    yield* throws(f, "floor")
    expect(status(f)).toBe("active")
  }),
)

it.effect("Q-AW a hook that settles after its registration was replaced neither counts nor resets the new one", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    // A project call that stays in flight until its gate opens, then ends the way `after` says.
    const parked = Effect.fn(function* (gate: Deferred.Deferred<void>, after: Effect.Effect<void>) {
      const started = yield* Deferred.make<void>()
      const fiber = yield* f.hooks
        .call(f.state, "project", () =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate)), Effect.andThen(after)),
        )
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(started)
      return fiber
    })
    const thrown = yield* Deferred.make<void>()
    const passed = yield* Deferred.make<void>()
    const staleThrow = yield* parked(thrown, Effect.die(new Error("Q-AW stale throw")))
    const stalePass = yield* parked(passed, Effect.void)
    yield* f.owners.register("icm", ContextFixture.registration())
    yield* throws(f, "project")
    expect(status(f)).toBe("active")
    yield* Deferred.succeed(thrown, undefined)
    expect(Option.isNone(yield* Fiber.join(staleThrow))).toBe(true)
    // The stale throw is not a second failure of the new registration.
    expect(status(f)).toBe("active")
    yield* Deferred.succeed(passed, undefined)
    expect(Option.isNone(yield* Fiber.join(stalePass))).toBe(true)
    // The stale success did not reset the new registration's count: its next throw is the second.
    yield* throws(f, "project")
    expect(status(f)).toBe("failing")
  }),
)

it.effect("Q-AW counts and failures are per session; another session's hooks never touch them", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const peer = yield* ContextFixture.seed(Session.ID.make("ses_qaw_peer"))
    const other = yield* f.owners.enroll(peer.input)
    if (!other) throw new Error("Q-AW peer enrollment failed")
    const fail = (state: Fixture["state"]) =>
      f.hooks.call(state, "project", () => Effect.die(new Error("Q-AW project threw")))
    const pass = (state: Fixture["state"]) => f.hooks.call(state, "project", () => Effect.void)
    yield* fail(f.state)
    yield* fail(other)
    // One failure in each session: a count shared between them would already stand failed.
    expect(f.owners.status(f.state)).toBe("active")
    expect(f.owners.status(other)).toBe("active")
    yield* fail(f.state)
    expect(f.owners.status(f.state)).toBe("failing")
    expect(f.owners.status(other)).toBe("active")
    yield* pass(other)
    expect(f.owners.status(f.state)).toBe("failing")
    yield* pass(f.state)
    expect(f.owners.status(f.state)).toBe("active")
  }),
)

it.effect("Q-AW owns stays immediate: one throw fails at once, a success recovers, the answer stays cached", () =>
  Effect.gen(function* () {
    const f = yield* ContextFixture.seed()
    const asked = { count: 0 }
    yield* f.owners.register("icm", ContextFixture.registration())
    const state = yield* f.owners.enroll(f.input)
    if (!state) throw new Error("Q-AW fixture enrollment failed")
    expect(f.owners.status(state)).toBe("active")
    // A new registration discards the cached answers, so the next decision asks this owns.
    yield* f.owners.register(
      "icm",
      ContextFixture.registration({
        owns: () =>
          Effect.suspend(() => {
            asked.count++
            return asked.count === 1 ? Effect.die(new Error("Q-AW owns threw")) : Effect.succeed(true)
          }),
      }),
    )
    const failed = yield* f.owners.decide(f.input, "icm")
    expect(failed?.answer).toEqual(Option.none())
    expect(f.owners.status(state)).toBe("failing")
    expect(f.owners.reason(f.id)).toBe("icm owns failed; it will be retried on the next load")
    const recovered = yield* f.owners.decide(f.input, "icm")
    expect(recovered?.answer).toEqual(Option.some(true))
    expect(f.owners.status(state)).toBe("active")
    yield* f.owners.decide(f.input, "icm")
    expect(asked.count).toBe(2)
  }),
)

it.effect("Q-AW an owns success cannot reset a row-bound hook's consecutive failures", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* throws(f, "project")
    yield* throws(f, "project")
    expect(status(f)).toBe("failing")
    const next = { ...f.input, agent: Agent.ID.make("qaw-another-agent") }
    expect((yield* f.owners.decide(next, "icm"))?.answer).toEqual(Option.some(true))
    expect(status(f)).toBe("failing")
    yield* succeeds(f, "project")
    expect(status(f)).toBe("active")
  }),
)

it.effect("Q-AW owns retains its legacy recovery through a successful owner hook in the same load", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* f.owners.register("icm", ContextFixture.registration({ owns: () => Effect.die("owns failed") }))
    expect((yield* f.owners.decide(f.input, "icm"))?.answer).toEqual(Option.none())
    expect(status(f)).toBe("failing")
    yield* succeeds(f, "preRender")
    expect(status(f)).toBe("active")
  }),
)
