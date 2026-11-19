import { expect, test } from "bun:test"
import { ai, Message, ToolResultPart, type LLMRequest } from "@opencode/ai/effect"
import { AnthropicMessages, BedrockConverse, Gemini, OpenAIChat, OpenAIResponses } from "@opencode/ai/protocols"
import { Auth } from "@opencode/ai/route"
import { compileRequest } from "@opencode/ai/testing"
import { ContextIdentity } from "@opencode/core/acf/context/identity"
import { ordinals, plan } from "@opencode/core/acf/context/labels"
import { toLLMMessagesWithSources } from "@opencode/core/session/runner/to-llm-message"
import type { LabelTemplate } from "@opencode/plugin/effect/acf-context"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Effect, Schema } from "effect"
import { fixtureRows, template } from "./suite"

const row = fixtureRows().find((row) => row.message.id === "msg_error_content")!
const tool = row.message.type === "assistant" ? row.message.content[0] : undefined
if (tool?.type !== "tool" || tool.state.status !== "error") throw new Error("Expected a stored local tool error")
const error = { error: tool.state.error, content: tool.state.content ?? [] }
const label = {
  messageID: row.message.id,
  kind: "tool",
  callID: tool.id,
  format: "error",
  text: `\n${template.open}${template.prefix}0000${template.close}`,
} as const
const labelled = (value: typeof error) => ({
  ...value,
  error: { ...value.error, message: value.error.message + label.text },
})

const apply = (value: unknown, providerExecuted = false) => {
  const part = ToolResultPart.make({
    id: label.callID,
    name: "read",
    result: value,
    resultType: "error",
    providerExecuted,
  })
  const before = Message.make({ role: "tool", content: [part] })
  const source = { row: row.message.id, item: 0 }
  const sources = new Map([[before, source]])
  const [after] = ContextIdentity.apply([before], [label], sources)
  return { before, part, after: after!, source: sources.get(after!) }
}

test("apply appends the label to a plain error without mutating the original part or source", () => {
  const value = { ...error, extra: "preserve me" }
  const expected = labelled(value)
  const original = structuredClone(value)
  const result = apply(value)
  const part = result.after.content[0]
  expect(part).toEqual({ ...result.part, result: { type: "error", value: expected } })
  if (part?.type !== "tool-result" || part.result.type !== "error") throw new Error("Expected error result")
  expect((part.result.value as typeof error).content).toBe(value.content)
  expect(result.source).toEqual({ row: row.message.id, item: 0 })
  expect(result.part.result).toEqual({ type: "error", value: original })
})

test("apply leaves malformed and provider-executed error results untouched", () => {
  class Envelope {
    error = error.error
  }
  for (const value of ["failure", null, { error: new Error("non-plain") }, { error: { message: 3 } }, new Envelope()]) {
    const result = apply(value)
    expect(result.after).toBe(result.before)
  }
  const result = apply(error, true)
  expect(result.after).toBe(result.before)
})

const build = async (model: LLMRequest["model"], labels: LabelTemplate | null) => {
  const ref = Model.Ref.make({ id: Model.ID.make(model.id), providerID: Provider.ID.make(model.provider) })
  const plans = plan([row], ordinals([row]), labels)
  const converted = toLLMMessagesWithSources([row.message], ref, undefined, true, undefined, plans)
  const messages = ContextIdentity.apply(converted.messages, plans, converted.identities)
  const request = ai.request({ model, messages: [Message.user("Read this file."), ...messages], cache: "none" })
  return (await Effect.runPromise(compileRequest(request))).body
}

const routes: readonly {
  readonly name: string
  readonly model: LLMRequest["model"]
  readonly flag: boolean | "error" | undefined
  readonly results: (body: unknown) => readonly { text: unknown; flag: boolean | "error" | "success" | undefined }[]
}[] = [
  {
    name: "Anthropic Messages",
    model: AnthropicMessages.route.model({ id: "claude-sonnet-4-5" }),
    flag: true,
    results: (body: unknown) =>
      Schema.decodeUnknownSync(AnthropicMessages.protocol.body.schema)(body).messages.flatMap((message) =>
        message.content.flatMap((part) =>
          part.type === "tool_result" ? [{ text: part.content, flag: part.is_error }] : [],
        ),
      ),
  },
  {
    name: "OpenAI Responses",
    model: OpenAIResponses.route.model({ id: "gpt-5.2" }),
    flag: undefined,
    results: (body: unknown) => {
      const input = Schema.decodeUnknownSync(OpenAIResponses.protocol.body.schema)(body).input
      if (!Array.isArray(input)) throw new Error("Expected input items")
      return input.flatMap((item) =>
        item.type === "function_call_output" ? [{ text: item.output, flag: undefined }] : [],
      )
    },
  },
  {
    name: "OpenAI Chat",
    model: OpenAIChat.route.model({ id: "gpt-4o-mini" }),
    flag: undefined,
    results: (body: unknown) =>
      Schema.decodeUnknownSync(OpenAIChat.protocol.body.schema)(body).messages.flatMap((message) =>
        message.role === "tool" ? [{ text: message.content, flag: undefined }] : [],
      ),
  },
  {
    name: "Gemini GenerateContent",
    model: Gemini.route.model({ id: "gemini-2.5-pro" }),
    flag: undefined,
    results: (body: unknown) =>
      Schema.decodeUnknownSync(Gemini.protocol.body.schema)(body).contents.flatMap((message) =>
        (message.parts ?? []).flatMap((part) =>
          "functionResponse" in part
            ? [{ text: (part.functionResponse.response as { readonly content?: unknown }).content, flag: undefined }]
            : [],
        ),
      ),
  },
  {
    name: "Bedrock Converse",
    model: BedrockConverse.route
      .with({ endpoint: { baseURL: "https://bedrock.test" }, auth: Auth.bearer("fixture") })
      .model({ id: "anthropic.claude-3-haiku-20240307-v1:0" }),
    flag: "error",
    results: (body: unknown) =>
      Schema.decodeUnknownSync(BedrockConverse.protocol.body.schema)(body).messages.flatMap((message) =>
        message.content.flatMap((part) => {
          if (!("toolResult" in part)) return []
          expect(part.toolResult.content).toHaveLength(1)
          const item = part.toolResult.content[0]!
          return [{ text: "text" in item ? item.text : undefined, flag: part.toolResult.status }]
        }),
      ),
  },
]

for (const route of routes) {
  test(`${route.name}: one label inside the existing error result`, async () => {
    const plain = await build(route.model, null)
    const enabled = await build(route.model, template)
    const old = route.results(plain)
    const next = route.results(enabled)
    const before = JSON.stringify(error)
    const after = JSON.stringify(labelled(error))
    expect(old).toEqual([{ text: before, flag: route.flag }])
    expect(next).toEqual([{ text: after, flag: route.flag }])
    const bytes = JSON.stringify(enabled)
    expect(bytes.split(label.text.slice(1))).toHaveLength(2)
    // The entire lowered request is otherwise identical: tool result count, status, and call companions.
    expect(bytes.replace(JSON.stringify(after), () => JSON.stringify(before))).toBe(JSON.stringify(plain))
  })

  test(`${route.name}: emit false preserves label-free request bytes`, async () => {
    const plain = JSON.stringify(await build(route.model, null))
    const disabled = JSON.stringify(await build(route.model, { ...template, emit: false }))
    expect(disabled).toBe(plain)
    expect(disabled.includes(template.open)).toBe(false)
    console.log(`LABELS_OFF_SHA256 ${route.name}: ${new Bun.CryptoHasher("sha256").update(disabled).digest("hex")}`)
  })
}
