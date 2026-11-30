// CP-ocp-097 A7 PR07. Based on Associate-Opus's labelled Plan single-part-matcher probe.
import { expect } from "bun:test"
import { Message } from "@opencode/ai/effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Session } from "@opencode/core/session"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionMessageTable } from "@opencode/core/session/sql"
import { Snapshot } from "@opencode/core/snapshot"
import { ToolOutput } from "@opencode/core/tool-output"
import { SessionEvent } from "@opencode/schema/session-event"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { Context, Effect, Layer } from "effect"
import { handlerLayer } from "../../../../ai/test/lib/http"
import { frames, model, outputs } from "../../fixture/cache-hold"
import { makePluginRunnerTestLayer } from "../../plugin/fixture"
import { testEffect } from "../../lib/effect"
import { ContextFixture } from "./fixture"
import { template } from "./suite"

interface Wire {
  messages: Array<{ content: Array<{ type: string; text?: string }> | string }>
}
class Requests extends Context.Service<Requests, Wire[]>()("test/plan-labels") {}
const layer = Layer.unwrap(
  Effect.gen(function* () {
    const requests: Wire[] = []
    const selected = model()
    return makePluginRunnerTestLayer([
      LayerNodePlatform.httpClient.replace(
        handlerLayer((input) =>
          Effect.sync(() => {
            requests.push(JSON.parse(input.text))
            return input.respond(frames("end_turn", { input_tokens: 123, output_tokens: 1 }), {
              headers: { "content-type": "text/event-stream" },
            })
          }),
        ),
      ),
      Snapshot.node.replace(Snapshot.noopLayer),
      ToolOutput.node.replace(outputs),
      SessionRunnerModel.node.replace(
        Layer.succeed(SessionRunnerModel.Service, {
          select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
          resolve: () => Effect.succeed(selected),
        }),
      ),
      Model.node.replace(Layer.mock(Model.Service, { available: () => Effect.succeed([]) })),
    ]).pipe(Layer.provideMerge(Layer.succeed(Requests, requests)))
  }),
)
const it = testEffect(layer)
const reminder = "A7 PLAN REMINDER: you are in plan mode"
// The production Plan matcher (plugin/plan.ts:lastReminder) requires one unlabelled user text part.
const live = (messages: ReadonlyArray<Message>) =>
  messages.reduce<string | undefined>((found, message) => {
    const part = message.role === "user" && message.content.length === 1 ? message.content[0] : undefined
    if (part?.type !== "text") return found
    return part.text === reminder ? part.text : found
  }, undefined)

it.effect("A7 PR07 a labelled Plan reminder stays single-part for hooks and is never stored again", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const session = yield* sessions.create({
      title: "labelled Plan fixture",
      location: Location.Ref.make({ directory: location.directory, workspaceID: location.workspaceID }),
    })
    const compaction = yield* SessionCompaction.Service
    yield* compaction.transform((editor) => editor.configure({ auto: false, buffer: "20%" }))
    const agents = yield* Agent.Service
    yield* agents.transform((editor) => editor.update(Agent.defaultID, (agent) => void (agent.mode = "primary")))
    const bus = yield* Bus.Service
    const hooks = yield* PluginHooks.Service
    const seen: Array<{ matched: boolean; parts: number[] }> = []
    yield* hooks.register("session", "context", (event) =>
      Effect.gen(function* () {
        const matched = live(event.messages) === reminder
        seen.push({
          matched,
          parts: event.messages
            .filter((message) => message.content.some((part) => part.type === "text" && part.text === reminder))
            .map((message) => message.content.length),
        })
        if (matched) return
        const at = event.messages.at(-1)?.role === "user" ? event.messages.length - 1 : event.messages.length
        event.messages.splice(at, 0, Message.user(reminder))
        yield* bus.publish(SessionEvent.Synthetic, { sessionID: session.id, text: reminder })
      }),
    )
    const owners = yield* ContextOwners.Service
    yield* owners.register("icm", ContextFixture.registration({ labels: template }))
    const runner = yield* SessionRunner.Service
    for (const _ of [1, 2, 3]) {
      yield* sessions.prompt({ sessionID: session.id, text: "continue", resume: false })
      yield* runner.drain({ sessionID: session.id })
    }
    const db = (yield* Database.Service).db
    const stored = (yield* db.select().from(SessionMessageTable).all()).filter(
      (row) => row.session_id === session.id && row.type === "synthetic" && JSON.stringify(row.data).includes(reminder),
    )
    const requests = yield* Requests
    const labelled = requests.map((body) => {
      for (const message of body.messages) {
        if (typeof message.content === "string") continue
        const index = message.content.findIndex((block) => block.type === "text" && block.text === reminder)
        if (index < 0) continue
        const next = message.content[index + 1]
        return next?.type === "text" && /^\n?<icm-id>msg\d{4,}<\/icm-id>$/.test(next.text ?? "")
      }
      return false
    })
    expect(stored).toHaveLength(1)
    expect(requests).toHaveLength(3)
    expect(seen).toEqual([
      { matched: false, parts: [] },
      { matched: true, parts: [1] },
      { matched: true, parts: [1] },
    ])
    // Positive calibration: the same stored reminder is labelled on the wire, but never before the hooks.
    expect(labelled.slice(1)).toEqual([true, true])
  }),
)
