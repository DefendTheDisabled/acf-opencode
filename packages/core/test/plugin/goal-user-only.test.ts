/**
 * CP-ocp-097 §17.32 Q-AT: auxiliary session generation and the Goal reviewer never see a user-only note.
 *
 * The Goal reviewer is the real built-in plugin: GoalPlugin.judge -> ctx.session.generate (plugin/host.ts) ->
 * Session.generate -> SessionGenerate.generate, which converts the session's history with the shared converter. The
 * scripted TestLLM records the prepared requests the Core sends.
 *
 * Notes are published through the real Bus projection; nothing here uses the note API, so the file loads on a801.
 * On a801 both tests are expected to fail on their note assertions; their ordinary-synthetic controls pass there.
 */
import { describe, expect } from "bun:test"
import { Effect, Layer, Option, Schema } from "effect"
import { GENERATION_KEYS, LanguageModel, type GenerationOptionsFields, type LLMRequest } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols/openai-chat"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Job } from "@opencode/core/job"
import { KV } from "@opencode/core/kv"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { GoalPlugin } from "@opencode/core/plugin/goal"
import { PluginHost } from "@opencode/core/plugin/host"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Goal } from "@opencode/schema/goal"
import { SessionEvent } from "@opencode/schema/session-event"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const BODY = "QAT-NOTE-BODY-c2f8: management receipt, user only"
const TITLE = "QAT-NOTE-TITLE-c2f8"
const CONTROL = "QAT-CONTROL-ORDINARY-c2f8"
const PROBE = "QAT generate probe c2f8"

const llmLayer = TestLLM.testLayer({ fallback: TestLLM.text("Working on it", "work") })
const it = testEffect(
  Layer.merge(
    llmLayer,
    AppNodeBuilder.build(LayerNode.group([Session.node, LocationServiceMap.node, Job.node, KV.node, Bus.node]), [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      LayerNodePlatform.llmClient.replace(llmLayer),
      SessionRunnerModel.node.replace(
        Layer.succeed(SessionRunnerModel.Service, {
          select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
          resolve: () =>
            Effect.succeed(
              SessionRunnerModel.resolved(
                LanguageModel.make({ id: "goal", provider: "test", route: OpenAIChat.route }),
                {
                  capabilities: { tools: true, input: ["text"], output: ["text"] },
                  cost: [],
                  limit: { context: 200_000, output: 32_000 },
                },
              ),
            ),
        }),
      ),
    ]),
  ),
)

const model = Model.Ref.make({ id: Model.ID.make("goal"), providerID: Provider.ID.make("test") })

describe("Q-AT user-only notes", () => {
  it.live("Q-AT session generate is identical before and after a note; an ordinary synthetic changes it", () =>
    Effect.gen(function* () {
      const session = yield* project()
      const sessions = yield* Session.Service
      const bus = yield* Bus.Service
      const llm = yield* TestLLM.Test
      yield* llm.serve((request) =>
        TestLLM.text(
          JSON.stringify(request.messages.at(-1)).includes(PROBE) ? "probe answer" : "Working on it",
          "work",
        ),
      )
      yield* sessions.prompt({ sessionID: session.id, text: "Look at the failing parser test" })
      yield* sessions.wait(session.id)
      const generate = Effect.gen(function* () {
        const before = (yield* llm.requests()).length
        expect((yield* sessions.generate({ sessionID: session.id, prompt: PROBE })).text).toBe("probe answer")
        const requests = (yield* llm.requests()).slice(before)
        expect(requests).toHaveLength(1)
        return requests[0]!
      })

      const baseline = yield* generate
      yield* bus.publish(SessionEvent.Synthetic, userOnly(session.id))
      const noted = yield* generate
      yield* bus.publish(SessionEvent.Synthetic, { sessionID: session.id, text: CONTROL })
      const ordinary = yield* generate

      // Control first: the same instrument sees an ordinary synthetic, so an unchanged request is not a blind one.
      expect(content(ordinary)).toContain(CONTROL)
      expect(sent(ordinary)).not.toBe(sent(noted))
      expect(content(noted).includes(BODY)).toBe(false)
      expect(content(noted).includes(TITLE)).toBe(false)
      expect(sent(noted)).toBe(sent(baseline))
    }),
  )

  it.live("Q-AT the goal reviewer and the rounds it drives never see a note", () =>
    Effect.gen(function* () {
      const session = yield* project()
      const sessions = yield* Session.Service
      const bus = yield* Bus.Service
      const llm = yield* TestLLM.Test
      yield* bus.publish(SessionEvent.Synthetic, userOnly(session.id))
      yield* bus.publish(SessionEvent.Synthetic, { sessionID: session.id, text: CONTROL })
      const verdicts = reviewer(
        '{"verdict":"continue","reason":"The parser test still fails.","next_step":"Fix the date parser."}',
        '{"verdict":"done","reason":"The parser test passes."}',
      )
      yield* llm.serve(verdicts.respond)

      yield* sessions.command({ sessionID: session.id, command: "goal", text: "Make the parser test pass" })
      yield* sessions.wait(session.id)

      expect(verdicts.asked()).toBe(2)
      expect(yield* goal(session.id)).toMatchObject({ status: "complete", rounds: 1 })
      const requests = yield* llm.requests()
      const reviews = requests.filter(isReview)
      expect(reviews).toHaveLength(2)
      for (const request of reviews) expect(content(request)).toContain(CONTROL)
      for (const request of requests) {
        expect(content(request).includes(BODY)).toBe(false)
        expect(content(request).includes(TITLE)).toBe(false)
      }
    }),
  )
})

const userOnly = (sessionID: Session.ID) => ({
  sessionID,
  text: BODY,
  description: TITLE,
  metadata: { acf: { userOnly: true } },
})

const content = (request: LLMRequest) => JSON.stringify({ system: request.system, messages: request.messages })

/**
 * The send-relevant request; headers and cache key are the same session's in every compared request. Upstream v2.4
 * moved the sampling knobs from `request.generation` to the top level of the request; `generation` gathers them again.
 */
const sent = (request: LLMRequest) =>
  JSON.stringify({
    system: request.system,
    tools: request.tools,
    toolChoice: request.toolChoice,
    generation: Object.fromEntries(
      [...GENERATION_KEYS].map((key) => [key, request[key as keyof GenerationOptionsFields]]),
    ),
    providerOptions: request.providerOptions,
    messages: request.messages,
  })

const REVIEW_MARKER = "You are now the reviewer for the session's goal"

// Answers reviewer requests from a script and every other request as ordinary assistant work.
function reviewer(...replies: ReadonlyArray<string>) {
  const queue = [...replies]
  const asked = { count: 0 }
  return {
    asked: () => asked.count,
    respond: (request: LLMRequest) => {
      if (!isReview(request)) return TestLLM.text("Working on it", "work")
      asked.count++
      return TestLLM.text(queue.shift() ?? '{"verdict":"done","reason":"Out of script."}', `review-${asked.count}`)
    },
  }
}

function isReview(request: LLMRequest) {
  return JSON.stringify(request.messages.at(-1)).includes(REVIEW_MARKER)
}

// The goal plugin's own storage, as the plugin host hands it to the plugin.
const goals = KV.Service.use((kv) => Effect.succeed(PluginHost.storage(kv, GoalPlugin.Plugin.id)))
const decodeGoal = Schema.decodeUnknownOption(Goal.State)

function goal(sessionID: Session.ID) {
  return goals.pipe(
    Effect.flatMap((storage) => storage.get(`session:${sessionID}`)),
    Effect.map((value) => Option.getOrUndefined(decodeGoal(value))),
  )
}

function project() {
  return Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const sessions = yield* Session.Service
    return yield* sessions.create({
      location: { directory: AbsolutePath.make(tmp.path) },
      title: "Goal session",
      agent: Agent.ID.make("build"),
      model,
    })
  })
}
