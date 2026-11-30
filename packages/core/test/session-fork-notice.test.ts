import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { LanguageModel, type LLMRequest } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols/openai-chat"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Job } from "@opencode/core/job"
import { KV } from "@opencode/core/kv"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionExecution } from "@opencode/core/session/execution"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

// ACF (CP-ocp-060, fork lead's decision (f)): upstream's fork notice, in every session, is a stored event notice keyed
// by the fork. It is model input but never a turn: a wake that finds only the notice pending sends no request. These
// run the real host (the internal opencode.fork-notice plugin), runner and a fake provider.
const llmLayer = TestLLM.testLayer({ fallback: TestLLM.text("Answer", "work") })
const nodes = LayerNode.group([
  Session.node,
  SessionExecution.node,
  LocationServiceMap.node,
  Job.node,
  KV.node,
  Bus.node,
  Database.node,
  Global.node,
])
const it = testEffect(
  Layer.merge(
    llmLayer,
    AppNodeBuilder.build(nodes, [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      LayerNodePlatform.llmClient.replace(llmLayer),
      SessionRunnerModel.node.replace(
        Layer.succeed(SessionRunnerModel.Service, {
          select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
          resolve: () =>
            Effect.sync(() =>
              SessionRunnerModel.resolved(
                LanguageModel.make({ id: "fork", provider: "test", route: OpenAIChat.route }),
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

const model = Model.Ref.make({ id: Model.ID.make("fork"), providerID: Provider.ID.make("test") })
const NOTICE = "<fork-notice>"

const texts = (request: LLMRequest | undefined) =>
  (request?.messages ?? []).map((message) =>
    message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
  )

// An unforced wake (newly recorded work), not resume, which runs a turn whatever is pending.
const wake = (sessionID: Session.ID) =>
  SessionExecution.Service.use((execution) =>
    execution.wake(sessionID).pipe(Effect.andThen(execution.awaitIdle(sessionID))),
  )

const project = Effect.gen(function* () {
  const tmp = yield* tmpdirScoped()
  return yield* (yield* Session.Service).create({
    location: { directory: AbsolutePath.make(tmp.path) },
    title: "Fork notice session",
    agent: Agent.ID.make("build"),
    model,
  })
})

describe("ACF fork notice", () => {
  it.live("a fork notice never starts a turn; a nested fork keeps its parent's notice and its own", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const llm = yield* TestLLM.Test
      const requests = () => llm.requests().pipe(Effect.map((all) => all.length))
      const parent = yield* project
      yield* sessions.prompt({ sessionID: parent.id, text: "Original" })
      yield* sessions.wait(parent.id)

      // The wake with nothing pending sends nothing, so it is a fair test of the notice.
      const idle = yield* requests()
      yield* wake(parent.id)
      expect(yield* requests()).toBe(idle)
      const parentContext = yield* sessions.context(parent.id)

      // The first fork's notice is pending; a wake with only it pending sends no request.
      const child = yield* sessions.fork({ sessionID: parent.id })
      expect(yield* sessions.inbox(child.id)).toMatchObject([{ type: "synthetic", delivery: "steer" }])
      yield* wake(child.id)
      expect(yield* requests()).toBe(idle)

      // Real input: the notice is delivered after the copied history and before the prompt.
      yield* sessions.prompt({ sessionID: child.id, text: "Child continues" })
      yield* sessions.wait(child.id)
      expect(yield* requests()).toBe(idle + 1)
      const first = texts((yield* llm.requests()).at(-1))
      expect(first.findIndex((text) => text.includes(NOTICE))).toBe(first.length - 2)
      expect(first.filter((text) => text.includes(NOTICE))).toHaveLength(1)
      expect(first.at(-1)).toContain("Child continues")
      const sent = yield* requests()
      const childContext = yield* sessions.context(child.id)

      // A fork of that fork: the copied notice row is the child's (key fork:<child>), so it does not cancel the
      // grandchild's own (key fork:<grandchild>), and the grandchild's notice alone starts no turn either.
      const grandchild = yield* sessions.fork({ sessionID: child.id })
      yield* wake(grandchild.id)
      expect(yield* requests()).toBe(sent)
      yield* sessions.prompt({ sessionID: grandchild.id, text: "Grandchild continues" })
      yield* sessions.wait(grandchild.id)
      expect(yield* requests()).toBe(sent + 1)
      const nested = texts((yield* llm.requests()).at(-1))
      const notices = nested.flatMap((text, index) => (text.includes(NOTICE) ? [index] : []))
      // [Original, Answer, child's notice (copied), Child continues, Answer, grandchild's notice, Grandchild continues]
      expect(notices).toEqual([nested.indexOf(first.at(-1)!) - 1, nested.length - 2])
      expect(nested.at(-1)).toContain("Grandchild continues")
      const stored = (yield* sessions.context(grandchild.id)).flatMap((message) =>
        message.type === "synthetic" ? [message.id] : [],
      )
      expect(stored).toHaveLength(2)
      expect(String(stored.at(-1))).toBe(`msg_fork_notice_${grandchild.id}`)

      // Neither the parent nor the child changed.
      expect(yield* sessions.context(parent.id)).toEqual(parentContext)
      expect(yield* sessions.context(child.id)).toEqual(childContext)

      // Positive control: the same text as an unmarked synthetic, which counts as input, does start a turn on the
      // same wake.
      yield* sessions.synthetic({ sessionID: child.id, text: nested[notices[0]!]!, resume: false })
      yield* wake(child.id)
      expect(yield* requests()).toBe(sent + 2)
    }),
  )
})
