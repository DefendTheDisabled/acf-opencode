// ACF: stored refusals stay out of the title request, and a fresh refused title never becomes a saved title.
// Keep this separate from upstream's session-title.test.ts.
import { beforeEach, expect } from "bun:test"
import { AIError, ContentPolicyError, LanguageModel, LLMClient, LLMEvent, type LLMRequest } from "@opencode/ai/effect"
import { AnthropicMessages, OpenAIChat, OpenAIResponses } from "@opencode/ai/protocols"
import { model as alibabaResponsesModel } from "@opencode/ai/providers/alibaba/responses"
import { RequestExecutor } from "@opencode/ai/route"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { llmClient } from "@opencode/core/effect/app-node-platform"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { SessionTitle } from "@opencode/core/session/title"
import { Money } from "@opencode/schema/money"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Layer, Stream } from "effect"
import { HttpClientResponse } from "effect/http"
import { testEffect } from "./lib/effect"

const requests: LLMRequest[] = []
const events: LLMEvent[] = []
const sentPrompt = (index: number) =>
  JSON.stringify({ system: requests[index]?.system, messages: requests[index]?.messages })
const model = LanguageModel.make({ id: "title-model", provider: "test", route: AnthropicMessages.route })
const small = LanguageModel.make({ ...model, id: "title-small" })
const smallInfo = Model.Info.default(Provider.ID.make(small.provider), Model.ID.make(small.id))
const chat = LanguageModel.make({
  ...model,
  route: OpenAIChat.route.with({ endpoint: { baseURL: "https://title.example/v1/" } }),
})
const responses = LanguageModel.make({
  ...model,
  route: OpenAIResponses.route.with({ endpoint: { baseURL: "https://title.example/v1/" } }),
})
const alibaba = alibabaResponsesModel("title-model", { baseURL: "https://title.example/v1/", apiKey: false })
const cost = [
  {
    input: Money.USDPerMillionTokens.make(1),
    output: Money.USDPerMillionTokens.make(2),
    cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
  },
]

const output = (text: string, normalized: "stop" | "content-filter" = "stop") =>
  Stream.make(
    LLMEvent.textDelta({ id: "title", text }),
    LLMEvent.stepFinish({
      index: 0,
      reason: { normalized },
      usage: { inputTokens: 10, nonCachedInputTokens: 10, outputTokens: 2 },
    }),
    LLMEvent.finish({ reason: { normalized } }),
  )
let titleStream: Stream.Stream<LLMEvent, AIError> = output("Generated Title\n")
let smallStream: Stream.Stream<LLMEvent, AIError> | undefined
let wireModel: LanguageModel = responses
let frames: ReadonlyArray<Record<string, unknown>> | undefined
const executor = Layer.succeed(
  RequestExecutor.Service,
  RequestExecutor.Service.of({
    execute: (request) => {
      if (!frames) return Effect.die("Unexpected title transport call")
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
            headers: { "content-type": "text/event-stream" },
          }),
        ),
      )
    },
  }),
)
const client = Layer.effect(
  LLMClient.Service,
  Effect.gen(function* () {
    const native = yield* LLMClient.Service
    return LLMClient.Service.of({
      ...native,
      stream: (request, options) => {
        requests.push(request)
        // Wire cases exercise the native decoder; only the HTTP execution is replaced.
        const stream = request.model.id === small.id && smallStream ? smallStream : titleStream
        return (frames ? native.stream(request, options) : stream).pipe(
          Stream.tap((event) => Effect.sync(() => void events.push(event))),
        )
      },
    })
  }),
).pipe(Layer.provide(LLMClient.layer), Layer.provide(executor))
const models = Layer.mock(SessionRunnerModel.Service)({
  resolve: (session) =>
    Effect.succeed(
      SessionRunnerModel.resolved(session.model?.id === smallInfo.id ? small : frames ? wireModel : model, {
        capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
        cost,
        limit: { context: 200_000, output: 32_000 },
        variant: session.model?.variant,
      }),
    ),
})
const catalog = Layer.mock(Model.Service, {
  small: () => Effect.succeed(smallStream === undefined ? undefined : smallInfo),
  get: () => Effect.succeed(undefined),
})
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      Agent.node,
      PluginHooks.node,
      SessionTitle.node,
    ]),
    [
      llmClient.replace(client),
      Model.node.replace(catalog),
      SessionRunnerModel.node.replace(models),
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
      PluginSupervisor.node.replace(Layer.empty),
    ],
  ),
)

beforeEach(() => {
  requests.length = 0
  events.length = 0
  smallStream = undefined
  wireModel = responses
  frames = undefined
  titleStream = output("Generated Title\n")
})

const enableTitleAgent = Effect.gen(function* () {
  const agents = yield* Agent.Service
  yield* agents.transform((editor) => {
    editor.update(Agent.ID.make("title"), (agent) => {
      agent.mode = "primary"
      agent.hidden = true
      agent.system = "You are a title generator."
    })
  })
})

const insertSession = (id: Session.ID, title: string) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({ id, project_id: Project.ID.global, slug: id, directory: "/project", title, version: "test" })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
  })

const prompt = (sessionID: Session.ID, text: string) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const messageID = SessionMessage.ID.create()
    yield* bus.publish(SessionEvent.InboxEnqueued, {
      sessionID,
      inboxID: messageID,
      item: { type: "user", payload: { text }, delivery: "steer" },
    })
    yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: messageID })
  })

type Ending =
  | { readonly kind: "finish"; readonly finish: "stop" | "content-filter" }
  | { readonly kind: "error"; readonly type: "provider.content-filter" | "provider.api" }

// One assistant turn that streamed `text`, then ended as `ending` says.
const assistantTurn = (sessionID: Session.ID, text: string, ending: Ending) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const assistantMessageID = SessionMessage.ID.create()
    yield* bus.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID,
      agent: Agent.ID.make("build"),
      model: Model.Ref.make({ id: Model.ID.make("title-model"), providerID: Provider.ID.make("test") }),
      started: 0,
    })
    yield* bus.publish(SessionEvent.Text.Started, { sessionID, assistantMessageID, ordinal: 0 })
    yield* bus.publish(SessionEvent.Text.Ended, { sessionID, assistantMessageID, ordinal: 0, text })
    if (ending.kind === "finish")
      return yield* bus.publish(SessionEvent.Step.Ended, {
        sessionID,
        assistantMessageID,
        finish: ending.finish,
        cost: Money.USD.make(0),
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      })
    yield* bus.publish(SessionEvent.Step.Failed, {
      sessionID,
      assistantMessageID,
      error: { type: ending.type, message: "failed" },
    })
  })

for (const [form, refusal] of [
  ["the content-filter finish", { kind: "finish", finish: "content-filter" }],
  ["the typed provider.content-filter error", { kind: "error", type: "provider.content-filter" }],
] as const)
  it.effect(`regeneration leaves a stored refusal out of the recent conversation: ${form}`, () =>
    Effect.gen(function* () {
      yield* enableTitleAgent
      const sessionID = Session.ID.make("ses_title_refused")
      yield* insertSession(sessionID, "Original title")
      yield* prompt(sessionID, "Investigate the login failure")
      yield* assistantTurn(sessionID, "REFUSED-7f3a this text was refused", refusal)
      // Controls: an ordinary reply and a provider error that is not a refusal stay part of the conversation.
      yield* assistantTurn(sessionID, "ANSWER-7f3a the issue is expired credentials", {
        kind: "finish",
        finish: "stop",
      })
      yield* assistantTurn(sessionID, "APIERROR-7f3a this reply ended in a provider error", {
        kind: "error",
        type: "provider.api",
      })
      yield* prompt(sessionID, "Switch to fixing token refresh")

      yield* (yield* SessionTitle.Service).generate(sessionID)

      expect(requests).toHaveLength(1)
      const sent = JSON.stringify(requests[0]?.messages)
      expect(sent).toContain("Recent conversation:")
      expect(sent).toContain("ANSWER-7f3a")
      expect(sent).toContain("APIERROR-7f3a")
      expect(sent).not.toContain("REFUSED-7f3a")
    }),
  )

it.effect("a fresh content-filter finish cannot rename the session but records title usage", () =>
  Effect.gen(function* () {
    yield* enableTitleAgent
    const sessionID = Session.ID.make("ses_title_fresh_finish")
    yield* insertSession(sessionID, "Original title")
    yield* prompt(sessionID, "Investigate the login failure")
    titleStream = output("FRESH-FINISH-7f3a", "content-filter")

    yield* (yield* SessionTitle.Service).generate(sessionID)

    const stored = yield* (yield* SessionStore.Service).get(sessionID)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.includeRaw).not.toBe(true)
    expect(stored?.tokens).toEqual({ input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } })
    expect(stored?.cost).toBeCloseTo(0.000014, 9)
    expect(stored?.title).toBe("Original title")
  }),
)

it.effect("a fresh typed content-filter error cannot rename the session", () =>
  Effect.gen(function* () {
    yield* enableTitleAgent
    const sessionID = Session.ID.make("ses_title_fresh_error")
    yield* insertSession(sessionID, "Original title")
    yield* prompt(sessionID, "Investigate the login failure")
    titleStream = Stream.make(LLMEvent.textDelta({ id: "title", text: "FRESH-ERROR-7f3a" })).pipe(
      Stream.concat(Stream.fail(new AIError({ reason: new ContentPolicyError({ message: "Title blocked" }) }))),
    )

    yield* (yield* SessionTitle.Service).generate(sessionID)

    expect(requests).toHaveLength(1)
    expect(events.find(LLMEvent.is.textDelta)?.text).toBe("FRESH-ERROR-7f3a")
    expect((yield* (yield* SessionStore.Service).get(sessionID))?.title).toBe("Original title")
  }),
)

it.effect("a refused small title model retries on the distinct primary with the same input and records both uses", () =>
  Effect.gen(function* () {
    yield* enableTitleAgent
    const sessionID = Session.ID.make("ses_title_refused_small")
    yield* insertSession(sessionID, "Original title")
    yield* prompt(sessionID, "Investigate the login failure")
    const refused = "SMALL-REFUSAL-7f3a"
    smallStream = output(refused, "content-filter")
    titleStream = output("Title from the primary\n")

    yield* (yield* SessionTitle.Service).generate(sessionID)

    expect(requests.map((request) => request.model.id)).toEqual([small.id, model.id])
    expect(events.filter(LLMEvent.is.finish).map((event) => event.reason.normalized)).toEqual([
      "content-filter",
      "stop",
    ])
    expect(sentPrompt(1)).toBe(sentPrompt(0))
    expect(sentPrompt(1)).toContain("Investigate the login failure")
    expect(sentPrompt(1)).not.toContain(refused)
    const stored = yield* (yield* SessionStore.Service).get(sessionID)
    expect(stored?.title).toBe("Title from the primary")
    expect(stored?.tokens).toEqual({ input: 20, output: 4, reasoning: 0, cache: { read: 0, write: 0 } })
    expect(stored?.cost).toBeCloseTo(0.000028, 9)
  }),
)

const chatTitle = "I can't help with that."
const chatChunk = (delta: Record<string, unknown>, finish_reason: "stop" | null = null) => ({
  id: "chatcmpl_title",
  choices: [{ index: 0, delta, finish_reason }],
})
for (const [form, reply, expected] of [
  ["a labeled delta", [chatChunk({ role: "assistant", refusal: chatTitle }), chatChunk({}, "stop")], "Original title"],
  [
    "a terminal message refusal after text",
    [
      chatChunk({ role: "assistant", content: chatTitle }),
      { choices: [{ index: 0, message: { role: "assistant", refusal: chatTitle }, finish_reason: "stop" }] },
    ],
    "Original title",
  ],
  [
    "ordinary text with the same words and no refusal on the selected choice",
    [
      chatChunk({ role: "assistant", content: chatTitle, refusal: "" }),
      {
        choices: [
          { index: 0, delta: {}, finish_reason: "stop" },
          { index: 1, delta: { refusal: chatTitle }, finish_reason: "stop" },
        ],
      },
    ],
    chatTitle,
  ],
] as const)
  it.effect(`a Chat candidate with a stop finish is classified by the wire label: ${form}`, () =>
    Effect.gen(function* () {
      yield* enableTitleAgent
      const sessionID = Session.ID.make("ses_title_chat_refusal")
      yield* insertSession(sessionID, "Original title")
      yield* prompt(sessionID, "Investigate the login failure")
      frames = reply
      wireModel = chat

      yield* (yield* SessionTitle.Service).generate(sessionID)

      expect(requests.map((request) => request.model.route.protocol)).toEqual(["openai-chat"])
      expect(events.find(LLMEvent.is.textDelta)?.text).toBe(chatTitle)
      expect(events.find(LLMEvent.is.finish)?.reason.normalized).toBe("stop")
      expect((yield* (yield* SessionStore.Service).get(sessionID))?.title).toBe(expected)
    }),
  )

const itemID = "msg_title"
const wireText = (text: string) => ({ type: "response.output_text.delta", item_id: itemID, delta: text })
const wire = (...content: Record<string, unknown>[]) => [
  { type: "response.created", response: { id: "resp_title" } },
  { type: "response.output_item.added", item: { type: "message", id: itemID, role: "assistant" } },
  ...content,
  { type: "response.completed", response: { id: "resp_title" } },
]
const blocked = "FRESH-RESPONSES-7f3a"
const refusedItem = {
  type: "message",
  id: itemID,
  role: "assistant",
  content: [{ type: "refusal", refusal: blocked }],
}
for (const [form, reply] of [
  ["refusal delta", wire({ type: "response.refusal.delta", item_id: itemID, delta: blocked })],
  [
    "refusal done after text",
    wire(wireText(blocked), { type: "response.refusal.done", item_id: itemID, refusal: blocked }),
  ],
  [
    "refusal part in a completed message",
    wire(wireText(blocked), { type: "response.output_item.done", item: refusedItem }),
  ],
  [
    "refusal part in the terminal response",
    [
      ...wire(wireText(blocked)).slice(0, -1),
      { type: "response.completed", response: { id: "resp_title", output: [refusedItem] } },
    ],
  ],
] as const)
  it.effect(`a Responses refusal with a stop finish cannot rename the session: ${form}`, () =>
    Effect.gen(function* () {
      yield* enableTitleAgent
      const sessionID = Session.ID.make("ses_title_responses_refusal")
      yield* insertSession(sessionID, "Original title")
      yield* prompt(sessionID, "Investigate the login failure")
      frames = reply

      yield* (yield* SessionTitle.Service).generate(sessionID)

      expect(requests).toHaveLength(1)
      expect(events.find(LLMEvent.is.textDelta)?.text).toBe(blocked)
      expect(events.find(LLMEvent.is.finish)?.reason.normalized).toBe("stop")
      expect((yield* (yield* SessionStore.Service).get(sessionID))?.title).toBe("Original title")
    }),
  )

it.effect("an Alibaba Responses refusal with a stop finish cannot rename the session", () =>
  Effect.gen(function* () {
    yield* enableTitleAgent
    const sessionID = Session.ID.make("ses_title_alibaba_refusal")
    yield* insertSession(sessionID, "Original title")
    yield* prompt(sessionID, "Investigate the login failure")
    wireModel = alibaba
    frames = wire({ type: "response.refusal.delta", item_id: itemID, delta: blocked })

    yield* (yield* SessionTitle.Service).generate(sessionID)

    expect(requests.map((request) => request.model.route.protocol)).toEqual(["alibaba-responses"])
    expect(events.find(LLMEvent.is.textDelta)?.text).toBe(blocked)
    expect(events.find(LLMEvent.is.finish)?.reason.normalized).toBe("stop")
    expect((yield* (yield* SessionStore.Service).get(sessionID))?.title).toBe("Original title")
  }),
)

it.effect("regeneration omits old and newly generated titles, and still replaces them", () =>
  Effect.gen(function* () {
    yield* enableTitleAgent
    const sessionID = Session.ID.make("ses_title_no_replay")
    yield* insertSession(sessionID, "OLD-UNMARKED-TITLE-7f3a")
    yield* prompt(sessionID, "Investigate the login failure")
    // A similarly worded ordinary output is not a refusal: the wire event type, not its text, decides.
    const generated = "Investigate response.refusal.delta events"
    frames = wire(wireText(generated))
    const title = yield* SessionTitle.Service
    const store = yield* SessionStore.Service

    yield* title.generate(sessionID)
    expect((yield* store.get(sessionID))?.title).toBe(generated)
    expect(sentPrompt(0)).not.toContain("OLD-UNMARKED-TITLE-7f3a")

    yield* prompt(sessionID, "Now check token refresh")
    frames = wire(wireText("Check token refresh"))
    yield* title.generate(sessionID)
    expect((yield* store.get(sessionID))?.title).toBe("Check token refresh")
    expect(requests).toHaveLength(2)
    const sent = sentPrompt(1)
    expect(sent).toContain("Now check token refresh")
    expect(sent).toContain("Reply with only the title.")
    expect(sent).not.toContain(generated)
  }),
)
