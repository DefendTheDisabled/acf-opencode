// ACF: Ask-floor matrix row 13, end to end through the actual session runner. With the opencode_api flag on (opt-in
// in local builds), a session hands Code Mode the live OpenCode API (session/context.ts). A model's `execute` program
// that fetches `opencode://` is still refused before anything reaches that API, which acts with the server's own
// credential (CodeModeFetch.OPENCODE_REFUSED). Opposed control in the same session: the program's https fetch asks the
// webfetch permission for its URL, and a rejection stops it.
import { expect } from "bun:test"
import { LanguageModel } from "@opencode/ai"
import { OpenAIChat } from "@opencode/ai/protocols/openai-chat"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { CodeModeApi } from "@opencode/core/codemode/api"
import { CodeModeFetch } from "@opencode/core/codemode/fetch"
import { Database } from "@opencode/core/database/database"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { ProjectTable } from "@opencode/core/project/sql"
import { Session } from "@opencode/core/session"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionTable } from "@opencode/core/session/sql"
import { Snapshot } from "@opencode/core/snapshot"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { promptLocationNode } from "./fixture/prompt-location"
import { testEffect } from "./lib/effect"
import { makePluginRunnerTestLayer } from "./plugin/fixture"

const model = SessionRunnerModel.resolved(
  LanguageModel.make({ id: "codemode-api-fixture", provider: "test", route: OpenAIChat.route }),
  {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: [],
    limit: { context: 100_000, output: 2_000 },
  },
)
// What reaches the live API: nothing may.
const reached: string[] = []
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
  Flag.node.replace(Flag.testLayer([], { app: { channel: "local" }, overrides: "opencode_api" })),
  CodeModeApi.node.replace(
    Layer.succeed(CodeModeApi.Service, {
      fetch: (request) =>
        Effect.sync(() => {
          reached.push(request.url)
          return new Response("live API answer")
        }),
    }),
  ),
]).pipe(Layer.provideMerge(llm))
const it = testEffect(layer)
const sessionID = Session.ID.make("ses_codemode_api_runner")
const agent = Agent.ID.make("build")
const fresh = { _tag: "Fresh", forced: true } as const

const setup = Effect.gen(function* () {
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
      slug: "codemode-api",
      directory: location.directory,
      title: "Code Mode API fixture",
      version: "test",
      agent,
    })
    .run()
    .pipe(Effect.orDie)
  const agents = yield* Agent.Service
  // Everything allowed except web fetches, which ask: the opposed control.
  yield* agents.transform((editor) =>
    editor.update(agent, (entry) => {
      entry.permissions = [
        { action: "*", resource: "*", effect: "allow" },
        { action: "webfetch", resource: "*", effect: "ask" },
      ]
    }),
  )
  const service = yield* Session.Service
  yield* service.prompt({ sessionID, text: "Run the Code Mode fixture", resume: false })
  return { service, runner: yield* SessionRunner.Service, permission: yield* Permission.Service }
})

const program = (url: string) =>
  `try { const response = await fetch(${JSON.stringify(url)}); return "fetched: " + (await response.text()) } catch (error) { return "failed: " + (error && error.message ? error.message : String(error)) }`

it.effect("with opencode_api on, a model's execute program is refused opencode:// through the actual runner", () =>
  Effect.gen(function* () {
    const current = yield* setup
    expect((yield* Flag.Service).current().opencode_api.enabled).toBe(true)
    const scripted = yield* TestLLM.Test
    yield* scripted.push(
      TestLLM.toolCall("call_api", "execute", { code: program("opencode:///api/session") }),
      TestLLM.text("Done", "done"),
    )
    const result = yield* current.runner.drain({ sessionID, at: fresh })
    expect(result._tag).toBe("Complete")
    const stored = JSON.stringify(yield* current.service.messages({ sessionID }))
    expect(stored).toContain(JSON.stringify(CodeModeFetch.OPENCODE_REFUSED).slice(1, -1))
    expect(stored).not.toContain("live API answer")
    expect(reached).toEqual([])
  }),
)

it.effect("opposed control: the same session's https fetch from an execute program asks webfetch", () =>
  Effect.gen(function* () {
    const current = yield* setup
    const bus = yield* Bus.Service
    const asked = yield* Deferred.make<Permission.Request>()
    const stop = yield* bus.listen((event) => {
      if (event.type !== Permission.Event.Asked.type) return Effect.void
      const request = event.data as Permission.Request
      return request.action === "webfetch" ? Deferred.succeed(asked, request).pipe(Effect.asVoid) : Effect.void
    })
    yield* Effect.addFinalizer(() => stop)
    const scripted = yield* TestLLM.Test
    yield* scripted.push(
      TestLLM.toolCall("call_web", "execute", { code: program("https://example.test/page") }),
      TestLLM.text("Done", "done"),
    )
    const drain = yield* current.runner.drain({ sessionID, at: fresh }).pipe(Effect.forkChild)
    const request = yield* Deferred.await(asked)
    expect(request.resources).toEqual(["https://example.test/page"])
    yield* current.permission.reply({ requestID: request.id, reply: "reject" })
    yield* Fiber.join(drain)
    expect(reached).toEqual([])
  }),
)
