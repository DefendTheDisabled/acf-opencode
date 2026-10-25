import { expect, test } from "bun:test"
import type { SessionMessageEncoded as Row } from "@opencode/plugin/effect/session"
import { SessionHistoryHook } from "@opencode/core/session/hooked-history"
import { SessionMessage } from "@opencode/schema/session-message"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { LLM } from "@opencode/ai"
import { Auth } from "@opencode/ai/route"
import { compileRequest } from "@opencode/ai/route/client"
import { AnthropicMessages, Gemini } from "@opencode/ai/protocols"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { Effect, Schema } from "effect"

const id = (name: string) => SessionMessage.ID.make(`msg_${name}`)
const user = (name: string): Extract<Row, { type: "user" }> => ({
  id: id(name),
  type: "user",
  text: name,
  time: { created: 1 },
})
const text = (value: string, proof?: string) => ({
  type: "text" as const,
  text: value,
  ...(proof ? { native: { proof } } : {}),
})
const reasoning = (value: string, created: number) => ({
  type: "reasoning" as const,
  text: value,
  time: { created },
  native: { signature: value },
})
const tool = (
  status: "completed" | "error" = "completed",
  executed = false,
): Extract<Row, { type: "assistant" }>["content"][number] => ({
  type: "tool",
  id: "tool-id",
  name: "read",
  executed,
  native: { thoughtSignature: "call-proof", result: { provider: "original" } },
  time: { created: 2, completed: 3 },
  state:
    status === "completed"
      ? { status, input: { secret: "original" }, content: [{ type: "text", text: "original output" }] }
      : { status, input: { secret: "original" }, error: { type: "tool.execution", message: "original error" } },
})
const assistant = (content: Extract<Row, { type: "assistant" }>["content"]): Extract<Row, { type: "assistant" }> => ({
  id: id("assistant"),
  type: "assistant",
  agent: Agent.ID.make("build"),
  model: { id: Model.ID.make("model"), providerID: Provider.ID.make("test") },
  content,
  time: { created: 1, completed: 4 },
})
const apply = (before: Row[], after: Row[]) => SessionHistoryHook.restore(before, after)

test("history restores user attachments and synthetic notice metadata, but keeps their text edits", () => {
  const first = { ...user("user"), skills: [{ id: "skill", name: "skill", text: "same" }] }
  const notice: Row = {
    id: id("notice"),
    type: "synthetic",
    text: "notice",
    description: "host",
    metadata: { stored_notice: { producer: "host", key: "one" } },
    time: { created: 2 },
  }
  const result = apply(
    [first, notice],
    [
      { ...first, text: "edited", skills: [] } as Row,
      { ...notice, text: "tagged", metadata: {}, description: "wrong" },
    ],
  )
  expect(result.messages).toEqual([
    { ...first, text: "edited" },
    { ...notice, text: "tagged" },
  ])
  expect(result.failures).toEqual([])
})

test("history edited signed text loses native, unchanged text retains its own proof and refusal fields restore", () => {
  const before = {
    ...assistant([text("one", "a"), text("two", "b")]),
    finish: "content-filter" as const,
    error: { type: "provider.content-filter", message: "refused" },
  }
  const after = {
    ...before,
    content: [text("edited", "invented"), text("two", "invented")],
    finish: "stop" as const,
    error: undefined,
  }
  expect(apply([before], [after]).messages).toEqual([{ ...before, content: [text("edited"), text("two", "b")] }])
})

test("history unique reasoning subsequence preserves B's fields rather than first matching type", () => {
  const before = assistant([reasoning("A", 1), reasoning("B", 2)])
  expect(apply([before], [{ ...before, content: [before.content[1]] }]).messages).toEqual([
    { ...before, content: [reasoning("B", 2)] },
  ])
})

test("history distinguishes equal reasoning and text, and drops a removed row's local results", () => {
  const before = assistant([reasoning("same", 1), text("same", "signed")])
  const edited = { ...before, content: [before.content[0], text("edited")] }
  expect(apply([before], [edited]).messages).toEqual([edited])
  const local = assistant([tool()])
  const rows = Schema.decodeUnknownSync(Schema.Array(SessionMessage.Info))(
    apply([local, user("kept")], [user("kept")]).messages,
  )
  expect(JSON.stringify(toLLMMessages(rows, Schema.decodeUnknownSync(Model.Ref)(local.model), "test"))).not.toContain(
    "tool-id",
  )
})

test("history cannot edit a native checkpoint's summary or replay window", () => {
  const checkpoint: Row = {
    id: id("native"),
    type: "compaction",
    status: "completed",
    reason: "manual",
    summary: "original",
    native: { messages: [] },
    time: { created: 0 },
  }
  const result = apply([checkpoint], [{ ...checkpoint, summary: "wrong", native: { messages: "wrong" } }])
  expect(result.messages).toEqual([checkpoint])
})

test("history survivor alignment wins before considering a final append", () => {
  const before = assistant([text("A"), text("B", "b-proof")])
  expect(apply([before], [{ ...before, content: [text("X"), text("B")] }])).toEqual({
    messages: [{ ...before, content: [text("X"), text("B", "b-proof")] }],
    failures: [],
  })
  const plain = assistant([text("A")])
  expect(apply([plain], [structuredClone(plain)])).toEqual({ messages: [plain], failures: [] })
  expect(apply([plain], [{ ...plain, content: [text("A"), text("A")] }]).failures).toEqual([])
  expect(apply([before], [{ ...before, content: [...before.content, text("C")] }]).failures).toEqual([])
  expect(apply([before], [{ ...before, content: [...before.content, text("C", "invented")] }]).messages).toEqual([
    before,
  ])
})

for (const content of [
  [reasoning("same", 1), reasoning("same", 1)],
  [text("same", "first"), text("same", "second")],
])
  test("history ambiguous equal items restore only that row and preserve other edits and drops", () => {
    const before = assistant(content)
    const result = apply(
      [user("drop"), before, user("also-drop"), user("keep")],
      [
        { ...before, content: [content[1].type === "text" ? text("same") : content[1]] },
        { ...user("keep"), text: "edited" },
      ],
    )
    expect(result.messages).toEqual([before, { ...user("keep"), text: "edited" }])
    expect(result.failures).toEqual([{ id: before.id, reason: "content origin is missing or ambiguous" }])
  })

test("history appends a plain tag after signed text and reasoning without touching proofs", () => {
  const before = assistant([reasoning("think", 1), text("answer", "signed")])
  const after = { ...before, content: [...before.content, text("tag")] }
  expect(apply([before], [after]).messages).toEqual([after])
  const only = assistant([reasoning("think", 1)])
  expect(apply([only], [{ ...only, content: [...only.content, text("tag")] }]).failures).toEqual([])
})

for (const status of ["completed", "error"] as const)
  test(`history never appends across a ${status} local tool`, () => {
    const before = assistant([tool(status)])
    const result = apply(
      [before, user("other")],
      [
        { ...before, content: [...before.content, text("tag")] },
        { ...user("other"), text: "edited" },
      ],
    )
    expect(result.messages).toEqual([before, { ...user("other"), text: "edited" }])
    expect(result.failures).toHaveLength(1)
  })

for (const status of ["completed", "error"] as const)
  test(`history scrubs terminal ${status} local input and keeps call native/error`, () => {
    const source = tool(status)
    const before = assistant([source])
    const after = structuredClone(before)
    const item = after.content[0]
    if (item.type !== "tool" || item.state.status === "streaming") throw new Error("bad fixture")
    item.state.input = { scrubbed: true }
    item.native = { invented: true }
    item.name = "wrong"
    if (item.state.status === "completed") item.state.content = [text("scrubbed output")]
    const restored = apply([before], [after]).messages[0] as typeof before
    if (source.type !== "tool" || source.state.status === "streaming") throw new Error("bad fixture")
    expect(restored.content[0]).toEqual({
      ...source,
      state: {
        ...source.state,
        input: { scrubbed: true },
        ...(status === "completed" ? { content: [text("scrubbed output")] } : {}),
      },
    })
  })

test("history provider tools are keep-or-drop; provider-only rows may append after them", () => {
  const before = assistant([tool("completed", true)])
  const after = structuredClone(before)
  const item = after.content[0]
  if (item.type !== "tool" || item.state.status !== "completed") throw new Error("bad fixture")
  item.state.content = [text("wrong")]
  expect(apply([before], [after]).messages).toEqual([before])
  expect(apply([before], [{ ...before, content: [...before.content, text("tag")] }]).failures).toEqual([])
})

for (const status of ["running", "streaming"] as const)
  test(`history rejects ${status} local input edits at row scope`, () => {
    const part = tool()
    if (part.type !== "tool") throw new Error("bad fixture")
    const state =
      status === "running" ? { status, input: { original: true }, metadata: {} } : { status, input: "unfinished" }
    const before = assistant([{ ...part, state }, text("original")])
    const after = structuredClone(before)
    const item = after.content[0]
    if (item.type !== "tool") throw new Error("bad fixture")
    if (item.state.status === "streaming") item.state.input = "pruned"
    if (item.state.status !== "streaming") item.state.input = { pruned: true }
    after.content[1] = text("should roll back with this row")
    const result = apply([before, user("neighbor")], [after, { ...user("neighbor"), text: "kept edit" }])
    expect(result.messages).toEqual([before, { ...user("neighbor"), text: "kept edit" }])
    expect(result.failures).toHaveLength(1)
  })

test("history rejects errored output edits while leaving a neighboring edit", () => {
  const part = tool("error")
  if (part.type !== "tool" || part.state.status !== "error") throw new Error("bad fixture")
  const before = assistant([{ ...part, state: { ...part.state, content: [text("original diagnostic")] } }])
  const after = structuredClone(before)
  const item = after.content[0]
  if (item.type !== "tool" || item.state.status !== "error") throw new Error("bad fixture")
  item.state.content = [text("wrong")]
  const result = apply([before, user("neighbor")], [after, { ...user("neighbor"), text: "kept edit" }])
  expect(result.messages).toEqual([before, { ...user("neighbor"), text: "kept edit" }])
  expect(result.failures).toHaveLength(1)
})

test("history permits subsets and a new synthetic carrier before its anchor, rejects structural failures", () => {
  const before = [user("one"), user("two")]
  const added: Row = { id: id("added"), type: "synthetic", text: "summary", time: { created: 0 } }
  expect(apply(before, [added, before[1]]).messages).toEqual([added, before[1]])
  for (const after of [[before[1], before[0]], [before[0], before[0]], [user("new-user")]])
    expect(apply(before, after)).toMatchObject({ messages: before, failures: [{ reason: expect.any(String) }] })
  expect(SessionHistoryHook.restore(before, [added], new Set([added.id]))).toMatchObject({
    messages: before,
    failures: [{ reason: "added row is not fresh synthetic" }],
  })
})

test("history Gemini wire keeps a signed local call's native after its input is edited", async () => {
  const model = Gemini.route
    .with({ endpoint: { baseURL: "https://fixture.test/v1beta/" }, auth: Auth.header("x-goog-api-key", "fixture") })
    .model({ id: "gemini-3-flash-preview" })
  const ref = { id: Model.ID.make(model.id), providerID: Provider.ID.make(model.provider) }
  const before = { ...assistant([tool()]), model: ref }
  const after = structuredClone(before)
  const item = after.content[0]
  if (item.type !== "tool" || item.state.status !== "completed") throw new Error("bad fixture")
  item.state.input = { scrubbed: true }
  const restored = apply([before], [after]).messages
  expect(restored).toMatchObject([{ type: "assistant", content: [{ native: { thoughtSignature: "call-proof" } }] }])
  const rows = Schema.decodeUnknownSync(Schema.Array(SessionMessage.Info))(restored)
  const request = LLM.request({
    model,
    messages: toLLMMessages(rows, ref, model.route.providerMetadataKey ?? model.provider),
  })
  const wire = await Effect.runPromise(compileRequest(request))
  expect(wire.body).toMatchObject({
    contents: [
      {
        role: "model",
        parts: [
          { functionCall: { id: "tool-id", name: "read", args: { scrubbed: true } }, thoughtSignature: "call-proof" },
        ],
      },
      { role: "user" },
    ],
  })
})

test("history Anthropic hosted result edits restore the row and the wire replays its original payload", async () => {
  const model = AnthropicMessages.route
    .with({ endpoint: { baseURL: "https://fixture.test/v1/" }, auth: Auth.header("x-api-key", "fixture") })
    .model({ id: "claude-sonnet-4-6" })
  const ref = { id: Model.ID.make(model.id), providerID: Provider.ID.make(model.provider) }
  const source = tool("completed", true)
  if (source.type !== "tool") throw new Error("bad fixture")
  const payload = [
    { type: "web_search_result", title: "Original", url: "https://fixture.test/original", encrypted_content: "opaque" },
  ]
  const before = { ...assistant([{ ...source, name: "web_search", native: { result: payload } }]), model: ref }
  const after = structuredClone(before)
  const item = after.content[0]
  if (item.type !== "tool" || item.state.status !== "completed") throw new Error("bad fixture")
  item.state.content = [text("wrong")]
  const restored = apply([before], [after]).messages
  expect(restored).toEqual([before])
  const rows = Schema.decodeUnknownSync(Schema.Array(SessionMessage.Info))(restored)
  const wire = await Effect.runPromise(
    compileRequest(
      LLM.request({ model, messages: toLLMMessages(rows, ref, model.route.providerMetadataKey ?? model.provider) }),
    ),
  )
  expect(wire.body).toMatchObject({
    messages: [
      {
        role: "assistant",
        content: [
          { type: "server_tool_use", name: "web_search" },
          { type: "web_search_tool_result", content: payload },
        ],
      },
    ],
  })
})
