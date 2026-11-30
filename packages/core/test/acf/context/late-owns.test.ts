import { expect, spyOn } from "bun:test"
import type { LLMRequest } from "@opencode/ai/effect"
import { AnthropicMessages } from "@opencode/ai/protocols"
import { Clock, Effect, Fiber, Option, Scheduler, Scope } from "effect"
import { TestClock, TestConsole } from "effect/testing"
import type { ContextDomain } from "@opencode/plugin/effect/acf-context"
import type { RegisterInput } from "@opencode/plugin/promise/acf-context"
import { contextFromEffect } from "@opencode/plugin/promise/acf-context-adapter"
import { SessionMessage } from "@opencode/schema/session-message"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextHooks } from "@opencode/core/acf/context/hooks"
import { ContextNotice } from "@opencode/core/acf/context/notice"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextOwnership } from "@opencode/core/acf/context/ownership"
import { ContextPrepare } from "@opencode/core/acf/context/prepare"
import { ContextFixture } from "./fixture"
import { facts } from "./suite"
import { testEffect } from "../../lib/effect"

const it = testEffect(ContextFixture.layer)
const setup = Effect.fn(function* () {
  const f = yield* ContextFixture.seed()
  const calls = { before: 0, handover: 0 }
  const hooks = yield* ContextHooks.make().pipe(Effect.provideService(ContextOwners.Service, f.owners))
  const commits = yield* ContextCommit.make(() => Effect.void).pipe(
    Effect.provideService(ContextOwners.Service, f.owners),
  )
  const preparation = yield* ContextPrepare.make(commits, { get: () => undefined, set: () => Effect.void }).pipe(
    Effect.provideService(ContextOwners.Service, f.owners),
    Effect.provideService(ContextHooks.Service, hooks),
  )
  const ownership = ContextOwnership.make({
    db: f.db,
    store: f.store,
    owners: f.owners,
    inventory: () => ({ complete: true, requested: new Set<string>(), loaded: new Set(["icm"]) }),
    handover: () =>
      Effect.sync(() => {
        calls.handover++
        return "handed-over" as const
      }),
  })
  // Only register is used: it is the real registry, not a mock of the invocation or ownership policy.
  const host: ContextDomain = {
    api: { major: 1, features: [] },
    register: (input) => f.owners.register("icm", input),
    view: () => Effect.die("unused view"),
    bodies: () => Effect.die("unused bodies"),
    commit: () => Effect.die("unused commit"),
    readings: () => Effect.die("unused readings"),
  }
  const runtime = yield* Effect.context<Scope.Scope>()
  const adapter = contextFromEffect(host, runtime)
  const register = (owns: RegisterInput["owns"], project?: RegisterInput["hooks"]["project"]) =>
    Effect.promise(() =>
      adapter.register({
        owner: "icm",
        api: 1,
        owns,
        hooks: {
          preRender: () => {
            calls.before++
          },
          project: project ?? (() => ({ figure: 123, overTrigger: false })),
          floor: () => ({}),
          prepared: () => {},
          lifecycle: () => {},
        },
      }),
    )
  const load = () =>
    Effect.gen(function* () {
      const mode = yield* ownership.resolve(f.input)
      yield* preparation.before(facts(0, f.id))
      const state = yield* f.store.session(f.id)
      const notice = yield* ContextNotice.store(f.db, f.bus, f.owners, state, { reused: false, sessionID: f.id })
      return { mode, state, notice }
    })
  return { ...f, calls, hooks, commits, register, load }
})

/** Force a parent continuation to queue after the callback returns, then advance its monotonic time by 200ms.
 * The callback itself takes zero on this clock; no real sleep, load measurement or timing assertion is used.
 */
const delayed = Effect.fn(function* <A, E, R>(
  clock: { value: number; returned: boolean; delayed: number; parent?: number; yielded?: boolean },
  work: Effect.Effect<A, E, R>,
) {
  const original = yield* Scheduler.Scheduler
  const now = spyOn(performance, "now").mockImplementation(() => clock.value)
  yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()))
  const scheduler: Scheduler.Scheduler = {
    executionMode: original.executionMode,
    shouldYield: (fiber) => {
      if (clock.returned && !clock.yielded && fiber.id === clock.parent) {
        clock.yielded = true
        return true
      }
      return original.shouldYield(fiber)
    },
    makeDispatcher: () => {
      const dispatcher = original.makeDispatcher()
      return {
        flush: () => dispatcher.flush(),
        scheduleTask: (task, priority) =>
          dispatcher.scheduleTask(() => {
            if (clock.returned && !clock.delayed) {
              clock.value += 200
              clock.delayed++
            }
            task()
          }, priority),
      }
    },
  }
  return yield* Effect.withFiber((fiber) => {
    clock.parent = fiber.id
    return work
  }).pipe(Effect.provideService(Scheduler.Scheduler, scheduler))
})

it.effect("Q-AR synchronous owns enrolls and preRenders on the same load despite 200ms queued resumption", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const clock = { value: 0, returned: false, delayed: 0 }
    yield* f.register(() => {
      clock.returned = true
      return true
    })
    const start = (yield* TestConsole.logLines).length
    const result = yield* delayed(clock, f.load())
    expect(clock.delayed).toBe(1)
    expect(result.mode).toBe("managed")
    expect(result.state?.owner).toBe("icm")
    expect(f.calls.before).toBe(1)
    expect(f.owners.status(result.state, f.id)).toBe("active")
    expect(JSON.stringify((yield* TestConsole.logLines).slice(start))).not.toContain("over budget")
  }),
)

it.effect("Q-AR pending async owns stays gated without notice, then is asked again and enrolls next load", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const called = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<boolean>()
    const calls = { count: 0 }
    yield* f.register(() => {
      calls.count++
      called.resolve()
      return calls.count === 1 ? answer.promise : true
    })
    const fiber = yield* f.load().pipe(Effect.forkChild({ startImmediately: true }))
    yield* Effect.promise(() => called.promise)
    yield* TestClock.adjust(50)
    const first = yield* Fiber.join(fiber)
    expect(first).toMatchObject({ mode: "managed", state: undefined, notice: { status: "skipped" } })
    expect(f.calls.before).toBe(0)
    expect(f.owners.reason(f.id)).toBeUndefined()
    answer.resolve(true)
    yield* Effect.yieldNow
    expect(yield* f.store.session(f.id)).toBeUndefined()
    const next = yield* f.load()
    expect(next.state?.owner).toBe("icm")
    expect(f.calls.before).toBe(1)
    expect(calls.count).toBe(2)
  }),
)

it.effect("Q-AR import enrollment invalidates an in-flight decline and the next load asks again", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const called = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<boolean>()
    const calls = { count: 0 }
    yield* f.register(() => {
      calls.count++
      called.resolve()
      return calls.count === 1 ? answer.promise : true
    })
    const pending = yield* f.load().pipe(Effect.forkChild({ startImmediately: true }))
    yield* Effect.promise(() => called.promise)
    const imported = yield* f.commits.commit("icm", f.id, {
      base: 0,
      author: { kind: "import", anchor: SessionMessage.ID.fromEvent(f.first.id) },
      records: [],
      groups: [],
      state: { version: 1, blob: { imported: true } },
    })
    expect(imported.ok).toBe(true)
    const state = yield* f.store.session(f.id)
    expect(state?.owner).toBe("icm")
    if (!imported.ok) return yield* Effect.die("Import calibration did not enroll")
    expect(state?.enrolledSeq).toBe(imported.revision)
    // No intervening owners.refresh/resolve: the commit itself must invalidate the pending answer.
    answer.resolve(false)
    const first = yield* Fiber.join(pending)
    expect(first.mode).toBe("managed")
    expect(first.state?.owner).toBe("icm")
    expect(calls.count).toBe(1)
    const next = yield* f.load()
    expect(next.mode).toBe("managed")
    expect(next.state?.owner).toBe("icm")
    expect(calls.count).toBe(2)
  }),
)

it.effect("Q-AR a decline during real Bus post-commit notification cannot expose imported ownership as native", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const called = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<boolean>()
    const calls = { count: 0, returned: false }
    const observed: Array<{ owner: string | undefined; mode: string; returned: boolean }> = []
    yield* f.register(() => {
      calls.count++
      called.resolve()
      return calls.count === 1 ? answer.promise : true
    })
    const pending = yield* f.load().pipe(Effect.forkChild({ startImmediately: true }))
    yield* Effect.promise(() => called.promise)
    yield* f.bus.listen((event) =>
      event.type !== AcfContextEvent.Committed.type || observed.length
        ? Effect.void
        : Effect.gen(function* () {
            const durable = yield* f.store.session(f.id)
            answer.resolve(false)
            const result = yield* Fiber.join(pending)
            observed.push({ owner: durable?.owner, mode: result.mode, returned: calls.returned })
          }).pipe(Effect.orDie),
    )
    const imported = yield* f.commits.commit("icm", f.id, {
      base: 0,
      author: { kind: "import", anchor: SessionMessage.ID.fromEvent(f.first.id) },
      records: [],
      groups: [],
    })
    calls.returned = true
    expect(imported.ok).toBe(true)
    // The actual listener awaited the load while publication was committed but had not returned.
    expect(observed).toEqual([{ owner: "icm", mode: "managed", returned: false }])
    expect(calls.count).toBe(1)
    expect((yield* f.load()).mode).toBe("managed")
    expect(calls.count).toBe(2)
  }),
)

for (const enrolled of [false, true])
  it.effect(
    `Q-AR late synchronous false ${enrolled ? "cannot hand over an enrolled owner" : "declines and caches before enrollment"}`,
    () =>
      Effect.gen(function* () {
        const f = yield* setup()
        if (enrolled) {
          yield* f.register(() => true)
          yield* f.owners.enroll(f.input)
        }
        const clock = { value: 0, calls: 0 }
        yield* f.register(() => {
          clock.calls++
          clock.value += 200
          return false
        })
        const now = spyOn(performance, "now").mockImplementation(() => clock.value)
        yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()))
        const result = yield* f.load()
        expect(result.mode).toBe(enrolled ? "managed" : "native")
        expect(result.state?.owner).toBe(enrolled ? "icm" : undefined)
        expect(f.calls.handover).toBe(0)
        expect(JSON.stringify(yield* TestConsole.logLines)).toContain("context-owner hook over budget")
        if (!enrolled) {
          yield* f.load()
          expect(clock.calls).toBe(1)
        }
      }),
  )

it.effect("Q-AR a synchronous Promise-form owns throw still marks the real owner failing", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* f.register(() => {
      throw new Error("synchronous owns failure")
    })
    const result = yield* f.load()
    expect(result.mode).toBe("managed")
    expect(result.state).toBeUndefined()
    expect(f.owners.status(result.state, f.id)).toBe("failing")
    expect(f.owners.reason(f.id)).toContain("owns failed")
    expect(f.calls.before).toBe(0)
  }),
)

it.effect("Q-AR synchronous project under the same queued resumption has no timer or late warning", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const clock = { value: 0, returned: false, delayed: 0 }
    yield* f.register(
      () => true,
      () => {
        clock.returned = true
        return { figure: 123, overTrigger: false }
      },
    )
    const state = yield* f.owners.enroll(f.input)
    if (!state) return yield* Effect.die("missing enrollment")
    const original = yield* Clock.Clock
    const timers = { count: 0 }
    const request: LLMRequest = {
      model: AnthropicMessages.route.model({ provider: "provider", id: "model" }),
      system: [],
      messages: [],
      tools: [],
    }
    const before = (yield* TestConsole.logLines).length
    const result = yield* delayed(
      clock,
      f.hooks.call(state, "project", (owner) =>
        owner.project({
          ...facts(state.revision, f.id),
          assistantMessageID: SessionMessage.ID.fromEvent(f.first.id),
          attempt: 1,
          request,
          sources: new Map(),
        }),
      ),
    ).pipe(
      Effect.provideService(Clock.Clock, {
        ...original,
        sleep: (duration) => {
          timers.count++
          return original.sleep(duration)
        },
      }),
    )
    expect(clock.delayed).toBe(1)
    expect(result).toEqual(Option.some({ figure: 123, overTrigger: false }))
    expect(timers.count).toBe(0)
    expect(JSON.stringify((yield* TestConsole.logLines).slice(before))).not.toContain("over budget")
    expect(f.owners.status(state)).toBe("active")
  }),
)
