import { expect, test } from "bun:test"
import { Clock, Effect, Exit, Option, Scope } from "effect"
import type { LLMRequest } from "@opencode/ai/effect"
import { AnthropicMessages } from "@opencode/ai/protocols"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import type { ContextDomain, PreRenderFacts, RegisterInput } from "../src/effect/acf-context"
import type { RegisterInput as PromiseRegistration } from "../src/promise/acf-context"
import { contextFromEffect } from "../src/promise/acf-context-adapter"

const sessionID = Session.ID.make("ses_sync_adapter")
const agent = Agent.ID.make("build")
const model = { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }
const request: LLMRequest = {
  model: AnthropicMessages.route.model({ provider: "provider", id: "model" }),
  system: [],
  messages: [],
  tools: [],
}
const facts: PreRenderFacts = {
  sessionID,
  agent,
  model,
  apiModelID: "model",
  revision: 0,
  notices: { requestOnly: "allow", source: "default" },
  capacity: { context: 1000, input: 900, output: 100, auto: false, ceiling: 800 },
}
const registration: PromiseRegistration = {
  owner: "icm",
  api: 1,
  owns: () => true,
  hooks: {
    preRender: () => {},
    project: () => ({ figure: 123, overTrigger: false }),
    floor: () => ({}),
    prepared: () => {},
    lifecycle: () => {},
  },
}

const adapt = (input: PromiseRegistration = registration) =>
  Effect.gen(function* () {
    const captured: { value?: RegisterInput } = {}
    const host: ContextDomain = {
      api: { major: 1, features: [] },
      register: (value) =>
        Effect.sync(() => {
          captured.value = value
          return { dispose: () => Effect.void }
        }),
      view: () => Effect.die("unused view"),
      bodies: () => Effect.die("unused bodies"),
      commit: () => Effect.die("unused commit"),
      readings: () => Effect.die("unused readings"),
    }
    const runtime = yield* Effect.context<Scope.Scope>()
    yield* Effect.promise(() => contextFromEffect(host, runtime).register(input))
    if (!captured.value) return yield* Effect.die("adapter did not register")
    return captured.value
  }).pipe(Effect.scoped)

const cases: ReadonlyArray<{
  readonly name: string
  readonly run: (input: RegisterInput) => Effect.Effect<unknown>
  readonly expected: unknown
}> = [
  {
    name: "owns",
    run: (input) => input.owns(sessionID, agent, model, { parentID: undefined }),
    expected: true,
  },
  { name: "preRender", run: (input) => input.hooks.preRender(facts), expected: undefined },
  {
    name: "project",
    run: (input) =>
      input.hooks.project({
        ...facts,
        assistantMessageID: SessionMessage.ID.make("msg_sync_adapter"),
        attempt: 1,
        request,
        sources: new Map(),
      }),
    expected: { figure: 123, overTrigger: false },
  },
  {
    name: "floor",
    run: (input) => input.hooks.floor({ sessionID, revision: 0, projected: 123, tailSeq: 0, mode: "prepare" }),
    expected: {},
  },
  {
    name: "prepared",
    run: (input) =>
      input.hooks.prepared({
        sessionID,
        assistantMessageID: SessionMessage.ID.make("msg_sync_adapter"),
        attempt: 1,
        revision: 0,
        boundary: "latest",
        population: { boundary: 0, skipped: [] },
        intervals: [],
        request,
      }),
    expected: undefined,
  },
  {
    name: "lifecycle",
    run: (input) => input.hooks.lifecycle({ type: "reconcile", sessionID }),
    expected: undefined,
  },
]

for (const sample of cases)
  test(`Q-AR synchronous ${sample.name} wins before timeoutOption arms an already-due timer`, async () => {
    const input = await Effect.runPromise(adapt())
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const original = yield* Clock.Clock
        const timers = { count: 0 }
        const value = yield* sample.run(input).pipe(
          Effect.timeoutOption(50),
          Effect.provideService(Clock.Clock, {
            ...original,
            // If work suspends, the deadline wins immediately. A synchronous answer must not arm it at all.
            sleep: () =>
              Effect.sync(() => {
                timers.count++
              }),
          }),
        )
        return { value, timers: timers.count }
      }),
    )
    expect(result).toEqual({ value: Option.some(sample.expected), timers: 0 })
  })

test("Q-AR thenable owns still takes the asynchronous deadline path", async () => {
  const input = await Effect.runPromise(adapt({ ...registration, owns: () => new Promise<boolean>(() => {}) }))
  const original = Effect.runSync(Clock.Clock)
  const result = await Effect.runPromise(
    input
      .owns(sessionID, agent, model, { parentID: undefined })
      .pipe(Effect.timeoutOption(50), Effect.provideService(Clock.Clock, { ...original, sleep: () => Effect.void })),
  )
  expect(result).toEqual(Option.none())
})

test("Q-AR a synchronous throw stays lazy and becomes an Effect defect", async () => {
  const calls = { count: 0 }
  const input = await Effect.runPromise(
    adapt({
      ...registration,
      owns: () => {
        calls.count++
        throw new Error("sync owner throw")
      },
    }),
  )
  const work = input.owns(sessionID, agent, model, { parentID: undefined })
  expect(calls.count).toBe(0)
  const result = Effect.runSyncExit(work)
  expect(Exit.isFailure(result)).toBe(true)
  expect(calls.count).toBe(1)
})
