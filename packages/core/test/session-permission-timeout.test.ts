import { expect } from "bun:test"
import { LanguageModel } from "@opencode/ai"
import { OpenAIChat } from "@opencode/ai/protocols/openai-chat"
import { TestLLM } from "@opencode/ai/testing"
import { AcfPermission } from "@opencode/core/acf/permission/plugin"
import { AcfPermissionText } from "@opencode/core/acf/permission/text"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { LocationLifecycle } from "@opencode/core/location-lifecycle"
import { Form } from "@opencode/core/form"
import { Mcp } from "@opencode/core/mcp/index"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginPromise } from "@opencode/core/plugin/promise"
import { ProjectTable } from "@opencode/core/project/sql"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionTable } from "@opencode/core/session/sql"
import { Snapshot } from "@opencode/core/snapshot"
import { Tool } from "@opencode/core/tool"
import { ToolOutput } from "@opencode/core/tool-output"
import { McpTool } from "@opencode/core/tool/mcp"
import { QuestionTool } from "@opencode/core/tool/plugin/question"
import { Document } from "@opencode/schema/config"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { promptLocationNode } from "./fixture/prompt-location"
import { emptyMcp } from "./fixture/mcp"
import { testEffect } from "./lib/effect"
import { makePluginRunnerTestLayer } from "./plugin/fixture"

const model = SessionRunnerModel.resolved(
  LanguageModel.make({ id: "permission-fixture", provider: "test", route: OpenAIChat.route }),
  {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: [],
    limit: { context: 100_000, output: 2_000 },
  },
)
const llm = TestLLM.testLayer()
const layer = makePluginRunnerTestLayer([
  LayerNodePlatform.llmClient.replace(llm),
  SessionRunnerModel.node.replace(
    Layer.succeed(
      SessionRunnerModel.Service,
      SessionRunnerModel.Service.of({
        select: () =>
          Effect.succeed({ info: Model.Info.default(model.ref.providerID, model.ref.id), variant: undefined }),
        resolve: () => Effect.succeed(model),
      }),
    ),
  ),
  Snapshot.node.replace(Snapshot.noopLayer),
  Bus.node.replace(Bus.configured({ persist: true })),
  LocationServiceMap.node.replace(promptLocationNode),
]).pipe(Layer.provideMerge(llm))
const it = testEffect(layer)
const sessionID = Session.ID.make("ses_permission_runner")
const agent = Agent.ID.make("build")
const fresh = { _tag: "Fresh", forced: true } as const

const setup = (timeout: boolean, continued?: boolean) =>
  Effect.gen(function* () {
    const config = yield* Config.Test
    yield* config.setEntries([
      Schema.decodeUnknownSync(Document)({
        type: "document",
        info: {
          ...(timeout ? { permission_timeout: 1 } : {}),
          ...(continued === undefined ? {} : { continue_loop_on_deny: continued }),
        },
      }),
    ])
    const db = (yield* Database.Service).db
    const location = yield* Location.Service
    yield* db
      .insert(ProjectTable)
      .values({ id: location.project.id, worktree: location.directory, sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: location.project.id,
        slug: "permission",
        directory: location.directory,
        title: "Permission fixture",
        version: "test",
        agent,
      })
      .run()
      .pipe(Effect.orDie)
    const agents = yield* Agent.Service
    yield* agents.transform((editor) =>
      editor.update(agent, (entry) => {
        entry.permissions = []
      }),
    )
    const host = yield* PluginHost.make(yield* Plugin.Service, "test")
    yield* AcfPermission.Plugin.effect(host)
    const service = yield* Session.Service
    yield* service.prompt({ sessionID, text: "Run the permission fixture", resume: false })
    const runner = yield* SessionRunner.Service
    return {
      host,
      service,
      runner,
      permission: yield* Permission.Service,
      tools: yield* Tool.Service,
      forms: yield* Form.Service,
      lifecycle: yield* LocationLifecycle.Service,
    }
  })

const requestFor = (id: string) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const ready = yield* Deferred.make<Permission.Request>()
    const stop = yield* bus.listen((event) => {
      if (event.type !== Permission.Event.Asked.type) return Effect.void
      const request = event.data as Permission.Request
      return request.source?.id === id ? Deferred.succeed(ready, request).pipe(Effect.asVoid) : Effect.void
    })
    yield* Effect.addFinalizer(() => stop)
    return Deferred.await(ready)
  })

const modelSaw = (request: unknown, text: string) =>
  expect(JSON.stringify(request)).toContain(JSON.stringify(text).slice(1, -1))

const guarded = (effects: string[]) =>
  Effect.gen(function* () {
    const host = yield* PluginHost.make(yield* Plugin.Service, "test")
    yield* host.tool.transform((editor) =>
      editor.add({
        name: "guarded",
        description: "Native guarded fixture",
        input: Schema.Struct({}),
        options: { codemode: false },
        execute: (_input, context) =>
          host.permission
            .assert({
              sessionID: context.sessionID,
              agent: context.agent,
              action: "probe",
              resources: ["a"],
              source: { type: "tool", messageID: context.messageID, id: context.id },
            })
            .pipe(
              Effect.andThen(
                Effect.sync(() => {
                  effects.push(context.id)
                  return { content: "ran" }
                }),
              ),
            ),
      }),
    )
  })

it.effect("native runner control executes an accepted tool and persists its result", () =>
  Effect.gen(function* () {
    const current = yield* setup(false)
    let effects = 0
    yield* current.tools.transform((editor) =>
      editor.add({
        name: "probe",
        description: "Native runner fixture",
        input: Schema.Struct({}),
        output: Schema.String,
        options: { codemode: false },
        execute: () =>
          Effect.sync(() => {
            effects++
            return { output: "ran", content: "ran" }
          }),
      }),
    )
    const scripted = yield* TestLLM.Test
    yield* scripted.push(TestLLM.toolCall("control", "probe", {}), TestLLM.text("Done", "done"))
    const result = yield* current.runner.drain({ sessionID, at: fresh })
    expect(result._tag).toBe("Complete")
    expect(effects).toBe(1)
    expect(yield* scripted.requests()).toHaveLength(2)
    expect(JSON.stringify(yield* current.service.messages({ sessionID }))).toContain("ran")
  }),
)

for (const mode of ["effect", "promise", "before", "after"] as const) {
  it.effect(`actual runner preserves the full no-reply result from ${mode} permission ingress`, () =>
    Effect.gen(function* () {
      const current = yield* setup(true)
      const effects = { body: 0, after: 0 }
      if (mode === "effect") {
        yield* current.host.tool.transform((editor) =>
          editor.add({
            name: "guarded",
            description: "Effect permission fixture",
            input: Schema.Struct({}),
            output: Schema.String,
            options: { codemode: false },
            execute: (_input, context) =>
              current.host.permission
                .assert({
                  sessionID: context.sessionID,
                  agent: context.agent,
                  action: "probe",
                  resources: ["a"],
                  source: { type: "tool", messageID: context.messageID, id: context.id },
                })
                .pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      effects.body++
                      return { output: "ran", content: "ran" }
                    }),
                  ),
                ),
          }),
        )
      }
      if (mode !== "effect") {
        yield* PluginPromise.fromPromise({
          id: `permission-runner-${mode}`,
          async setup(context) {
            await context.tool.transform((editor) =>
              editor.add({
                name: "guarded",
                description: "Promise permission fixture",
                input: { type: "object", properties: {}, additionalProperties: false },
                options: { codemode: false },
                async execute(_input, tool) {
                  if (mode === "promise")
                    await context.permission.assert({
                      sessionID: tool.sessionID,
                      agent: tool.agent,
                      action: "probe",
                      resources: ["a"],
                      source: { type: "tool", messageID: tool.messageID, id: tool.id },
                    })
                  effects.body++
                  return { content: "ran" }
                },
              }),
            )
            if (mode === "before" || mode === "after") {
              await context.tool.hook(mode === "before" ? "execute.before" : "execute.after", async (event) => {
                if (event.tool !== "guarded") return
                await context.permission.assert({
                  sessionID: event.sessionID,
                  agent: event.agent,
                  action: "probe",
                  resources: ["a"],
                  source: { type: "tool", messageID: event.messageID, id: event.id },
                })
                effects.after++
              })
            }
          },
        }).effect(current.host)
      }
      const asked = yield* requestFor(`call_${mode}`)
      const scripted = yield* TestLLM.Test
      yield* scripted.push(TestLLM.toolCall(`call_${mode}`, "guarded", {}), TestLLM.text("Continue", "done"))
      const running = yield* current.runner.drain({ sessionID, at: fresh }).pipe(Effect.forkScoped)
      const request = yield* Effect.race(
        asked,
        Fiber.await(running).pipe(
          Effect.flatMap((exit) =>
            Effect.die(
              new Error(`Fixture finished without its permission request: ${JSON.stringify({ exit, effects })}`),
            ),
          ),
        ),
      )
      yield* TestClock.adjust(60_000)
      expect((yield* Fiber.join(running))._tag).toBe("Complete")
      expect(effects).toEqual({ body: mode === "after" ? 1 : 0, after: 0 })
      const text = AcfPermissionText.noReply(request, 1, [])
      modelSaw(yield* current.service.messages({ sessionID }), text)
      const requests = yield* scripted.requests()
      expect(requests).toHaveLength(2)
      modelSaw(requests[1], text)
    }),
  )
}

for (const codemode of [false, true]) {
  for (const cancel of [false, true]) {
    it.effect(
      `real MCP ${codemode ? "CodeModeTool" : "direct tool"} ${cancel ? "cancels its native permission wait without an expiry" : "delivers no reply to the next model request"}`,
      () =>
        Effect.gen(function* () {
          const current = yield* setup(true)
          let effects = 0
          const server = Mcp.ServerName.make("fixture")
          // Like the live MCP catalog, reuse tool objects until the catalog changes.
          const catalog: Mcp.Tool[] = [
            {
              server,
              name: "probe",
              description: "MCP permission fixture",
              inputSchema: { type: "object", properties: {} },
              outputSchema: { type: "string" },
              codemode,
            },
          ]
          // The runner graph already constructed this layer with its empty discovery fixture.
          const registered = yield* Layer.build(Layer.fresh(McpTool.layer)).pipe(
            Effect.provideService(
              Mcp.Service,
              Mcp.Service.of({
                ...emptyMcp,
                tools: () => Effect.succeed(catalog),
                callTool: () =>
                  Effect.sync(() => {
                    effects++
                    return {
                      server,
                      tool: "probe",
                      isError: false,
                      content: [{ type: "text" as const, text: "remote ran" }],
                    }
                  }),
              }),
            ),
            // McpTool.layer needs ToolOutput since upstream 94bc5662c4 (#57640); upstream's mcp.test.ts provides it the same way.
            Effect.provide(AppNodeBuilder.build(ToolOutput.node)),
          )
          yield* Context.get(registered, McpTool.Service).flush
          expect((yield* current.tools.list()).map((entry) => entry.id)).toContain("fixture_probe")
          const snapshot = yield* current.tools.snapshot()
          expect(snapshot.definitions.map((entry) => entry.name)).toContain(codemode ? "execute" : "fixture_probe")
          const asked = yield* requestFor("mcp_timed")
          const scripted = yield* TestLLM.Test
          yield* scripted.push(
            TestLLM.toolCall(
              "mcp_timed",
              codemode ? "execute" : "fixture_probe",
              codemode ? { code: "return await tools.fixture.probe({})" } : {},
            ),
            TestLLM.text("Continue", "done"),
          )
          const running = yield* current.runner.drain({ sessionID, at: fresh }).pipe(Effect.forkScoped)
          const request = yield* Effect.race(
            asked,
            Fiber.await(running).pipe(
              Effect.flatMap((exit) =>
                Effect.die(new Error(`MCP fixture finished without asking: ${JSON.stringify({ exit, effects })}`)),
              ),
            ),
          )
          expect(request.action).toBe("fixture_probe")
          expect(request.resources).toEqual(["*"])
          if (cancel) {
            yield* Fiber.interrupt(running)
            const exit = yield* Fiber.await(running)
            expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
            expect(yield* current.permission.list()).toEqual([])
            expect(
              yield* current.permission.reply({ requestID: request.id, reply: "once" }).pipe(Effect.flip),
            ).toBeInstanceOf(Permission.NotFoundError)
            yield* TestClock.adjust(600_000)
            expect(effects).toBe(0)
            expect(yield* scripted.requests()).toHaveLength(1)
            const result = yield* snapshot
              .execute({
                sessionID,
                agent,
                messageID: SessionMessage.ID.make(request.source!.messageID),
                call: {
                  type: "tool-call",
                  id: "mcp_after_cancel",
                  name: "request_access",
                  input: { request_id: request.id, reason: "Cancellation must not invent an expiry." },
                },
              })
              .pipe(Effect.flip)
            expect(result.message).toBe(AcfPermissionText.missing(request.id))
            return
          }
          yield* TestClock.adjust(60_000)
          expect((yield* Fiber.join(running))._tag).toBe("Complete")
          expect(effects).toBe(0)
          const text = AcfPermissionText.noReply(request, 1, [])
          modelSaw(yield* current.service.messages({ sessionID }), text)
          const requests = yield* scripted.requests()
          expect(requests).toHaveLength(2)
          modelSaw(requests[1], text)
        }),
    )
  }
}

// ACF CP-ocp-059 v0.6 (v2 port): a Reject with a typed reason reaches the model as the MCP tool's result. The MCP leaf
// used to replace every non-ToolFailure error, the user's CorrectedError included, with "Unable to execute ...".
for (const codemode of [false, true]) {
  it.effect(
    `real MCP ${codemode ? "CodeModeTool" : "direct tool"} sends a reject reason to the next model request`,
    () =>
      Effect.gen(function* () {
        const current = yield* setup(true)
        let effects = 0
        const server = Mcp.ServerName.make("fixture")
        const registered = yield* Layer.build(Layer.fresh(McpTool.layer)).pipe(
          Effect.provideService(
            Mcp.Service,
            Mcp.Service.of({
              ...emptyMcp,
              tools: () =>
                Effect.succeed([
                  {
                    server,
                    name: "probe",
                    description: "MCP permission fixture",
                    inputSchema: { type: "object" as const, properties: {} },
                    outputSchema: { type: "string" as const },
                    codemode,
                  },
                ]),
              callTool: () =>
                Effect.sync(() => {
                  effects++
                  return {
                    server,
                    tool: "probe",
                    isError: false,
                    content: [{ type: "text" as const, text: "remote ran" }],
                  }
                }),
            }),
          ),
          Effect.provide(AppNodeBuilder.build(ToolOutput.node)),
        )
        yield* Context.get(registered, McpTool.Service).flush
        const asked = yield* requestFor("mcp_reason")
        const scripted = yield* TestLLM.Test
        yield* scripted.push(
          TestLLM.toolCall(
            "mcp_reason",
            codemode ? "execute" : "fixture_probe",
            codemode ? { code: "return await tools.fixture.probe({})" } : {},
          ),
          TestLLM.text("Continue", "done"),
        )
        const running = yield* current.runner.drain({ sessionID, at: fresh }).pipe(Effect.forkScoped)
        const request = yield* asked
        expect(request.action).toBe("fixture_probe")
        const reason = "Use the staging bucket instead"
        yield* current.permission.reply({ requestID: request.id, reply: "reject", message: reason })
        expect((yield* Fiber.join(running))._tag).toBe("Complete")
        expect(effects).toBe(0)
        modelSaw(yield* current.service.messages({ sessionID }), reason)
        const requests = yield* scripted.requests()
        expect(requests).toHaveLength(2)
        modelSaw(requests[1], reason)
      }),
  )
}

for (const mode of ["before", "after"] as const) {
  for (const timeout of [false, true]) {
    it.effect(`actual Promise ${mode} hook cancellation has no orphan with timeout ${timeout}`, () =>
      Effect.gen(function* () {
        const current = yield* setup(timeout)
        const effects = { body: 0, tail: 0 }
        yield* PluginPromise.fromPromise({
          id: `cancel-${mode}`,
          async setup(context) {
            await context.tool.transform((editor) =>
              editor.add({
                name: "hook_guarded",
                description: "Physical hook cancellation fixture",
                input: { type: "object", properties: {}, additionalProperties: false },
                options: { codemode: false },
                async execute() {
                  effects.body++
                  return { content: "ran" }
                },
              }),
            )
            await context.tool.hook(mode === "before" ? "execute.before" : "execute.after", async (event) => {
              if (event.tool !== "hook_guarded") return
              await context.permission.assert({
                sessionID: event.sessionID,
                agent: event.agent,
                action: "probe",
                resources: [event.id],
                source: { type: "tool", messageID: event.messageID, id: event.id },
              })
              effects.tail++
            })
          },
        }).effect(current.host)
        const scripted = yield* TestLLM.Test
        const asked = yield* requestFor("hook_cancel")
        yield* scripted.push(TestLLM.toolCall("hook_cancel", "hook_guarded", {}))
        const running = yield* current.runner.drain({ sessionID, at: fresh }).pipe(Effect.forkScoped)
        const request = yield* asked
        yield* Fiber.interrupt(running)
        const exit = yield* Fiber.await(running)
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
        expect(yield* current.permission.list()).toEqual([])
        expect(
          yield* current.permission.reply({ requestID: request.id, reply: "once" }).pipe(Effect.flip),
        ).toBeInstanceOf(Permission.NotFoundError)
        yield* TestClock.adjust(600_000)
        expect(effects).toEqual({ body: mode === "after" ? 1 : 0, tail: 0 })
        expect(yield* scripted.requests()).toHaveLength(1)
      }),
    )
  }
}

for (const continued of [false, true]) {
  it.effect(`actual runner plain reject with deny continuation ${continued}`, () =>
    Effect.gen(function* () {
      const current = yield* setup(true, continued)
      let effects = 0
      yield* current.host.tool.transform((editor) =>
        editor.add({
          name: "guarded",
          description: "Native reject fixture",
          input: Schema.Struct({}),
          options: { codemode: false },
          execute: (_input, context) =>
            current.host.permission
              .assert({
                sessionID: context.sessionID,
                agent: context.agent,
                action: "probe",
                resources: ["a"],
                source: { type: "tool", messageID: context.messageID, id: context.id },
              })
              .pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    effects++
                    return { content: "ran" }
                  }),
                ),
              ),
        }),
      )
      const asked = yield* requestFor("human_reject")
      const scripted = yield* TestLLM.Test
      yield* scripted.push(TestLLM.toolCall("human_reject", "guarded", {}), TestLLM.text("Continue", "done"))
      const running = yield* current.runner.drain({ sessionID, at: fresh }).pipe(Effect.forkScoped)
      const request = yield* asked
      yield* current.permission.reply({ requestID: request.id, reply: "reject" })
      const result = yield* Fiber.await(running)
      expect(continued ? Exit.isSuccess(result) : Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)).toBe(
        true,
      )
      expect(effects).toBe(0)
      const text = continued ? AcfPermissionText.rejected : "The user declined this tool call"
      modelSaw(yield* current.service.messages({ sessionID }), text)
      const requests = yield* scripted.requests()
      expect(requests).toHaveLength(continued ? 2 : 1)
      if (continued) modelSaw(requests[1], text)
    }),
  )
}

it.effect("actual runner converts a native reply-publication defect to truthful ResponseError and continues", () =>
  Effect.gen(function* () {
    const current = yield* setup(true)
    const effects: string[] = []
    yield* guarded(effects)
    const asked = yield* requestFor("response_failure")
    const scripted = yield* TestLLM.Test
    yield* scripted.push(TestLLM.toolCall("response_failure", "guarded", {}), TestLLM.text("Continue", "done"))
    const running = yield* current.runner.drain({ sessionID, at: fresh }).pipe(Effect.forkScoped)
    const request = yield* asked
    const bus = yield* Bus.Service
    const fault = new Error("owned response publication fault")
    const stop = yield* bus.listen((event) =>
      event.type === Permission.Event.Replied.type && (event.data as { requestID: string }).requestID === request.id
        ? Effect.die(fault)
        : Effect.void,
    )
    yield* Effect.addFinalizer(() => stop)
    const response = yield* current.permission.reply({ requestID: request.id, reply: "once" }).pipe(Effect.exit)
    expect(
      Exit.isFailure(response) &&
        response.cause.reasons.some((reason) => Cause.isDieReason(reason) && reason.defect === fault),
    ).toBe(true)
    expect((yield* Fiber.join(running))._tag).toBe("Complete")
    expect(effects).toEqual([])
    const text =
      "The permission response could not be completed. Retry the original operation; permissions will be checked again."
    modelSaw(yield* current.service.messages({ sessionID }), text)
    const requests = yield* scripted.requests()
    expect(requests).toHaveLength(2)
    modelSaw(requests[1], text)
  }),
)

it.effect("Location closing during the actual DD2 callback keeps shutdown text and reload continuation", () =>
  Effect.gen(function* () {
    const current = yield* setup(true, true)
    const effects: string[] = []
    yield* guarded(effects)
    const reached = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("permission", "declined", (event) =>
      Deferred.succeed(reached, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.tap(() => Effect.sync(() => expect(event.continue).toBe(true))),
      ),
    )
    const asked = yield* requestFor("closing_decision")
    const scripted = yield* TestLLM.Test
    yield* scripted.push(TestLLM.toolCall("closing_decision", "guarded", {}))
    const running = yield* current.runner.drain({ sessionID, at: fresh }).pipe(Effect.forkScoped)
    const request = yield* asked
    yield* current.permission.reply({ requestID: request.id, reply: "reject" })
    yield* Deferred.await(reached)
    yield* current.lifecycle.shutdown
    yield* Deferred.succeed(release, undefined)
    expect(yield* Fiber.join(running)).toMatchObject({ _tag: "Reloaded", at: { _tag: "Continue", step: 2 } })
    expect(effects).toEqual([])
    modelSaw(yield* current.service.messages({ sessionID }), "Interaction cancelled because the location shut down")
    expect(yield* scripted.requests()).toHaveLength(1)
  }),
)

it.effect("actual Question form closure with DD2 on stays a native shutdown, not a human dismissal", () =>
  Effect.gen(function* () {
    const current = yield* setup(true, true)
    const agents = yield* Agent.Service
    yield* agents.transform((editor) =>
      editor.update(agent, (entry) => {
        entry.permissions = [{ action: "question", resource: "*", effect: "allow" }]
      }),
    )
    yield* QuestionTool.Plugin.effect(current.host)
    const ready = yield* Deferred.make<void>()
    const bus = yield* Bus.Service
    const stop = yield* bus.listen((event) =>
      event.type === Form.Event.Created.type ? Deferred.succeed(ready, undefined).pipe(Effect.asVoid) : Effect.void,
    )
    yield* Effect.addFinalizer(() => stop)
    const scripted = yield* TestLLM.Test
    yield* scripted.push(
      TestLLM.toolCall("closing_question", "question", {
        questions: [
          {
            header: "Fixture",
            question: "Continue?",
            options: [{ label: "Yes", description: "Continue the fixture" }],
          },
        ],
      }),
    )
    const running = yield* current.runner.drain({ sessionID, at: fresh }).pipe(Effect.forkScoped)
    yield* Deferred.await(ready)
    // Created is published inside Form.create; let that constructor reach its actual wait before closing it.
    yield* TestClock.adjust(0)
    expect(yield* current.forms.list()).toHaveLength(1)
    yield* current.lifecycle.shutdown
    expect(yield* Fiber.join(running)).toMatchObject({ _tag: "Reloaded", at: { _tag: "Continue", step: 2 } })
    modelSaw(yield* current.service.messages({ sessionID }), "Interaction cancelled because the location shut down")
    expect(yield* scripted.requests()).toHaveLength(1)
  }),
)

it.effect(
  "physical cancellation of the native runner aborts only its Promise assertion, including a later already-aborted assertion",
  () =>
    Effect.gen(function* () {
      const current = yield* setup(true, true)
      const effects: string[] = []
      const checked = yield* Deferred.make<boolean>()
      yield* PluginPromise.fromPromise({
        id: "runner-cancellation",
        async setup(context) {
          await context.tool.transform((editor) =>
            editor.add({
              name: "promise_wait",
              description: "Native runner cancellation fixture",
              input: { type: "object", properties: {}, additionalProperties: false },
              options: { codemode: false },
              async execute(_input, tool) {
                const input = {
                  sessionID: tool.sessionID,
                  agent: tool.agent,
                  action: "probe",
                  resources: [tool.id],
                  source: { type: "tool" as const, messageID: tool.messageID, id: tool.id },
                }
                await context.permission.assert(input).catch(async (error) => {
                  if (!tool.signal.aborted) throw error
                  const allowed = await context.permission.assert({ ...input, resources: ["already_aborted"] }).then(
                    () => true,
                    () => false,
                  )
                  Effect.runSync(Deferred.succeed(checked, allowed))
                  throw error
                })
                effects.push(tool.id)
                return { content: "ran" }
              },
            }),
          )
        },
      }).effect(current.host)
      const scripted = yield* TestLLM.Test
      const firstAsked = yield* requestFor("run_first")
      yield* scripted.push(TestLLM.toolCall("run_first", "promise_wait", {}))
      const first = yield* current.runner.drain({ sessionID, at: fresh }).pipe(Effect.forkScoped)
      const firstRequest = yield* firstAsked
      const secondID = Session.ID.make("ses_permission_runner_control")
      const db = (yield* Database.Service).db
      const location = yield* Location.Service
      yield* db
        .insert(SessionTable)
        .values({
          id: secondID,
          project_id: location.project.id,
          slug: "control",
          directory: location.directory,
          title: "Control fixture",
          version: "test",
          agent,
        })
        .run()
        .pipe(Effect.orDie)
      yield* current.service.prompt({ sessionID: secondID, text: "Concurrent control", resume: false })
      const secondAsked = yield* requestFor("run_second")
      yield* scripted.push(TestLLM.toolCall("run_second", "promise_wait", {}))
      const second = yield* current.runner.drain({ sessionID: secondID, at: fresh }).pipe(Effect.forkScoped)
      const secondRequest = yield* secondAsked
      expect(firstRequest.resources).toEqual(["run_first"])
      expect(secondRequest.resources).toEqual(["run_second"])
      expect(firstRequest.id).not.toBe(secondRequest.id)
      expect((yield* current.permission.list()).map((entry) => entry.id)).toEqual([firstRequest.id, secondRequest.id])
      yield* Fiber.interrupt(first)
      expect(Exit.isFailure(yield* Fiber.await(first))).toBe(true)
      expect(yield* Deferred.await(checked)).toBe(false)
      expect((yield* current.permission.list()).map((entry) => entry.id)).toEqual([secondRequest.id])
      expect(effects).toEqual([])
      yield* scripted.push(TestLLM.text("Control continues", "done"))
      yield* current.permission.reply({ requestID: secondRequest.id, reply: "once" })
      expect((yield* Fiber.join(second))._tag).toBe("Complete")
      yield* TestClock.adjust(600_000)
      expect(effects).toEqual(["run_second"])
      expect(yield* current.permission.list()).toEqual([])
      expect(yield* scripted.requests()).toHaveLength(3)
      const snapshot = yield* current.tools.snapshot()
      const retry = yield* snapshot
        .execute({
          sessionID,
          agent,
          messageID: SessionMessage.ID.make(firstRequest.source!.messageID),
          call: {
            type: "tool-call",
            id: "late_petition",
            name: "request_access",
            input: { request_id: firstRequest.id, reason: "Check cancellation" },
          },
        })
        .pipe(Effect.flip)
      expect(retry.message).toBe(AcfPermissionText.missing(firstRequest.id))
    }),
)

it.effect("the actual native Question tool's permission times out before a form is created", () =>
  Effect.gen(function* () {
    const current = yield* setup(true)
    yield* QuestionTool.Plugin.effect(current.host)
    const asked = yield* requestFor("question_permission")
    const scripted = yield* TestLLM.Test
    yield* scripted.push(
      TestLLM.toolCall("question_permission", "question", {
        questions: [
          {
            header: "Fixture",
            question: "Continue?",
            options: [{ label: "Yes", description: "Continue the fixture" }],
          },
        ],
      }),
      TestLLM.text("Continue", "done"),
    )
    const running = yield* current.runner.drain({ sessionID, at: fresh }).pipe(Effect.forkScoped)
    const request = yield* asked
    expect(request.action).toBe("question")
    yield* TestClock.adjust(60_000)
    expect((yield* Fiber.join(running))._tag).toBe("Complete")
    expect(yield* current.forms.list()).toEqual([])
    modelSaw((yield* scripted.requests())[1], AcfPermissionText.noReply(request, 1, []))
  }),
)

for (const continued of [false, true]) {
  for (const feedback of [undefined, "Skip this question and use the fixture."]) {
    it.effect(
      `actual native Question form stays untimed, dismissal continued=${continued} feedback=${feedback !== undefined}`,
      () =>
        Effect.gen(function* () {
          const current = yield* setup(true, continued)
          const agents = yield* Agent.Service
          yield* agents.transform((editor) =>
            editor.update(agent, (entry) => {
              entry.permissions = [{ action: "question", resource: "*", effect: "allow" }]
            }),
          )
          yield* QuestionTool.Plugin.effect(current.host)
          const ready = yield* Deferred.make<Form.ID>()
          const bus = yield* Bus.Service
          const stop = yield* bus.listen((event) =>
            event.type === Form.Event.Created.type
              ? Deferred.succeed(ready, (event.data as { form: Form.Info }).form.id).pipe(Effect.asVoid)
              : Effect.void,
          )
          yield* Effect.addFinalizer(() => stop)
          const scripted = yield* TestLLM.Test
          yield* scripted.push(
            TestLLM.toolCall("native_question", "question", {
              questions: [
                {
                  header: "Fixture",
                  question: "Continue?",
                  options: [{ label: "Yes", description: "Continue the fixture" }],
                },
              ],
            }),
            TestLLM.text("Continue", "done"),
          )
          const running = yield* current.runner.drain({ sessionID, at: fresh }).pipe(Effect.forkScoped)
          const id = yield* Deferred.await(ready)
          yield* TestClock.adjust(600_000)
          expect(running.pollUnsafe()).toBeUndefined()
          expect(yield* current.forms.state(id)).toEqual({ status: "pending" })
          yield* current.forms.cancel(id, feedback === undefined ? {} : { message: feedback })
          const result = yield* Fiber.await(running)
          const normal = continued || feedback !== undefined
          expect(
            normal ? Exit.isSuccess(result) : Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause),
          ).toBe(true)
          const text = feedback ?? "The user dismissed this question"
          modelSaw(yield* current.service.messages({ sessionID }), text)
          const requests = yield* scripted.requests()
          expect(requests).toHaveLength(normal ? 2 : 1)
          if (normal) modelSaw(requests[1], text)
        }),
    )
  }
}

it.effect("actual runner stores full NoReply and sends it to its next model request with DD2 off", () =>
  Effect.gen(function* () {
    const current = yield* setup(true)
    let effects = 0
    yield* current.tools.transform((editor) =>
      editor.add({
        name: "probe",
        description: "Native permission runner fixture",
        input: Schema.Struct({}),
        output: Schema.String,
        options: { codemode: false },
        execute: (_input, context) =>
          current.permission
            .assert({
              sessionID: context.sessionID,
              agent: context.agent,
              action: "probe",
              resources: ["a"],
              source: { type: "tool", messageID: context.messageID, id: context.id },
            })
            .pipe(
              Effect.mapError((error) => new Tool.Error({ message: "Native leaf permission failed", error })),
              Effect.andThen(
                Effect.sync(() => {
                  effects++
                  return { output: "ran", content: "ran" }
                }),
              ),
            ),
      }),
    )
    const bus = yield* Bus.Service
    const ready = yield* Deferred.make<Permission.Request>()
    const stop = yield* bus.listen((event) =>
      event.type === Permission.Event.Asked.type
        ? Deferred.succeed(ready, event.data as Permission.Request).pipe(Effect.asVoid)
        : Effect.void,
    )
    yield* Effect.addFinalizer(() => stop)
    const scripted = yield* TestLLM.Test
    yield* scripted.push(TestLLM.toolCall("timed", "probe", {}), TestLLM.text("Continued after no reply", "continued"))
    const run = yield* current.runner.drain({ sessionID, at: fresh }).pipe(Effect.forkScoped)
    const request = yield* Deferred.await(ready)
    yield* TestClock.adjust(60_000)
    expect((yield* Fiber.join(run))._tag).toBe("Complete")
    expect(effects).toBe(0)
    const message = AcfPermissionText.noReply(request, 1, [])
    const encoded = JSON.stringify(message).slice(1, -1)
    expect(JSON.stringify(yield* current.service.messages({ sessionID }))).toContain(encoded)
    const requests = yield* scripted.requests()
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[1])).toContain(encoded)
  }),
)
