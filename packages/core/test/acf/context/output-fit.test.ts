import { expect } from "bun:test"
import { GenerationOptions, LLMRequest, Message, SystemPart, ToolCallPart, ToolResultPart } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols"
import { compileRequest } from "@opencode/ai/testing"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextFigure } from "@opencode/core/acf/context/figure"
import { ContextHooks } from "@opencode/core/acf/context/hooks"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextPrepare } from "@opencode/core/acf/context/prepare"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Session } from "@opencode/core/session"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionEvent } from "@opencode/schema/session-event"
import { Effect } from "effect"
import { testEffect } from "../../lib/effect"
import { makePluginRunnerTestLayer } from "../../plugin/fixture"
import { ContextFixture } from "./fixture"
import { facts } from "./suite"

const it = testEffect(makePluginRunnerTestLayer())
const transport = SessionModelTransport.Service.of({
  bind: () => ({ execute: () => Effect.die("unused socket") }),
  close: () => Effect.void,
  closeAll: Effect.void,
})
// Synthetic payload and supplied owner counts: no tokenizer, provider or real file is used.
const dense = "A0+/".repeat((555 * 1024) / 4)
const model = SessionRunnerModel.resolved(OpenAIChat.route.model({ id: "gpt-5.5", provider: "test" }), {
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  cost: [],
  limit: { context: 1_000_000, output: 256_000 },
})
const messages = () => [
  Message.user("Read the synthetic dense output"),
  Message.assistant(ToolCallPart.make({ id: "read_dense", name: "read", input: { path: "synthetic-dense" } })),
  Message.tool(ToolResultPart.make({ id: "read_dense", name: "read", result: { type: "text", value: dense } })),
  Message.user("Continue"),
]

const setup = Effect.fn(function* (override?: number | "remove", owner = true) {
  const sessions = yield* Session.Service
  const location = yield* Location.Service
  const db = (yield* Database.Service).db
  const bus = yield* Bus.Service
  const owners = yield* ContextOwners.Service
  const session = yield* sessions.create({
    title: "synthetic output-fit fixture",
    location: Location.Ref.make({ directory: location.directory, workspaceID: location.workspaceID }),
  })
  yield* bus.publish(SessionEvent.Synthetic, { sessionID: session.id, text: "target" })
  yield* bus.publish(SessionEvent.Synthetic, { sessionID: session.id, text: "author" })
  const f = { id: session.id, db, owners }
  const projection = { figure: 925_240, overTrigger: false, unavailable: false }
  const projected: LLMRequest[] = []
  const notified: LLMRequest[] = []
  if (owner)
    yield* f.owners.register(
      "icm",
      ContextFixture.registration({
        hooks: {
          ...ContextFixture.hooks,
          project: (input) =>
            Effect.gen(function* () {
              projected.push(input.request)
              if (projection.unavailable) return yield* Effect.die("synthetic unavailable projection")
              return { figure: projection.figure, overTrigger: projection.overTrigger }
            }),
          floor: (input) =>
            Effect.succeed({ commit: { base: input.revision, records: [], state: { version: 1, blob: "floor" } } }),
          prepared: (input) =>
            Effect.sync(() => {
              notified.push(input.request)
            }),
        },
      }),
    )
  yield* f.owners.enroll({
    sessionID: f.id,
    parentID: session.parentID,
    agent: ContextFixture.agent,
    model: model.ref,
  })
  const hooks = yield* ContextHooks.make().pipe(Effect.provideService(ContextOwners.Service, f.owners))
  const commits = yield* ContextCommit.make(() => Effect.void).pipe(
    Effect.provideService(ContextOwners.Service, f.owners),
  )
  const figures = yield* ContextFigure.Service
  const preparation = yield* ContextPrepare.make(commits, figures).pipe(
    Effect.provideService(ContextOwners.Service, f.owners),
    Effect.provideService(ContextHooks.Service, hooks),
  )
  const plugin = yield* PluginHooks.Service
  if (override !== undefined)
    yield* plugin.register("session", "context", (event) =>
      Effect.sync(() => {
        if (override === "remove") delete event.options.maxTokens
        if (override !== "remove") event.options.maxTokens = override
      }),
    )
  const requests = yield* SessionModelRequest.Service.pipe(
    Effect.provide(SessionModelRequest.layer),
    Effect.provideService(ContextPrepare.Service, preparation),
    Effect.provideService(SessionModelTransport.Service, transport),
  )
  const estimated = { value: dense.length / 4 }
  const prepare = Effect.fn(function* (
    kind: "primary" | "compaction" | "title" | "generate" = "primary",
    fit?: SessionModelRequest.Input["fit"],
    managed = true,
  ) {
    const loaded = yield* SessionHistory.loadPresentedEntries(f.db, f.id, "latest")
    const context: ContextPrepare.Attempt | undefined =
      managed && loaded.presentation
        ? {
            facts: {
              ...facts(loaded.presentation.revision, f.id),
              model: model.ref,
              capacity: {
                context: 1_000_000,
                input: 1_000_000,
                output: 256_000,
                auto: false,
                buffer: 0,
                ceiling: 984_000,
              },
            },
            presentation: loaded.presentation,
            assistantMessageID: SessionMessage.ID.make("msg_output_fit"),
            attempt: 1,
            refresh: Effect.void,
          }
        : undefined
    if (owner && managed) expect(context).toBeDefined()
    const result = yield* requests[kind]({
      session,
      agent: ContextFixture.agent,
      model,
      system: [],
      messages: messages(),
      inputTokens: { measured: 0, estimated: estimated.value },
      context,
      fit,
      notices: { requestOnly: "allow", source: "user" },
    })
    return { result, compiled: yield* compileRequest(result.request), context }
  })
  return { ...f, projection, projected, notified, estimated, prepare, figures, preparation }
})

it.effect("Q-AU dense projection refits before prepared and the real provider compiler", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const actual = yield* f.prepare()
    expect(f.projected).toHaveLength(1)
    expect(JSON.stringify(f.projected[0]!.messages).includes(dense)).toBe(true)
    expect(f.projected[0]!.generation?.maxTokens).toBe(256_000)
    const limit = SessionModelRequest.outputLimit(model.limit, { measured: f.projection.figure, estimated: 0 }, 0.01)
    expect(limit).toBe(64_760)
    expect(actual.result.request.generation?.maxTokens).toBe(limit)
    expect(actual.compiled.body).toMatchObject({ max_completion_tokens: limit })
    expect(f.notified).toEqual([actual.result.request])
    expect(f.notified[0]).toBe(actual.result.request)
    expect(actual.result.event.options.maxTokens).toBe(256_000)
    expect(actual.result.rerender).toBeUndefined()
  }),
)

it.effect("Q-AU no owner keeps stock request and provider bytes", () =>
  Effect.gen(function* () {
    const f = yield* setup(undefined, false)
    const stock = yield* f.prepare("primary", undefined, false)
    const actual = yield* f.prepare()
    expect(JSON.stringify(actual.result.request)).toBe(JSON.stringify(stock.result.request))
    expect(JSON.stringify(actual.compiled.body)).toBe(JSON.stringify(stock.compiled.body))
    expect(actual.result.request.generation?.maxTokens).toBe(256_000)
    expect(f.projected).toEqual([])
    expect(f.notified).toEqual([])
  }),
)

it.effect("Q-AU refit preserves the populated validated envelope without rebuilding its arrays", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    f.projection.figure = 0
    const base = yield* f.prepare()
    const original = LLMRequest.update(base.result.request, {
      id: "qau-envelope",
      system: [SystemPart.make("preserved system")],
      generation: new GenerationOptions({
        maxTokens: 256_000,
        temperature: 0.25,
        topP: 0.75,
        topK: 5,
        frequencyPenalty: 0.1,
        presencePenalty: 0.2,
        seed: 42,
        stop: ["END", "STOP"],
      }),
      metadata: { qau: { preserved: true } },
      includeRaw: true,
    })
    f.projection.figure = 925_240
    f.projected.length = 0
    f.notified.length = 0
    const observed = yield* f.preparation.observe(
      base.context!,
      original,
      base.result.sources ?? new Map(),
      (measured) => SessionModelRequest.outputLimit(model.limit, { measured, estimated: 0 }, 0.01),
    )
    const fitted = observed.request ?? original
    expect(fitted.generation?.maxTokens).toBe(64_760)
    expect(fitted).toBeInstanceOf(LLMRequest)
    expect(fitted.generation).toBeInstanceOf(GenerationOptions)
    expect(fitted).not.toBe(original)
    expect(fitted.generation).not.toBe(original.generation)
    expect(fitted.system).toBe(original.system)
    expect(fitted.messages).toBe(original.messages)
    expect(fitted.tools).toBe(original.tools)
    expect(fitted.generation?.stop).toBe(original.generation?.stop)
    expect(fitted.metadata).toBe(original.metadata)
    expect(
      JSON.stringify({
        ...LLMRequest.input(fitted),
        generation: { ...fitted.generation, maxTokens: original.generation?.maxTokens },
      }),
    ).toBe(JSON.stringify(LLMRequest.input(original)))
    expect(original.generation?.maxTokens).toBe(256_000)
    expect(JSON.stringify(fitted.messages).includes(dense)).toBe(true)
    expect(f.notified[0] === fitted).toBe(true)
    expect((yield* compileRequest(fitted)).body).toMatchObject({ max_completion_tokens: 64_760 })
  }),
)

for (const sample of [
  { name: "no answer", figure: 925_240, unavailable: true },
  { name: "zero", figure: 0 },
  { name: "NaN", figure: NaN },
  { name: "infinity", figure: Infinity },
  { name: "negative infinity", figure: -Infinity },
  { name: "negative", figure: -1 },
  { name: "higher refit", figure: 100, estimate: 800_000 },
])
  it.effect(`Q-AU ${sample.name} preserves request and provider bytes`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      f.projection.figure = sample.figure
      f.projection.unavailable = sample.unavailable ?? false
      f.estimated.value = sample.estimate ?? f.estimated.value
      if (sample.unavailable) yield* f.figures.set(f.id, { figure: 925_240, limit: 1_000_000, status: "active" })
      const stock = yield* f.prepare("primary", undefined, false)
      const actual = yield* f.prepare()
      expect(f.projected).toHaveLength(1)
      expect(JSON.stringify(actual.result.request)).toBe(JSON.stringify(stock.result.request))
      expect(JSON.stringify(actual.compiled.body)).toBe(JSON.stringify(stock.compiled.body))
      expect(f.notified[0]).toBe(actual.result.request)
      if (sample.estimate) {
        expect(actual.result.request.generation?.maxTokens).toBe(70_000)
        expect(SessionModelRequest.outputLimit(model.limit, { measured: sample.figure, estimated: 0 }, 0.01)).toBe(
          256_000,
        )
      }
    }),
  )

for (const override of [20_000, "remove"] as const)
  it.effect(`Q-AU keeps the hook's ${override} output limit`, () =>
    Effect.gen(function* () {
      const f = yield* setup(override)
      const stock = yield* f.prepare("primary", undefined, false)
      const actual = yield* f.prepare()
      expect(f.projected).toHaveLength(1)
      expect(actual.result.request.generation?.maxTokens).toBe(override === "remove" ? undefined : override)
      expect(JSON.stringify(actual.compiled.body)).toBe(JSON.stringify(stock.compiled.body))
      expect(f.notified[0]).toBe(actual.result.request)
    }),
  )

for (const kind of ["compaction", "title", "generate"] as const)
  it.effect(`Q-AU leaves ${kind} byte-identical even with a managed presentation`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const stock = yield* f.prepare(kind, undefined, false)
      const actual = yield* f.prepare(kind)
      expect(JSON.stringify(actual.result.request)).toBe(JSON.stringify(stock.result.request))
      expect(JSON.stringify(actual.compiled.body)).toBe(JSON.stringify(stock.compiled.body))
      expect(f.projected).toEqual([])
      expect(f.notified).toEqual([])
    }),
  )

for (const override of [undefined, 20_000, "remove"] as const)
  it.effect(`Q-AU floor rerender refits again without inventing a hook override (${override})`, () =>
    Effect.gen(function* () {
      const f = yield* setup(override)
      f.projection.overTrigger = true
      const first = yield* f.prepare()
      expect(first.result.rerender?.floor.accepted).toBe("commit")
      expect(first.result.rerender?.fit).toEqual(
        override === undefined ? undefined : { maxTokens: override === "remove" ? undefined : override },
      )
      expect(f.notified).toEqual([])
      f.projection.figure = 975_000
      f.projection.overTrigger = false
      const second = yield* f.prepare("primary", first.result.rerender?.fit)
      expect(f.projected).toHaveLength(2)
      const expected = override === "remove" ? undefined : 15_000
      expect(second.result.request.generation?.maxTokens).toBe(expected)
      expect(f.notified).toEqual([second.result.request])
      expect(f.notified[0]).toBe(second.result.request)
      expect(second.compiled.body).toMatchObject(override === "remove" ? {} : { max_completion_tokens: expected })
      if (override === "remove")
        expect(JSON.parse(JSON.stringify(second.compiled.body))).not.toHaveProperty("max_completion_tokens")
      expect(second.result.rerender).toBeUndefined()
    }),
  )
