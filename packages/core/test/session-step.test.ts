import { expect } from "bun:test"
import { ai, AIError, LanguageModel, LLMEvent, TransportError } from "@opencode/ai/effect"
import { AnthropicMessages } from "@opencode/ai/protocols"
import { OpenAIChat } from "@opencode/ai/protocols/openai-chat"
import { LLMClient, RequestExecutor } from "@opencode/ai/route"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { EventTable } from "@opencode/core/event/sql"
import { Project } from "@opencode/core/project"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath, RelativePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStep } from "@opencode/core/session/runner/step"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { Snapshot } from "@opencode/core/snapshot"
import { ToolOutput } from "@opencode/core/tool-output"
import { Money } from "@opencode/schema/money"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { asc, eq } from "drizzle-orm"
import { Deferred, Effect, Exit, Fiber, Layer, Option, Stream } from "effect"
import { HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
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

for (const failed of [false, true])
  it.effect(
    failed
      ? "known snapshot failure is durable while the provider is silent"
      : "RecoverFull does not wait for a healthy pending capture or publish Started",
    () =>
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        const bus = yield* Bus.Service
        const llm = yield* TestLLM.Test
        const sessionID = Session.ID.create()
        const assistantMessageID = SessionMessage.ID.create()
        const capturing = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const published = yield* Deferred.make<void>()
        const provider = yield* Deferred.make<void>()
        yield* db
          .insert(ProjectTable)
          .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
          .run()
        yield* db
          .insert(SessionTable)
          .values({
            id: sessionID,
            project_id: Project.ID.global,
            slug: "step",
            directory: "/project",
            version: "test",
          })
          .run()
        yield* bus.subscribe([SessionEvent.Step.Started]).pipe(
          Stream.filter((event) => event.data.sessionID === sessionID),
          Stream.take(1),
          Stream.runForEach(() => Deferred.succeed(published, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        )
        const steps = yield* SessionStep.make.pipe(
          Effect.provide(
            Layer.mock(Snapshot.Service)({
              scopeKey: sessionID,
              isEnabled: () => true,
              capture: () =>
                Deferred.succeed(capturing, undefined).pipe(
                  Effect.andThen(
                    failed
                      ? Effect.fail(
                          new Snapshot.Error({
                            operation: "capture",
                            code: "refresh",
                            message: "fixture capture failure",
                          }),
                        )
                      : Deferred.await(release).pipe(Effect.as(Snapshot.ID.make("before"))),
                  ),
                ),
              files: () => Effect.succeed([]),
            }),
          ),
        )
        const model = SessionRunnerModel.resolved(
          LanguageModel.make({ id: "test-model", provider: "test", route: OpenAIChat.route }),
          {
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            limit: { context: 100_000, output: 1_000 },
            cost: [],
          },
        )
        yield* llm.push(
          failed
            ? TestLLM.hangAfter()
            : Stream.unwrap(
                Deferred.await(capturing).pipe(
                  Effect.as(
                    TestLLM.failAfter(
                      new AIError({
                        reason: new TransportError({
                          message: "Continuation rejected",
                          transport: "websocket",
                          operation: "read",
                          phase: "receive",
                          delivery: "rejected",
                          recovery: "retry-full",
                        }),
                      }),
                    ),
                  ),
                ),
              ).pipe(Stream.ensuring(Deferred.succeed(provider, undefined))),
        )
        const running = yield* steps
          .attempt({
            isLocationClosed: () => false,
            sessionID,
            assistantMessageID,
            agent: Agent.defaultID,
            model,
            prepared: {
              retry: () => Effect.void,
              request: ai.request({ model: model.model, prompt: "Fixture" }),
              options: {},
              executeTool: () => Effect.die("No tool expected"),
            },
            retry: () => Effect.succeed({ retry: false }),
            recoverContinuation: true,
            recoverOverflow: Effect.succeed(false),
          })
          .pipe(Effect.forkScoped({ startImmediately: true }))
        if (failed) {
          yield* Deferred.await(published)
          const row = yield* db
            .select()
            .from(SessionMessageTable)
            .where(eq(SessionMessageTable.id, assistantMessageID))
            .get()
          expect(row?.data).toMatchObject({
            snapshotCoverage: { status: "uncovered" },
            snapshotNotice: { notice: "first", acknowledge: true },
          })
          expect(running.pollUnsafe()).toBeUndefined()
          yield* Fiber.interrupt(running)
          return
        }
        // Time out only the observer, not the attempt: old code waits in its masked region. Release it
        // before asserting, so a natural RED cannot strand that fiber during fixture disposal.
        const observed = yield* Fiber.await(running).pipe(
          Effect.timeoutOption("1 second"),
          Effect.forkChild({ startImmediately: true }),
        )
        yield* Deferred.await(provider)
        yield* TestClock.adjust("1 second")
        const completed = yield* Fiber.join(observed)
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.await(running)
        expect(completed).toEqual(Option.some(Exit.succeed(SessionStep.Outcome.RecoverFull())))
        expect(
          yield* db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, assistantMessageID)).get(),
        ).toBeUndefined()
        expect(yield* llm.requests()).toHaveLength(1)
      }),
  )

for (const snapshotFailure of ["none", "start", "end", "files"] as const)
  for (const fixture of [
    { finish: "stop", toolChoice: undefined },
    { finish: "content-filter", toolChoice: undefined },
    { finish: "stop", toolChoice: "none" },
  ] as const) {
    it.effect(
      `settles ${fixture.finish} with tool choice ${fixture.toolChoice ?? "default"}, snapshot ${snapshotFailure}`,
      () =>
        Effect.gen(function* () {
          const db = (yield* Database.Service).db
          const llm = yield* TestLLM.Test
          const sessionID = Session.ID.create()
          const assistantMessageID = SessionMessage.ID.create()
          const start = Snapshot.ID.make("before")
          const end = Snapshot.ID.make("after")
          const files = [RelativePath.make("changed.ts")]
          let captures = 0
          let entered = 0
          let executions = 0
          // G-11: each snapshot records how many tool bodies had started and finished, and which tool events were
          // already stored, when it was taken. The start snapshot first yields, so anything running concurrently
          // with it (an admission, a body) would be visible.
          const order: string[] = []
          const toolEvents = db
            .select({ type: EventTable.type })
            .from(EventTable)
            .where(eq(EventTable.aggregate_id, sessionID))
            .orderBy(asc(EventTable.seq))
            .all()
            .pipe(
              Effect.orDie,
              Effect.map((rows) => rows.flatMap((row) => (row.type.startsWith("session.tool.") ? [row.type] : []))),
            )
          const steps = yield* SessionStep.make.pipe(
            Effect.provide(
              Layer.mock(Snapshot.Service)({
                scopeKey: sessionID,
                isEnabled: () => true,
                capture: () =>
                  Effect.gen(function* () {
                    if (captures === 0) for (let index = 0; index < 20; index++) yield* Effect.yieldNow
                    const stored = yield* toolEvents
                    order.push(`capture:${entered}/${executions}:${stored.join(",")}`)
                    const index = captures++
                    if ((snapshotFailure === "start" && index === 0) || (snapshotFailure === "end" && index === 1))
                      return yield* new Snapshot.Error({
                        operation: "capture",
                        code: "refresh",
                        message: "fixture capture failure",
                      })
                    return index === 0 ? start : end
                  }),
                files: (input) => {
                  expect(input).toEqual({ from: start, to: end })
                  return snapshotFailure === "files"
                    ? Effect.fail(new Snapshot.Error({ operation: "files", message: "fixture comparison failure" }))
                    : Effect.succeed(files)
                },
              }),
            ),
          )
          yield* db
            .insert(ProjectTable)
            .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
            .run()
          yield* db
            .insert(SessionTable)
            .values({
              id: sessionID,
              project_id: Project.ID.global,
              slug: "step",
              directory: "/project",
              version: "test",
            })
            .run()
          const model = SessionRunnerModel.resolved(
            LanguageModel.make({ id: "test-model", provider: "test", route: OpenAIChat.route }),
            {
              capabilities: { tools: true, input: ["text"], output: ["text"] },
              limit: { context: 100_000, output: 1_000 },
              cost: [
                {
                  input: Money.USDPerMillionTokens.make(1),
                  output: Money.USDPerMillionTokens.make(2),
                  cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
                },
              ],
            },
          )
          yield* llm.push(
            TestLLM.complete(
              {
                reason: { normalized: fixture.finish },
                usage: {
                  inputTokens: 15,
                  outputTokens: 6,
                  nonCachedInputTokens: 10,
                  cacheReadInputTokens: 3,
                  cacheWriteInputTokens: 2,
                  reasoningTokens: 2,
                },
              },
              LLMEvent.toolCall({ id: "call-test", name: "test", input: {} }),
            ),
          )
          const result = yield* steps
            .attempt({
              isLocationClosed: () => false,
              sessionID,
              assistantMessageID,
              agent: Agent.defaultID,
              model,
              prepared: {
                retry: () => Effect.void,
                request: ai.request({ model: model.model, prompt: "Run one tool", toolChoice: fixture.toolChoice }),
                options: {},
                // Yields before finishing, so a snapshot taken without waiting for the tool would see it unfinished.
                executeTool: () =>
                  Effect.gen(function* () {
                    entered++
                    const admitted = yield* db
                      .select()
                      .from(SessionMessageTable)
                      .where(eq(SessionMessageTable.id, assistantMessageID))
                      .get()
                      .pipe(Effect.orDie)
                    if (snapshotFailure === "start")
                      expect(admitted?.data).toHaveProperty("snapshotCoverage", { status: "uncovered" })
                    if (snapshotFailure !== "start") expect(admitted?.data).not.toHaveProperty("snapshotCoverage")
                    for (let index = 0; index < 20; index++) yield* Effect.yieldNow
                    executions++
                    return { content: [{ type: "text" as const, text: "Completed tool" }] }
                  }),
              },
              retry: (_cause, _error, retry) =>
                Effect.succeed(retry ? { retry: true, attempt: 2, delay: 0 } : { retry: false }),
              recoverContinuation: true,
              recoverOverflow: Effect.succeed(false),
            })
            .pipe(Effect.exit)
          expect(Exit.isSuccess(result)).toBe(fixture.finish === "stop")
          // CP-ocp-053 gate: a call runs only from an accepted response, so a content-filter finish runs nothing.
          const ran = fixture.finish === "stop" && fixture.toolChoice !== "none"
          // G-11: the start snapshot precedes every admission; the end snapshot follows the call's terminal record.
          expect(order[0]).toBe("capture:0/0:")
          expect(order).toHaveLength(2)
          const received = "session.tool.input.started.1,session.tool.input.ended.1"
          expect(order[1]).toBe(
            fixture.finish === "content-filter"
              ? `capture:0/0:${received},session.tool.failed.2`
              : `capture:${ran ? "1/1" : "0/0"}:${received},session.tool.called.1,session.tool.${ran ? "success" : "failed"}.2`,
          )
          expect(executions).toBe(ran ? 1 : 0)
          if (Exit.isSuccess(result))
            expect(result.value).toEqual(
              SessionStep.Outcome.Completed({ needsContinuation: fixture.toolChoice !== "none" }),
            )
          expect(yield* llm.requests()).toHaveLength(1)
          expect(captures).toBe(2)
          const message = yield* db
            .select()
            .from(SessionMessageTable)
            .where(eq(SessionMessageTable.id, assistantMessageID))
            .get()
          // G-10: on the last allowed step an admitted call still returns upstream's disabled-tools error.
          if (fixture.toolChoice === "none")
            expect(message?.data).toMatchObject({
              content: [
                {
                  type: "tool",
                  state: { status: "error", error: { message: "Tools are disabled after the maximum agent steps" } },
                },
              ],
            })
          expect(message?.data).toMatchObject({
            finish: fixture.finish,
            tokens: { input: 10, output: 4, reasoning: 2, cache: { read: 3, write: 2 } },
            snapshot: {
              ...(snapshotFailure === "start" ? {} : { start }),
              ...(snapshotFailure === "end" ? {} : { end }),
            },
            snapshotCoverage: { status: snapshotFailure === "none" ? "covered" : "uncovered" },
            content: [{ type: "tool", state: { status: ran ? "completed" : "error" } }],
          })
          if (snapshotFailure === "none") expect(message?.data).toHaveProperty("snapshot.files", files)
          if (snapshotFailure !== "none") expect(message?.data).not.toHaveProperty("snapshot.files")
          expect(message?.data).toHaveProperty("cost", expect.closeTo(0.0000233, 10))
          const events = yield* db
            .select({ type: EventTable.type })
            .from(EventTable)
            .where(eq(EventTable.aggregate_id, sessionID))
            .orderBy(asc(EventTable.seq))
            .all()
          const types = events.map((event) => event.type)
          const terminal = fixture.finish === "stop" ? "session.step.ended.1" : "session.step.failed.1"
          expect(types.filter((type) => type === "session.step.streamed.1")).toHaveLength(1)
          expect(types.filter((type) => type === terminal)).toHaveLength(1)
          expect(types.indexOf("session.step.streamed.1")).toBeLessThan(types.indexOf(terminal))
          expect(types.indexOf(ran ? "session.tool.success.2" : "session.tool.failed.2")).toBeLessThan(
            types.indexOf(terminal),
          )
        }),
    )
  }

// CP-ocp-053 audit I1: the refusal decision runs interruptibly, but an interrupted decision must still store the
// content-filter failure, or the refused content would stay in the conversation and be sent again. Paired with a
// decision that completes, which stores the amended failure and returns Refused.
for (const fixture of [{ interrupt: true }, { interrupt: false }] as const) {
  it.effect(`stores the refusal when its decision is ${fixture.interrupt ? "interrupted" : "completed"}`, () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const llm = yield* TestLLM.Test
      const sessionID = Session.ID.create()
      const assistantMessageID = SessionMessage.ID.create()
      const start = Snapshot.ID.make("before")
      const end = Snapshot.ID.make("after")
      let captures = 0
      let executions = 0
      const steps = yield* SessionStep.make.pipe(
        Effect.provide(
          Layer.mock(Snapshot.Service)({
            capture: () => Effect.sync(() => (captures++ === 0 ? start : end)),
            scopeKey: sessionID,
            isEnabled: () => true,
            files: () => Effect.succeed([]),
          }),
        ),
      )
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .run()
      yield* db
        .insert(SessionTable)
        .values({ id: sessionID, project_id: Project.ID.global, slug: "step", directory: "/project", version: "test" })
        .run()
      const model = SessionRunnerModel.resolved(
        LanguageModel.make({ id: "test-model", provider: "test", route: OpenAIChat.route }),
        {
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          limit: { context: 100_000, output: 1_000 },
          cost: [
            {
              input: Money.USDPerMillionTokens.make(1),
              output: Money.USDPerMillionTokens.make(2),
              cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
            },
          ],
        },
      )
      yield* llm.push(
        TestLLM.complete(
          { reason: { normalized: "content-filter", category: "cyber" } },
          LLMEvent.textStart({ id: "text-refused" }),
          LLMEvent.textDelta({ id: "text-refused", text: "Refused text" }),
          LLMEvent.textEnd({ id: "text-refused" }),
          LLMEvent.toolCall({ id: "call-test", name: "test", input: { path: "a.ts" } }),
        ),
      )
      const entered = yield* Deferred.make<void>()
      const attempt = yield* steps
        .attempt({
          isLocationClosed: () => false,
          sessionID,
          assistantMessageID,
          agent: Agent.defaultID,
          model,
          prepared: {
            retry: () => Effect.void,
            request: ai.request({ model: model.model, prompt: "Run one tool" }),
            options: {},
            executeTool: () =>
              Effect.sync(() => {
                executions++
                return { content: [{ type: "text", text: "Completed tool" }] }
              }),
          },
          retry: () => Effect.succeed({ retry: false }),
          refusal: (finish) =>
            fixture.interrupt
              ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.succeed({ error: { ...finish.error, message: "Amended" }, action: "retry" as const }),
          recoverContinuation: true,
          recoverOverflow: Effect.succeed(false),
        })
        .pipe(Effect.forkScoped({ startImmediately: true }))
      if (fixture.interrupt) {
        yield* Deferred.await(entered)
        yield* Fiber.interrupt(attempt)
      }
      const result = yield* Fiber.await(attempt)
      if (fixture.interrupt) expect(Exit.hasInterrupts(result)).toBe(true)
      else expect(result).toEqual(Exit.succeed(SessionStep.Outcome.Refused({ action: "retry" })))
      expect(executions).toBe(0)
      const message = yield* db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.id, assistantMessageID))
        .get()
      // The stored finish is what excludes the refused content from every later request.
      expect(message?.data).toMatchObject({
        finish: "content-filter",
        content: [{ type: "text" }, { type: "tool", state: { status: "error", error: { type: "tool.not-run" } } }],
      })
      if (!fixture.interrupt) expect(message?.data).toMatchObject({ error: { message: "Amended" } })
      const types = (yield* db
        .select({ type: EventTable.type })
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, sessionID))
        .orderBy(asc(EventTable.seq))
        .all()).map((event) => event.type)
      expect(types.filter((type) => type === "session.step.failed.1")).toHaveLength(1)
      expect(types.filter((type) => type === "session.tool.failed.2")).toHaveLength(1)
    }),
  )
}

it.effect("records the cost the endpoint reports instead of the catalog price", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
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
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({ id: sessionID, project_id: Project.ID.global, slug: "step", directory: "/project", version: "test" })
      .run()
    const model = SessionRunnerModel.resolved(
      LanguageModel.make({ id: "test-model", provider: "test", route: OpenAIChat.route }),
      {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        limit: { context: 100_000, output: 1_000 },
        cost: [
          {
            input: Money.USDPerMillionTokens.make(1),
            output: Money.USDPerMillionTokens.make(2),
            cache: { read: Money.USDPerMillionTokens.zero, write: Money.USDPerMillionTokens.zero },
          },
        ],
      },
    )
    yield* llm.push(
      TestLLM.complete({
        reason: { normalized: "stop" },
        usage: { inputTokens: 10, outputTokens: 4, nonCachedInputTokens: 10, cost: 0 },
      }),
    )
    yield* steps.attempt({
      isLocationClosed: () => false,
      sessionID,
      assistantMessageID,
      agent: Agent.defaultID,
      model,
      prepared: {
        retry: () => Effect.void,
        request: ai.request({ model: model.model, prompt: "Hello" }),
        options: {},
        executeTool: () => Effect.die("no tools"),
      },
      retry: () => Effect.succeed({ retry: false }),
      recoverContinuation: true,
      recoverOverflow: Effect.succeed(false),
    })

    const message = yield* db
      .select()
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.id, assistantMessageID))
      .get()
    expect(message?.data).toMatchObject({ finish: "stop", cost: 0 })
    expect(yield* db.select().from(SessionTable).where(eq(SessionTable.id, sessionID)).get()).toMatchObject({ cost: 0 })
  }),
)

it.effect("persists Anthropic input transformations as step-native data only when reported", () =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const db = database.db
    const sessionID = Session.ID.create()
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({ id: sessionID, project_id: Project.ID.global, slug: "step", directory: "/project", version: "test" })
      .run()
    const model = SessionRunnerModel.resolved(
      LanguageModel.make({ id: "claude-opus-5-5", provider: "test", route: AnthropicMessages.route }),
      {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        limit: { context: 100_000, output: 1_000 },
        cost: [],
      },
    )
    const transformations = [
      { type: "thinking_dropped", path: "messages.1.content.0", reason: "prefix_binding_mismatch" },
      { future: { details: [true, null] } },
      { type: "thinking_dropped", path: "messages.3.content.2", reason: "model_binding_mismatch" },
      {},
    ]
    const stored = yield* Effect.forEach([transformations, undefined], (reported) =>
      Effect.gen(function* () {
        const body = [
          {
            type: "message_start",
            message: { usage: { input_tokens: 5, output_tokens: 0 }, input_transformations: reported },
          },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "Answer" } },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
          { type: "message_stop" },
        ]
          .map((event) => `data: ${JSON.stringify(event)}\n\n`)
          .join("")
        const executor = Layer.succeed(RequestExecutor.Service, {
          execute: (request) =>
            Effect.sync(() =>
              HttpClientResponse.fromWeb(
                request,
                new Response(body, { headers: { "content-type": "text/event-stream" } }),
              ),
            ),
        })
        const steps = yield* SessionStep.make.pipe(
          Effect.provide(Snapshot.noopLayer),
          Effect.provide(LLMClient.layer.pipe(Layer.provide(executor))),
        )
        const assistantMessageID = SessionMessage.ID.create()
        const outcome = yield* steps.attempt({
          isLocationClosed: () => false,
          sessionID,
          assistantMessageID,
          agent: Agent.defaultID,
          model,
          prepared: {
            retry: () => Effect.void,
            request: ai.request({ model: model.model, prompt: "Fixture" }),
            options: {},
            executeTool: () => Effect.die("No tool expected"),
          },
          retry: () => Effect.succeed({ retry: false }),
          recoverContinuation: true,
          recoverOverflow: Effect.succeed(false),
        })
        expect(outcome).toEqual(SessionStep.Outcome.Completed({ needsContinuation: false }))
        const row = yield* db
          .select()
          .from(SessionMessageTable)
          .where(eq(SessionMessageTable.id, assistantMessageID))
          .get()
        expect(row?.type).toBe("assistant")
        expect(row?.data).toMatchObject({ finish: "stop", content: [{ type: "text", text: "Answer" }] })
        return row?.data
      }),
    )
    expect(stored[1]).not.toHaveProperty("native")
    expect(stored[0]).toHaveProperty("native", { inputTransformations: transformations })
  }),
)
