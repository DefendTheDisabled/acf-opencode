import { expect, test } from "bun:test"
import {
  AIError,
  GenerationOptions,
  LLM,
  LLMClient,
  LLMEvent,
  InvalidRequestError,
  LanguageModel,
  Message,
  ToolDefinition,
  type LLMRequest,
} from "@opencode/ai"
import { Gemini, OpenAIChat } from "@opencode/ai/protocols"
import { Auth } from "@opencode/ai/route"
import { compileRequest } from "@opencode/ai/route/client"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { llmClient } from "@opencode/core/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { EventTable } from "@opencode/core/event/sql"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionHistoryHook } from "@opencode/core/session/hooked-history"
import type { SessionContext } from "@opencode/core/session/context"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginPromise } from "@opencode/core/plugin/promise"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { Session } from "@opencode/core/session"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { App } from "@opencode/core/app"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Money } from "@opencode/schema/money"
import { Skill } from "@opencode/schema/skill"
import { Shell } from "@opencode/schema/shell"
import { DateTime, Deferred, Effect, Fiber, Layer, Logger, Schema, Stream } from "effect"
import { asc, eq } from "drizzle-orm"
import { testEffect } from "./lib/effect"
import { host } from "./plugin/host"

let requests: LLMRequest[] = []
const replies = { values: undefined as Array<string | AIError> | undefined }
/** Runs before a request's response streams; tests hold it back to keep a background summary in flight. */
let beforeResponse: Effect.Effect<void> = Effect.void
const model = LanguageModel.make({
  id: "summary-model",
  provider: "test",
  route: OpenAIChat.route,
})
const cost = [
  {
    input: Money.USDPerMillionTokens.make(1),
    output: Money.USDPerMillionTokens.make(2),
    cache: {
      read: Money.USDPerMillionTokens.make(0.1),
      write: Money.USDPerMillionTokens.make(0.5),
    },
  },
]
const client = Layer.mock(LLMClient.Service)({
  stream: (request: LLMRequest) => {
    requests.push(request)
    const answer = replies.values?.shift() ?? "## Objective\n- manual summary"
    if (answer instanceof AIError) return Stream.fail(answer)
    return Stream.fromEffect(beforeResponse).pipe(
      Stream.drain,
      Stream.concat(
        Stream.make(
          LLMEvent.textDelta({ id: "summary", text: answer }),
          LLMEvent.stepFinish({
            index: 0,
            reason: { normalized: "stop" },
            usage: {
              inputTokens: 15,
              outputTokens: 6,
              nonCachedInputTokens: 10,
              cacheReadInputTokens: 3,
              cacheWriteInputTokens: 2,
              reasoningTokens: 2,
            },
          }),
          LLMEvent.finish({
            reason: { normalized: "stop" },
          }),
        ),
      ),
    )
  },
  generate: () => Effect.die("unused"),
})
const resolved = SessionRunnerModel.resolved(model, {
  capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
  cost,
  limit: { context: 200_000, output: 32_000 },
})
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      SessionCompaction.node,
      SessionModelRequest.node,
      PluginHooks.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      llmClient.replace(client),
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
    ],
  ),
)
const presented = (...input: Parameters<Effect.Success<typeof SessionHistoryHook.make>>) =>
  Effect.flatMap(SessionHistoryHook.make, (prepare) => prepare(...input))

test("compaction prompt preserves detailed work state and relevant files", () => {
  const prompt = SessionCompaction.buildPrompt(false)

  expect(prompt).toContain("## Work State")
  expect(prompt).toContain("### Completed")
  expect(prompt).toContain("### Active")
  expect(prompt).toContain("### Blocked")
  expect(prompt).toContain("## Relevant Files")
})

it.effect("compaction describes tool media without embedding base64", () =>
  Effect.gen(function* () {
    const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"
    const recent = yield* recentWithToolOutput(Session.ID.make("ses_tool_media"), [
      { type: "text", text: "Image read successfully" },
      {
        type: "file",
        uri: `data:image/png;base64,${base64}`,
        mime: "image/png",
        name: "pixel.png",
      },
    ])

    expect(recent).toContain("[Tool result]: Image read successfully\n[Attached image/png: pixel.png]")
    expect(recent).not.toContain(base64)
  }),
)

it.effect("compaction truncation does not split surrogate pairs", () =>
  Effect.gen(function* () {
    const prefix = "a".repeat(1_249)
    const split = yield* recentWithToolOutput(Session.ID.make("ses_truncate_split"), [
      { type: "text", text: `${prefix}😀suffix` },
    ])
    const whole = yield* recentWithToolOutput(Session.ID.make("ses_truncate_whole"), [
      { type: "text", text: "😀".repeat(1_250) },
    ])

    expect(split).toEndWith(`[Tool result]: ${prefix}😀\n[truncated]`)
    expect(whole).toEndWith(`[Tool result]: ${"😀".repeat(1_250)}`)
  }),
)

it.effect("summaries written before kept-message references keep their stored recent text", () =>
  Effect.gen(function* () {
    const id = Session.ID.make("ses_legacy_recent")
    yield* insertSession(id)
    yield* storeMessages(id, [textUser("Kept question")])
    const db = (yield* Database.Service).db
    // Stored before v2.1: the kept text sits in `recent`, with no reference.
    const legacy = {
      status: "completed" as const,
      reason: "auto" as const,
      summary: "## Objective\n- legacy",
      recent: "[User]: Kept question as flattened then",
      time: { created: 0 },
    }
    yield* db
      .insert(SessionMessageTable)
      .values({
        id: SessionMessage.ID.create(),
        session_id: id,
        type: "compaction",
        seq: 2,
        time_created: 0,
        data: legacy,
      })
      .run()
      .pipe(Effect.orDie)
    const store = yield* SessionStore.Service
    const [compaction] = yield* store.context(id)
    expect(compaction).toMatchObject({
      type: "compaction",
      metadata: { recent: "[User]: Kept question as flattened then" },
    })
    expect(compaction).not.toHaveProperty("recent")
  }),
)

it.effect("forks rebuild the recent text of a summary they copied", () =>
  Effect.gen(function* () {
    const parentID = Session.ID.make("ses_fork_recent_parent")
    const childID = Session.ID.make("ses_fork_recent_child")
    const session = yield* insertSession(parentID)
    const messages = [textUser("Earlier question"), textUser("Kept question")]
    yield* storeMessages(parentID, messages)
    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    const store = yield* SessionStore.Service
    const [parent] = yield* store.context(parentID)
    expect(parent).toMatchObject({ type: "compaction", metadata: { recent: "[User]: Kept question" } })

    const bus = yield* Bus.Service
    yield* bus.publish(SessionEvent.Forked, {
      sessionID: childID,
      parentID,
      boundary: { type: "through", messageID: parent.id },
    })
    const [child] = yield* store.context(childID)
    expect(child).toMatchObject({ type: "compaction", metadata: { recent: "[User]: Kept question" } })
    expect(child.metadata?.keepID).not.toBe(parent.metadata?.keepID)
  }),
)

it.effect("ignores non-message keepID strings when loading history or forking", () =>
  Effect.gen(function* () {
    const parentID = Session.ID.make("ses_invalid_keepid_parent")
    const childID = Session.ID.make("ses_invalid_keepid_child")
    yield* insertSession(parentID)
    const compaction = SessionMessage.CompactionCompleted.make({
      id: SessionMessage.ID.create(),
      type: "compaction",
      status: "completed",
      reason: "manual",
      summary: "## Objective\n- plugin summary",
      metadata: { keepID: "not-a-msg-id" },
      time: { created: DateTime.makeUnsafe(0) },
    })
    yield* storeMessages(parentID, [textUser("Earlier question"), compaction])

    const store = yield* SessionStore.Service
    const [parent] = yield* store.context(parentID)
    expect(parent).toMatchObject({
      type: "compaction",
      metadata: { keepID: "not-a-msg-id" },
    })

    const bus = yield* Bus.Service
    yield* bus.publish(SessionEvent.Forked, {
      sessionID: childID,
      parentID,
      boundary: { type: "through", messageID: compaction.id },
    })
    const [child] = yield* store.context(childID)
    expect(child).toMatchObject({
      type: "compaction",
      metadata: { keepID: "not-a-msg-id" },
    })
  }),
)

const textUser = (text: string) =>
  SessionMessage.User.make({
    id: SessionMessage.ID.create(),
    type: "user",
    text,
    time: { created: DateTime.makeUnsafe(0) },
  })

test("compaction prompt requires the checkpoint headings in order", () => {
  const prompt = SessionCompaction.buildPrompt(false)
  expect(prompt.match(/^#{2,3} .+$/gm)).toEqual([
    "## Objective",
    "## Requirements",
    "## Decisions",
    "## Work State",
    "### Completed",
    "### Active",
    "### Blocked",
    "## Next Move",
    "## Relevant Files",
    "## Important Context",
  ])
})

test("compaction update prompt rewrites legacy checkpoints only when asked", () => {
  const rewrite = "The existing checkpoint was written with an earlier format"
  expect(SessionCompaction.buildPrompt(true, true)).toContain(rewrite)
  expect(SessionCompaction.buildPrompt(true)).not.toContain(rewrite)
  expect(SessionCompaction.buildPrompt(false, true)).not.toContain(rewrite)
})

test("compaction prompts prohibit task execution", () => {
  for (const update of [false, true])
    expect(SessionCompaction.buildPrompt(update)).toContain("Do not continue the task or call tools")
})

it.effect("auto compaction estimates current content against the buffered prompt ceiling", () =>
  Effect.gen(function* () {
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_input_limit"))
    const input = (tokens: number, limit: { context: number; input?: number; output: number }) => ({
      session,
      model: SessionRunnerModel.resolved(model, {
        capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"] },
        cost: [],
        limit,
      }),
      messages: [
        Schema.decodeUnknownSync(SessionMessage.Assistant)({
          id: SessionMessage.ID.make("msg_assistant"),
          type: "assistant",
          agent: Agent.defaultID,
          model: { id: "summary-model", providerID: "test" },
          content: [{ type: "text", text: "Done" }],
          tokens: { input: tokens, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 0, completed: 0 },
        }),
      ],
      agent: {
        id: Agent.defaultID,
        info: { ...Agent.Info.default(Agent.defaultID), system: "You are a helpful assistant." },
      },
      initial: "Project instructions.",
      tools: {
        definitions: [
          ToolDefinition.make({ name: "read", description: "Read files", inputSchema: { type: "object" } }),
        ],
        execute: () => Effect.die("unused"),
      },
    })
    // An automatic compaction that is not due is skipped.
    const due = (context: SessionContext.Loaded) =>
      compaction.compact({ reason: "auto", context }).pipe(Effect.map((outcome) => outcome.status !== "skipped"))

    // 85% of the input limit, which takes precedence over the context window.
    const inputLimited = { context: 400_000, input: 272_000, output: 128_000 }
    expect(yield* due(input(231_199, inputLimited))).toBe(false)
    expect(yield* due(input(231_200, inputLimited))).toBe(true)
    const native = (tokens: number, limit: { context: number; input?: number; output: number } = inputLimited) => {
      const selected = input(tokens, limit)
      return { ...selected, model: { ...selected.model, compaction: { type: "native" as const } } }
    }
    expect(yield* due(native(231_199))).toBe(false)
    expect(yield* due(native(231_200))).toBe(true)
    expect(yield* due(native(1_000_000, { context: 0, input: undefined, output: 0 }))).toBe(false)

    // The summary's 16k output limit is more than 15% of a 100k window, so it sets the ceiling.
    const contextLimited = { context: 100_000, output: 10_000 }
    expect(yield* due(input(83_999, contextLimited))).toBe(false)
    expect(yield* due(input(84_000, contextLimited))).toBe(true)

    // The reply limit does not lower the ceiling.
    const outputLimited = { context: 100_000, output: 30_000 }
    expect(yield* due(input(83_999, outputLimited))).toBe(false)
    expect(yield* due(input(84_000, outputLimited))).toBe(true)

    // A buffer that leaves the model no room, such as one set for a larger model, falls back to the default reserve.
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* compaction.transform((editor) => editor.configure({ buffer: 100_000 }))
        expect(yield* due(input(60_000, contextLimited))).toBe(false)
        expect(yield* due(input(84_000, contextLimited))).toBe(true)
      }),
    )

    const assistant = input(89_000, contextLimited).messages[0]
    const tool = SessionMessage.AssistantTool.make({
      type: "tool",
      id: "call_read",
      name: "read",
      state: { status: "completed", input: {}, content: [{ type: "text", text: "x".repeat(4_000) }] },
      time: { created: DateTime.makeUnsafe(0) },
    })
    const grown = { ...input(89_000, contextLimited), messages: [{ ...assistant, content: [tool] }] }
    expect(SessionCompaction.estimateContext(grown)).toBe(90_000)
    expect(yield* due(grown)).toBe(true)

    const interrupted = { ...assistant, id: SessionMessage.ID.create(), tokens: undefined }
    expect(SessionCompaction.estimateContext({ ...grown, messages: [...grown.messages, interrupted] })).toBe(90_001)
    // Without provider usage, include 20 tokens for the system prompt, instructions, and tool definition.
    expect(SessionCompaction.estimateContext({ ...grown, messages: [interrupted] })).toBe(21)
    // Another provider's usage is not trusted either.
    const foreign = { ...assistant, model: { ...assistant.model, providerID: Provider.ID.make("other") } }
    expect(SessionCompaction.estimateContext({ ...grown, messages: [foreign] })).toBe(21)
    expect(
      SessionCompaction.estimateContext({
        ...grown,
        messages: [{ ...interrupted, tokens: input(0, contextLimited).messages[0].tokens }],
      }),
    ).toBe(21)

    const media = [
      { type: "file", mime: "image/png", uri: `data:image/png;base64,${"a".repeat(100_000)}` },
      { type: "file", mime: "application/pdf", uri: `data:application/pdf;base64,${"a".repeat(100_000)}` },
    ] as const
    const messages = [
      { ...assistant, content: [{ ...tool, state: { status: "completed" as const, input: {}, content: media } }] },
    ]
    expect(SessionCompaction.estimateContext({ ...grown, messages })).toBe(92_500)
    const user = Schema.decodeUnknownSync(SessionMessage.User)({
      id: SessionMessage.ID.create(),
      type: "user",
      text: "",
      files: media.map((file) => ({ mime: file.mime, data: "a".repeat(100_000), source: { type: "inline" } })),
      time: { created: 0 },
    })
    expect(SessionCompaction.estimateContext({ ...grown, messages: [...messages, user] })).toBe(96_000)
    for (const [modalities, tokens, fallback] of [
      [["text", "image"], 92_040, 1_520],
      [["text", "pdf"], 93_042, 2_021],
      [["text"], 89_082, 41],
    ] as const) {
      const selected = {
        ...grown,
        model: { ...grown.model, capabilities: { ...grown.model.capabilities, input: modalities } },
      }
      expect(SessionCompaction.estimateContext({ ...selected, messages: [...messages, user] })).toBe(tokens)
      expect(SessionCompaction.estimateContext({ ...selected, messages: [user] })).toBe(fallback + 20)
    }

    const checkpoint = Schema.decodeUnknownSync(SessionMessage.CompactionCompleted)({
      id: SessionMessage.ID.create(),
      type: "compaction",
      status: "completed",
      reason: "auto",
      summary: "x".repeat(400_000),
      time: { created: 0, completed: 0 },
    })
    expect(yield* due({ ...grown, messages: [checkpoint] })).toBe(false)
  }),
)

/** Seeds the global project plus one session row, returning the projected session. */
const insertSession = (id: Session.ID, overrides?: Partial<typeof SessionTable.$inferInsert>) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({
        id,
        project_id: Project.ID.global,
        slug: id,
        directory: "/project",
        title: id,
        version: "test",
        ...overrides,
      })
      .run()
      .pipe(Effect.orDie)
    const store = yield* SessionStore.Service
    return yield* store
      .get(id)
      .pipe(Effect.flatMap((session) => (session ? Effect.succeed(session) : Effect.die(`session missing: ${id}`))))
  })

const loaded = (session: Session.Info, messages: readonly SessionMessage.Info[]) => ({
  session,
  messages,
  model: resolved,
  agent: { id: Agent.defaultID, info: Agent.Info.default(Agent.defaultID) },
  initial: "Session instructions",
  tools: { definitions: [], execute: () => Effect.die("Compaction must not execute tools") },
})

it.effect("S8 unchanged history round-trips times, proof, tools and attachments exactly", () =>
  Effect.gen(function* () {
    const session = yield* insertSession(Session.ID.create())
    const rows = Schema.decodeUnknownSync(Schema.Array(SessionMessage.Info))([
      {
        id: "msg_user",
        type: "user",
        text: "same",
        time: { created: 123 },
        skills: [{ id: "skill", name: "skill", text: "same" }],
        files: [{ data: "YQ==", mime: "text/plain", source: { type: "inline" }, name: "a.txt" }],
      },
      {
        id: "msg_answer",
        type: "assistant",
        agent: "build",
        model: resolved.ref,
        time: { created: 124, streamed: 125, completed: 126 },
        content: [
          { type: "reasoning", text: "same", native: { signature: "proof" }, time: { created: 124, completed: 125 } },
          { type: "text", text: "same", native: { signature: "text-proof" } },
          {
            type: "tool",
            id: "call",
            name: "read",
            native: { thoughtSignature: "call-proof" },
            state: { status: "completed", input: { x: 1 }, content: [{ type: "text", text: "output" }] },
            time: { created: 124, completed: 126 },
          },
        ],
      },
    ])
    const context = loaded(session, rows)
    const noHook = yield* presented(context, "primary", SessionMessage.ID.create())
    expect(noHook.messages).toBe(rows)
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "history", (event) =>
      Effect.sync(() => {
        expect(typeof event.messages[0].time.created).toBe("number")
        expect(event.purpose).toBe("primary")
      }),
    )
    const unchanged = yield* presented(context, "primary", SessionMessage.ID.create())
    expect(Schema.encodeSync(Schema.Array(SessionMessage.Info))(unchanged.messages)).toEqual(
      Schema.encodeSync(Schema.Array(SessionMessage.Info))(rows),
    )
    expect(unchanged.changed).toBe(false)
    const render = (messages: readonly SessionMessage.Info[]) =>
      JSON.stringify(
        SessionModelRequest.baseTranscript({
          agent: context.agent.info,
          model: context.model,
          tools: context.tools,
          initial: context.initial,
          messages,
        }),
      )
    expect(render(unchanged.messages)).toBe(render(noHook.messages))
  }),
)

it.effect("S8 each callback sees earlier accepted edits and restored facts; malformed results keep that input", () =>
  Effect.gen(function* () {
    const session = yield* insertSession(Session.ID.create())
    const rows = [textUser("original")]
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "history", (event) =>
      Effect.sync(() => {
        if (event.messages[0].type !== "user") throw new Error("bad fixture")
        event.messages[0].text = "first edit"
        event.messages[0].time.created = 999
        Object.assign(event, {
          apiModelID: "wrong",
          model: { id: "wrong", providerID: "wrong" },
          tools: { invented: {} },
          compaction: { auto: true },
        })
      }),
    )
    yield* hooks.register("session", "history", (event) =>
      Effect.sync(() => {
        expect(event.apiModelID).toBe(resolved.model.id)
        expect(event.model).toEqual(resolved.ref)
        expect(event.tools).toEqual({})
        expect(event.compaction).toEqual({ auto: false, buffer: 0, ceiling: 0 })
        expect(event.messages[0]).toMatchObject({ text: "first edit" })
        expect(event.messages[0].time.created).toBe(DateTime.toEpochMillis(rows[0].time.created))
        Object.assign(event, { messages: [{ not: "a row" }] })
      }),
    )
    const result = yield* presented(loaded(session, rows), "primary", SessionMessage.ID.create(), {
      auto: false,
      buffer: 0,
      ceiling: 0,
    })
    expect(result.messages).toEqual([{ ...rows[0], text: "first edit" }])
    expect(rows[0].text).toBe("original")
  }),
)

it.effect("S8 fresh-ID check rejects a stored ID outside the selected window", () =>
  Effect.gen(function* () {
    const session = yield* insertSession(Session.ID.create())
    const hidden = textUser("before checkpoint")
    const shown = textUser("selected")
    yield* storeMessages(session.id, [hidden, shown])
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "history", (event) =>
      Effect.sync(() => {
        event.messages.unshift({ id: hidden.id, type: "synthetic", text: "collision", time: { created: 0 } })
        if (event.messages[1].type === "user") event.messages[1].text = "not accepted either"
      }),
    )
    expect((yield* presented(loaded(session, [shown]), "compaction")).messages).toEqual([shown])
  }),
)

for (const drop of [false, true])
  it.effect(`S8 kept edits and synthetic prefix survive text fallback; checkpoint dropped=${drop}`, () =>
    Effect.gen(function* () {
      requests = []
      const session = yield* insertSession(Session.ID.create())
      const kept = textUser("original kept body")
      const checkpoint = SessionMessage.CompactionCompleted.make({
        id: SessionMessage.ID.create(),
        type: "compaction",
        status: "completed",
        reason: "manual",
        summary: "OLD CHECKPOINT SUMMARY",
        metadata: { keepID: kept.id },
        time: { created: DateTime.makeUnsafe(0) },
      })
      const older = textUser("newest detail ".repeat(8_000))
      const latest = textUser("kept future exchange")
      yield* storeMessages(session.id, [kept, checkpoint, older, latest])
      const store = yield* SessionStore.Service
      const messages = yield* store.context(session.id)
      const hooks = yield* PluginHooks.Service
      const prefix = SessionMessage.ID.create()
      yield* hooks.register("session", "history", (event) =>
        Effect.sync(() => {
          expect(event.purpose).toBe("compaction")
          if (!event.kept || event.kept[0]?.type !== "user") throw new Error("missing kept rows")
          event.kept[0].text = "KEPT EDIT ACCEPTED"
          if (drop) event.messages = event.messages.filter((row) => row.id !== checkpoint.id)
          event.messages.unshift({ id: prefix, type: "synthetic", text: "PREFIX CARRIER", time: { created: 0 } })
        }),
      )
      yield* hooks.register("session", "history", (event) =>
        Effect.sync(() => {
          if (!drop)
            expect(event.messages.find((row) => row.id === checkpoint.id)?.metadata?.recent).toContain(
              "KEPT EDIT ACCEPTED",
            )
        }),
      )
      const compaction = yield* SessionCompaction.Service
      const context = { ...loaded(session, messages), model: { ...resolved, limit: { context: 8_000, output: 1_000 } } }
      const bus = yield* Bus.Service
      const inputID = SessionMessage.ID.create()
      yield* bus.publish(SessionEvent.Compaction.Started, { sessionID: session.id, reason: "manual", inputID })
      expect(yield* compaction.compact({ reason: "manual", context, inputID })).toEqual({ status: "completed" })
      const body = JSON.stringify(requests[0].messages)
      expect(body).toContain("newest detail")
      expect(body).not.toContain("original kept body")
      if (!drop) {
        expect(requests[0].messages.slice(0, 2).map((row) => row.id)).toEqual([prefix, checkpoint.id])
        expect(body).toContain("PREFIX CARRIER")
        expect(body).toContain("KEPT EDIT ACCEPTED")
        expect(body).toContain("OLD CHECKPOINT SUMMARY")
      }
      if (drop) expect(body).not.toContain("OLD CHECKPOINT SUMMARY")
    }),
  )

it.effect("S8 keeps collections disjoint and restores both after a kept-to-primary move", () =>
  Effect.gen(function* () {
    const session = yield* insertSession(Session.ID.create())
    const kept = textUser("keep original")
    const checkpoint = SessionMessage.CompactionCompleted.make({
      id: SessionMessage.ID.create(),
      type: "compaction",
      status: "completed",
      reason: "manual",
      summary: "checkpoint",
      metadata: { keepID: kept.id },
      time: { created: DateTime.makeUnsafe(0) },
    })
    yield* storeMessages(session.id, [kept, checkpoint])
    const rows = yield* (yield* SessionStore.Service).context(session.id)
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "history", (event) =>
      Effect.sync(() => {
        if (!event.kept) throw new Error("missing kept")
        event.messages.unshift(...event.kept)
        event.kept = []
      }),
    )
    const result = yield* presented(loaded(session, rows), "primary", SessionMessage.ID.create())
    expect(result.messages).toEqual(rows)
  }),
)

it.effect("S8 primary renders accepted kept edits once through its checkpoint", () =>
  Effect.gen(function* () {
    const session = yield* insertSession(Session.ID.create())
    const kept = textUser("original kept")
    const checkpoint = SessionMessage.CompactionCompleted.make({
      id: SessionMessage.ID.create(),
      type: "compaction",
      status: "completed",
      reason: "manual",
      summary: "checkpoint",
      metadata: { keepID: kept.id },
      time: { created: DateTime.makeUnsafe(0) },
    })
    yield* storeMessages(session.id, [kept, checkpoint, textUser("latest")])
    const rows = yield* (yield* SessionStore.Service).context(session.id)
    const context = loaded(session, rows)
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "history", (event) =>
      Effect.sync(() => {
        expect(event.purpose).toBe("primary")
        if (event.kept?.[0]?.type !== "user") throw new Error("missing kept row")
        event.kept[0].text = "KEPT_ONCE"
      }),
    )
    const result = yield* presented(context, "primary", SessionMessage.ID.create())
    // Message metadata also carries recent for consumers; only content is sent as prompt text.
    const body = SessionModelRequest.baseTranscript({
      agent: context.agent.info,
      model: context.model,
      tools: context.tools,
      initial: context.initial,
      messages: result.messages,
    })
      .messages.flatMap((message) => message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])))
      .join("\n")
    expect(body).not.toContain("original kept")
    expect(body.split("KEPT_ONCE")).toHaveLength(2)
  }),
)

// CP-ocp-074 implementation audit S-1. Assistant rows, ICM's main use, go through the real `prepare` path (encode,
// callback, decode, restore, encode), the host's single converter and a compiled request. The request is only
// compiled and never sent. Gemini is the wire because it shows `thoughtSignature` on text, reasoning and calls.
const geminiModel = Gemini.route
  .with({ endpoint: { baseURL: "https://fixture.test/v1beta/" }, auth: Auth.header("x-goog-api-key", "fixture") })
  .model({ id: "gemini-3-flash-preview" })
const geminiResolved = SessionRunnerModel.resolved(geminiModel, {
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  cost,
  limit: { context: 200_000, output: 32_000 },
})
const geminiRef = { id: geminiResolved.ref.id, providerID: geminiResolved.ref.providerID }
const rowsCodec = Schema.Array(SessionMessage.Info)
const encodeRows = Schema.encodeSync(rowsCodec)
const assistantOf = (rows: ReadonlyArray<ReturnType<typeof encodeRows>[number]>, id: SessionMessage.ID) => {
  const row = rows.find((item) => item.id === id)
  if (row?.type !== "assistant") throw new Error("missing assistant row")
  return row
}

/** Stores encoded rows as a session's history and returns them as the runner would load them. */
const storedHistory = (encoded: ReadonlyArray<unknown>) =>
  Effect.gen(function* () {
    const session = yield* insertSession(Session.ID.create())
    yield* storeMessages(session.id, Schema.decodeUnknownSync(rowsCodec)(encoded))
    const store = yield* SessionStore.Service
    const rows = yield* store.context(session.id)
    return { session, store, rows, context: { ...loaded(session, rows), model: geminiResolved } }
  })

/** The converter's transcript for these rows, and the Gemini request compiled from it. */
const compiled = (context: ReturnType<typeof loaded>, messages: ReadonlyArray<SessionMessage.Info>) =>
  Effect.gen(function* () {
    const transcript = SessionModelRequest.baseTranscript({
      agent: context.agent.info,
      model: geminiResolved,
      tools: context.tools,
      initial: context.initial,
      messages,
    })
    const wire = yield* compileRequest(LLM.request({ model: geminiModel, messages: transcript.messages })).pipe(
      Effect.orDie,
    )
    const serialized = JSON.stringify(wire.body)
    const body: { contents: ReadonlyArray<{ role: string; parts: ReadonlyArray<unknown> }> } = JSON.parse(serialized)
    return {
      converted: JSON.stringify(transcript.messages),
      wire: serialized,
      modelTurns: body.contents.filter((item) => item.role === "model").map((item) => item.parts),
    }
  })

it.effect("S8 prepare: edited assistant text loses its proof, unchanged parts keep theirs, tags append plain", () =>
  Effect.gen(function* () {
    const ids = { prose: SessionMessage.ID.create(), tagged: SessionMessage.ID.create() }
    const { session, store, rows, context } = yield* storedHistory([
      { id: SessionMessage.ID.create(), type: "user", text: "first question", time: { created: 1 } },
      {
        id: ids.prose,
        type: "assistant",
        agent: "build",
        model: geminiRef,
        time: { created: 2, completed: 3 },
        content: [
          {
            type: "reasoning",
            text: "think",
            native: { thoughtSignature: "reasoning-proof" },
            time: { created: 2, completed: 3 },
          },
          { type: "text", text: "answer", native: { thoughtSignature: "answer-proof" } },
          { type: "text", text: "second part", native: { thoughtSignature: "second-proof" } },
        ],
      },
      { id: SessionMessage.ID.create(), type: "user", text: "second question", time: { created: 4 } },
      {
        id: ids.tagged,
        type: "assistant",
        agent: "build",
        model: geminiRef,
        time: { created: 5, completed: 6 },
        content: [
          {
            type: "reasoning",
            text: "again",
            native: { thoughtSignature: "reasoning-proof-2" },
            time: { created: 5, completed: 6 },
          },
          { type: "text", text: "kept answer", native: { thoughtSignature: "kept-proof" } },
        ],
      },
    ])
    const before = encodeRows(rows)
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "history", (event) =>
      Effect.sync(() => {
        const prose = event.messages.find((row) => row.id === ids.prose)
        const tagged = event.messages.find((row) => row.id === ids.tagged)
        if (prose?.type !== "assistant" || tagged?.type !== "assistant") throw new Error("bad fixture")
        const answer = prose.content[1]
        if (answer.type !== "text") throw new Error("bad fixture")
        // The new text equals no text of its row, so it is an edit. The plugin leaves every `native` alone: the host
        // drops the edited item's proof itself. The tag is appended after the survivors, which align without it.
        answer.text = "answer [edited]"
        prose.content.push({ type: "text", text: "[tag]" })
        // A tag-only append leaves the original text and its proof untouched.
        tagged.content.push({ type: "text", text: "[tag]" })
      }),
    )
    const prepared = yield* presented(context, "primary", SessionMessage.ID.create())
    const after = encodeRows(prepared.messages)
    const prose = assistantOf(before, ids.prose)
    expect(prepared.changed).toBe(true)
    expect(assistantOf(after, ids.prose).content).toEqual([
      prose.content[0],
      { type: "text", text: "answer [edited]" },
      prose.content[2],
      { type: "text", text: "[tag]" },
    ])
    expect({ ...assistantOf(after, ids.prose), content: [] }).toEqual({ ...prose, content: [] })
    expect(assistantOf(after, ids.tagged).content).toEqual([
      ...assistantOf(before, ids.tagged).content,
      { type: "text", text: "[tag]" },
    ])
    expect(after.map((row) => row.id)).toEqual(before.map((row) => row.id))
    // Neither the loaded rows nor the stored rows were touched by the callback's copy.
    expect(encodeRows(rows)).toEqual(before)
    expect(encodeRows(yield* store.context(session.id))).toEqual(before)

    const request = yield* compiled(context, prepared.messages)
    expect(request.converted).toContain("answer [edited]")
    expect(request.converted).not.toContain("answer-proof")
    expect(request.wire).not.toContain("answer-proof")
    expect(request.modelTurns).toMatchObject([
      [
        { text: "think", thought: true, thoughtSignature: "reasoning-proof" },
        { text: "answer [edited]" },
        { text: "second part", thoughtSignature: "second-proof" },
        { text: "[tag]" },
      ],
      [
        { text: "again", thought: true, thoughtSignature: "reasoning-proof-2" },
        { text: "kept answer", thoughtSignature: "kept-proof" },
        { text: "[tag]" },
      ],
    ])
  }),
)

it.effect("S8 prepare: terminal local tool scrubs keep the call's native, the error and the host's fields", () =>
  Effect.gen(function* () {
    const ids = { done: SessionMessage.ID.create(), failed: SessionMessage.ID.create() }
    const tool = (id: string, state: Record<string, unknown>, proof: string) => ({
      type: "tool",
      id,
      name: "read",
      native: { thoughtSignature: proof },
      time: { created: 2, ran: 3, completed: 4 },
      state,
    })
    const { session, store, rows, context } = yield* storedHistory([
      { id: SessionMessage.ID.create(), type: "user", text: "read it", time: { created: 1 } },
      {
        id: ids.done,
        type: "assistant",
        agent: "build",
        model: geminiRef,
        time: { created: 2, completed: 5 },
        content: [
          { type: "text", text: "reading", native: { thoughtSignature: "lead-proof" } },
          tool(
            "call_done",
            { status: "completed", input: { path: "secret.txt" }, content: [{ type: "text", text: "secret body" }] },
            "call-proof",
          ),
        ],
      },
      { id: SessionMessage.ID.create(), type: "user", text: "again", time: { created: 6 } },
      {
        id: ids.failed,
        type: "assistant",
        agent: "build",
        model: geminiRef,
        time: { created: 7, completed: 10 },
        content: [
          tool(
            "call_failed",
            {
              status: "error",
              input: { path: "secret.txt" },
              error: { type: "tool.execution", message: "original error" },
            },
            "failed-proof",
          ),
        ],
      },
    ])
    const before = encodeRows(rows)
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "history", (event) =>
      Effect.sync(() => {
        for (const row of event.messages)
          if (row.type === "assistant")
            for (const item of row.content) {
              if (item.type !== "tool" || (item.state.status !== "completed" && item.state.status !== "error")) continue
              item.state.input = { scrubbed: true }
              if (item.state.status === "completed") item.state.content = [{ type: "text", text: "[pruned]" }]
              // Host-owned: the plugin's attempt to rewrite the call's identity and replay proof is restored.
              item.native = { thoughtSignature: "invented" }
              item.name = "invented"
            }
      }),
    )
    const prepared = yield* presented(context, "primary", SessionMessage.ID.create())
    const after = encodeRows(prepared.messages)
    const done = assistantOf(before, ids.done).content[1]
    const failed = assistantOf(before, ids.failed).content[0]
    if (done.type !== "tool" || done.state.status !== "completed") throw new Error("bad fixture")
    if (failed.type !== "tool" || failed.state.status !== "error") throw new Error("bad fixture")
    expect(assistantOf(after, ids.done).content).toEqual([
      assistantOf(before, ids.done).content[0],
      { ...done, state: { ...done.state, input: { scrubbed: true }, content: [{ type: "text", text: "[pruned]" }] } },
    ])
    expect(assistantOf(after, ids.failed).content).toEqual([
      { ...failed, state: { ...failed.state, input: { scrubbed: true } } },
    ])
    expect(encodeRows(rows)).toEqual(before)
    expect(encodeRows(yield* store.context(session.id))).toEqual(before)

    const request = yield* compiled(context, prepared.messages)
    expect(request.modelTurns).toMatchObject([
      [
        { text: "reading", thoughtSignature: "lead-proof" },
        { functionCall: { id: "call_done", name: "read", args: { scrubbed: true } }, thoughtSignature: "call-proof" },
      ],
      [
        {
          functionCall: { id: "call_failed", name: "read", args: { scrubbed: true } },
          thoughtSignature: "failed-proof",
        },
      ],
    ])
    expect(request.wire).toContain("[pruned]")
    for (const leaked of ["secret.txt", "secret body", "invented"]) {
      expect(request.converted).not.toContain(leaked)
      expect(request.wire).not.toContain(leaked)
    }
    // The errored call keeps its error in the converted request.
    expect(request.converted).toContain("original error")
  }),
)

// The encoded side of every optional key is `optionalKey`: a key is absent or valid, never `undefined`. Assigning
// `undefined` therefore fails that callback's whole result (the next callback is handed the previous accepted state),
// while deleting a key, or editing text and leaving a stale `native`, is valid. `native` is host-owned either way.
for (const variant of ["undefined", "deleted", "stale"] as const) {
  const warnings: unknown[] = []
  const logger = Logger.make((entry) => {
    if (entry.logLevel === "Warn") warnings.push(entry.message)
  })
  it.effect(`S8 prepare: encoded optional keys, ${variant}`, () =>
    Effect.gen(function* () {
      warnings.length = 0
      const ids = { user: SessionMessage.ID.create(), answer: SessionMessage.ID.create() }
      const { rows, context } = yield* storedHistory([
        { id: ids.user, type: "user", text: "question", time: { created: 1 } },
        {
          id: ids.answer,
          type: "assistant",
          agent: "build",
          model: geminiRef,
          time: { created: 2, completed: 3 },
          content: [
            { type: "text", text: "answer", native: { thoughtSignature: "answer-proof" } },
            { type: "text", text: "second", native: { thoughtSignature: "second-proof" } },
          ],
        },
      ])
      const before = encodeRows(rows)
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "history", (event) =>
        Effect.sync(() => {
          const user = event.messages.find((row) => row.id === ids.user)
          if (user?.type !== "user") throw new Error("bad fixture")
          user.text = "first callback edit"
        }),
      )
      yield* hooks.register("session", "history", (event) =>
        Effect.sync(() => {
          const user = event.messages.find((row) => row.id === ids.user)
          const answer = event.messages.find((row) => row.id === ids.answer)
          if (user?.type !== "user" || answer?.type !== "assistant") throw new Error("bad fixture")
          expect(user.text).toBe("first callback edit")
          const first = answer.content[0]
          const second = answer.content[1]
          if (first.type !== "text" || second.type !== "text") throw new Error("bad fixture")
          user.text = "second callback edit"
          first.text = "answer [edited]"
          if (variant === "undefined") Object.assign(first, { native: undefined })
          if (variant === "deleted") {
            delete first.native
            delete second.native
          }
        }),
      )
      const prepared = yield* presented(context, "primary", SessionMessage.ID.create())
      const after = encodeRows(prepared.messages)
      if (variant === "undefined") {
        expect(JSON.stringify(warnings)).toContain("does not decode")
        expect(after).toEqual(
          before.map((row) =>
            row.id === ids.user && row.type === "user" ? { ...row, text: "first callback edit" } : row,
          ),
        )
        return
      }
      expect(JSON.stringify(warnings)).not.toContain("history hook")
      expect(after.find((row) => row.id === ids.user)).toMatchObject({ text: "second callback edit" })
      expect(assistantOf(after, ids.answer).content).toEqual([
        { type: "text", text: "answer [edited]" },
        assistantOf(before, ids.answer).content[1],
      ])
    }).pipe(Effect.provide(Logger.layer([logger]))),
  )
}

it.effect("S8 prepare: a Promise plugin's history callback gets encoded times and its awaited edit is accepted", () =>
  Effect.gen(function* () {
    const session = yield* insertSession(Session.ID.create())
    const rows = [textUser("original")]
    const hooks = yield* PluginHooks.Service
    const seen: Array<{ created: unknown; purpose: unknown; type: unknown }> = []
    yield* PluginPromise.fromPromise({
      id: "history-promise",
      setup: async (ctx) => {
        await ctx.session.hook("history", async (event) => {
          const first = event.messages[0]
          seen.push({ created: first.time.created, purpose: event.purpose, type: first.type })
          // The edit lands after an await, so the host must wait for the Promise, not only call it.
          await Promise.resolve()
          if (first.type === "user") first.text = "edited by promise"
        })
      },
    }).effect(
      host({
        session: { hook: (name, callback, options) => hooks.register("session", name, callback, options) },
      }),
    )
    const result = yield* presented(loaded(session, rows), "primary", SessionMessage.ID.create())
    expect(seen).toEqual([{ created: 0, purpose: "primary", type: "user" }])
    expect(result.changed).toBe(true)
    expect(result.messages).toEqual([{ ...rows[0], text: "edited by promise" }])
    expect(rows[0].text).toBe("original")
  }),
)

// CP-ocp-074 implementation audit S-4 ("know what it costs"): ONE model-free, observational measurement of what a
// registered `history` hook adds to a preparation on a large history. No provider is involved. Nothing here asserts or
// thresholds time: the single logged line is descriptive evidence for the ship decision, and is load-affected when
// other work shares the host. The assertions only prove the measured path is the intended one (an unchanged round trip,
// then an accepted edit set with no row restored).
const costWarnings: unknown[] = []
const costLogger = Logger.make((entry) => {
  if (entry.logLevel === "Warn") costWarnings.push(entry.message)
})
it.effect(
  "S8 prepare cost, observational: no-op and editing callback on a large history",
  () =>
    Effect.gen(function* () {
      costWarnings.length = 0
      const filler = (size: number, seed: string) =>
        `${seed} `.repeat(Math.ceil(size / (seed.length + 1))).slice(0, size)
      const ref = { id: resolved.ref.id, providerID: resolved.ref.providerID }
      // 400 rows, about 800k characters: 200 user rows of 400, and 200 assistant rows of 3,600 that alternate between
      // reasoning plus text (tagged by the edit) and text plus a completed local tool call (its output pruned).
      const encoded = Array.from({ length: 400 }, (_, index) => {
        const turn = Math.floor(index / 2)
        if (index % 2 === 0)
          return {
            id: SessionMessage.ID.create(),
            type: "user",
            text: filler(400, `question ${turn}`),
            time: { created: index + 1 },
          }
        const assistant = {
          id: SessionMessage.ID.create(),
          type: "assistant",
          agent: "build",
          model: ref,
          time: { created: index + 1, completed: index + 1 },
        }
        return turn % 2 === 0
          ? {
              ...assistant,
              content: [
                {
                  type: "reasoning",
                  text: filler(1_800, `thinking ${turn}`),
                  native: { signature: `proof-${turn}` },
                  time: { created: index + 1, completed: index + 1 },
                },
                { type: "text", text: filler(1_800, `answer ${turn}`), native: { signature: `text-${turn}` } },
              ],
            }
          : {
              ...assistant,
              content: [
                { type: "text", text: filler(600, `lead ${turn}`) },
                {
                  type: "tool",
                  id: `call-${turn}`,
                  name: "read",
                  native: { signature: `call-${turn}` },
                  time: { created: index + 1, completed: index + 1 },
                  state: {
                    status: "completed",
                    input: { path: `file-${turn}.ts` },
                    content: [{ type: "text", text: filler(3_000, `output ${turn}`) }],
                  },
                },
              ],
            }
      })
      const rows = Schema.decodeUnknownSync(rowsCodec)(encoded)
      const context = loaded(yield* insertSession(Session.ID.create()), rows)
      const hooks = yield* PluginHooks.Service
      const measure = Effect.gen(function* () {
        const started = performance.now()
        const prepared = yield* presented(context, "primary", SessionMessage.ID.create())
        return { prepared, ms: Math.round((performance.now() - started) * 10) / 10 }
      })

      const none = yield* measure
      const noop = yield* hooks.register("session", "history", () => Effect.void)
      const unchanged = yield* measure
      yield* noop.dispose
      yield* hooks.register("session", "history", (event) =>
        Effect.sync(() => {
          for (const row of event.messages) {
            if (row.type !== "assistant") continue
            const call = row.content.find((item) => item.type === "tool")
            if (call?.type === "tool" && call.state.status === "completed") {
              call.state.input = { pruned: true }
              call.state.content = [{ type: "text", text: "[pruned]" }]
            } else row.content.push({ type: "text", text: "[tag]" })
          }
        }),
      )
      const edited = yield* measure

      expect(none.prepared.hooked).toBe(false)
      expect(none.prepared.messages).toBe(rows)
      expect(unchanged.prepared.changed).toBe(false)
      expect(edited.prepared.changed).toBe(true)
      expect(edited.prepared.messages).toHaveLength(rows.length)
      expect(JSON.stringify(costWarnings)).not.toContain("history hook")
      console.log(
        `S8 prepare cost (observational, load-affected, no threshold): ${JSON.stringify({
          rows: rows.length,
          encodedChars: JSON.stringify(encoded).length,
          assistantRows: 200,
          toolRows: 100,
          msNoHook: none.ms,
          msNoopCallback: unchanged.ms,
          msEditingCallback: edited.ms,
          runtime: `bun ${Bun.version}`,
        })}`,
      )
    }).pipe(Effect.provide(Logger.layer([costLogger]))),
  30_000,
)

test("S8 estimate never credits repeated pruning, retains opaque measured share, and covers visible growth", () => {
  const session = Session.Info.make({
    id: Session.ID.create(),
    projectID: Project.ID.global,
    cost: Money.USD.zero,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
    location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
  })
  const native = SessionMessage.CompactionCompleted.make({
    id: SessionMessage.ID.create(),
    type: "compaction",
    status: "completed",
    reason: "manual",
    summary: "",
    model: resolved.ref,
    native: { messages: [] },
    time: { created: DateTime.makeUnsafe(0) },
  })
  const anchor = measured("answer", 70_000)
  const context = loaded(session, [native, textUser("stored ".repeat(30_000)), anchor, textUser("latest")])
  const base = SessionCompaction.estimatePrompt(context)
  const shorter = context.messages.filter((row) => row.type !== "user" || row.text === "latest")
  for (const presentation of [shorter, shorter, [...shorter, textUser("restored visible ".repeat(10_000))]]) {
    const estimate = SessionCompaction.estimatePrompt(context, presentation)
    expect(estimate.measured).toBe(base.measured)
    expect(estimate.estimated).toBeGreaterThanOrEqual(base.estimated)
    const visible = SessionCompaction.estimatePrompt({
      ...context,
      messages: presentation.map((row) => (row.type === "assistant" ? { ...row, tokens: undefined } : row)),
    })
    expect(estimate.measured + estimate.estimated).toBeGreaterThanOrEqual(visible.measured + visible.estimated)
  }
})

/** Opens the compaction's message as the runner does when it delivers `/compact`, then compacts. */
const compactManually = (
  session: Session.Info,
  messages: readonly SessionMessage.Info[],
  inputID = SessionMessage.ID.create(),
) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const compaction = yield* SessionCompaction.Service
    yield* bus.publish(SessionEvent.Compaction.Started, {
      sessionID: session.id,
      reason: "manual",
      inputID,
    })
    return yield* compaction.compact({ reason: "manual", context: loaded(session, messages), inputID })
  })

/** Stores messages as the session's history so far, ahead of anything published next. */
const storeMessages = (sessionID: Session.ID, messages: readonly SessionMessage.Info[]) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* db
      .insert(SessionMessageTable)
      .values(
        messages.map((message, index) => {
          const { id, type, ...data } = Schema.encodeSync(SessionMessage.Info)(message)
          return { id: SessionMessage.ID.make(id), session_id: sessionID, type, seq: index + 1, time_created: 0, data }
        }),
      )
      .run()
      .pipe(Effect.orDie)
    yield* Bus.reserveSequence(db, sessionID, messages.length)
  })

/** The recent text a manual compaction keeps when the latest exchange is one tool call with this output. */
const recentWithToolOutput = (id: Session.ID, content: SessionMessage.ToolStateCompleted["content"]) =>
  Effect.gen(function* () {
    const session = yield* insertSession(id)
    const user = (text: string) =>
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text,
        time: { created: DateTime.makeUnsafe(0) },
      })
    const assistant = Schema.decodeUnknownSync(SessionMessage.Assistant)({
      id: SessionMessage.ID.create(),
      type: "assistant",
      agent: Agent.defaultID,
      model: { id: "summary-model", providerID: "test" },
      content: [
        {
          type: "tool",
          id: "call_read",
          name: "read",
          state: { status: "completed", input: {}, content },
          time: { created: 0 },
        },
      ],
      time: { created: 0, completed: 0 },
    })
    const messages = [user("Earlier question"), user("Read it"), assistant]
    yield* storeMessages(id, messages)
    expect(yield* compactManually(session, messages)).toEqual({
      status: "completed",
    })
    const store = yield* SessionStore.Service
    const stored = (yield* store.context(id))[0]
    return stored?.type === "compaction" && stored.status === "completed" ? stored.metadata?.recent : ""
  })

it.effect("manual compaction summarizes short context instead of no-op", () =>
  Effect.gen(function* () {
    requests = []
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const store = yield* SessionStore.Service
    const sessionID = Session.ID.make("ses_manual_compaction")
    const parentID = Session.ID.make("ses_manual_compaction_parent")
    const userMessage = {
      id: SessionMessage.ID.create(),
      type: "user" as const,
      text: "Manual compaction should include this short conversation.",
      skills: [
        {
          id: Skill.ID.make("effect"),
          name: Skill.Name.make("Effect"),
          text: "Use Effect services and generators.",
        },
      ],
      time: { created: DateTime.makeUnsafe(0) },
    }
    const session = yield* insertSession(sessionID, { parent_id: parentID })
    const hooks = yield* PluginHooks.Service
    let hooked = 0
    yield* hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        hooked = event.messages.length
        expect(JSON.stringify(event.messages)).not.toContain("Summarize only what")
      }),
    )
    const messages = [
      userMessage,
      SessionMessage.Shell.make({
        id: SessionMessage.ID.create(),
        type: "shell",
        shellID: Shell.ID.make("sh_background"),
        status: "exited",
        command: "pwd",
        metadata: { background: true },
        output: { output: "display-only-output", cursor: 19, size: 19, truncated: false },
        time: { created: DateTime.makeUnsafe(0), completed: DateTime.makeUnsafe(1) },
      }),
      SessionMessage.Synthetic.make({
        id: SessionMessage.ID.create(),
        type: "synthetic",
        text: "User shell pwd completed: /project",
        time: { created: DateTime.makeUnsafe(2) },
      }),
    ]

    const delta = yield* bus
      .subscribe(SessionEvent.Compaction.Delta)
      .pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
    yield* Effect.yieldNow
    expect(yield* compactManually(session, messages, SessionMessage.ID.make("msg_manual_compaction"))).toEqual({
      status: "completed",
    })
    expect(Array.from(yield* Fiber.join(delta)).map((event) => event.data.text)).toEqual([
      "## Objective\n- manual summary",
    ])

    expect(requests).toHaveLength(1)
    expect(requests[0]?.promptCacheKey).toBe(parentID)
    expect(requests[0]?.http?.headers).toEqual({
      "x-opencode-session-id": session.id,
      "x-opencode-parent-session-id": parentID,
      "x-session-affinity": parentID,
      "X-Session-Id": parentID,
      "x-parent-session-id": parentID,
      "User-Agent": App.useragent(App.make()),
      "x-opencode-project": Project.ID.global,
      "x-opencode-session": parentID,
      "x-opencode-client": "opencode",
    })
    expect(requests[0]?.generation).toEqual(GenerationOptions.make({ maxTokens: 30_000 }))
    expect(JSON.stringify(requests[0]?.messages)).toContain("Manual compaction should include this short conversation.")
    expect(JSON.stringify(requests[0]?.messages)).toContain("Use Effect services and generators.")
    expect(JSON.stringify(requests[0]?.messages)).toContain("User shell pwd completed: /project")
    expect(requests[0]?.messages).toHaveLength(hooked + 1)
    expect(JSON.stringify(requests[0]?.messages.at(-1))).toContain("Summarize only what")
    // CP-ocp-063: the summary instruction is request-only; the conversation before it stays eligible for caching.
    expect(requests[0]?.messages.at(-1)?.requestOnly).toBe(true)
    expect(requests[0]?.messages.slice(0, -1).some((message) => message.requestOnly === true)).toBe(false)
    expect(JSON.stringify(requests[0]?.messages)).not.toContain("display-only-output")
    // The compaction message carries its own request usage so clients can show what compacting cost.
    expect(yield* store.context(sessionID)).toMatchObject([
      {
        type: "compaction",
        reason: "manual",
        summary: "## Objective\n- manual summary",
        cost: 0.0000233,
        tokens: { input: 10, output: 4, reasoning: 2, cache: { read: 3, write: 2 } },
      },
    ])
    expect(yield* store.get(sessionID)).toMatchObject({
      cost: 0.0000233,
      tokens: { input: 10, output: 4, reasoning: 2, cache: { read: 3, write: 2 } },
    })
    expect(
      yield* db
        .select({ type: EventTable.type })
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, sessionID))
        .orderBy(asc(EventTable.seq))
        .all()
        .pipe(Effect.orDie),
    ).toEqual([
      { type: Bus.versionedType(SessionEvent.Compaction.Started.type, 1) },
      { type: Bus.versionedType(SessionEvent.UsageRecorded.type, 1) },
      { type: Bus.versionedType(SessionEvent.Compaction.Ended.type, 1) },
    ])
  }),
)

it.effect("summary updates include the retained tail in compaction hooks and the model request", () =>
  Effect.gen(function* () {
    requests = []
    const session = yield* insertSession(Session.ID.make("ses_compaction_full_update"))
    const messages = [
      SessionMessage.CompactionCompleted.make({
        id: SessionMessage.ID.create(),
        type: "compaction",
        status: "completed",
        reason: "auto",
        summary: "## Objective\n- Previous objective",
        metadata: { recent: "[User]: Previous exact request" },
        time: { created: DateTime.makeUnsafe(0) },
      }),
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text: "The latest request supersedes the previous objective.",
        time: { created: DateTime.makeUnsafe(1) },
      }),
    ]
    const context = loaded(session, messages)
    const expected = SessionModelRequest.baseTranscript({ ...context, agent: context.agent.info }).messages
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        expect(event.messages).toEqual(expected)
      }),
    )

    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    expect(requests[0].messages.slice(0, -1)).toEqual(expected)
    expect(requests[0].messages.at(-1)?.content).toEqual([{ type: "text", text: SessionCompaction.buildPrompt(true) }])
    const store = yield* SessionStore.Service
    expect(yield* store.context(session.id)).toMatchObject([
      { type: "compaction", metadata: { keepID: messages[1].id } },
    ])
  }),
)

it.effect("summary compaction past the ceiling keeps the conversation unchanged while the window fits", () =>
  Effect.gen(function* () {
    requests = []
    const session = yield* insertSession(Session.ID.make("ses_compaction_near_window"))
    // About 182k estimated tokens: past the 170k ceiling, within the 184k left after reserving room for the summary.
    const messages = ["first", "second"].map((label) =>
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text: `${label} ${"x".repeat(364_000)}`,
        time: { created: DateTime.makeUnsafe(0) },
      }),
    )

    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    expect(requests[0].messages).toHaveLength(3)
    expect(requests[0].messages[0].content).toEqual([{ type: "text", text: messages[0].text }])
    expect(requests[0].generation?.maxTokens).toBeLessThan(20_000)
  }),
)

it.effect(
  "summary compaction sends the history before the tail unchanged when the whole conversation does not fit",
  () =>
    Effect.gen(function* () {
      requests = []
      const session = yield* insertSession(Session.ID.make("ses_compaction_older_fallback"))
      // About 190k estimated tokens in total, past the 184k left for the summary. The 160k before the retained
      // 30k latest exchange fits the 170k ceiling.
      const messages = [
        ["older", 640_000],
        ["latest", 120_000],
      ].map(([label, size]) =>
        SessionMessage.User.make({
          id: SessionMessage.ID.create(),
          type: "user",
          text: `${label} ${"x".repeat(Number(size))}`,
          time: { created: DateTime.makeUnsafe(0) },
        }),
      )

      expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
      expect(requests).toHaveLength(1)
      expect(requests[0].messages).toHaveLength(2)
      expect(requests[0].messages[0].content).toEqual([{ type: "text", text: messages[0].text }])
      expect(requests[0].messages[1].content).toEqual([{ type: "text", text: SessionCompaction.buildPrompt(false) }])
    }),
)

it.effect("compaction lowers the output limit when it sends a request it could not shrink", () =>
  Effect.gen(function* () {
    requests = []
    const session = yield* insertSession(Session.ID.make("ses_unshrinkable_compaction"))
    // A previous summary estimated at 250k tokens, past the 200k window; it always stays whole.
    const messages = [
      SessionMessage.CompactionCompleted.make({
        id: SessionMessage.ID.create(),
        type: "compaction",
        status: "completed",
        reason: "manual",
        summary: "x".repeat(1_000_000),
        time: { created: DateTime.makeUnsafe(0) },
      }),
      textUser("Next question"),
    ]

    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.generation).toEqual(GenerationOptions.make({ maxTokens: 1_024 }))
  }),
)

// ACF CP-ocp-063: a compaction hook's request-only notice must not count as a newer exchange when shortening, or the
// shortened request would keep the notice and drop the latest real exchange. Since v2.1.4 shortening cuts an exchange
// level by level and only the newest exchange is never emptied, so the notice must also not let the latest real
// exchange be emptied: it shows only where that exchange's own content does. Each case has an ordinary pushed user
// message as its control, which is a newer exchange of its own.
for (const [label, flagged] of [
  ["request-only tail stays with", true],
  ["control: an ordinary pushed user message still replaces", false],
] as const)
  it.effect(`compaction shortening: a ${label} the latest real exchange when it has no user text`, () =>
    Effect.gen(function* () {
      requests = []
      const hooks = yield* PluginHooks.Service
      const session = yield* insertSession(Session.ID.make(flagged ? "ses_tail_shortening" : "ses_push_shortening"))
      // One assistant exchange estimated at 250k tokens, past the 200k window. Cut to user text it would be empty.
      const messages = [measured("x".repeat(1_000_000), 0)]
      yield* hooks.register("session", "compaction", (event) =>
        Effect.sync(() => {
          if (flagged) event.tail?.push(Message.user("status notice"))
          else event.messages.push(Message.user("status notice"))
        }),
      )

      expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
      expect(requests).toHaveLength(1)
      const texts = requests[0]!.messages.flatMap((message) =>
        message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])),
      )
      const kept = texts.some((text) => text.includes("x".repeat(1_000_000)))
      const omitted = texts.some((text) => text.includes("older exchange omitted"))
      expect(texts.some((text) => text.includes("status notice"))).toBe(true)
      expect([kept, omitted]).toEqual(flagged ? [true, false] : [false, true])
    }),
  )

for (const [label, flagged] of [
  ["request-only tail is shortened inside", true],
  ["control: an ordinary pushed user message is shortened apart from", false],
] as const)
  it.effect(`compaction shortening: a ${label} the latest real exchange`, () =>
    Effect.gen(function* () {
      requests = []
      const hooks = yield* PluginHooks.Service
      const session = yield* insertSession(Session.ID.make(flagged ? "ses_tail_inside" : "ses_push_apart"))
      // One user exchange estimated at 250k tokens, cut to its user text so that the transcript fits.
      const messages = [textUser("x".repeat(1_000_000))]
      yield* hooks.register("session", "compaction", (event) =>
        Effect.sync(() => {
          if (flagged) event.tail?.push(Message.user("status notice"))
          else event.messages.push(Message.user("status notice"))
        }),
      )

      expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
      expect(requests).toHaveLength(1)
      const transcript = requests[0]!.messages
        .flatMap((message) => message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])))
        .find((text) => text.includes("characters omitted"))
      expect(transcript).toBeDefined()
      expect(transcript).not.toContain("older exchange omitted")
      // Messages of one exchange are joined by a line break; exchanges by a blank line.
      expect(transcript!.includes("\n\n[User]: status notice")).toBe(!flagged)
      expect(transcript!.includes("\n[User]: status notice")).toBe(true)
    }),
  )

// ACF CP-ocp-063: as upstream, an exchange with nothing to show is left out of the transcript. It is left out before a
// tail looks for the exchange to join, so a tail that has no visible exchange before it still stands. The control has
// no tail: nothing is left to show, so the request is sent unshortened, as upstream sends it.
for (const [label, flagged] of [
  ["request-only tail after an exchange with nothing to show still stands", true],
  ["control: without a tail, an exchange with nothing to show leaves the request unshortened", false],
] as const)
  it.effect(`compaction shortening: a ${label}`, () =>
    Effect.gen(function* () {
      requests = []
      const hooks = yield* PluginHooks.Service
      const session = yield* insertSession(Session.ID.make(flagged ? "ses_tail_after_empty" : "ses_empty_alone"))
      yield* hooks.register("session", "compaction", (event) =>
        Effect.sync(() => {
          // Reasoning estimated at 250k tokens, past the 200k window; a transcript never shows reasoning. The empty user
          // message starts a second exchange that shows nothing either.
          event.messages.splice(
            0,
            event.messages.length,
            Message.assistant([{ type: "reasoning", text: "x".repeat(1_000_000) }]),
            Message.user(""),
          )
          if (flagged) event.tail?.push(Message.user("status notice"))
        }),
      )

      expect(yield* compactManually(session, [textUser("Next question")])).toEqual({ status: "completed" })
      expect(requests).toHaveLength(1)
      const reasoning = requests[0]!.messages.some((message) =>
        message.content.some((part) => part.type === "reasoning"),
      )
      const texts = requests[0]!.messages.flatMap((message) =>
        message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])),
      )
      expect(reasoning).toBe(!flagged)
      expect(texts.some((text) => text.includes("[User]: status notice"))).toBe(flagged)
    }),
  )

it.effect("compaction keeps the output limit for a request that fits its target", () =>
  Effect.gen(function* () {
    requests = []
    const session = yield* insertSession(Session.ID.make("ses_fitting_compaction"))
    // About 160k estimated tokens, under the 170k target, leaving 40k of the 200k window.
    const messages = [
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text: "x".repeat(640_000),
        time: { created: DateTime.makeUnsafe(0) },
      }),
    ]

    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.generation).toEqual(GenerationOptions.make({ maxTokens: 30_000 }))
  }),
)

it.effect("compaction hooks can supply the summary instead of the model", () =>
  Effect.gen(function* () {
    requests = []
    const db = (yield* Database.Service).db
    const hooks = yield* PluginHooks.Service
    const store = yield* SessionStore.Service
    const sessionID = Session.ID.make("ses_hooked_compaction")
    const session = yield* insertSession(sessionID)
    const messages = [
      {
        id: SessionMessage.ID.create(),
        type: "user" as const,
        text: "Hooked compaction should see this conversation.",
        time: { created: DateTime.makeUnsafe(0) },
      },
    ]
    let contexts = 0
    yield* hooks.register("session", "context", () => Effect.sync(() => contexts++))
    yield* hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        expect(event.sessionID).toBe(sessionID)
        expect(event.agent).toBe(Agent.defaultID)
        expect(JSON.stringify(event.messages)).toContain("Hooked compaction should see this conversation.")
        event.result = { summary: "## Objective\n- hooked summary" }
      }),
    )

    expect(yield* compactManually(session, messages, SessionMessage.ID.make("msg_hooked_compaction"))).toEqual({
      status: "completed",
    })

    expect(contexts).toBe(0)
    expect(requests).toEqual([])
    expect(yield* store.context(sessionID)).toMatchObject([
      { type: "compaction", reason: "manual", summary: "## Objective\n- hooked summary" },
    ])
    expect(
      yield* db
        .select({ type: EventTable.type })
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, sessionID))
        .orderBy(asc(EventTable.seq))
        .all()
        .pipe(Effect.orDie),
    ).toEqual([
      { type: Bus.versionedType(SessionEvent.Compaction.Started.type, 1) },
      { type: Bus.versionedType(SessionEvent.Compaction.Ended.type, 1) },
    ])
  }),
)

it.effect("native compaction fails without a model call on a route that cannot compact", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_native_unsupported"))
    const messages = [
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text: "Compact this natively.",
        time: { created: DateTime.makeUnsafe(0) },
      }),
    ]
    expect(
      yield* compaction.compact({
        reason: "manual",
        context: { ...loaded(session, messages), model: { ...resolved, compaction: { type: "native" } } },
        inputID: SessionMessage.ID.create(),
      }),
    ).toEqual({
      status: "failed",
      error: {
        type: "provider.unsupported-operation",
        message: "Native compaction is not supported for test/openai-chat",
      },
    })
    expect(requests).toHaveLength(0)
  }),
)

it.effect("forked session compaction reuses the fork root prompt cache key", () =>
  Effect.gen(function* () {
    requests = []
    const sessionID = Session.ID.make("ses_fork_compaction")
    const rootID = Session.ID.make("ses_fork_compaction_root")
    const session = yield* insertSession(sessionID, {
      fork_session_id: rootID,
      fork_boundary: { type: "before", messageID: SessionMessage.ID.create() },
    })
    const messages = [
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text: "Summarize the forked conversation.",
        time: { created: DateTime.makeUnsafe(0) },
      }),
    ]
    expect(yield* compactManually(session, messages, SessionMessage.ID.make("msg_fork_compaction"))).toEqual({
      status: "completed",
    })

    expect(requests).toHaveLength(1)
    expect(requests[0]?.promptCacheKey).toBe(rootID)
  }),
)

// CP-ocp-060 T-9: leading stored notices do not change which messages are kept verbatim.
const compactionNotice = (key: string, created: number) =>
  SessionMessage.Synthetic.make({
    id: SessionMessage.ID.create(),
    type: "synthetic",
    text: `Session state ${key}`,
    metadata: { stored_notice: { producer: "sams", key, kind: "context" } },
    time: { created: DateTime.makeUnsafe(created) },
  })
const compactionUser = (text: string, created: number) =>
  SessionMessage.User.make({
    id: SessionMessage.ID.create(),
    type: "user",
    text,
    time: { created: DateTime.makeUnsafe(created) },
  })

it.effect("a leading stored notice does not turn the only exchange into kept text", () =>
  Effect.gen(function* () {
    requests = []
    const session = yield* insertSession(Session.ID.make("ses_compaction_leading_notice"))
    const messages = [compactionNotice("start:1", 0), compactionUser("Only request", 1)]
    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    const store = yield* SessionStore.Service
    const compaction = (yield* store.context(session.id)).find((message) => message.type === "compaction")
    expect(compaction?.metadata?.keepID).toBeUndefined()
  }),
)

it.effect("a stored notice between exchanges leaves the kept range at the latest user message", () =>
  Effect.gen(function* () {
    requests = []
    const session = yield* insertSession(Session.ID.make("ses_compaction_middle_notice"))
    const latest = compactionUser("Latest request", 2)
    const messages = [compactionUser("Earlier request", 0), compactionNotice("change:1", 1), latest]
    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    const store = yield* SessionStore.Service
    expect(yield* store.context(session.id)).toMatchObject([{ type: "compaction", metadata: { keepID: latest.id } }])
  }),
)

const measured = (text: string, input: number) =>
  Schema.decodeUnknownSync(SessionMessage.Assistant)({
    id: SessionMessage.ID.create(),
    type: "assistant",
    agent: Agent.defaultID,
    model: { id: "summary-model", providerID: "test" },
    content: [{ type: "text", text }],
    tokens: { input, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, completed: 1 },
  })

/**
 * A 200k window compacts at 170k and starts a background summary at 85% of that, 144.5k. `near` ends past that
 * point; `due` continues it past the threshold.
 */
const precomputeHistory = () => {
  const near = [textUser("First question"), measured("First answer", 80_000), textUser("Second question")]
  const anchor = measured("Second answer", 156_000)
  const due = [...near, anchor, textUser("Third question"), measured("Third answer", 182_000)]
  return { near: [...near, anchor], due, anchor }
}

const enablePrecompute = Effect.gen(function* () {
  const compaction = yield* SessionCompaction.Service
  yield* compaction.transform((editor) => editor.configure({ precompute: true }))
  return compaction
})

const policyFixture = (messages: ReadonlyArray<SessionMessage.Info> = [textUser("Earlier"), textUser("Latest")]) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      requests = []
      replies.values = undefined
      const session = yield* insertSession(Session.ID.create())
      yield* storeMessages(session.id, messages)
      const hooks = yield* PluginHooks.Service
      const compaction = yield* SessionCompaction.Service
      const bus = yield* Bus.Service
      const run = Effect.fnUntraced(function* (selected = resolved) {
        const inputID = SessionMessage.ID.create()
        yield* bus.publish(SessionEvent.Compaction.Started, { sessionID: session.id, reason: "manual", inputID })
        return yield* compaction.compact({
          reason: "manual",
          context: { ...loaded(session, messages), model: selected },
          inputID,
        })
      })
      return { session, messages, hooks, compaction, run }
    }),
    () =>
      Effect.sync(() => {
        replies.values = undefined
        beforeResponse = Effect.void
      }),
  )
const lastText = (request: LLMRequest) =>
  request.messages
    .at(-1)
    ?.content.map((part) => (part.type === "text" ? part.text : ""))
    .join("")
const defaultNudge =
  "The previous response did not fill in the required summary template. Do not call tools. Return the summary as text using the exact section headings from the template."

for (const mode of ["initial", "update", "legacy"] as const)
  it.effect(`K1 default ${mode} requests and acceptance are unchanged with an observer`, () =>
    Effect.gen(function* () {
      const checkpoint = SessionMessage.CompactionCompleted.make({
        id: SessionMessage.ID.create(),
        type: "compaction",
        status: "completed",
        reason: "manual",
        summary: mode === "legacy" ? "## Additional Context\nold" : "## Objective\nold",
        time: { created: DateTime.makeUnsafe(0) },
      })
      const f = yield* policyFixture([
        ...(mode === "initial" ? [] : [checkpoint]),
        textUser("Earlier"),
        textUser("Latest"),
      ])
      replies.values = ["not a heading", "## Objective\naccepted"]
      expect(yield* f.run()).toEqual({ status: "completed" })
      const baseline = JSON.stringify(requests)
      expect(requests).toHaveLength(2)
      expect(lastText(requests[0])).toBe(SessionCompaction.buildPrompt(mode !== "initial", mode === "legacy"))
      expect(lastText(requests[1])).toBe(defaultNudge)
      yield* f.hooks.register("session", "compaction", (event) =>
        Effect.sync(() => {
          expect(event.summary).toEqual({
            kind: mode === "initial" ? "initial" : "update",
            instruction: SessionCompaction.buildPrompt(mode !== "initial", mode === "legacy"),
            accept: {
              lines: SessionCompaction.buildPrompt(false)
                .split("\n")
                .filter((line) => line.startsWith("##")),
            },
            nudge: defaultNudge,
          })
        }),
      )
      requests = []
      replies.values = ["not a heading", "## Objective\naccepted"]
      expect(yield* f.run()).toEqual({ status: "completed" })
      expect(JSON.stringify(requests)).toBe(baseline)
    }),
  )

it.effect("K1 text acceptance and two callbacks use the final instruction without a correction", () =>
  Effect.gen(function* () {
    const f = yield* policyFixture()
    yield* f.hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        expect(event.summary?.kind).toBe("initial")
        event.summary = { kind: "initial", instruction: "FIRST", accept: "text" }
      }),
    )
    yield* f.hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        expect(event.summary).toEqual({ kind: "initial", instruction: "FIRST", accept: "text" })
        event.summary!.instruction += " FINAL"
      }),
    )
    replies.values = ["non-template continuation"]
    expect(yield* f.run()).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    expect(requests[0].messages.at(-1)).toEqual(
      Message.make({ role: "user", content: "FIRST FINAL", requestOnly: true }),
    )
    expect(yield* (yield* SessionStore.Service).context(f.session.id)).toMatchObject([
      { type: "compaction", summary: "non-template continuation" },
    ])
  }),
)

for (const mode of ["retry-accept", "retry-reject", "no-nudge", "blank-line"] as const)
  it.effect(`K1 marker acceptance ${mode}`, () =>
    Effect.gen(function* () {
      const f = yield* policyFixture()
      yield* f.hooks.register("session", "compaction", (event) =>
        Effect.sync(() => {
          event.summary = {
            kind: "initial",
            instruction: "CUSTOM",
            accept: { lines: [" BEGIN ", ""] },
            ...(mode.startsWith("retry") ? { nudge: "CORRECT ONCE" } : {}),
          }
        }),
      )
      replies.values = [
        mode === "blank-line" ? "" : "prefixBEGINsuffix",
        mode === "retry-accept" ? "  BEGIN  \nbody" : "still wrong",
      ]
      const result = yield* f.run()
      expect(result.status).toBe(mode === "retry-accept" ? "completed" : "failed")
      expect(requests).toHaveLength(mode.startsWith("retry") ? 2 : 1)
      if (mode.startsWith("retry")) expect(lastText(requests[1])).toBe("CORRECT ONCE")
      if (mode === "blank-line") expect(result).toMatchObject({ error: { message: "Compaction produced no summary" } })
      if (mode === "retry-reject" || mode === "no-nudge")
        expect(result).toMatchObject({ error: { message: "Compaction summary did not match the required template" } })
    }),
  )

for (const field of ["instruction", "markers", "mixed", "nudge"] as const) {
  const warnings: unknown[] = []
  const logger = Logger.make((entry) => {
    if (entry.logLevel === "Warn") warnings.push(entry.message)
  })
  it.effect(`K1 invalid in-place ${field} falls back to independent defaults and logs`, () =>
    Effect.gen(function* () {
      warnings.length = 0
      const f = yield* policyFixture()
      yield* f.hooks.register("session", "compaction", (event) =>
        Effect.sync(() => {
          const policy = event.summary!
          if (field === "instruction") {
            policy.instruction = " "
            return
          }
          if (field === "markers") {
            if (policy.accept !== "text") policy.accept.lines.splice(0)
            return
          }
          if (field === "mixed") {
            Object.assign(policy, { accept: { lines: ["BEGIN", 1] } })
            return
          }
          Object.assign(policy, { nudge: 42 })
        }),
      )
      expect(yield* f.run()).toEqual({ status: "completed" })
      expect(requests).toHaveLength(1)
      expect(lastText(requests[0])).toBe(SessionCompaction.buildPrompt(false))
      expect(JSON.stringify(warnings)).toContain("invalid compaction summary policy")
      expect(JSON.stringify(warnings)).toContain(field === "markers" || field === "mixed" ? "accept" : field)
    }).pipe(Effect.provide(Logger.layer([logger]))),
  )
}

for (const dropped of [false, true])
  it.effect(`K1 seeds after S8 checkpoint decision dropped=${dropped}`, () =>
    Effect.gen(function* () {
      const checkpoint = SessionMessage.CompactionCompleted.make({
        id: SessionMessage.ID.create(),
        type: "compaction",
        status: "completed",
        reason: "manual",
        summary: "## Additional Context\nlegacy",
        time: { created: DateTime.makeUnsafe(0) },
      })
      const f = yield* policyFixture([checkpoint, textUser("Earlier"), textUser("Latest")])
      yield* f.hooks.register("session", "history", (event) =>
        Effect.sync(() => {
          if (dropped) event.messages = event.messages.filter((row) => row.id !== checkpoint.id)
          event.messages.unshift({
            id: SessionMessage.ID.create(),
            type: "synthetic",
            text: "prefix",
            time: { created: 0 },
          })
        }),
      )
      yield* f.hooks.register("session", "compaction", (event) =>
        Effect.sync(() => {
          expect(event.summary?.kind).toBe(dropped ? "initial" : "update")
          expect(event.summary?.instruction).toBe(SessionCompaction.buildPrompt(!dropped, !dropped))
        }),
      )
      expect(yield* f.run()).toEqual({ status: "completed" })
      expect(lastText(requests[0])).toBe(SessionCompaction.buildPrompt(!dropped, !dropped))
    }),
  )

it.effect("K1 selected instruction survives overflow-shortened variants", () =>
  Effect.gen(function* () {
    const f = yield* policyFixture([textUser("x".repeat(80_000)), textUser("Latest")])
    yield* f.hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        event.summary = { kind: "initial", instruction: "ALWAYS SELECTED", accept: "text" }
      }),
    )
    replies.values = [
      new AIError({
        reason: new InvalidRequestError({ message: "fixture too long", classification: "context-overflow" }),
      }),
      "accepted",
    ]
    expect(yield* f.run()).toEqual({ status: "completed" })
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[1].messages).length).toBeLessThan(JSON.stringify(requests[0].messages).length)
    for (const request of requests)
      expect(request.messages.at(-1)).toEqual(
        Message.make({ role: "user", content: "ALWAYS SELECTED", requestOnly: true }),
      )
  }),
)

it.effect("K1 selected overhead lowers the shortened transcript's target", () =>
  Effect.gen(function* () {
    const f = yield* policyFixture([
      ...Array.from({ length: 20 }, () => textUser("x".repeat(2_000))),
      textUser("Latest"),
    ])
    const selected = { ...resolved, limit: { context: 8_000, output: 2_000 } }
    const short = yield* f.hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        event.summary = { kind: "initial", instruction: "SHORT", accept: "text" }
      }),
    )
    replies.values = ["accepted"]
    expect(yield* f.run(selected)).toEqual({ status: "completed" })
    const before = requests[0]
    yield* short.dispose
    yield* f.hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        event.summary = { kind: "initial", instruction: "I".repeat(12_000), accept: "text" }
      }),
    )
    requests = []
    replies.values = ["accepted"]
    expect(yield* f.run(selected)).toEqual({ status: "completed" })
    const conversation = (request: LLMRequest) => JSON.stringify(request.messages.slice(0, -1)).length
    expect(conversation(requests[0])).toBeLessThan(conversation(before))
  }),
)

it.effect("K1 background selection is held without a second selection when swapped in", () =>
  Effect.gen(function* () {
    const history = precomputeHistory()
    const f = yield* policyFixture(history.due)
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const kinds: string[] = []
    beforeResponse = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
    yield* f.hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        kinds.push(event.summary?.kind ?? "missing")
        event.summary = { kind: "initial", instruction: "EARLY", accept: "text" }
      }),
    )
    replies.values = ["accepted background"]
    yield* enablePrecompute
    yield* Effect.gen(function* () {
      yield* f.compaction.precompute(Effect.succeed(loaded(f.session, history.near)))
      yield* Deferred.await(entered)
      expect(kinds).toEqual(["initial"])
      yield* f.hooks.register("session", "compaction", (event) =>
        Effect.sync(() => {
          event.summary = { kind: "initial", instruction: "LATE", accept: "text" }
        }),
      )
      yield* Deferred.succeed(release, undefined)
      expect(yield* f.compaction.compact({ reason: "auto", context: loaded(f.session, history.due) })).toEqual({
        status: "completed",
      })
      expect(requests).toHaveLength(1)
      expect(lastText(requests[0])).toBe("EARLY")
      expect(kinds).toEqual(["initial"])
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
  }),
)

// CP-ocp-074 S8 (implementation audit S-2, C-8): background precompute runs the `history` hook in a forked fiber with
// purpose "compaction". That fiber can run beside a primary preparation of the same session. Each preparation edits its
// own copy, and the edited rows, not the stored ones, reach the held summary's request.
it.effect("S8 history hook prepares the background summary while a primary preparation runs beside it", () =>
  Effect.gen(function* () {
    const history = precomputeHistory()
    const f = yield* policyFixture(history.due)
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const seen: Array<{ purpose: string; texts: string[] }> = []
    const userTexts = (rows: ReadonlyArray<{ type: string; text?: string }>) =>
      rows.flatMap((row) => (row.type === "user" && row.text !== undefined ? [row.text] : []))
    yield* f.hooks.register("session", "history", (event) =>
      Effect.gen(function* () {
        seen.push({ purpose: event.purpose, texts: userTexts(event.messages) })
        for (const row of event.messages) if (row.type === "user") row.text = `${row.text} [${event.purpose}]`
        // The background callback waits inside the hook, so the primary preparation below runs beside it.
        if (event.purpose === "compaction") {
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(release)
        }
      }),
    )
    // This test keeps the default K1 policy, so its first reply must contain a template heading (no correction).
    replies.values = ["## Objective\n- accepted background"]
    yield* enablePrecompute
    yield* Effect.gen(function* () {
      yield* f.compaction.precompute(Effect.succeed(loaded(f.session, history.near)))
      yield* Deferred.await(entered)
      const primary = yield* presented(loaded(f.session, history.near), "primary", SessionMessage.ID.create())
      expect(userTexts(primary.messages)).toEqual(["First question [primary]", "Second question [primary]"])
      yield* Deferred.succeed(release, undefined)
      expect(yield* f.compaction.compact({ reason: "auto", context: loaded(f.session, history.due) })).toEqual({
        status: "completed",
      })
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
    // One call per preparation, and neither saw the other's edits.
    expect(seen.map((item) => item.purpose)).toEqual(["compaction", "primary"])
    expect(seen[0].texts).toEqual(["First question", "Second question"])
    expect(seen[1].texts).toEqual(["First question", "Second question"])
    // The background summary's request carries the compaction preparation's edits, once and only those.
    expect(requests).toHaveLength(1)
    const sent = JSON.stringify(requests[0].messages)
    expect(sent).toContain("First question [compaction]")
    expect(sent).not.toContain("[primary]")
  }),
)

it.effect("K1 hook result still skips the model", () =>
  Effect.gen(function* () {
    const f = yield* policyFixture()
    yield* f.hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        expect(event.summary?.kind).toBe("initial")
        event.summary = { kind: "initial", instruction: "NEVER SENT", accept: "text" }
        event.result = { summary: "plugin continuation" }
      }),
    )
    expect(yield* f.run()).toEqual({ status: "completed" })
    expect(requests).toHaveLength(0)
  }),
)

it.effect("background summaries stay off unless enabled", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_off"))
    const history = precomputeHistory()

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    expect(yield* compaction.compact({ reason: "auto", context: loaded(session, history.due) })).toEqual({
      status: "completed",
    })
    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests[0].messages)).toContain("Third answer")
  }),
)

it.effect("automatic compaction swaps in the background summary without another model call", () =>
  Effect.gen(function* () {
    requests = []
    const db = (yield* Database.Service).db
    const store = yield* SessionStore.Service
    const compaction = yield* enablePrecompute
    const sessionID = Session.ID.make("ses_precompute_swap")
    const session = yield* insertSession(sessionID)
    const history = precomputeHistory()
    yield* storeMessages(sessionID, history.due)

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    expect(yield* compaction.compact({ reason: "auto", context: loaded(session, history.due) })).toEqual({
      status: "completed",
    })

    // The one request summarized the prefix the latest response was generated from.
    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests[0].messages)).toContain("Second question")
    expect(JSON.stringify(requests[0].messages)).not.toContain("Second answer")
    expect(yield* store.context(sessionID)).toMatchObject([
      {
        type: "compaction",
        reason: "auto",
        summary: "## Objective\n- manual summary",
        metadata: {
          keepID: history.anchor.id,
          recent: "[Assistant]: Second answer\n\n[User]: Third question\n\n[Assistant]: Third answer",
        },
        tokens: { input: 10, output: 4, reasoning: 2, cache: { read: 3, write: 2 } },
      },
    ])
    // The background call is billed once, when it finishes, and the compaction ends after it.
    const types = (yield* db
      .select({ type: EventTable.type })
      .from(EventTable)
      .where(eq(EventTable.aggregate_id, sessionID))
      .orderBy(asc(EventTable.seq))
      .all()
      .pipe(Effect.orDie)).map((row) => row.type)
    expect(types.at(-1)).toBe(Bus.versionedType(SessionEvent.Compaction.Ended.type, 1))
    expect(types.toSorted()).toEqual(
      [
        Bus.versionedType(SessionEvent.UsageRecorded.type, 1),
        Bus.versionedType(SessionEvent.Compaction.Started.type, 1),
        Bus.versionedType(SessionEvent.Compaction.Ended.type, 1),
      ].toSorted(),
    )
  }),
)

it.effect("automatic compaction waits for a background summary still being written", () =>
  Effect.gen(function* () {
    requests = []
    const release = yield* Deferred.make<void>()
    beforeResponse = Deferred.await(release)
    const bus = yield* Bus.Service
    const compaction = yield* enablePrecompute
    const session = yield* insertSession(Session.ID.make("ses_precompute_join"))
    const history = precomputeHistory()
    const started = yield* bus
      .subscribe(SessionEvent.Compaction.Started)
      .pipe(Stream.take(1), Stream.runCollect, Effect.forkChild({ startImmediately: true }))

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    const compacting = yield* compaction
      .compact({ reason: "auto", context: loaded(session, history.due) })
      .pipe(Effect.forkChild({ startImmediately: true }))

    // The compaction shows as running while the summary it waits for is still being written.
    expect(yield* Fiber.join(started)).toHaveLength(1)
    expect(compacting.pollUnsafe()).toBeUndefined()
    yield* Deferred.succeed(release, undefined)

    expect(yield* Fiber.join(compacting)).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
  }).pipe(Effect.ensuring(Effect.sync(() => (beforeResponse = Effect.void)))),
)

it.effect("a model switch waits for the new model's first response before summarizing in the background", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* enablePrecompute
    const session = yield* insertSession(Session.ID.make("ses_precompute_switch"))
    const history = precomputeHistory()
    const switched = (messages: readonly SessionMessage.Info[]) => ({
      ...loaded(session, messages),
      model: { ...resolved, ref: { ...resolved.ref, id: Model.ID.make("other") } },
    })

    // The latest response came from the previous model, so the new one has no cached prefix to summarize from.
    yield* compaction.precompute(Effect.succeed(switched(history.near)))
    expect(yield* compaction.compact({ reason: "auto", context: switched(history.due) })).toEqual({
      status: "completed",
    })
    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests[0].messages)).toContain("Third answer")
  }),
)

it.effect("a background summary that fell too far behind is replaced from a newer response", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* enablePrecompute
    const session = yield* insertSession(Session.ID.make("ses_precompute_behind"))
    const history = precomputeHistory()
    // About 35k tokens arrived after the summarized prefix, past the 30k that may stay verbatim beside it.
    const behind = [...history.near, textUser("x".repeat(140_000)), measured("Burst handled", 160_000)]

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    yield* compaction.precompute(Effect.succeed(loaded(session, behind)))
    const due = [...behind, textUser("Next question"), measured("Next answer", 182_000)]
    expect(yield* compaction.compact({ reason: "auto", context: loaded(session, due) })).toEqual({
      status: "completed",
    })

    // Compaction swapped in the newer summary, which ends before the latest response, instead of writing one.
    const summarized = JSON.stringify(requests.at(-1)?.messages)
    expect(summarized).toContain("x".repeat(1_000))
    expect(summarized).not.toContain("Burst handled")
  }),
)

it.effect("a failed background summary is retried from a newer response, then left until compaction", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* enablePrecompute
    const session = yield* insertSession(Session.ID.make("ses_precompute_failed"))
    const history = precomputeHistory()
    const later = [...history.near, textUser("Third question"), measured("Third answer", 160_000)]
    const latest = [...later, textUser("Fourth question"), measured("Fourth answer", 165_000)]
    const precomputeFailing = (messages: readonly SessionMessage.Info[]) =>
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>()
        beforeResponse = Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.die("provider down")))
        yield* compaction.precompute(Effect.succeed(loaded(session, messages)))
        yield* Deferred.await(reached)
        yield* Effect.yieldNow
      })

    yield* precomputeFailing(history.near)
    expect(requests).toHaveLength(1)
    // The same response would send the same request again.
    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    expect(requests).toHaveLength(1)

    yield* precomputeFailing(later)
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[1].messages)).toContain("Second answer")

    // Two failures in a row stop background summaries until the next compaction.
    yield* compaction.precompute(Effect.succeed(loaded(session, latest)))
    expect(requests).toHaveLength(2)
  }).pipe(Effect.ensuring(Effect.sync(() => (beforeResponse = Effect.void)))),
)

it.effect("compaction summarizes as usual when the background summary no longer fits the conversation", () =>
  Effect.gen(function* () {
    const compaction = yield* enablePrecompute
    const session = yield* insertSession(Session.ID.make("ses_precompute_stale"))
    const history = precomputeHistory()
    const compactAfterPrecompute = (due: readonly SessionMessage.Info[], context = loaded(session, due)) =>
      Effect.gen(function* () {
        requests = []
        yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
        expect(yield* compaction.compact({ reason: "auto", context })).toEqual({ status: "completed" })
        // The background summary is stopped; the summary that is kept covers the whole conversation.
        return JSON.stringify(requests.at(-1)?.messages)
      })

    // About 35k tokens arrived after the summarized prefix, past the 30k that may stay verbatim beside it.
    const burst = [...history.near, textUser("x".repeat(140_000)), measured("Burst handled", 182_000)]
    expect(yield* compactAfterPrecompute(burst)).toContain("Burst handled")

    // A different model would replay a summary written for the previous one.
    const switched = {
      ...loaded(session, history.due),
      model: { ...resolved, ref: { ...resolved.ref, id: Model.ID.make("other") } },
    }
    expect(yield* compactAfterPrecompute(history.due, switched)).toContain("Third answer")
  }),
)
