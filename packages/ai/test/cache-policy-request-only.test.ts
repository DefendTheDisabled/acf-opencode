// ACF CP-ocp-063: automatic cache placement never chooses a request-only message.
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { CacheHint, LLM, Message, ToolCallPart, ToolResultPart } from "../src/index.js"
import { Auth } from "../src/route.js"
import { compileRequest } from "../src/route/client.js"
import * as AnthropicMessages from "../src/protocols/anthropic-messages.js"
import { applyCachePolicy } from "../src/cache-policy.js"
import { it } from "./lib/effect.js"

const model = AnthropicMessages.route
  .with({ endpoint: { baseURL: "https://api.anthropic.test/v1/" }, auth: Auth.header("x-api-key", "test") })
  .model({ id: "claude-sonnet-4-5" })

const tool = { name: "t1", description: "t1", inputSchema: { type: "object", properties: {} } } as const
const system = [
  { type: "text" as const, text: "Base agent" },
  { type: "text" as const, text: "Project instructions" },
]
const only = (role: "user" | "assistant", text: string) => Message.make({ role, content: text, requestOnly: true })

// Which messages carry an automatic hint on any content part.
const marked = (request: { readonly messages: ReadonlyArray<Message> }) =>
  request.messages.map((message) => message.content.some((part) => "cache" in part && part.cache !== undefined))

const request = (messages: ReadonlyArray<Message>, cache?: Parameters<typeof LLM.request>[0]["cache"]) =>
  LLM.request({ model, system, tools: [tool], messages: [...messages], ...(cache === undefined ? {} : { cache }) })

describe("cache policy: request-only messages", () => {
  it.effect("T-1 the tail boundary lands on the last durable message", () =>
    Effect.sync(() => {
      const applied = applyCachePolicy(
        request([Message.user("durable user"), Message.assistant("durable reply"), only("user", "status notice")]),
      )
      expect(marked(applied)).toEqual([false, true, false])
      expect(applied.tools[0]?.cache).toBeDefined()
      expect(applied.system.map((part) => part.cache !== undefined)).toEqual([true, true])
    }),
  )

  it.effect("T-2 two request-only tails: the boundary stays on the last durable message", () =>
    Effect.sync(() => {
      const applied = applyCachePolicy(
        request([
          Message.user("durable user"),
          Message.assistant("durable reply"),
          Message.user("durable follow-up"),
          only("assistant", "step limit reached"),
          only("user", "plugin notice"),
        ]),
      )
      expect(marked(applied)).toEqual([false, false, true, false, false])
    }),
  )

  it.effect("T-3 when every message is request-only, no message is marked and tools/system keep theirs", () =>
    Effect.sync(() => {
      const applied = applyCachePolicy(request([only("user", "one"), only("user", "two")]))
      expect(marked(applied)).toEqual([false, false])
      expect(applied.tools[0]?.cache).toBeDefined()
      expect(applied.system.map((part) => part.cache !== undefined)).toEqual([true, true])
    }),
  )

  it.effect("T-4 latest-user-message and latest-assistant skip request-only messages of their role", () =>
    Effect.sync(() => {
      const messages = [
        Message.user("durable user"),
        Message.assistant("durable reply"),
        only("assistant", "request-only reply"),
        only("user", "request-only user"),
      ]
      expect(marked(applyCachePolicy(request(messages, { messages: "latest-user-message" })))).toEqual([
        true,
        false,
        false,
        false,
      ])
      expect(marked(applyCachePolicy(request(messages, { messages: "latest-assistant" })))).toEqual([
        false,
        true,
        false,
        false,
      ])
    }),
  )

  it.effect("T-5 { tail: 2 } slides over request-only messages and effort updates", () =>
    Effect.sync(() => {
      const applied = applyCachePolicy(
        request(
          [
            Message.user("d1"),
            only("user", "ro1"),
            Message.effort({ effort: "low", previous: "high" }),
            Message.assistant("d2"),
            only("user", "ro2"),
          ],
          { messages: { tail: 2 } },
        ),
      )
      expect(marked(applied)).toEqual([true, false, false, true, false])
    }),
  )

  it.effect("T-6 a manual hint on a request-only message is kept and counts against the budget", () =>
    Effect.sync(() => {
      const manual = new CacheHint({ type: "ephemeral" })
      const applied = applyCachePolicy(
        request([
          Message.user("durable user"),
          Message.make({ role: "user", content: [{ type: "text", text: "notice", cache: manual }], requestOnly: true }),
        ]),
      )
      // tools 1 + system 2 + manual 1 = 4: the automatic tail boundary has no slot left.
      expect(marked(applied)).toEqual([false, true])
      const part = applied.messages[1]!.content[0]!
      expect("cache" in part ? part.cache : undefined).toBe(manual)
    }),
  )

  it.effect("T-7 without request-only messages placement is unchanged", () =>
    Effect.sync(() => {
      expect(marked(applyCachePolicy(request([Message.user("a"), Message.assistant("b"), Message.user("c")])))).toEqual(
        [false, false, true],
      )
      expect(
        marked(
          applyCachePolicy(
            request([Message.user("a"), Message.effort({ effort: "low", previous: "high" })], {
              messages: { tail: 1 },
            }),
          ),
        ),
      ).toEqual([true, false])
      const noMessages = request([Message.user("a")], { tools: true })
      const applied = applyCachePolicy(noMessages)
      expect(marked(applied)).toEqual([false])
    }),
  )

  it.effect(
    "T-8 full compile path: the flag survives sanitizing and tool-history rebuilding and never reaches the wire",
    () =>
      Effect.gen(function* () {
        const call = ToolCallPart.make({ id: "call_1", name: "t1", input: {} })
        const history = [
          Message.user("durable user"),
          Message.make({ role: "assistant", content: [{ type: "text", text: "calling" }, call] }),
          // An empty result makes normalizeToolHistory rebuild this message.
          Message.make({
            role: "tool",
            content: [ToolResultPart.make({ id: "call_1", name: "t1", result: { type: "text", value: "" } })],
            requestOnly: true,
          }),
          // A lone surrogate makes the request sanitizer copy this message into a plain record.
          only("user", "notice \uD800 end"),
        ]
        const flagged = yield* compileRequest(request(history))
        const body = flagged.body as { messages: Array<{ role: string; content: Array<Record<string, unknown>> }> }
        const blocks = body.messages.flatMap((message) => message.content.map((part) => ({ role: message.role, part })))
        const cached = blocks.filter((block) => block.part.cache_control !== undefined)
        expect(cached).toHaveLength(1)
        // The last durable message is the assistant turn; its last text part takes the boundary.
        expect(cached[0]).toMatchObject({ role: "assistant", part: { type: "text", text: "calling" } })
        expect(JSON.stringify(flagged.body)).not.toContain("requestOnly")

        // Control: the same history without the flags puts the boundary on the notice.
        const plain = yield* compileRequest(
          request(history.map((message) => new Message({ ...message, requestOnly: undefined }))),
        )
        const plainBody = plain.body as { messages: Array<{ content: Array<Record<string, unknown>> }> }
        const last = plainBody.messages.at(-1)!.content.at(-1)!
        expect(last.cache_control).toEqual({ type: "ephemeral" })
      }),
  )
})
