import { expect } from "bun:test"
import { GenerationOptions, LLMRequest, Message, SystemPart, ToolCallPart, ToolResultPart } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols"
import { Venice } from "@opencode/ai/providers/venice"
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

const setup = Effect.fn(function* (override?: number | "remove", owner = true, target = model) {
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
  const projection = {
    figure: 925_240,
    overTrigger: false,
    unavailable: false,
    outputBudget: undefined as "separate" | undefined,
  }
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
              return {
                figure: projection.figure,
                overTrigger: projection.overTrigger,
                ...(projection.outputBudget ? { outputBudget: projection.outputBudget } : {}),
              }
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
    model: target.ref,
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
  const measured = { value: 0 }
  const text = { value: undefined as string | undefined }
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
              model: target.ref,
              capacity: {
                context: target.limit.context,
                input: target.limit.context,
                output: target.limit.output,
                auto: false,
                buffer: 0,
                ceiling: Math.floor(target.limit.context * 0.984),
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
      model: target,
      system: [],
      messages: text.value === undefined ? messages() : [Message.user(text.value)],
      inputTokens: { measured: measured.value, estimated: estimated.value },
      context,
      fit,
      notices: { requestOnly: "allow", source: "user" },
    })
    return { result, compiled: yield* compileRequest(result.request), context }
  })
  return { ...f, projection, projected, notified, estimated, measured, text, prepare, figures, preparation }
})

const ordinary = Effect.fn(function* (override?: number | "remove", owner = true, target = model) {
  const f = yield* setup(override, owner, target)
  f.text.value = "word ".repeat(80_000)
  f.estimated.value = f.text.value.length / 4
  f.measured.value = 850_000
  f.projection.figure = f.measured.value + f.estimated.value
  return f
})

const independent = SessionRunnerModel.resolved(model.model, {
  capabilities: model.capabilities,
  cost: [],
  limit: { context: 1_048_576, output: 65_536 },
})
const separate = Effect.fn(function* (override?: number | "remove", owner = true, target = independent) {
  const f = yield* ordinary(override, owner, target)
  f.measured.value = 900_000
  f.projection.figure = target.limit.context - 18_576
  f.projection.outputBudget = "separate"
  return f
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
])
  it.effect(`Q-AU ${sample.name} preserves request and provider bytes`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      f.projection.figure = sample.figure
      f.projection.unavailable = sample.unavailable ?? false
      if (sample.unavailable) yield* f.figures.set(f.id, { figure: 925_240, limit: 1_000_000, status: "active" })
      const stock = yield* f.prepare("primary", undefined, false)
      const actual = yield* f.prepare()
      expect(f.projected).toHaveLength(1)
      expect(JSON.stringify(actual.result.request)).toBe(JSON.stringify(stock.result.request))
      expect(JSON.stringify(actual.compiled.body)).toBe(JSON.stringify(stock.compiled.body))
      expect(f.notified[0]).toBe(actual.result.request)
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

it.effect("Q-AU2 restores the porter's ordinary-text reply room before prepared and compilation", () =>
  Effect.gen(function* () {
    const f = yield* ordinary()
    const actual = yield* f.prepare()
    expect(f.estimated.value).toBe(100_000)
    expect(f.projection.figure).toBe(950_000)
    expect(f.projected).toHaveLength(1)
    expect(f.projected[0]!.messages[0]!.content[0]).toMatchObject({ type: "text", text: f.text.value })
    expect(f.projected[0]!.generation?.maxTokens).toBe(25_000)
    const limit = SessionModelRequest.outputLimit(model.limit, { measured: f.projection.figure, estimated: 0 }, 0.01)
    expect(limit).toBe(40_000)
    expect(limit - 25_000).toBe(0.15 * f.estimated.value)
    expect(actual.result.request.generation?.maxTokens).toBe(limit)
    expect(actual.compiled.body).toMatchObject({ max_completion_tokens: limit })
    expect(f.notified).toEqual([actual.result.request])
    expect(f.notified[0]).toBe(actual.result.request)
    expect(actual.result.request.messages).toBe(f.projected[0]!.messages)
    expect(actual.result.request.system).toBe(f.projected[0]!.system)
    expect(actual.result.request).toBeInstanceOf(LLMRequest)
    expect(actual.result.request.generation).toBeInstanceOf(GenerationOptions)
    expect(actual.result.event.options.maxTokens).toBe(25_000)
    expect(actual.result.rerender).toBeUndefined()
  }),
)

it.effect("Q-AU2 raises the unchanged default to a higher owner fit", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    f.estimated.value = 800_000
    f.projection.figure = 100
    const actual = yield* f.prepare()
    expect(f.projected[0]!.generation?.maxTokens).toBe(70_000)
    expect(actual.result.request.generation?.maxTokens).toBe(256_000)
    expect(actual.compiled.body).toMatchObject({ max_completion_tokens: 256_000 })
    expect(f.notified[0]).toBe(actual.result.request)
  }),
)

for (const sample of [
  { name: "hook-lowered", override: 20_000, expected: 20_000 },
  { name: "hook-lowered further", override: 20_000, figure: 975_000, expected: 15_000 },
  { name: "hook-raised", override: 50_000, expected: 40_000 },
  { name: "carried exactly equal to fitted", fit: { maxTokens: 25_000 }, expected: 25_000 },
  { name: "carried above owner fit", fit: { maxTokens: 50_000 }, expected: 40_000 },
  { name: "hook-removed", override: "remove" as const, expected: undefined },
  { name: "carried removal", fit: { maxTokens: undefined }, expected: undefined },
  { name: "accepted exactly-equal hook", override: 25_000, expected: 40_000 },
])
  it.effect(`Q-AU2 preserves ${sample.name} semantics`, () =>
    Effect.gen(function* () {
      const f = yield* ordinary(sample.override)
      f.projection.figure = sample.figure ?? f.projection.figure
      const actual = yield* f.prepare("primary", sample.fit)
      const current =
        sample.override !== undefined
          ? sample.override === "remove"
            ? undefined
            : sample.override
          : sample.fit !== undefined
            ? sample.fit.maxTokens
            : 25_000
      expect(f.projected[0]!.generation?.maxTokens).toBe(current)
      expect(actual.result.event.options.maxTokens).toBe(current)
      expect(actual.result.request.generation?.maxTokens).toBe(sample.expected)
      expect(f.notified[0]).toBe(actual.result.request)
      if (sample.expected !== undefined)
        expect(actual.compiled.body).toMatchObject({ max_completion_tokens: sample.expected })
      if (sample.expected === undefined)
        expect(JSON.parse(JSON.stringify(actual.compiled.body))).not.toHaveProperty("max_completion_tokens")
    }),
  )

for (const sample of [
  { name: "no owner", owner: false },
  { name: "zero", figure: 0 },
  { name: "no answer despite cached figure", unavailable: true },
  { name: "compaction", kind: "compaction" as const },
])
  it.effect(`Q-AU2 ordinary-text ${sample.name} keeps stock request and compiler bytes`, () =>
    Effect.gen(function* () {
      const f = yield* ordinary(undefined, sample.owner ?? true)
      f.projection.figure = sample.figure ?? f.projection.figure
      f.projection.unavailable = sample.unavailable ?? false
      if (sample.unavailable) yield* f.figures.set(f.id, { figure: 950_000, limit: 1_000_000, status: "active" })
      const stock = yield* f.prepare(sample.kind ?? "primary", undefined, false)
      const actual = yield* f.prepare(sample.kind ?? "primary")
      expect(JSON.stringify(actual.result.request)).toBe(JSON.stringify(stock.result.request))
      expect(JSON.stringify(actual.compiled.body)).toBe(JSON.stringify(stock.compiled.body))
    }),
  )

for (const sample of [
  { name: "32K fallback", context: 50_000, output: 0, estimate: 16_000, fitted: 31_100, requested: 32_000 },
  { name: "256K maximum", context: 350_000, output: 500_000, estimate: 90_000, fitted: 243_000, requested: 256_000 },
])
  it.effect(`Q-AU2 default replacement obeys the ${sample.name}`, () =>
    Effect.gen(function* () {
      const target = SessionRunnerModel.resolved(model.model, {
        capabilities: model.capabilities,
        cost: [],
        limit: { context: sample.context, output: sample.output },
      })
      const f = yield* ordinary(undefined, true, target)
      f.text.value = "word ".repeat((sample.estimate * 4) / 5)
      f.estimated.value = f.text.value.length / 4
      f.measured.value = 0
      f.projection.figure = sample.estimate
      const actual = yield* f.prepare()
      expect(f.projected[0]!.generation?.maxTokens).toBe(sample.fitted)
      expect(Math.floor(sample.context * 0.99) - sample.estimate).toBeGreaterThan(sample.requested)
      expect(actual.result.request.generation?.maxTokens).toBe(sample.requested)
      expect(actual.compiled.body).toMatchObject({ max_completion_tokens: sample.requested })
      expect(f.notified[0]).toBe(actual.result.request)
    }),
  )

it.effect("Q-AU2 keeps an effective Venice wire cap when generation rises past it", () =>
  Effect.gen(function* () {
    const target = SessionRunnerModel.resolved(
      Venice.model("synthetic", { apiKey: "synthetic", maxCompletionTokens: 12_000 }),
      { capabilities: model.capabilities, cost: [], limit: { context: 100_000, output: 32_000 } },
    )
    const f = yield* ordinary(undefined, true, target)
    f.text.value = "word ".repeat(12_800)
    f.estimated.value = f.text.value.length / 4
    f.measured.value = 70_000
    f.projection.figure = 86_000
    const actual = yield* f.prepare()
    expect(f.projected[0]!.generation?.maxTokens).toBe(10_600)
    expect(actual.result.request.generation?.maxTokens).toBe(13_000)
    expect(actual.compiled.body).toMatchObject({ max_completion_tokens: 12_000 })
    expect(f.notified[0]).toBe(actual.result.request)
  }),
)

it.effect("Q-AU2 floor reload replaces the new default without carrying the old owner fit", () =>
  Effect.gen(function* () {
    const f = yield* ordinary()
    f.projection.overTrigger = true
    const first = yield* f.prepare()
    expect(first.result.rerender?.floor.accepted).toBe("commit")
    expect(first.result.rerender?.fit).toBeUndefined()
    expect(first.result.request.generation?.maxTokens).toBe(25_000)
    expect(f.notified).toEqual([])
    f.text.value = "word ".repeat(72_000)
    f.estimated.value = f.text.value.length / 4
    f.projection.figure = 940_000
    f.projection.overTrigger = false
    const second = yield* f.prepare("primary", first.result.rerender?.fit)
    expect(f.projected).toHaveLength(2)
    expect(f.projected[1]!.generation?.maxTokens).toBe(36_500)
    expect(second.result.request.generation?.maxTokens).toBe(50_000)
    expect(second.compiled.body).toMatchObject({ max_completion_tokens: 50_000 })
    expect(f.notified).toEqual([second.result.request])
    expect(f.notified[0]).toBe(second.result.request)
    expect(second.result.rerender).toBeUndefined()
  }),
)

it.effect("Q-AX separate output raises the default to the requested 65,536 before prepared and compilation", () =>
  Effect.gen(function* () {
    const f = yield* separate()
    const actual = yield* f.prepare()
    expect(f.projection.figure).toBe(1_030_000)
    expect(f.projected[0]!.generation?.maxTokens).toBe(23_090)
    expect(
      SessionModelRequest.outputLimit(independent.limit, { measured: f.projection.figure, estimated: 0 }, 0.01),
    ).toBe(8_090)
    expect(actual.result.request.generation?.maxTokens).toBe(65_536)
    expect(actual.compiled.body).toMatchObject({ max_completion_tokens: 65_536 })
    expect(f.notified[0]).toBe(actual.result.request)
    expect(actual.result.event.options.maxTokens).toBe(23_090)
    expect(actual.result.request.messages).toBe(f.projected[0]!.messages)
    expect(actual.result.rerender).toBeUndefined()
  }),
)

for (const sample of [
  { name: "hook-lowered", override: 20_000, expected: 20_000 },
  { name: "hook-raised", override: 100_000, expected: 65_536 },
  { name: "carried equal to fitted", fit: { maxTokens: 23_090 }, expected: 23_090 },
  { name: "carried below requested", fit: { maxTokens: 10_000 }, expected: 10_000 },
  { name: "carried above requested", fit: { maxTokens: 100_000 }, expected: 65_536 },
  { name: "hook removal", override: "remove" as const, expected: undefined },
  { name: "carried removal", fit: { maxTokens: undefined }, expected: undefined },
])
  it.effect(`Q-AX separate output preserves ${sample.name} protection`, () =>
    Effect.gen(function* () {
      const f = yield* separate(sample.override)
      const actual = yield* f.prepare("primary", sample.fit)
      expect(actual.result.request.generation?.maxTokens).toBe(sample.expected)
      expect(f.notified[0]).toBe(actual.result.request)
      if (sample.expected !== undefined)
        expect(actual.compiled.body).toMatchObject({ max_completion_tokens: sample.expected })
      if (sample.expected === undefined)
        expect(JSON.parse(JSON.stringify(actual.compiled.body))).not.toHaveProperty("max_completion_tokens")
    }),
  )

for (const sample of [
  { name: "zero", figure: 0 },
  { name: "nonfinite", figure: Infinity },
])
  it.effect(`Q-AX separate with a ${sample.name} figure changes no request or compiler bytes`, () =>
    Effect.gen(function* () {
      const f = yield* separate()
      f.projection.figure = sample.figure
      const stock = yield* f.prepare("primary", undefined, false)
      const actual = yield* f.prepare()
      expect(actual.result.request.generation?.maxTokens).toBe(23_090)
      expect(JSON.stringify(actual.result.request)).toBe(JSON.stringify(stock.result.request))
      expect(JSON.stringify(actual.compiled.body)).toBe(JSON.stringify(stock.compiled.body))
    }),
  )

it.effect("Q-AX an absent field keeps the exact Q-AU2 shared-window envelope and compiler bytes", () =>
  Effect.gen(function* () {
    const f = yield* separate()
    f.projection.outputBudget = undefined
    const actual = yield* f.prepare()
    const expected = LLMRequest.update(f.projected[0]!, {
      generation: new GenerationOptions({ ...f.projected[0]!.generation, maxTokens: 8_090 }),
    })
    expect(actual.result.request.generation?.maxTokens).toBe(8_090)
    expect(JSON.stringify(actual.result.request)).toBe(JSON.stringify(expected))
    expect(JSON.stringify(actual.compiled.body)).toBe(JSON.stringify((yield* compileRequest(expected)).body))
    expect(f.notified[0]).toBe(actual.result.request)
  }),
)

for (const kind of ["compaction", "title", "generate"] as const)
  it.effect(`Q-AX separate output leaves ${kind} request and compiler bytes unchanged`, () =>
    Effect.gen(function* () {
      const f = yield* separate()
      const stock = yield* f.prepare(kind, undefined, false)
      const actual = yield* f.prepare(kind)
      expect(JSON.stringify(actual.result.request)).toBe(JSON.stringify(stock.result.request))
      expect(JSON.stringify(actual.compiled.body)).toBe(JSON.stringify(stock.compiled.body))
      expect(f.projected).toEqual([])
      expect(f.notified).toEqual([])
    }),
  )

it.effect("Q-AX no owner keeps the stock request and compiler bytes", () =>
  Effect.gen(function* () {
    const f = yield* separate(undefined, false)
    const stock = yield* f.prepare("primary", undefined, false)
    const actual = yield* f.prepare()
    expect(JSON.stringify(actual.result.request)).toBe(JSON.stringify(stock.result.request))
    expect(JSON.stringify(actual.compiled.body)).toBe(JSON.stringify(stock.compiled.body))
    expect(f.projected).toEqual([])
  }),
)

for (const sample of [
  { name: "32K fallback", context: 50_000, output: 0, estimate: 16_000, requested: 32_000 },
  { name: "256K maximum", context: 350_000, output: 500_000, estimate: 90_000, requested: 256_000 },
])
  it.effect(`Q-AX separate output obeys the requested ${sample.name}`, () =>
    Effect.gen(function* () {
      const target = SessionRunnerModel.resolved(model.model, {
        capabilities: model.capabilities,
        cost: [],
        limit: { context: sample.context, output: sample.output },
      })
      const f = yield* separate(undefined, true, target)
      f.text.value = "word ".repeat((sample.estimate * 4) / 5)
      f.estimated.value = f.text.value.length / 4
      f.measured.value = 0
      const actual = yield* f.prepare()
      expect(actual.result.request.generation?.maxTokens).toBe(sample.requested)
      expect(actual.compiled.body).toMatchObject({ max_completion_tokens: sample.requested })
      expect(f.notified[0]).toBe(actual.result.request)
    }),
  )
