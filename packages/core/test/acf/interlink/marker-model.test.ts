// CP-ocp-104 slices B1/B2 (2.1, 2.2), through a real model run with a test model: a configured subagent command
// carries the terminal's origin to its child, whose request carries the label before its prompt, under a model
// that refuses request-only content (an ICM-managed recipient's policy); the child's completion, delivered back to
// the parent, carries no origin and no label, so it is never taken for the user's input.
import { describe, expect } from "bun:test"
import path from "path"
import { Effect, Layer } from "effect"
import { LanguageModel } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols/openai-chat"
import { TestLLM } from "@opencode/ai/testing"
import { AcfOrigin } from "@opencode/schema/acf-origin"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionNotice } from "@opencode/core/session/notice"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../../fixture/global"
import { offlineModels } from "../../fixture/models"
import { tmpdirScoped } from "../../fixture/tmpdir"
import { testEffect } from "../../lib/effect"

const llmLayer = TestLLM.testLayer({ fallback: TestLLM.text("Review complete", "review") })
const it = testEffect(
  Layer.merge(
    llmLayer,
    AppNodeBuilder.build(LayerNode.group([Session.node, LocationServiceMap.node]), [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      LayerNodePlatform.llmClient.replace(llmLayer),
      AcfInterlink.node.replace(AcfInterlink.configured({ enabled: true })),
      SessionRunnerModel.node.replace(
        Layer.succeed(SessionRunnerModel.Service, {
          select: (session) =>
            Effect.succeed({
              info: Model.Info.default(Provider.ID.make("test"), session.model?.id ?? Model.ID.make("parent")),
              variant: session.model?.variant,
            }),
          resolve: (session) =>
            Effect.succeed(
              SessionRunnerModel.resolved(
                LanguageModel.make({ id: session.model?.id ?? "parent", provider: "test", route: OpenAIChat.route }),
                {
                  capabilities: { tools: true, input: ["text"], output: ["text"] },
                  cost: [],
                  limit: { context: 200_000, output: 32_000 },
                  // An ICM-managed recipient's model: request-only content is refused (CP-ocp-075).
                  notices: { requestOnly: "refuse" },
                },
              ),
            ),
        }),
      ),
    ]),
  ),
)

const parentModel = Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") })
const at = new Date(2026, 10, 9, 8, 5).getTime()
const LABEL = "[From Alex · terminal · 08:05 · /review]"

describe("the marker in a real run (2.1, 2.2)", () => {
  it.live("a command's child is labelled for its model; the child's completion is not the user's input", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* Effect.promise(() =>
        Bun.write(
          path.join(tmp.path, "opencode.json"),
          JSON.stringify({
            username: "Alex",
            experimental: { interlink: { enabled: true, marker: true } },
            agents: { reviewer: { mode: "subagent", model: "test/child" } },
            commands: { review: { description: "Review code", template: "Review $ARGUMENTS", agent: "reviewer" } },
          }),
        ),
      )
      const sessions = yield* Session.Service
      const llm = yield* TestLLM.Test
      const parent = yield* sessions.create({
        location: { directory: AbsolutePath.make(tmp.path) },
        title: "Parent session",
        agent: Agent.ID.make("build"),
        model: parentModel,
      })
      const gate = yield* llm.gate()
      const origin: AcfOrigin.Info = { kind: "user", channel: AcfOrigin.channels.tui, at, via: "review" }
      yield* sessions.command({ sessionID: parent.id, command: "review", text: "changes", origin })
      yield* gate.started
      const child = (yield* sessions.list({ parentID: parent.id })).data[0]
      if (!child) return yield* Effect.die("Expected a child session")
      const childContext = yield* sessions.context(child.id)
      expect(childContext.map((message) => [message.type, "text" in message ? message.text : undefined])).toEqual([
        ["synthetic", LABEL],
        ["user", "You are a subagent spawned by another session.\nReview changes"],
      ])
      // The model the child runs on refuses request-only content, and still reads the label before the prompt:
      // it is a stored row, written at admission, not request-only content.
      const sent = JSON.stringify((yield* llm.requests())[0])
      expect(sent.indexOf(LABEL)).toBeGreaterThan(-1)
      expect(sent.indexOf(LABEL)).toBeLessThan(sent.indexOf("You are a subagent spawned by another session."))
      yield* gate.release
      yield* llm.wait(2)
      yield* sessions.wait(parent.id)
      const parentContext = yield* sessions.context(parent.id)
      const completion = parentContext.filter((message) => message.type === "synthetic" && !SessionNotice.is(message))
      expect(completion).toMatchObject([{ metadata: { source: "subagent", childID: child.id, state: "completed" } }])
      expect(completion[0]!.metadata?.acf).toBeUndefined()
      // Nothing in the parent claims to be the user's: no label row, no origin anywhere.
      expect(JSON.stringify(parentContext)).not.toContain("[From ")
      expect(parentContext.some((message) => AcfOrigin.read(message.metadata) !== undefined)).toBe(false)
    }),
  )
})
