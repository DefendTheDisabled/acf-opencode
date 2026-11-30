import { describe, expect, test } from "bun:test"
import { DateTime, Effect, Schema } from "effect"
import { ai } from "@opencode/ai/effect"
import { Auth } from "@opencode/ai/route"
import { compileRequest } from "../../ai/src/route/client"
import { AnthropicMessages } from "../../ai/src/protocols/anthropic-messages"
import { OpenAIResponses } from "@opencode/ai/protocols/openai-responses"
import { Gemini } from "../../ai/src/protocols/gemini"
import { Model } from "@opencode/schema/model"
import { SessionMessage } from "../src/session/message"
import { SessionV1Origin } from "../src/session/v1-origin"
import { toLLMMessagesWithSources } from "../src/session/runner/to-llm-message"
import { V1History } from "./fixture/v1-history"
import { V1Migration } from "../src/database/v1-migration"
import { cases } from "./fixture/v1-reasoning-replay"

type Case = (typeof cases)[number]
const fixture = (item: Case, settled = true, later = true, genuine = false) =>
  V1History.transform(
    [
      {
        ...V1History.assistant("msg_fixture", 1, {
          modelID: item.id,
          providerID: item.family,
          time: { created: 1, ...(settled ? { completed: 10 } : {}) },
        }),
        time_updated: 10,
      },
      ...(later ? [V1History.user("msg_later", 20)] : []),
    ],
    [
      ...item.parts.map((part, index) =>
        V1History.part(String(index), "msg_fixture", {
          ...part,
          ...(genuine && part.time.end === undefined ? { text: "Genuinely unfinished" } : {}),
        }),
      ),
      V1History.part("9", "msg_fixture", { type: "text", text: "Visible answer" }),
      V1History.part("later", "msg_later", { type: "text", text: "Continue" }),
    ],
  )

const reference = (item: Case) => Schema.decodeUnknownSync(Model.Ref)({ providerID: item.family, id: item.id })
const wire = (item: Case, messages: readonly SessionMessage.Info[]) => {
  const settings = { endpoint: { baseURL: "https://fixture.invalid/v1/" }, auth: Auth.bearer("synthetic-fixture") }
  const model =
    item.family === "anthropic"
      ? AnthropicMessages.route.with(settings).model({ id: item.id })
      : OpenAIResponses.route.with(settings).model({ id: item.id })
  return Effect.runPromise(
    compileRequest(
      ai.request({
        id: "req_fixture",
        model,
        cache: "none",
        // Upstream v2.4 moved the sampling knobs from `generation` to the top level of the request.
        maxTokens: 100,
        messages: toLLMMessagesWithSources(messages, reference(item), item.family).messages,
      }),
    ),
  ).then((prepared) => JSON.parse(JSON.stringify(prepared.body)))
}

const conversation = (item: Case, body: { messages?: unknown; input?: unknown }) =>
  item.family === "anthropic" ? body.messages : body.input

// Native Responses spells out message defaults that the v1 SDK omits; keep every other field exact.
const comparable = (item: Case, body: { messages?: unknown; input?: unknown }) => {
  const value = conversation(item, body)
  if (item.family !== "openai" || !Array.isArray(value)) return value
  return value.map((message) =>
    message.type !== "message" || (message.status !== undefined && message.status !== "completed")
      ? message
      : Object.fromEntries(Object.entries(message).filter(([key]) => key !== "type" && key !== "status")),
  )
}

const prior = (messages: readonly SessionMessage.Info[]) =>
  messages.map((message) =>
    message.type !== "assistant"
      ? message
      : {
          ...message,
          content: message.content.map((part) =>
            part.type === "reasoning" &&
            part.text === "" &&
            part.time !== undefined &&
            [4, 5].includes(DateTime.toEpochMillis(part.time.created))
              ? { ...part, time: { created: part.time.created } }
              : part,
          ),
        },
  )

describe("CP106 v0.8 imported reasoning", () => {
  test.each([
    [undefined, undefined, 0],
    [{}, undefined, 0],
    [{ anthropic: {} }, undefined, 0],
    [{ providerExecuted: true }, undefined, 0],
    [{ anthropic: { signature: "proof" }, providerExecuted: true }, { signature: "proof" }, 0],
    [
      { anthropic: { signature: "a" }, openai: { itemId: "b" } },
      { anthropic: { signature: "a" }, openai: { itemId: "b" } },
      1,
    ],
  ] as const)("provider namespace normalization preserves discrimination (%j)", (metadata, expected, attention) => {
    const result = V1History.transform(
      [V1History.assistant("msg_metadata", 1)],
      [
        V1History.part("metadata", "msg_metadata", {
          type: "reasoning",
          text: "Kept",
          time: { start: 1, end: 2 },
          metadata,
        }),
      ],
    )
    const message = result.decoded[0]
    if (message?.type !== "assistant") throw new Error("Missing assistant")
    expect(message.content[0]?.native).toEqual(expected)
    expect(result.report.counts["provider-metadata-namespace-ambiguous"] ?? 0).toBe(attention)
    expect(result.report.attention).toBe(attention)
  })

  test("Google native serialization retains imported text and reasoning thought signatures", async () => {
    const ref = Schema.decodeUnknownSync(Model.Ref)({ providerID: "google", id: "gemini-3.8-flash" })
    const result = V1History.transform(
      [V1History.assistant("msg_google", 1, { providerID: ref.providerID, modelID: ref.id })],
      [
        V1History.part("a", "msg_google", {
          type: "reasoning",
          text: "Thought",
          time: { start: 1, end: 2 },
          metadata: { google: { thoughtSignature: "thought-proof" } },
        }),
        V1History.part("b", "msg_google", {
          type: "text",
          text: "Answer",
          metadata: { google: { thoughtSignature: "text-proof" } },
        }),
      ],
    )
    const prepared = await Effect.runPromise(
      compileRequest(
        ai.request({
          model: Gemini.route
            .with({ endpoint: { baseURL: "https://fixture.invalid/" }, auth: Auth.bearer("synthetic-fixture") })
            .model({ id: ref.id }),
          messages: toLLMMessagesWithSources(result.decoded, ref, "google").messages,
        }),
      ),
    )
    expect(prepared.body.contents).toEqual([
      {
        role: "model",
        parts: [
          { text: "Thought", thought: true, thoughtSignature: "thought-proof" },
          { text: "Answer", thoughtSignature: "text-proof" },
        ],
      },
    ])
  })

  test("synthetic 31-session sample shape restores 43408 characters and stamps all 32971 assistants", () => {
    const count = {
      assistants: 0,
      affected: 0,
      closed: 0,
      sourceItems: 0,
      sourceCharacters: 0,
      beforeItems: 0,
      beforeCharacters: 0,
      afterItems: 0,
      afterCharacters: 0,
    }
    for (const session of Array.from({ length: 31 }, (_, index) => index)) {
      const family = session < 13 || session >= 15 ? "openai" : "anthropic"
      const model = family === "openai" ? "gpt-6.1-sol" : session === 13 ? "claude-sonnet-5-5" : "claude-opus-5-5"
      const ref = Schema.decodeUnknownSync(Model.Ref)({ providerID: family, id: model })
      const affected = session >= 15 ? 0 : session === 0 ? 13 : 12
      const parts: V1Migration.SourcePart[] = [V1History.part("prompt", "msg_prompt", { type: "text", text: "Prompt" })]
      const rows = Array.from({ length: 1063 + (session < 18 ? 1 : 0) }, (_, index) => {
        const time = (index + 1) * 100
        const id = `msg_${session}_${index}`
        const ordinal = session === 0 ? index : 13 + (session - 1) * 12 + index
        if (index < affected) {
          count.affected++
          const first = ordinal * 11 + Math.min(ordinal, 35)
          for (const part of Array.from({ length: 11 + (ordinal < 35 ? 1 : 0) }, (_, value) => value)) {
            const text = "r".repeat(first + part < 862 ? 22 : 21)
            parts.push(
              V1History.part(`${id}_r_${part}`, id, {
                type: "reasoning",
                text,
                time: { start: time + part * 2 + 1, end: time + part * 2 + 2 },
                metadata:
                  family === "openai"
                    ? {
                        openai: {
                          itemId: `rs_${session}_${index}_${part}`,
                          reasoningEncryptedContent: "fixture-cipher",
                        },
                      }
                    : { anthropic: { signature: "fixture-signature" } },
              }),
            )
            count.sourceItems++
            count.sourceCharacters += text.length
          }
          for (const part of Array.from({ length: ordinal < 3 ? 2 : 1 }, (_, value) => value)) {
            parts.push(
              V1History.part(`${id}_z_${part}`, id, { type: "reasoning", text: "", time: { start: time + 50 + part } }),
            )
            count.sourceItems++
          }
        }
        parts.push(V1History.part(`${id}_text`, id, { type: "text", text: "Answer" }))
        return {
          ...V1History.assistant(id, time, {
            modelID: model,
            providerID: family,
            time: { created: time, ...(index < affected && ordinal < 10 ? {} : { completed: time + 99 }) },
          }),
          time_updated: time + 99,
        }
      })
      const result = V1History.transform([V1History.user("msg_prompt", 1), ...rows], parts)
      count.assistants += result.report.counts["imported-snapshot-unavailable"] ?? 0
      count.closed += result.report.counts["empty-reasoning-closed-at-import"] ?? 0
      expect(result.report.counts["nonempty-open-reasoning-retained"]).toBeUndefined()
      const previous = result.decoded.map((message) =>
        message.type !== "assistant"
          ? message
          : {
              ...message,
              content: message.content.map((part) =>
                part.type === "reasoning" && part.text === "" && part.time
                  ? { ...part, time: { created: part.time.created } }
                  : part,
              ),
            },
      )
      for (const [messages, prefix] of [
        [previous, "before"],
        [result.decoded, "after"],
      ] as const) {
        // Upstream v2.4 splits `Message` by role, so `content` is a union of arrays; spread it for one element type.
        const content = toLLMMessagesWithSources(messages, ref, family).messages.flatMap((message) => [...message.content])
        for (const item of content)
          if (item.type === "reasoning") {
            if (prefix === "before") {
              count.beforeItems++
              count.beforeCharacters += item.text.length
            }
            if (prefix === "after") {
              count.afterItems++
              count.afterCharacters += item.text.length
            }
          }
      }
      expect(
        result.decoded
          .filter((message) => message.type === "assistant")
          .every((message) => message.snapshotCoverage?.status === "unavailable"),
      ).toBe(true)
    }
    expect(count).toEqual({
      assistants: 32971,
      affected: 181,
      closed: 184,
      sourceItems: 2210,
      sourceCharacters: 43408,
      beforeItems: 0,
      beforeCharacters: 0,
      afterItems: 2026,
      afterCharacters: 43408,
    })
  })

  for (const item of cases) {
    test(`${item.family}: serializer calibration retains canonical native proof; importer namespace shape is separate`, async () => {
      const result = fixture(item)
      const native = result.decoded.map((message) =>
        message.type !== "assistant"
          ? message
          : {
              ...message,
              content: message.content.map((part) => {
                const value = part.native?.[item.family]
                return typeof value === "object" && value !== null && !Array.isArray(value)
                  ? { ...part, native: value as Record<string, unknown> }
                  : part
              }),
            },
      )
      expect(comparable(item, await wire(item, native))).toEqual(item.conversation)
    })

    test(`${item.family}: actual v1 replay conversation equals post-import native serialization`, async () => {
      const result = fixture(item)
      expect(result.report.counts["empty-reasoning-closed-at-import"]).toBe(2)
      expect(result.report.counts["nonempty-open-reasoning-retained"]).toBeUndefined()
      const body = await wire(item, result.decoded)
      expect(comparable(item, body)).toEqual(item.conversation)
      const before = await wire(item, prior(result.decoded))
      expect(conversation(item, before)).not.toEqual(item.conversation)
      expect(JSON.stringify(before)).not.toContain(item.parts[0]!.text)
      // The unsigned empty artifact adds no block; signed/redacted/encrypted empty parts retain their proof.
      expect(JSON.stringify(body)).not.toContain('"thinking":"","signature":""')
      expect(result.decoded.every(SessionV1Origin.marked)).toBe(true)
    })

    test(`${item.family}: no artifact means byte-identical wire; nonempty unfinished stays interrupted`, async () => {
      const result = fixture(item, true, true, true)
      const message = result.decoded[0]
      if (message?.type !== "assistant") throw new Error("Missing assistant")
      expect(result.report.counts["empty-reasoning-closed-at-import"]).toBeUndefined()
      expect(result.report.counts["nonempty-open-reasoning-retained"]).toBe(2)
      expect(
        message.content.filter((part) => part.type === "reasoning" && part.time?.completed === undefined),
      ).toHaveLength(2)
      const before = prior(result.decoded)
      expect(Buffer.from(JSON.stringify(await wire(item, before)))).toEqual(
        Buffer.from(JSON.stringify(await wire(item, result.decoded))),
      )
      expect(JSON.stringify(await wire(item, result.decoded))).not.toContain(item.parts[0]!.text)

      const complete = result.decoded.map((message) =>
        message.type !== "assistant"
          ? message
          : {
              ...message,
              content: message.content.map((part) =>
                part.type !== "reasoning" || part.time?.completed !== undefined
                  ? part
                  : { ...part, time: { created: part.time!.created, completed: message.time.completed! } },
              ),
            },
      )
      const unmarked = complete.map((message) => ({ ...message, metadata: undefined }))
      // Import provenance is non-model metadata; it changes neither an unaffected provider body nor numbering.
      expect(Buffer.from(JSON.stringify(await wire(item, complete)))).toEqual(
        Buffer.from(JSON.stringify(await wire(item, unmarked))),
      )
    })

    test(`${item.family}: Q-AV closes the same artifacts, but an unfinished true source tail does not`, () => {
      const historical = fixture(item, false)
      expect(historical.report.counts["assistant-interrupted-settled"]).toBe(1)
      expect(historical.report.counts["empty-reasoning-closed-at-import"]).toBe(2)
      const tail = fixture(item, false, false)
      expect(tail.report.counts["empty-reasoning-closed-at-import"]).toBeUndefined()
      const message = tail.decoded[0]
      if (message?.type !== "assistant") throw new Error("Missing assistant")
      expect(message.time.completed).toBeUndefined()
      expect(
        message.content.filter((part) => part.type === "reasoning" && part.time?.completed === undefined),
      ).toHaveLength(2)
    })
  }
})
