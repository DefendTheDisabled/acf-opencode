// CP-ocp-123 U3: what the model reads, through real model runs with a test model: the answer's tag rendered at
// request assembly from the link on its own row (4.5; T17's tag, T21, T22), in the primary request and generate,
// with a later non-builtin context hook under a refusing notice policy (an ICM-managed session's), and with the
// Location's switches off; and `question` absent where User Tasks are on, so `/init`'s instruction to call it costs
// one refused call (4.10; T45).
import { describe, expect } from "bun:test"
import path from "path"
import { Effect, Layer } from "effect"
import { LanguageModel } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols/openai-chat"
import { TestLLM } from "@opencode/ai/testing"
import { InterlinkConfig } from "@opencode/core/acf/interlink/config"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../../fixture/global"
import { offlineModels } from "../../fixture/models"
import { tmpdirScoped } from "../../fixture/tmpdir"
import { testEffect } from "../../lib/effect"
import { eventually } from "./harness"
import { reload } from "./user-tasks-harness"

const llmLayer = TestLLM.testLayer({ fallback: TestLLM.text("Noted.", "noted") })
const it = testEffect(
  Layer.merge(
    llmLayer,
    AppNodeBuilder.build(LayerNode.group([Session.node, LocationServiceMap.node, SdkPlugins.node, AcfInterlink.node]), [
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
                  // An ICM-managed session's model: request-only content is refused (CP-ocp-075).
                  notices: { requestOnly: "refuse" },
                },
              ),
            ),
        }),
      ),
    ]),
  ),
)

const model = Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") })
const allow = [{ action: "interlink", resource: "*", effect: "allow" }]
const SUBJECT = "Pick the delivery day"
const tui = { acf: { origin: { kind: "user", channel: "tui", at: 1 } } }

const settings = (interlink: Record<string, unknown>) => ({
  interlink,
  agents: { principal: { mode: "primary", model: "test/parent", permissions: allow } },
})

const write = (dir: string, interlink: Record<string, unknown>) =>
  Effect.promise(() => Bun.write(path.join(dir, "opencode.json"), JSON.stringify(settings(interlink))))

/** Each request as its JSON text, in order. */
const sent = Effect.gen(function* () {
  const llm = yield* TestLLM.Test
  return (yield* llm.requests()).map((request) => JSON.stringify(request))
})
/** Occurrences of `needle` as it appears inside the request's JSON text (its quotes escaped). */
const count = (haystack: string, needle: string) => haystack.split(encoded(needle)).length - 1
const encoded = (value: string) => JSON.stringify(value).slice(1, -1)
const at = (haystack: string, needle: string) => haystack.indexOf(encoded(needle))

/**
 * A session whose agent sends one async User Task by a real tool call, then ends its turn. Returns the session and the
 * task's ID.
 */
const withTask = (dir: string, interlink: Record<string, unknown> = { enabled: true, user_tasks: true }) =>
  Effect.gen(function* () {
    yield* write(dir, interlink)
    const sessions = yield* Session.Service
    const llm = yield* TestLLM.Test
    const session = yield* sessions.create({
      location: { directory: AbsolutePath.make(dir) },
      title: "User Task session",
      agent: Agent.ID.make("principal"),
      model,
    })
    yield* llm.push(
      TestLLM.toolCall("call_task", "interlink", {
        kind: "task",
        user: true,
        description: SUBJECT,
        prompt: "Choose Tuesday or Thursday for the delivery; the courier needs a day by noon.",
      }),
      TestLLM.text("Sent the User Task.", "sent"),
    )
    yield* sessions.prompt({ sessionID: session.id, text: "Ask the user about the delivery.", metadata: tui })
    yield* sessions.wait(session.id)
    const list = yield* AcfInterlink.Service.use((service) => service.userTasks.list())
    const task = list.tasks.find((item) => item.sessionID === session.id)
    if (task === undefined) return yield* Effect.die(new Error("the agent's User Task was not sent"))
    return { session, task: task.id }
  })

const answer = (task: string, body: string, messageID = SessionMessage.ID.create()) =>
  AcfInterlink.Service.use((service) =>
    service.userTasks.answer({ id: task, messageID, prompt: { text: body }, metadata: tui }),
  ).pipe(Effect.map((result) => ({ result, messageID })))

describe("CP-ocp-123 U3: the answer's tag in what the model reads", () => {
  it.live("T17, T21: the next request carries one tag first in the answer; ordinary messages carry none", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const sessions = yield* Session.Service
      const { session, task } = yield* withTask(tmp.path)
      const tag = InterlinkText.answerTag(task, SUBJECT)
      expect(tag).toBe(`[Answer to User Task · ${task} · "${SUBJECT}"]`)
      const before = (yield* sent).length
      const { result } = yield* answer(task, "Thursday works; I'll be home.")
      expect(result).toEqual({ answered: true })
      yield* sessions.wait(session.id)
      const requests = (yield* sent).slice(before)
      expect(requests.length).toBeGreaterThan(0)
      const request = requests.at(-1)!
      expect(count(request, tag)).toBe(1)
      // The tag is the first part of the answer's own message, ahead of the user's words, which follow unchanged.
      expect(request).toContain(`${JSON.stringify(tag)}}`)
      expect(at(request, tag)).toBeLessThan(at(request, "Thursday works; I'll be home."))
      expect(at(request, tag)).toBeGreaterThan(at(request, "Ask the user about the delivery."))
      // The stored answer is the user's words alone.
      const stored = (yield* sessions.context(session.id)).filter((message) => message.type === "user").at(-1)
      expect(stored).toMatchObject({ type: "user", text: "Thursday works; I'll be home." })
      expect(JSON.stringify(stored)).not.toContain("[Answer to User Task")
      // Ordinary chat after it carries no tag of its own, and the answer keeps exactly one.
      yield* sessions.prompt({ sessionID: session.id, text: "Thanks.", metadata: tui })
      yield* sessions.wait(session.id)
      const next = (yield* sent).at(-1)!
      expect(count(next, "[Answer to User Task")).toBe(1)
      expect(count(next, tag)).toBe(1)
    }),
  )

  it.live("T21: generate's request carries the tag too", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const sessions = yield* Session.Service
      const { session, task } = yield* withTask(tmp.path)
      yield* answer(task, "Tuesday, please.")
      yield* sessions.wait(session.id)
      const before = (yield* sent).length
      yield* sessions.generate({ sessionID: session.id, prompt: "Summarize the delivery plan in five words." })
      const generated = (yield* sent).slice(before)
      expect(generated).toHaveLength(1)
      expect(count(generated[0]!, InterlinkText.answerTag(task, SUBJECT))).toBe(1)
    }),
  )

  it.live("T21: a later non-builtin context hook sees the tag, and the refusing policy leaves it in place", () =>
    Effect.gen(function* () {
      const seen: boolean[] = []
      yield* SdkPlugins.Service.use((sdk) =>
        sdk.register({
          id: "cp123.later-context-hook",
          effect: (host) =>
            host.session
              .hook("context", (event) =>
                Effect.sync(() => {
                  seen.push(JSON.stringify(event.messages).includes("[Answer to User Task"))
                }),
              )
              .pipe(Effect.asVoid),
        }),
      )
      const tmp = yield* tmpdirScoped()
      const sessions = yield* Session.Service
      const { session, task } = yield* withTask(tmp.path)
      yield* answer(task, "Thursday.")
      yield* sessions.wait(session.id)
      expect(seen.at(-1)).toBe(true)
      const request = (yield* sent).at(-1)!
      expect(count(request, InterlinkText.answerTag(task, SUBJECT))).toBe(1)
      expect(request).toContain("Thursday.")
    }),
  )

  for (const [name, off] of [
    ["Interlink off", { enabled: false, user_tasks: true }],
    ["User Tasks off", { enabled: true, user_tasks: false }],
    ["the marker off", { enabled: true, user_tasks: true, marker: false }],
  ] as const)
    it.live(`T22: an answer kept from before the switch-off keeps its tag (${name})`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const sessions = yield* Session.Service
        const { session, task } = yield* withTask(tmp.path)
        yield* answer(task, "Thursday, kept.")
        yield* sessions.wait(session.id)
        yield* write(tmp.path, off)
        // The watcher is off here: reload the Location's configuration as a file watch would, and wait for it.
        const scoped = (yield* LocationServiceMap.Service).get(session.location)
        yield* reload(scoped)
        yield* eventually(
          Config.Service.use((config) => config.entries()).pipe(
            Effect.map((entries) => {
              const read = InterlinkConfig.read(entries)
              return (
                read.on === off.enabled &&
                read.userTasks === (off.enabled && off.user_tasks) &&
                read.marker === ("marker" in off ? off.marker : off.enabled)
              )
            }),
            Effect.provide(scoped),
          ),
        )
        // The plugin follows the same reload through its observer.
        yield* Effect.sleep("50 millis")
        yield* sessions.prompt({ sessionID: session.id, text: "Anything else?", metadata: tui })
        yield* sessions.wait(session.id)
        const request = (yield* sent).at(-1)!
        expect(count(request, InterlinkText.answerTag(task, SUBJECT))).toBe(1)
      }),
    )

  it.live("T21: an undone answer takes its tag with it; a re-answer carries its own", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const sessions = yield* Session.Service
      const { session, task } = yield* withTask(tmp.path)
      const { messageID } = yield* answer(task, "Tuesday, first try.")
      yield* sessions.wait(session.id)
      yield* sessions.revert.stage({ sessionID: session.id, messageID, files: false })
      yield* sessions.revert.commit(session.id)
      const open = (yield* AcfInterlink.Service.use((service) => service.userTasks.list())).tasks.some(
        (item) => item.id === task,
      )
      expect(open).toBe(true)
      yield* sessions.prompt({ sessionID: session.id, text: "Unrelated chat after the undo.", metadata: tui })
      yield* sessions.wait(session.id)
      expect(count((yield* sent).at(-1)!, "[Answer to User Task")).toBe(0)
      expect((yield* answer(task, "Thursday, final.")).result).toEqual({ answered: true })
      yield* sessions.wait(session.id)
      const request = (yield* sent).at(-1)!
      expect(count(request, InterlinkText.answerTag(task, SUBJECT))).toBe(1)
      expect(at(request, InterlinkText.answerTag(task, SUBJECT))).toBeLessThan(at(request, "Thursday, final."))
      expect(at(request, "Unrelated chat after the undo.")).toBeLessThan(
        at(request, InterlinkText.answerTag(task, SUBJECT)),
      )
    }),
  )
})

describe("CP-ocp-123 U3: /init where User Tasks are on (T45)", () => {
  it.live("a call to the absent question tool is refused at once, and the turn goes on to complete", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, { enabled: true, user_tasks: true })
      const sessions = yield* Session.Service
      const llm = yield* TestLLM.Test
      const session = yield* sessions.create({
        location: { directory: AbsolutePath.make(tmp.path) },
        title: "init",
        agent: Agent.ID.make("principal"),
        model,
      })
      yield* llm.push(
        TestLLM.toolCall("call_question", "question", {
          questions: [{ header: "Scope", question: "Which folders?", options: [{ label: "All", description: "All" }] }],
        }),
        TestLLM.text("Wrote AGENTS.md without asking.", "done"),
      )
      const before = (yield* sent).length
      yield* sessions.command({ sessionID: session.id, command: "init", text: "" })
      yield* sessions.wait(session.id)
      const requests = (yield* sent).slice(before)
      // The call was made; the next step ran with its refusal; the turn completed.
      expect(requests).toHaveLength(2)
      expect(requests[0]).not.toContain('"name":"question"')
      expect(requests[1]).toContain("call_question")
      expect(requests[1]).toMatch(/No tool named/)
      const assistants = (yield* sessions.context(session.id)).filter((message) => message.type === "assistant")
      expect(JSON.stringify(assistants.at(-1))).toContain("Wrote AGENTS.md without asking.")
    }),
  )
})
