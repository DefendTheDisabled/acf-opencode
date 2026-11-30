import { expect, test } from "bun:test"
import {
  AIError,
  LLMClient,
  LLMEvent,
  InvalidRequestError,
  LanguageModel,
  Message,
  ToolDefinition,
  type LLMRequest,
} from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { llmClient } from "@opencode/core/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { EventTable } from "@opencode/core/event/sql"
import { Instructions } from "@opencode/core/instructions/index"
import { Flag } from "@opencode/core/flag"
import { Job } from "@opencode/core/job"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionCompactionBackground } from "@opencode/core/session/compaction-background"
import { SessionCompactionSubagents } from "@opencode/core/session/compaction-subagents"
import type { SessionContext } from "@opencode/core/session/context"
import { MessageDecodeError } from "@opencode/core/session/error"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Token } from "@opencode/core/util/token"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRecentText } from "@opencode/core/session/recent-text"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import type { PresentedMessage } from "@opencode/plugin/effect/acf-context"
import { Session } from "@opencode/core/session"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { App } from "@opencode/core/app"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Tool } from "@opencode/core/tool"
import { Permission } from "@opencode/core/permission"
import { AbsolutePath } from "@opencode/core/schema"
import { Money } from "@opencode/schema/money"
import { Skill } from "@opencode/schema/skill"
import { Shell } from "@opencode/schema/shell"
import { DateTime, Deferred, Effect, Fiber, Layer, Logger, Schema, Stream, Tracer } from "effect"
import { TestClock } from "effect/testing"
import { asc, eq, inArray, sql } from "drizzle-orm"
import { testEffect } from "./lib/effect"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextSessionTable } from "@opencode/core/acf/context/tables"
import { ContextFixture } from "./acf/context/fixture"
import { drain } from "./lib/clock"

let requests: LLMRequest[] = []
const replies = { values: undefined as Array<string | AIError> | undefined }
/** Runs before a request's response streams; tests hold it back to keep a background summary in flight. */
let beforeResponse: Effect.Effect<void> = Effect.void
let reject: ((request: LLMRequest) => boolean) | undefined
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
    if (reject?.(request)) {
      return Stream.fail(
        new AIError({
          reason: new InvalidRequestError({ message: "prompt too long", classification: "context-overflow" }),
        }),
      )
    }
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
const named = SessionRunnerModel.resolved(
  LanguageModel.make({ id: "named-summary", provider: "test", route: OpenAIChat.route }),
  {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: [],
    limit: { context: 200_000, output: 32_000 },
  },
)
const profileIt = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      Job.node,
      SessionProjector.node,
      SessionStore.node,
      Agent.node,
      Tool.node,
      SessionCompaction.node,
      SessionModelRequest.node,
      PluginHooks.node,
      ContextOwners.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      llmClient.replace(client),
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
      SessionRunnerModel.node.replace(Layer.mock(SessionRunnerModel.Service, { resolve: () => Effect.succeed(named) })),
      Model.node.replace(
        Layer.mock(Model.Service, {
          available: () => Effect.succeed([Model.Info.default(named.ref.providerID, named.ref.id)]),
        }),
      ),
    ],
  ),
)
const layer = AppNodeBuilder.build(
  LayerNode.group([
    Database.node,
    Bus.node,
    Job.node,
    SessionProjector.node,
    SessionStore.node,
    SessionCompaction.node,
    SessionModelRequest.node,
    PluginHooks.node,
    ContextOwners.node,
  ]),
  [
    Bus.node.replace(Bus.configured({ persist: true })),
    llmClient.replace(client),
    Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
  ],
)
// Tests channels keep flags off; the subagent tests turn theirs on.
const it = testEffect(layer)
const flagged = testEffect(layer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "compaction_jobs"))))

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

it.effect("history from the latest completed compaction matches the full transcript cut there", () =>
  Effect.gen(function* () {
    const store = yield* SessionStore.Service
    const db = (yield* Database.Service).db
    const failed = SessionMessage.CompactionFailed.make({
      id: SessionMessage.ID.create(),
      type: "compaction",
      status: "failed",
      reason: "auto",
      error: { type: "unknown", message: "failed" },
      time: { created: DateTime.makeUnsafe(0) },
    })
    const scenarios = {
      none: [textUser("a"), textUser("b")],
      one: [textUser("a"), completedSummary("one"), textUser("b")],
      several: [textUser("a"), completedSummary("one"), textUser("b"), completedSummary("two"), textUser("c")],
      failed: [textUser("a"), completedSummary("one"), textUser("b"), failed, textUser("c")],
    }
    for (const [name, messages] of Object.entries(scenarios)) {
      const id = Session.ID.make(`ses_history_bound_${name}`)
      yield* insertSession(id)
      yield* storeMessages(id, messages)
      const all = yield* store.messages({ sessionID: id, order: "asc" })
      const start = Math.max(
        0,
        all.findLastIndex((message) => message.type === "compaction" && message.status === "completed"),
      )
      const history = yield* SessionHistory.load(db, id, resolved.ref)
      expect(toLLMMessages(history, resolved.ref)).toEqual(toLLMMessages(all.slice(start), resolved.ref))
    }
  }),
)

it.effect("history never decodes rows before the latest compaction or its kept tail", () =>
  Effect.gen(function* () {
    const id = Session.ID.make("ses_history_bound_kept")
    yield* insertSession(id)
    const kept = textUser("Kept question")
    const compaction = SessionMessage.CompactionCompleted.make({
      ...completedSummary("two"),
      metadata: { keepID: kept.id },
    })
    const tail = textUser("After")
    const earlier = [textUser("old 1"), completedSummary("one"), textUser("old 2")]
    yield* storeMessages(id, [...earlier, kept, compaction, tail])
    const db = (yield* Database.Service).db
    // Rows the model no longer sees, made undecodable: reading any of them would fail the load.
    yield* db
      .update(SessionMessageTable)
      .set({ data: sql`json('{}')` })
      .where(
        inArray(
          SessionMessageTable.id,
          earlier.map((message) => message.id),
        ),
      )
      .run()
      .pipe(Effect.orDie)
    const store = yield* SessionStore.Service
    expect(yield* store.messages({ sessionID: id }).pipe(Effect.flip)).toBeInstanceOf(MessageDecodeError)

    const history = yield* SessionHistory.load(db, id, resolved.ref)
    expect(toLLMMessages(history, resolved.ref)).toEqual(
      toLLMMessages(
        [{ ...compaction, metadata: { keepID: kept.id, recent: "[User]: Kept question" } }, tail],
        resolved.ref,
      ),
    )
  }),
)

const completedSummary = (summary: string) =>
  SessionMessage.CompactionCompleted.make({
    id: SessionMessage.ID.create(),
    type: "compaction",
    status: "completed",
    reason: "auto",
    summary,
    time: { created: DateTime.makeUnsafe(0) },
  })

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
      initial: [{ key: Instructions.Key.make("test/project"), text: "Project instructions." }],
      tools: {
        definitions: [
          ToolDefinition.make({ name: "read", description: "Read files", inputSchema: { type: "object" } }),
        ],
        execute: () => Effect.die("unused"),
      },
    })
    // An automatic compaction that is not due is skipped.
    const due = (context: SessionContext.Loaded, estimate?: SessionCompaction.Estimate) =>
      compaction
        .compact({ reason: "auto", context, estimate })
        .pipe(Effect.map((outcome) => outcome.status !== "skipped"))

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

    // An input limit above the context window, as some catalogs and config overrides report, cannot be used in full.
    const overstated = { context: 128_000, input: 272_000, output: 128_000 }
    expect(yield* due(input(108_799, overstated))).toBe(false)
    expect(yield* due(input(108_800, overstated))).toBe(true)
    expect(yield* due(input(200_000, { context: 0, input: 272_000, output: 0 }))).toBe(false)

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

    // A percentage buffer is a share of the model's window.
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* compaction.transform((editor) => editor.configure({ buffer: "25%" }))
        expect(yield* due(input(74_999, contextLimited))).toBe(false)
        expect(yield* due(input(75_000, contextLimited))).toBe(true)
      }),
    )

    const assistant = input(89_000, contextLimited).messages[0]
    const tool = SessionMessage.AssistantTool.make({
      type: "tool",
      id: "call_read",
      name: "read",
      state: { status: "completed", input: {}, content: [{ type: "text", text: "x".repeat(4_000) }] },
      time: { created: DateTime.makeUnsafe(0), ran: DateTime.makeUnsafe(0) },
    })
    const grown = { ...input(89_000, contextLimited), messages: [{ ...assistant, content: [tool] }] }
    expect(SessionCompaction.estimateContext(grown)).toBe(90_000)
    expect(yield* due(grown)).toBe(true)
    // A step estimates its prompt once and passes it; compaction decides on that instead of estimating again.
    expect(yield* due(grown, { measured: 0, estimated: 0 })).toBe(false)
    expect(yield* due(input(1_000, contextLimited), { measured: 84_000, estimated: 0 })).toBe(true)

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

const loaded = (session: Session.Info, messages: readonly PresentedMessage[]) => ({
  session,
  messages,
  model: resolved,
  agent: { id: Agent.defaultID, info: Agent.Info.default(Agent.defaultID) },
  initial: [{ key: Instructions.Key.make("test/session"), text: "Session instructions" }],
  tools: { definitions: [], execute: () => Effect.die("Compaction must not execute tools") },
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

for (const mode of ["raw", "already-compiled", "named"] as const)
  profileIt.effect(`compaction resolves ${mode} input from the registry for its actual model and callable rules`, () =>
    Effect.gen(function* () {
      requests = []
      const raw = [
        "COMMON SUMMARY.",
        "\\</acf-model>",
        '<acf-model ids="test/summary-model">',
        "SUMMARY ONLY.",
        "</acf-model>",
        '<acf-model ids="test/named-summary">',
        "NAMED ONLY.",
        "</acf-model>",
      ].join("\n")
      const agents = yield* Agent.Service
      yield* agents.transform((editor) => {
        Agent.profiles(editor, { enabled: true })
        editor.update(Agent.defaultID, (agent) => {
          agent.system = raw
          agent.modelPermissions = { "test/summary-model": [{ action: "lookup", resource: "*", effect: "deny" }] }
        })
        if (mode === "named")
          editor.update(Agent.ID.make("compaction"), (agent) => {
            agent.model = named.ref
          })
      })
      const registry = yield* Tool.Service
      yield* registry.transform((editor) =>
        editor.add({
          name: "lookup",
          description: "Fixture lookup",
          input: Schema.Struct({}),
          options: { codemode: false },
          execute: () => Effect.die("Compaction must not execute tools"),
        }),
      )
      const stale = yield* registry.snapshot(
        Permission.Policy.fromRules([{ action: "lookup", resource: "*", effect: mode === "named" ? "deny" : "allow" }]),
      )
      const session = yield* insertSession(Session.ID.make(`ses_profile_compact_${mode}`), {
        agent: Agent.defaultID,
        model: resolved.ref,
      })
      const messages = [textUser("Keep this history")]
      yield* storeMessages(session.id, messages)
      const info =
        mode === "already-compiled"
          ? yield* agents.resolve(Agent.defaultID, { model: resolved.ref })
          : (yield* agents.select(Agent.defaultID)).info
      if (!info) return yield* Effect.die("Profile compaction fixture agent missing")
      const compaction = yield* SessionCompaction.Service
      const inputID = SessionMessage.ID.create()
      yield* (yield* Bus.Service).publish(SessionEvent.Compaction.Started, {
        sessionID: session.id,
        reason: "manual",
        inputID,
      })
      const outcome = yield* compaction.compact({
        reason: "manual",
        inputID,
        context: { ...loaded(session, messages), agent: { id: Agent.defaultID, info }, tools: stale },
      })
      expect(outcome.status).toBe("completed")
      expect(requests).toHaveLength(1)
      const text = requests[0]!.system.map((part) => part.text).join("\n")
      expect(text).toContain(`COMMON SUMMARY.\n</acf-model>\n${mode === "named" ? "NAMED" : "SUMMARY"} ONLY.`)
      expect(text).not.toContain(mode === "named" ? "SUMMARY ONLY." : "NAMED ONLY.")
      expect(text).not.toContain('<acf-model ids="test/')
      expect(requests[0]!.tools.some((entry) => entry.type === "tool" && entry.name === "lookup")).toBe(
        mode === "named",
      )
      expect((yield* agents.resolve(Agent.defaultID, { unfiltered: true }))?.system).toBe(raw)
    }),
  )

// ACF (CP-ocp-102): a loaded context carries toolsFor, which rebuilds callables for another model with the main
// request's snapshot options. Compaction takes its list from there for the model it actually sends to. The rebuild
// below would deny lookup (this model's rule), so lookup in the request shows toolsFor's list was sent.
profileIt.effect("ACF: compaction takes its callables from the loaded context's toolsFor for its actual model", () =>
  Effect.gen(function* () {
    requests = []
    const agents = yield* Agent.Service
    yield* agents.transform((editor) => {
      Agent.profiles(editor, { enabled: true })
      editor.update(Agent.defaultID, (agent) => {
        agent.modelPermissions = { "test/summary-model": [{ action: "lookup", resource: "*", effect: "deny" }] }
      })
    })
    const registry = yield* Tool.Service
    yield* registry.transform((editor) =>
      editor.add({
        name: "lookup",
        description: "Fixture lookup",
        input: Schema.Struct({}),
        options: { codemode: false },
        execute: () => Effect.die("Compaction must not execute tools"),
      }),
    )
    const policy = (effect: "allow" | "deny") =>
      registry.snapshot(Permission.Policy.fromRules([{ action: "lookup", resource: "*", effect }]))
    const stale = yield* policy("deny")
    const rebuilt = yield* policy("allow")
    const seen: Array<readonly [Model.Ref, string | undefined]> = []
    const session = yield* insertSession(Session.ID.make("ses_profile_compact_tools_for"), {
      agent: Agent.defaultID,
      model: resolved.ref,
    })
    const messages = [textUser("Keep this history")]
    yield* storeMessages(session.id, messages)
    const info = (yield* agents.select(Agent.defaultID)).info
    if (!info) return yield* Effect.die("Profile compaction fixture agent missing")
    const inputID = SessionMessage.ID.create()
    yield* (yield* Bus.Service).publish(SessionEvent.Compaction.Started, {
      sessionID: session.id,
      reason: "manual",
      inputID,
    })
    const outcome = yield* (yield* SessionCompaction.Service).compact({
      reason: "manual",
      inputID,
      context: {
        ...loaded(session, messages),
        agent: { id: Agent.defaultID, info },
        tools: stale,
        toolsFor: (ref, providerModelID) => Effect.sync(() => (seen.push([ref, providerModelID]), rebuilt)),
      },
    })
    expect(outcome.status).toBe("completed")
    expect(seen).toEqual([[resolved.ref, resolved.model.id]])
    expect(requests).toHaveLength(1)
    expect(requests[0]!.tools.some((entry) => entry.type === "tool" && entry.name === "lookup")).toBe(true)
  }),
)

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
    expect(requests[0]?.headers).toEqual({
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
    expect(requests[0]?.maxTokens).toBe(30_000)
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
    // Hooks read the checkpoint's stored metadata; the model request does not carry it.
    expect(expected[0]?.metadata).toEqual({ recent: "[User]: Previous exact request" })
    expect(requests[0].messages.slice(0, -1)).toEqual(expected.map((message) => Message.make({ ...message })))
    expect(requests[0].messages.at(-1)?.content).toEqual([{ type: "text", text: SessionCompaction.buildPrompt(true) }])
    const store = yield* SessionStore.Service
    expect(yield* store.context(session.id)).toMatchObject([
      { type: "compaction", metadata: { keepID: messages[1].id } },
    ])
  }),
)

it.effect("stock flatten ignores non-ctx hook prefixes exactly as the 56e slice(end) path does", () =>
  Effect.gen(function* () {
    requests = []
    const bus = yield* Bus.Service
    const hooks = yield* PluginHooks.Service
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_stock_flatten_prefix"))
    const checkpoint = SessionMessage.CompactionCompleted.make({
      id: SessionMessage.ID.create(),
      type: "compaction",
      status: "completed",
      reason: "manual",
      summary: "stock previous coverage",
      metadata: { recent: "stock old recent" },
      time: { created: DateTime.makeUnsafe(0) },
    })
    const messages = [
      checkpoint,
      textUser(`older ${"o".repeat(900_000)}`),
      textUser(`newest ${"n".repeat(800_000)}`),
      measured("answer", 0),
    ]
    yield* storeMessages(session.id, messages)
    const context = loaded(session, messages)
    for (const prefix of [false, true]) {
      if (prefix)
        yield* hooks.register("session", "compaction", (event) =>
          Effect.sync(() => {
            event.messages.unshift(
              Message.user("IDLESS STOCK PREFIX"),
              Message.make({
                id: "not_ctx_prefix",
                role: "user",
                content: "NON-CARRIER STOCK PREFIX",
              }),
            )
          }),
        )
      const inputID = SessionMessage.ID.create()
      yield* bus.publish(SessionEvent.Compaction.Started, { sessionID: session.id, reason: "manual", inputID })
      expect(yield* compaction.compact({ reason: "manual", context, inputID })).toEqual({ status: "completed" })
    }
    expect(requests).toHaveLength(2)
    expect(requests[0]!.messages[0]?.id).toBe(checkpoint.id)
    expect(JSON.stringify(requests[1]!.messages)).toBe(JSON.stringify(requests[0]!.messages))
    expect(JSON.stringify(requests[1])).toBe(JSON.stringify(requests[0]))
    expect(JSON.stringify(requests[1]!.messages)).not.toContain("STOCK PREFIX")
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
    expect(requests[0].maxTokens).toBeLessThan(20_000)
  }),
)

it.effect(
  "summary compaction sends the history before the tail unchanged when the whole conversation does not fit",
  () =>
    Effect.gen(function* () {
      requests = []
      const compaction = yield* SessionCompaction.Service
      yield* compaction.transform((editor) => editor.configure({ keep: 32_000 }))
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

/** The completed compaction a manual compaction of these stored messages leaves. */
const compactStored = (id: Session.ID, messages: readonly SessionMessage.Info[]) =>
  Effect.gen(function* () {
    const session = yield* insertSession(id)
    yield* storeMessages(id, messages)
    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    const store = yield* SessionStore.Service
    const stored = (yield* store.context(id))[0]
    if (stored?.type !== "compaction" || stored.status !== "completed") return yield* Effect.die("compaction missing")
    return stored
  })

it.effect("a long run without user messages keeps only the newest messages within keep", () =>
  Effect.gen(function* () {
    requests = []
    // An earlier request, then one request followed by 60 tool steps of about 330 estimated tokens each with a synthetic note after every fifth:
    // about 20k tokens since the only user message, past the 15k allowance.
    const steps = Array.from({ length: 60 }, (_, index) => [
      Schema.decodeUnknownSync(SessionMessage.Assistant)({
        id: SessionMessage.ID.create(),
        type: "assistant",
        agent: Agent.defaultID,
        model: { id: "summary-model", providerID: "test" },
        content: [
          {
            type: "tool",
            id: `call_${index}`,
            name: "read",
            state: { status: "completed", input: { index }, content: [{ type: "text", text: "x".repeat(1_250) }] },
            time: { created: 0 },
          },
        ],
        time: { created: 0, completed: 0 },
      }),
      ...(index % 5 === 4
        ? [
            SessionMessage.Synthetic.make({
              id: SessionMessage.ID.create(),
              type: "synthetic",
              text: `Step ${index} checked`,
              time: { created: DateTime.makeUnsafe(0) },
            }),
          ]
        : []),
    ])
    const messages = [textUser("Earlier question"), textUser("Run the migration"), ...steps.flat()]

    const stored = yield* compactStored(Session.ID.make("ses_compaction_long_run"), messages)
    const kept = messages.findIndex((message) => message.id === stored.metadata?.keepID)
    expect(kept).toBeGreaterThan(1)
    const recent = SessionRecentText.kept(stored)
    expect(Token.estimate(recent)).toBeLessThanOrEqual(15_000)
    expect(Token.estimate(recent)).toBeGreaterThan(14_000)
    expect(recent).not.toContain("Run the migration")
  }),
)

it.effect("compaction keeps no tail when the newest message alone exceeds keep", () =>
  Effect.gen(function* () {
    requests = []
    const stored = yield* compactStored(Session.ID.make("ses_compaction_oversized_latest"), [
      textUser("Earlier question"),
      textUser(`Latest ${"x".repeat(80_000)}`),
    ])
    expect(stored.metadata?.keepID).toBeUndefined()
    expect(SessionRecentText.kept(stored)).toBe("")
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
    expect(requests[0]?.maxTokens).toBe(1_024)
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
    expect(requests[0]?.maxTokens).toBe(30_000)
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

const measured = (text: string, input: number, created = 0) =>
  Schema.decodeUnknownSync(SessionMessage.Assistant)({
    id: SessionMessage.ID.create(),
    type: "assistant",
    agent: Agent.defaultID,
    model: { id: "summary-model", providerID: "test" },
    content: [{ type: "text", text }],
    tokens: { input, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created, completed: created + 1 },
  })

/**
 * A 200k window compacts at 170k. The first response measured 80k, so a background summary starts half that room,
 * 45k, before the threshold, at 125k. `near` ends past that point; `due` continues it past the threshold.
 */
const precomputeHistory = () => {
  const near = [textUser("First question"), measured("First answer", 80_000), textUser("Second question")]
  const anchor = measured("Second answer", 156_000)
  const due = [...near, anchor, textUser("Third question"), measured("Third answer", 182_000)]
  return { near: [...near, anchor], due, anchor }
}

const enablePrecompute = Effect.gen(function* () {
  const compaction = yield* SessionCompaction.Service
  yield* compaction.transform((editor) => editor.configure({ background: true }))
  return compaction
})

for (const status of ["active", "failing", "incompatible", "absent"] as const)
  it.effect(`Part2 gate skips due auto, forced overflow and eligible precompute for a ${status} owner`, () =>
    Effect.gen(function* () {
      requests = []
      const session = yield* insertSession(Session.ID.make(`ses_gate_${status}`))
      const history = precomputeHistory()
      yield* storeMessages(session.id, history.near)
      const owners = yield* ContextOwners.Service
      const registration = yield* owners.register("icm", ContextFixture.registration())
      yield* owners.enroll({
        sessionID: session.id,
        parentID: session.parentID,
        agent: Agent.defaultID,
        model: resolved.ref,
      })
      if (status === "failing") {
        owners.failed(session.id, "project")
        owners.failed(session.id, "project")
      }
      if (status === "absent") yield* registration.dispose()
      if (status === "incompatible")
        yield* (yield* Database.Service).db
          .update(ContextSessionTable)
          .set({ api_version: 2 })
          .where(eq(ContextSessionTable.session_id, session.id))
          .run()
      const compaction = yield* enablePrecompute
      const context = loaded(session, history.near)
      expect(
        yield* compaction.compact({ reason: "auto", context, estimate: { measured: 190_000, estimated: 0 } }),
      ).toEqual({ status: "skipped" })
      expect(yield* compaction.compact({ reason: "overflow", context })).toEqual({ status: "skipped" })
      yield* compaction.precompute(Effect.succeed(context))
      yield* drain
      expect(requests).toEqual([])
      expect((yield* (yield* SessionStore.Service).context(session.id)).some((row) => row.type === "compaction")).toBe(
        false,
      )
    }),
  )

// ACF V2-48 on v2.4.3: upstream turns background summaries on by default (`background: true`), and the runner offers
// one at every turn end. A caller that names the session is answered before its history is loaded.
const enrollManaged = (session: Session.Info) =>
  Effect.gen(function* () {
    const owners = yield* ContextOwners.Service
    yield* owners.register("icm", ContextFixture.registration())
    return yield* owners.enroll({
      sessionID: session.id,
      parentID: session.parentID,
      agent: Agent.defaultID,
      model: resolved.ref,
    })
  })

it.effect("Part2 gate answers a named managed turn end before loading its history", () =>
  Effect.gen(function* () {
    requests = []
    const session = yield* insertSession(Session.ID.make("ses_gate_before_load"))
    const history = precomputeHistory()
    yield* storeMessages(session.id, history.near)
    const state = yield* enrollManaged(session)
    expect(state).toBeDefined()
    const compaction = yield* SessionCompaction.Service
    const loads = { count: 0 }
    const load = Effect.sync(() => {
      loads.count++
      return loaded(session, history.near)
    })
    // Default settings: background summaries are on.
    yield* compaction.precompute(load, undefined, { sessionID: session.id })
    yield* compaction.precompute(load, undefined, { sessionID: session.id, state })
    expect(loads.count).toBe(0)
    // Control: without the session named, the history is loaded and the check after the load still declines.
    yield* compaction.precompute(load)
    expect(loads.count).toBe(1)
    yield* drain
    expect(requests).toEqual([])
  }),
)

it.effect("Part2 gate leaves a named native session's background summary to upstream", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_gate_native_named"))
    const history = precomputeHistory()
    yield* storeMessages(session.id, history.due)
    const loads = { count: 0 }
    yield* compaction.precompute(
      Effect.sync(() => {
        loads.count++
        return loaded(session, history.near)
      }),
      undefined,
      { sessionID: session.id },
    )
    expect(loads.count).toBe(1)
    // The held summary is swapped in: one request, for the prefix before the latest response.
    expect(yield* compaction.compact({ reason: "auto", context: loaded(session, history.due) })).toEqual({
      status: "completed",
    })
    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests[0].messages)).toContain("Second question")
    expect(JSON.stringify(requests[0].messages)).not.toContain("Second answer")
  }),
)

for (const off of [undefined, "background", "auto"] as const)
  it.effect(
    `Part2 gate stops a held background summary once its session is managed${off ? ` (${off} switched off first)` : ""}`,
    () =>
      Effect.gen(function* () {
        requests = []
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const held = { interrupted: false }
        beforeResponse = Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.onInterrupt(() => Effect.sync(() => (held.interrupted = true))),
        )
        const compaction = yield* SessionCompaction.Service
        const session = yield* insertSession(Session.ID.make("ses_gate_held"))
        const history = precomputeHistory()
        // Native when the turn ended: the summary starts and is held in flight.
        yield* compaction.precompute(Effect.succeed(loaded(session, history.near)), undefined, {
          sessionID: session.id,
        })
        yield* Deferred.await(entered)
        // ACF: a settings change before the session is managed must not leave the held summary running.
        if (off)
          yield* compaction.transform((editor) =>
            editor.configure(off === "background" ? { background: false } : { auto: false }),
          )
        yield* enrollManaged(session)
        yield* compaction.precompute(Effect.die("a managed turn end must not load history"), undefined, {
          sessionID: session.id,
        })
        expect(held.interrupted).toBe(true)
        yield* Deferred.succeed(release, undefined)
        yield* drain
        expect(requests).toHaveLength(1)
        expect(
          (yield* (yield* SessionStore.Service).context(session.id)).some((row) => row.type === "compaction"),
        ).toBe(false)
      }).pipe(Effect.ensuring(Effect.sync(() => (beforeResponse = Effect.void)))),
  )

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

const summaryWindow = resolved.limit.context
const summaryBuffer = summaryWindow / 8
const summaryCeiling = summaryWindow - summaryBuffer
const summaryInput = summaryCeiling * 0.9 // Past precompute's trigger, below the compaction ceiling.
const tokenText = (tokens: number) => "text".repeat(Math.ceil(tokens / Token.estimate("text")))
const oldReasoning = (input = summaryInput) => ({
  ...measured("Earlier answer", input),
  content: [{ type: "reasoning" as const, text: tokenText(summaryWindow * 3) }],
})
const summaryFixture = Effect.fnUntraced(function* (messages: readonly SessionMessage.Info[]) {
  requests = []
  const context = {
    ...loaded(yield* insertSession(Session.ID.create()), messages),
    tools: {
      definitions: [ToolDefinition.make({ name: "read", description: "Read files", inputSchema: { type: "object" } })],
      execute: () => Effect.die("Compaction must not execute tools"),
    },
  }
  const compaction = yield* SessionCompaction.Service
  yield* compaction.transform((editor) => editor.configure({ buffer: summaryBuffer }))
  return {
    context,
    compaction,
    run: (input = context) =>
      compaction.compact({ reason: "manual", context: input, inputID: SessionMessage.ID.create() }),
  }
})

for (const background of [false, true]) {
  it.effect(`summary cache prefix uses measured input with old reasoning (background=${background})`, () =>
    Effect.gen(function* () {
      const messages = [
        textUser("Earlier question"),
        // The cycle starts low, so the latest response is past the point where a background summary starts.
        oldReasoning(summaryInput / 4),
        textUser("Latest question"),
        measured("Latest answer", summaryInput),
      ]
      const fixture = yield* summaryFixture(messages)
      const builder = yield* SessionModelRequest.Service
      const normal = yield* builder.primary({
        ...fixture.context,
        agent: fixture.context.agent.id,
        ...SessionModelRequest.baseTranscript({
          ...fixture.context,
          agent: fixture.context.agent.info,
          messages: background ? messages.slice(0, -1) : messages,
        }),
      })
      if (background) yield* fixture.compaction.precompute(Effect.succeed(fixture.context))
      expect(yield* fixture.run()).toEqual({ status: "completed" })
      expect(requests).toHaveLength(1)
      expect(requests[0]).toMatchObject({
        system: normal.request.system,
        tools: normal.request.tools,
        messages: [
          ...normal.request.messages,
          Message.make({ role: "user", content: SessionCompaction.buildPrompt(false), requestOnly: true }),
        ],
        maxTokens: summaryBuffer,
      })
    }),
  )
}

it.effect("summary cache prefix still flattens genuinely oversized measured input", () =>
  Effect.gen(function* () {
    const fixture = yield* summaryFixture([
      textUser(tokenText(summaryCeiling)),
      measured("Latest answer", summaryWindow + summaryBuffer),
    ])
    expect(yield* fixture.run()).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    expect(requests[0].tools).toEqual([])
    expect(requests[0].messages).toHaveLength(2)
    expect(JSON.stringify(requests[0].messages[0])).toContain("characters omitted")
  }),
)

it.effect("summary measured recovery shrinks from the rejected measured size", () =>
  Effect.gen(function* () {
    const text = tokenText(summaryCeiling / 2)
    const fixture = yield* summaryFixture([
      textUser(text),
      oldReasoning(summaryCeiling / 2),
      textUser(text),
      measured("Latest answer", summaryCeiling),
    ])
    // Reject until the original exchange is actually shortened, without duplicating a token estimator in the mock.
    reject = (request) =>
      request.messages.some((message) =>
        message.content.some((part) => part.type === "text" && part.text.includes(text)),
      )
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        reject = undefined
      }),
    )
    expect(yield* fixture.run()).toEqual({ status: "completed" })
    // The retained exchange fits the 85% and 70% targets; 50% of the measured input forces truncation.
    expect(requests).toHaveLength(4)
    expect(JSON.stringify(requests.at(-1)?.messages)).toContain("characters omitted")
  }),
)

it.effect("summary cache prefix survives hooks that shape every request alike", () =>
  Effect.gen(function* () {
    const fixture = yield* summaryFixture([
      textUser("Earlier question"),
      oldReasoning(),
      textUser("Latest question"),
      measured("Latest answer", summaryInput),
    ])
    // Built-in tool plugins register one hook for both normal and compaction requests.
    const hooks = yield* PluginHooks.Service
    const describe = (event: { tools: Record<string, { description: string }> }) =>
      Effect.sync(() => {
        if (event.tools.read) event.tools.read.description = "Read files from the project"
      })
    yield* hooks.register("session", "context", describe)
    yield* hooks.register("session", "compaction", describe)
    expect(yield* fixture.run()).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    expect(requests[0].tools.map((tool) => tool.description)).toEqual(["Read files from the project"])
  }),
)

it.effect("summary resends as text when a hook makes the request larger than the measured count", () =>
  Effect.gen(function* () {
    const fixture = yield* summaryFixture([
      textUser("Earlier question"),
      oldReasoning(),
      textUser("Latest question"),
      measured("Latest answer", summaryInput),
    ])
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        event.system.push({ type: "text", text: "Plugin guidance" })
      }),
    )
    // The provider rejects the unchanged request, which the measured count said would fit.
    reject = (request) => request.tools.length > 0
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        reject = undefined
      }),
    )
    expect(yield* fixture.run()).toEqual({ status: "completed" })
    expect(requests).toHaveLength(2)
    expect(requests[0].tools).toEqual(fixture.context.tools.definitions)
    expect(requests[1].tools).toEqual([])
  }),
)

it.effect("summary measured recovery reuses usage only for the matching agent", () =>
  Effect.gen(function* () {
    const fixture = yield* summaryFixture([textUser("Earlier question"), oldReasoning()])
    const agent = Agent.ID.make("other")
    const context = {
      ...fixture.context,
      agent: {
        id: agent,
        info: { ...Agent.Info.default(agent), system: tokenText(summaryWindow - summaryBuffer / 5) },
      },
    }
    expect(yield* fixture.run(context)).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    expect(requests[0].maxTokens).toBeLessThanOrEqual(summaryBuffer / 5)
    // Switching back restores the measured prefix; discarding usage for every agent is not sufficient.
    expect(yield* fixture.run()).toEqual({ status: "completed" })
    expect(requests).toHaveLength(2)
    expect(requests[1]).toMatchObject({
      tools: fixture.context.tools.definitions,
      messages: [
        ...toLLMMessages(fixture.context.messages, resolved.ref),
        Message.make({ role: "user", content: SessionCompaction.buildPrompt(false), requestOnly: true }),
      ],
      maxTokens: summaryBuffer,
    })
  }),
)

it.effect("background summaries stay off when disabled", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    yield* compaction.transform((editor) => editor.configure({ background: false }))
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
    const compaction = yield* SessionCompaction.Service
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
    const compaction = yield* SessionCompaction.Service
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

it.effect("traces the background summary and the wait for it", () =>
  Effect.gen(function* () {
    requests = []
    const spans: Tracer.NativeSpan[] = []
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options)
        spans.push(span)
        return span
      },
    })
    const release = yield* Deferred.make<void>()
    beforeResponse = Deferred.await(release)
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_traced"))
    const history = precomputeHistory()

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near))).pipe(Effect.withTracer(tracer))
    const compacting = yield* compaction
      .compact({ reason: "auto", context: loaded(session, history.due) })
      .pipe(Effect.withTracer(tracer), Effect.forkChild({ startImmediately: true }))
    yield* Deferred.succeed(release, undefined)
    expect(yield* Fiber.join(compacting)).toEqual({ status: "completed" })

    const background = spans.find((span) => span.name === "SessionCompaction.background")
    expect(background?.attributes.get("session.id")).toBe(session.id)
    expect(background?.attributes.get("compaction.keep_id")).toBe(history.anchor.id)
    expect(background?.status._tag).toBe("Ended")
    const compact = spans.find((span) => span.name === "SessionCompaction.compact")
    expect(compact?.attributes.get("compaction.background.pending")).toBe(true)
    expect(compact?.attributes.get("compaction.background.failed")).toBe(false)
    expect(typeof compact?.attributes.get("compaction.background.wait_ms")).toBe("number")
  }).pipe(Effect.ensuring(Effect.sync(() => (beforeResponse = Effect.void)))),
)

it.effect("a model switch waits for the new model's first response before summarizing in the background", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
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
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_behind"))
    const history = precomputeHistory()
    // About 75k tokens arrived after the summarized prefix, past the 68k (40% of the 170k budget) that may stay
    // verbatim beside it.
    const behind = [...history.near, textUser("x".repeat(300_000)), measured("Burst handled", 160_000)]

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
    const compaction = yield* SessionCompaction.Service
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
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_stale"))
    const history = precomputeHistory()
    // About 75k tokens arrived after the summarized prefix, past the 68k that may stay verbatim beside it.
    const burst = [...history.near, textUser("x".repeat(300_000)), measured("Burst handled", 182_000)]

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    expect(yield* compaction.compact({ reason: "auto", context: loaded(session, burst) })).toEqual({
      status: "completed",
    })
    // The background summary is stopped; the summary that is kept covers the whole conversation.
    expect(JSON.stringify(requests.at(-1)?.messages)).toContain("Burst handled")
  }),
)

// The summary is plain text, so it still serves after a model switch, and after the compaction agent's own model
// stands in for the session's.
it.effect("a background summary is swapped in for a different model", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_other_model"))
    const history = precomputeHistory()

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    const switched = {
      ...loaded(session, history.due),
      model: { ...resolved, ref: { ...resolved.ref, id: Model.ID.make("other") } },
    }
    expect(yield* compaction.compact({ reason: "auto", context: switched })).toEqual({ status: "completed" })

    // The one request ended before the response the summary started from.
    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests[0].messages)).not.toContain("Second answer")
  }),
)

it.effect("an overflow compaction swaps in the background summary", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_overflow"))
    const history = precomputeHistory()

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    expect(yield* compaction.compact({ reason: "overflow", context: loaded(session, history.due) })).toEqual({
      status: "completed",
    })

    // The one request ended before the response the summary started from.
    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests[0].messages)).not.toContain("Second answer")
  }),
)

it.effect("a background summary starts when the latest response already passed the threshold", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_past"))
    const history = precomputeHistory()

    // The turn ended past the threshold; the summary is written while the session is idle.
    yield* compaction.precompute(Effect.succeed(loaded(session, history.due)))
    const next = [...history.due, textUser("Fourth question")]
    expect(yield* compaction.compact({ reason: "auto", context: loaded(session, next) })).toEqual({
      status: "completed",
    })

    expect(requests).toHaveLength(1)
    const summarized = JSON.stringify(requests[0].messages)
    expect(summarized).toContain("Third question")
    expect(summarized).not.toContain("Third answer")
  }),
)

it.effect("a background summary keeps a tail longer than twice keep while it stays under 40% of the budget", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_long_tail"))
    const history = precomputeHistory()
    // About 35k tokens arrived after the summarized prefix: more than twice keep, less than 68k.
    const burst = [...history.near, textUser("x".repeat(140_000)), measured("Burst handled", 160_000)]
    const due = [...burst, textUser("Next question"), measured("Next answer", 182_000)]

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    yield* compaction.precompute(Effect.succeed(loaded(session, burst)))
    expect(yield* compaction.compact({ reason: "auto", context: loaded(session, due) })).toEqual({
      status: "completed",
    })

    // The first summary was kept and swapped in: one request, ending before the response it was started from.
    expect(requests).toHaveLength(1)
    const summarized = JSON.stringify(requests[0].messages)
    expect(summarized).toContain("Second question")
    expect(summarized).not.toContain("Second answer")
  }),
)

it.effect("a background summary starts a fixed lead before the threshold, not at a share of it", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_lead"))
    // A 1M window compacts at 850k, so a background summary starts 60k before that, at 790k.
    const large = (messages: readonly SessionMessage.Info[]) => ({
      ...loaded(session, messages),
      model: { ...resolved, limit: { context: 1_000_000, output: 128_000 } },
    })
    const early = [textUser("First question"), measured("First answer", 100_000), textUser("Second question")]
    const before = [...early, measured("Second answer", 760_000)]
    const within = [...before, textUser("Third question"), measured("Third answer", 800_000)]
    const due = [...within, textUser("Fourth question"), measured("Fourth answer", 860_000)]

    // 760k is past 85% of the threshold, but still more than the lead away from it.
    yield* compaction.precompute(Effect.succeed(large(before)))
    yield* compaction.precompute(Effect.succeed(large(within)))
    expect(yield* compaction.compact({ reason: "auto", context: large(due) })).toEqual({ status: "completed" })

    expect(requests).toHaveLength(1)
    const summarized = JSON.stringify(requests[0].messages)
    expect(summarized).toContain("Third question")
    expect(summarized).not.toContain("Third answer")
  }),
)

it.effect("a background summary starts on a window whose threshold is under 64k", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_small"))
    // A 64k window compacts at 48k. The first response measured 20k, so half that room, 14k, sets the start at 34k.
    const small = (messages: readonly SessionMessage.Info[]) => ({
      ...loaded(session, messages),
      model: { ...resolved, limit: { context: 64_000, output: 16_000 } },
    })
    const early = [textUser("First question"), measured("First answer", 20_000), textUser("Second question")]
    const before = [...early, measured("Second answer", 30_000)]
    const within = [...before, textUser("Third question"), measured("Third answer", 40_000)]
    const due = [...within, textUser("Fourth question"), measured("Fourth answer", 50_000)]

    yield* compaction.precompute(Effect.succeed(small(before)))
    yield* compaction.precompute(Effect.succeed(small(within)))
    expect(yield* compaction.compact({ reason: "auto", context: small(due) })).toEqual({ status: "completed" })

    expect(requests).toHaveLength(1)
    const summarized = JSON.stringify(requests[0].messages)
    expect(summarized).toContain("Third question")
    expect(summarized).not.toContain("Third answer")
  }),
)

it.effect("a background summary waits for a response whose prompt is still cached", () =>
  Effect.gen(function* () {
    const compaction = yield* SessionCompaction.Service
    const history = precomputeHistory()
    const later = (created: number) => [
      ...history.near,
      textUser("Third question"),
      measured("Third answer", 160_000, created),
    ]
    const summarizedAfterBreak = (sessionID: string, ttl?: "1h") =>
      Effect.gen(function* () {
        requests = []
        const session = yield* insertSession(Session.ID.make(sessionID))
        const context = (messages: readonly SessionMessage.Info[]) => ({
          ...loaded(session, messages),
          model: { ...resolved, ...(ttl ? { cache: { ttl } } : {}) },
        })
        const now = DateTime.toEpochMillis(yield* DateTime.now)
        // The latest response was written ten minutes ago; then a new one arrives.
        yield* compaction.precompute(Effect.succeed(context(history.near)))
        const resumed = later(now)
        yield* compaction.precompute(Effect.succeed(context(resumed)))
        const due = [...resumed, textUser("Fourth question"), measured("Fourth answer", 182_000, now)]
        expect(yield* compaction.compact({ reason: "auto", context: context(due) })).toEqual({ status: "completed" })
        expect(requests).toHaveLength(1)
        return JSON.stringify(requests[0].messages)
      })

    yield* TestClock.adjust("10 minutes")
    // Past the default five-minute cache, the summary starts from the next response instead.
    expect(yield* summarizedAfterBreak("ses_precompute_cold")).toContain("Third question")
    // A model that keeps its cache for an hour summarizes the older response right away.
    expect(yield* summarizedAfterBreak("ses_precompute_hour", "1h")).not.toContain("Third question")
  }),
)

test("compaction prompt mentions subagents only under the compaction_jobs flag", () => {
  expect(SessionCompaction.buildPrompt(true, false, true)).toContain("<subagents>")
  expect(SessionCompaction.buildPrompt(true)).not.toContain("<subagents>")
})

/** A direct child of `parentID`; a `time_busy` with no later `time_idle` marks it running. */
const child = (
  parentID: Session.ID,
  id: string,
  updated: number,
  overrides?: Partial<typeof SessionTable.$inferInsert>,
) =>
  insertSession(Session.ID.make(id), {
    parent_id: parentID,
    agent: Agent.ID.make("explore"),
    title: id,
    time_updated: updated,
    ...overrides,
  })

const subagentsOf = (sessionID: Session.ID) =>
  SessionStore.Service.use((store) => store.context(sessionID)).pipe(
    Effect.map(([checkpoint]) => checkpoint?.metadata?.subagents),
  )

/** Keeps a background shell job running in `sessionID` until the test ends. */
const runningShell = (sessionID: Session.ID, shellID: string, command = `run ${shellID}`) =>
  runningJob(shellID, { kind: "shell", sessionID, shellID, command })

/** Keeps a background subagent job for `childSessionID` running until the test ends. */
const runningSubagent = (parentSessionID: Session.ID, childSessionID: Session.ID) =>
  runningJob(childSessionID, {
    kind: "subagent",
    parentSessionID,
    childSessionID,
    agent: "explore",
    description: "Run",
  })

const runningJob = (id: string, recovery: Job.Recovery) =>
  Effect.gen(function* () {
    const jobs = yield* Job.Service
    const release = yield* Deferred.make<void>()
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
    yield* jobs.start({
      id,
      type: recovery.kind,
      background: true,
      recovery,
      run: Deferred.await(release).pipe(Effect.as("")),
    })
  })

it.effect("compaction lists no subagents while the compaction_jobs flag is off", () =>
  Effect.gen(function* () {
    const parent = yield* insertSession(Session.ID.make("ses_subagents_off"))
    yield* child(parent.id, "ses_subagents_off_child", 100)
    const messages = [textUser("Question")]
    yield* storeMessages(parent.id, messages)
    expect(yield* compactManually(parent, messages)).toEqual({ status: "completed" })
    expect(yield* subagentsOf(parent.id)).toBeUndefined()
  }),
)

flagged.effect("compaction lists running children first, then the newest idle direct children", () =>
  Effect.gen(function* () {
    const parent = yield* insertSession(Session.ID.make("ses_subagents"))
    yield* child(parent.id, "ses_sub_running", 1, { time_busy: 1 })
    const idle = Array.from(
      { length: SessionCompactionSubagents.MAX_IDLE + 1 },
      (_, index) => `ses_sub_idle_${index + 10}`,
    )
    yield* Effect.forEach(idle, (id, index) => child(parent.id, id, 10 + index))
    yield* child(parent.id, "ses_sub_archived", 100, { time_archived: 100 })
    yield* child(Session.ID.make("ses_sub_idle_10"), "ses_sub_grandchild", 100)
    const messages = [textUser("Question")]
    yield* storeMessages(parent.id, messages)
    expect(yield* compactManually(parent, messages)).toEqual({ status: "completed" })

    expect(yield* subagentsOf(parent.id)).toMatchObject([
      { id: "ses_sub_running", status: "running" },
      ...idle
        .slice(1)
        .toReversed()
        .map((id) => ({ id, status: "idle" })),
    ])
  }),
)

flagged.effect("compaction lists at most MAX subagents, even when more are running", () =>
  Effect.gen(function* () {
    const parent = yield* insertSession(Session.ID.make("ses_subagents_cap"))
    yield* Effect.forEach(Array.from({ length: SessionCompactionSubagents.MAX + 1 }), (_, index) =>
      child(parent.id, `ses_sub_cap_${index}`, index, { time_busy: index }),
    )
    const messages = [textUser("Question")]
    yield* storeMessages(parent.id, messages)
    expect(yield* compactManually(parent, messages)).toEqual({ status: "completed" })
    expect(yield* subagentsOf(parent.id)).toHaveLength(SessionCompactionSubagents.MAX)
  }),
)

flagged.effect(
  "compaction lists the session's own running background jobs, and counts a subagent with its own as running",
  () =>
    Effect.gen(function* () {
      const parent = yield* insertSession(Session.ID.make("ses_background"))
      yield* child(parent.id, "ses_background_child", 100)
      yield* runningShell(parent.id, "sh_background_parent")
      yield* runningShell(Session.ID.make("ses_background_child"), "sh_background_child")
      const messages = [textUser("Question")]
      yield* storeMessages(parent.id, messages)
      expect(yield* compactManually(parent, messages)).toEqual({ status: "completed" })
      const [checkpoint] = yield* SessionStore.Service.use((store) => store.context(parent.id))
      expect(checkpoint?.metadata?.background).toEqual([
        { kind: "shell", sessionID: parent.id, shellID: "sh_background_parent", command: "run sh_background_parent" },
      ])
      expect(checkpoint?.metadata?.subagents).toMatchObject([{ id: "ses_background_child", status: "running" }])
    }),
)

flagged.effect("compaction lists an automation run's child only while the parent continues it as a subagent", () =>
  Effect.gen(function* () {
    const parent = yield* insertSession(Session.ID.make("ses_subagents_automation"))
    yield* child(parent.id, "ses_sub_real", 1)
    // Newer than the real subagent, so without the filter they would fill every idle slot.
    yield* Effect.forEach(Array.from({ length: SessionCompactionSubagents.MAX_IDLE }), (_, index) =>
      child(parent.id, `ses_aut_idle_${index}`, 10 + index),
    )
    yield* child(parent.id, "ses_aut_shell_1", 100)
    yield* runningShell(Session.ID.make("ses_aut_shell_1"), "sh_automation")
    yield* child(parent.id, "ses_aut_continued_1", 100)
    yield* runningSubagent(parent.id, Session.ID.make("ses_aut_continued_1"))
    const messages = [textUser("Question")]
    yield* storeMessages(parent.id, messages)
    expect(yield* compactManually(parent, messages)).toEqual({ status: "completed" })
    expect(yield* subagentsOf(parent.id)).toMatchObject([
      { id: "ses_aut_continued_1", status: "running" },
      { id: "ses_sub_real", status: "idle" },
    ])
  }),
)

flagged.effect("compaction cuts a long background shell command", () =>
  Effect.gen(function* () {
    const parent = yield* insertSession(Session.ID.make("ses_background_long"))
    yield* runningShell(parent.id, "sh_long", `python - <<'EOF'\n${"print(1)\n".repeat(500)}EOF`)
    const messages = [textUser("Question")]
    yield* storeMessages(parent.id, messages)
    expect(yield* compactManually(parent, messages)).toEqual({ status: "completed" })
    const [checkpoint] = yield* SessionStore.Service.use((store) => store.context(parent.id))
    // Whitespace collapses to single spaces, then the command is cut to MAX_COMMAND_CHARS with an ellipsis.
    const command = `python - <<'EOF'${" print(1)".repeat(20)} pr…`
    expect(Array.from(command)).toHaveLength(SessionCompactionBackground.MAX_COMMAND_CHARS)
    expect(checkpoint?.metadata?.background).toEqual([
      { kind: "shell", sessionID: parent.id, shellID: "sh_long", command },
    ])
  }),
)

flagged.effect("a swapped-in background summary lists subagents started after it was written", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const parent = yield* insertSession(Session.ID.make("ses_subagents_precompute"))
    const history = precomputeHistory()
    yield* storeMessages(parent.id, history.due)
    yield* compaction.precompute(Effect.succeed(loaded(parent, history.near)))
    yield* child(parent.id, "ses_sub_late", 100)
    expect(yield* compaction.compact({ reason: "auto", context: loaded(parent, history.due) })).toEqual({
      status: "completed",
    })
    expect(requests).toHaveLength(1)
    expect(yield* subagentsOf(parent.id)).toMatchObject([{ id: "ses_sub_late" }])
  }),
)

flagged.effect("a fork drops the subagents and background jobs its parent's checkpoint listed", () =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const parent = yield* insertSession(Session.ID.make("ses_subagents_fork_parent"))
    yield* child(parent.id, "ses_sub_fork_child", 100)
    yield* runningShell(parent.id, "sh_fork_parent")
    const messages = [textUser("Earlier question"), textUser("Kept question")]
    yield* storeMessages(parent.id, messages)
    expect(yield* compactManually(parent, messages)).toEqual({ status: "completed" })
    const [checkpoint] = yield* SessionStore.Service.use((store) => store.context(parent.id))
    expect(Object.keys(checkpoint?.metadata ?? {})).toEqual(expect.arrayContaining(["subagents", "background"]))

    const forkID = Session.ID.make("ses_subagents_fork")
    yield* bus.publish(SessionEvent.Forked, {
      sessionID: forkID,
      parentID: parent.id,
      boundary: { type: "through", messageID: checkpoint.id },
    })
    const [forked] = yield* SessionStore.Service.use((store) => store.context(forkID))
    expect(forked).toMatchObject({ type: "compaction", metadata: { recent: "[User]: Kept question" } })
    expect(forked?.metadata).not.toHaveProperty("subagents")
    expect(forked?.metadata).not.toHaveProperty("background")
  }),
)
