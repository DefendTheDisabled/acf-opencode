import { expect } from "bun:test"
import { ai, LanguageModel, LLMEvent } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols"
import { TestLLM } from "@opencode/ai/testing"
import type { SessionTextCompleted } from "@opencode/plugin/effect/session"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { EventTable } from "@opencode/core/event/sql"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginPromise } from "@opencode/core/plugin/promise"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStep } from "@opencode/core/session/runner/step"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { Snapshot } from "@opencode/core/snapshot"
import { ToolOutput } from "@opencode/core/tool-output"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { eq } from "drizzle-orm"
import { Deferred, Effect, Exit, Fiber, Layer, Stream } from "effect"
import { host } from "./plugin/host"
import { testEffect } from "./lib/effect"

const it = testEffect(
  Layer.merge(
    AppNodeBuilder.build(
      LayerNode.group([Database.node, Bus.node, SessionProjector.node, ToolOutput.node, PluginHooks.node]),
      [Bus.node.replace(Bus.configured({ persist: true }))],
    ),
    TestLLM.testLayer(),
  ),
)
const proof = { signature: "provider-proof" }
const key = OpenAIChat.route.providerMetadataKey ?? "test"
const events = (end = true, two = false) => [
  LLMEvent.textStart({ id: "a" }),
  LLMEvent.textDelta({ id: "a", text: "answer [marker]", providerMetadata: { [key]: proof } }),
  ...(end ? [LLMEvent.textEnd({ id: "a" })] : []),
  ...(two
    ? [LLMEvent.textStart({ id: "b" }), LLMEvent.textDelta({ id: "b", text: "second" }), LLMEvent.textEnd({ id: "b" })]
    : []),
]
const fixture = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  const hooks = yield* PluginHooks.Service
  const llm = yield* TestLLM.Test
  const sessionID = Session.ID.create()
  const assistantMessageID = SessionMessage.ID.create()
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .run()
  yield* db
    .insert(SessionTable)
    .values({ id: sessionID, project_id: Project.ID.global, slug: "text", directory: "/project", version: "test" })
    .run()
  const steps = yield* SessionStep.make.pipe(
    Effect.provide(
      Layer.mock(Snapshot.Service)({
        scopeKey: sessionID,
        isEnabled: () => false,
        capture: () => Effect.succeed(undefined),
        files: () => Effect.succeed([]),
      }),
    ),
  )
  const model = SessionRunnerModel.resolved(
    LanguageModel.make({ id: "model", provider: "test", route: OpenAIChat.route }),
    {
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      limit: { context: 100_000, output: 1_000 },
      cost: [],
    },
  )
  const state = { ran: 0 }
  const run = steps.attempt({
    isLocationClosed: () => false,
    sessionID,
    assistantMessageID,
    agent: Agent.defaultID,
    model,
    prepared: {
      retry: () => Effect.void,
      request: ai.request({ model: model.model, prompt: "fixture" }),
      options: {},
      executeTool: () =>
        Effect.sync(() => {
          state.ran++
          return { content: [{ type: "text", text: "done" }] }
        }),
    },
    retry: () => Effect.succeed({ retry: false }),
    recoverContinuation: true,
    recoverOverflow: Effect.succeed(false),
  })
  const stored = db
    .select()
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.id, assistantMessageID))
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((row) => {
        if (!row) throw new Error("Missing assistant")
        return SessionHistory.decodeMessageRowSync(row)
      }),
    )
  return { db, hooks, llm, sessionID, assistantMessageID, model, state, run, stored }
})

for (const mode of [
  "none",
  "same",
  "edit",
  "fail",
  "invalid",
  "promise-fail",
  "other-provider",
  "flush",
  "flush-fail",
  "refused",
  "two",
] as const)
  it.effect(`text.completed ${mode}`, () =>
    Effect.gen(function* () {
      const f = yield* fixture
      const seen: SessionTextCompleted[] = []
      const calls: string[] = []
      if (mode === "promise-fail") {
        yield* PluginPromise.fromPromise({
          id: "failed-text",
          setup: async (ctx) => {
            await ctx.session.hook("text.completed", async (event) => {
              seen.push({ ...event })
              event.text = "wrong"
              throw new Error("promise hook failure")
            })
          },
        }).effect(
          host({
            session: { hook: (name, callback, options) => f.hooks.register("session", name, callback, options) },
          }),
        )
      } else if (mode !== "none") {
        yield* f.hooks.register(
          "session",
          "text.completed",
          (event) =>
            Effect.gen(function* () {
              seen.push({ ...event })
              calls.push(`first:${event.ordinal}`)
              if (mode !== "same" && mode !== "other-provider")
                event.text = event.text.replace(" [marker]", "") + (mode === "two" ? ":first" : "")
              if (mode === "invalid") Object.assign(event, { text: 42 })
              if (mode === "fail" || mode === "flush-fail") return yield* Effect.die("hook failure after edit")
            }),
          // T7.10 registers for the matching provider, so the hook is eligible on the step-finish flush path.
          mode === "other-provider"
            ? { providerID: "elsewhere" }
            : mode === "flush-fail"
              ? { providerID: "test" }
              : undefined,
        )
        if (mode === "two")
          yield* f.hooks.register("session", "text.completed", (event) =>
            Effect.sync(() => {
              expect(event.text.endsWith(":first")).toBe(true)
              calls.push(`second:${event.ordinal}`)
              event.text += ":second"
            }),
          )
      }
      yield* f.llm.push(
        TestLLM.complete(
          { reason: { normalized: mode === "refused" ? "content-filter" : "stop" } },
          ...events(mode !== "flush" && mode !== "flush-fail", mode === "two"),
        ),
      )
      const result = yield* f.run.pipe(Effect.exit)
      expect(Exit.isSuccess(result)).toBe(mode !== "refused")
      const row = yield* f.stored
      if (row.type !== "assistant") throw new Error("Not assistant")
      const edited = ["edit", "flush", "refused", "two"].includes(mode)
      expect(row.content[0]).toEqual({
        type: "text",
        text: edited ? `answer${mode === "two" ? ":first:second" : ""}` : "answer [marker]",
        ...(edited ? {} : { native: proof }),
      })
      expect(seen).toHaveLength(mode === "none" || mode === "other-provider" ? 0 : mode === "two" ? 2 : 1)
      if (seen.length)
        expect(seen[0]).toMatchObject({
          sessionID: f.sessionID,
          assistantMessageID: f.assistantMessageID,
          ordinal: 0,
          agent: Agent.defaultID,
          model: f.model.ref,
        })
      if (mode === "two") expect(calls).toEqual(["first:0", "second:0", "first:1", "second:1"])
      const converted = toLLMMessages([row], f.model.ref, key)
      if (mode === "refused") expect(converted).toEqual([])
      if (mode === "edit") {
        expect(JSON.stringify(converted)).toContain('"text":"answer"')
        expect(JSON.stringify(converted)).not.toContain("provider-proof")
      }
      if (mode === "flush-fail") {
        // T7.10: no `text-end` preceded the step finish, so the callback ran on the step-finish flush, edited its
        // draft and then failed. The original text and proof were published once and the step settled normally.
        expect(JSON.stringify(converted)).toContain('"text":"answer [marker]"')
        expect(JSON.stringify(converted)).toContain("provider-proof")
        expect(row.finish).toBe("stop")
        expect(row.error).toBeUndefined()
        const durable = yield* f.db.select().from(EventTable).where(eq(EventTable.aggregate_id, f.sessionID)).all()
        const ended = durable.filter((event) => event.type === "session.text.ended.1")
        expect(ended).toHaveLength(1)
        expect(ended[0].data).toMatchObject({ text: "answer [marker]", native: proof })
        expect(durable.filter((event) => event.type === "session.step.ended.1")).toHaveLength(1)
      }
    }),
  )

it.effect("partial text is stored without calling text.completed", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    const entered = yield* Deferred.make<void>()
    const calls: string[] = []
    yield* f.hooks.register("session", "text.completed", () =>
      Effect.sync(() => {
        calls.push("unexpected")
      }),
    )
    yield* f.llm.push(
      Stream.concat(
        Stream.fromIterable(events(false)),
        Stream.unwrap(Deferred.succeed(entered, undefined).pipe(Effect.as(Stream.never))),
      ),
    )
    const running = yield* f.run.pipe(Effect.forkScoped({ startImmediately: true }))
    yield* Deferred.await(entered)
    yield* Fiber.interrupt(running)
    expect(calls).toEqual([])
    expect(yield* f.stored).toMatchObject({ content: [{ type: "text", text: "answer [marker]", native: proof }] })
  }),
)

it.effect("errored partial text is stored without calling text.completed", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    const calls: string[] = []
    yield* f.hooks.register("session", "text.completed", () =>
      Effect.sync(() => {
        calls.push("unexpected")
      }),
    )
    yield* f.llm.push(Stream.concat(Stream.fromIterable(events(false)), Stream.die("fixture provider failure")))
    expect(Exit.isFailure(yield* f.run.pipe(Effect.exit))).toBe(true)
    expect(calls).toEqual([])
    expect(yield* f.stored).toMatchObject({ content: [{ type: "text", text: "answer [marker]", native: proof }] })
  }),
)

for (const finish of [false, true])
  it.live(`interrupts a text.completed wait at ${finish ? "refused finish flush" : "text-end"}`, () =>
    Effect.gen(function* () {
      const f = yield* fixture
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const calls: number[] = []
      yield* f.hooks.register("session", "text.completed", (event) =>
        Effect.gen(function* () {
          calls.push(event.ordinal)
          event.text = "wrong"
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(release)
        }),
      )
      yield* f.llm.push(
        TestLLM.complete(
          { reason: { normalized: finish ? "content-filter" : "stop" } },
          LLMEvent.toolCall({ id: "held", name: "test", input: { x: 1 } }),
          ...events(!finish),
        ),
      )
      const running = yield* f.run.pipe(Effect.forkScoped({ startImmediately: true }))
      yield* Deferred.await(entered)
      const interrupted = yield* Fiber.interrupt(running).pipe(
        Effect.timeoutOption("1 second"),
        Effect.ensuring(Deferred.succeed(release, undefined)),
      )
      yield* Fiber.await(running)
      expect(interrupted._tag).toBe("Some")
      expect(f.state.ran).toBe(0)
      expect(calls).toEqual([0])
      const row = yield* f.stored
      expect(row).toMatchObject({
        content: [
          { type: "tool", state: { status: "error", error: { type: "tool.not-run" } } },
          { type: "text", text: "answer [marker]", native: proof },
        ],
      })
      if (finish) expect(row).toMatchObject({ finish: "content-filter", error: { type: "provider.content-filter" } })
      const ended = yield* f.db.select().from(EventTable).where(eq(EventTable.aggregate_id, f.sessionID)).all()
      expect(ended.filter((event) => event.type === "session.text.ended.1")).toHaveLength(1)
    }),
  )
