// ACF CP-ocp-063: automatic cache placement never chooses a request-only message.
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { CacheHint, ai, Message, ToolCallPart, ToolResultPart } from "../src/effect.js"
import { Auth } from "../src/route.js"
import { compileRequest } from "../src/route/client.js"
import * as AnthropicMessages from "../src/protocols/anthropic-messages.js"
import * as OpenAIChat from "../src/protocols/openai-chat.js"
import { applyCachePolicy } from "../src/cache-policy.js"
import { it } from "./lib/effect.js"

const anthropic = (id: string) =>
  AnthropicMessages.route
    .with({ endpoint: { baseURL: "https://api.anthropic.test/v1/" }, auth: Auth.header("x-api-key", "test") })
    .model({ id })
const model = anthropic("claude-sonnet-4-5")

const tool = { name: "t1", description: "t1", inputSchema: { type: "object", properties: {} } } as const
const system = [
  { type: "text" as const, text: "Base agent" },
  { type: "text" as const, text: "Project instructions" },
]
const only = (role: "user" | "assistant", content: string) =>
  Message.make({ ...(role === "user" ? Message.user(content) : Message.assistant(content)), requestOnly: true })

// Which messages carry an automatic hint on any content part.
const marked = (request: { readonly messages: ReadonlyArray<Message> }) =>
  request.messages.map((message) => message.content.some((part) => "cache" in part && part.cache !== undefined))

const request = (messages: ReadonlyArray<Message>, cache?: Parameters<typeof ai.request>[0]["cache"]) =>
  ai.request({ model, system, tools: [tool], messages: [...messages], ...(cache === undefined ? {} : { cache }) })

describe("cache policy: request-only messages", () => {
  it.effect("T-1 the tail boundary lands on the last durable message", () =>
    Effect.sync(() => {
      const applied = applyCachePolicy(
        request([Message.user("durable user"), Message.assistant("durable reply"), only("user", "status notice")]),
      )
      expect(marked(applied)).toEqual([false, true, false])
      expect(applied.tools[0]).toMatchObject({ cache: { type: "ephemeral" } })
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
      expect(applied.tools[0]).toMatchObject({ cache: { type: "ephemeral" } })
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

  it.effect("T-5 { tail: 2 } slides over effort updates to the durable messages before the request-only ones", () =>
    Effect.sync(() => {
      const applied = applyCachePolicy(
        request(
          [
            Message.user("d1"),
            Message.effort({ effort: "low", previous: "high" }),
            Message.assistant("d2"),
            only("user", "ro1"),
            only("user", "ro2"),
          ],
          { messages: { tail: 2 } },
        ),
      )
      expect(marked(applied)).toEqual([true, false, true, false, false])
    }),
  )

  it.effect(
    "T-13 a durable message after a request-only one is not chosen: its prefix holds the request-only text",
    () =>
      Effect.sync(() => {
        const interior = [
          Message.user("durable user"),
          Message.assistant("durable reply"),
          only("assistant", "step limit reached"),
          Message.user("durable reminder"),
        ]
        expect(marked(applyCachePolicy(request(interior)))).toEqual([false, true, false, false])
        expect(marked(applyCachePolicy(request(interior, { messages: { tail: 2 } })))).toEqual([
          true,
          true,
          false,
          false,
        ])
        expect(marked(applyCachePolicy(request(interior, { messages: "latest-user-message" })))).toEqual([
          true,
          false,
          false,
          false,
        ])
        // Control: without the flag the last message takes the boundary, as before.
        expect(
          marked(
            applyCachePolicy(request(interior.map((message) => Message.make({ ...message, requestOnly: undefined })))),
          ),
        ).toEqual([false, false, false, true])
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

  for (const flaggedRole of ["tool", "user"] as const)
    it.effect(`T-8 full compile path: the ${flaggedRole} flag survives rebuilding and never reaches the wire`, () =>
      Effect.gen(function* () {
        const call = ToolCallPart.make({ id: "call_1", name: "t1", input: {} })
        const history = [
          Message.user("durable user"),
          Message.make({ role: "assistant", content: [{ type: "text", text: "calling" }, call] }),
          // An empty result makes normalizeToolHistory rebuild this message.
          Message.make({
            role: "tool",
            content: [ToolResultPart.make({ id: "call_1", name: "t1", result: { type: "text", value: "" } })],
            ...(flaggedRole === "tool" ? { requestOnly: true } : {}),
          }),
          // A lone surrogate makes the request sanitizer copy this message into a plain record.
          flaggedRole === "user" ? only("user", "notice \uD800 end") : Message.user("notice \uD800 end"),
        ]
        const flagged = yield* compileRequest(request(history))
        const body = flagged.body as { messages: Array<{ role: string; content: Array<Record<string, unknown>> }> }
        const blocks = body.messages.flatMap((message) => message.content.map((part) => ({ role: message.role, part })))
        const cached = blocks.filter((block) => block.part.cache_control !== undefined)
        expect(cached).toHaveLength(1)
        // Each rebuild is the only cutoff in its case. Anthropic sends the tool result in a user turn.
        expect(cached[0]).toMatchObject(
          flaggedRole === "tool"
            ? { role: "assistant", part: { type: "text", text: "calling" } }
            : { role: "user", part: { type: "tool_result", tool_use_id: "call_1" } },
        )
        expect(blocks.find((block) => block.part.type === "tool_result")).toBeDefined()
        expect(JSON.stringify(flagged.body)).toContain("(no tool output)")
        expect(blocks.at(-1)?.part).toMatchObject({ type: "text", text: "notice \uFFFD end" })
        expect(JSON.stringify(flagged.body)).not.toContain("requestOnly")

        // Control: the same history without the flag puts the boundary on the notice.
        const plain = yield* compileRequest(
          request(history.map((message) => Message.make({ ...message, requestOnly: undefined }))),
        )
        const plainBody = plain.body as { messages: Array<{ content: Array<Record<string, unknown>> }> }
        const last = plainBody.messages.at(-1)!.content.at(-1)!
        expect(last.cache_control).toEqual({ type: "ephemeral" })
      }),
    )

  it.effect("T-8b the flag does not reach an OpenAI Chat body either", () =>
    Effect.gen(function* () {
      const chat = OpenAIChat.route
        .with({ endpoint: { baseURL: "https://api.openai.test/v1/" }, auth: Auth.bearer("test") })
        .model({ id: "gpt-4o-mini" })
      const compiled = yield* compileRequest(
        ai.request({ model: chat, system, messages: [Message.user("durable user"), only("user", "notice")] }),
      )
      const body = JSON.stringify(compiled.body)
      expect(body).toContain("notice")
      expect(body).not.toContain("requestOnly")
    }),
  )

  // Anthropic holds native system updates until the next assistant turn or the end of the request, so a durable
  // update before a request-only user message goes on the wire after it. The wrapped path (older models) folds the
  // update into the preceding user turn instead. On both, the wire breakpoint must precede the request-only text.
  const wire = (id: string, messages: ReadonlyArray<Message>) =>
    Effect.gen(function* () {
      const compiled = yield* compileRequest(ai.request({ model: anthropic(id), system, messages: [...messages] }))
      const body = compiled.body as { messages: Array<{ role: string; content: Array<Record<string, unknown>> }> }
      const blocks = body.messages.flatMap((message) =>
        message.content.map((part) => ({ role: message.role, text: String(part.text), cached: !!part.cache_control })),
      )
      return {
        blocks,
        breakpoint: blocks.findIndex((block) => block.cached),
        notice: blocks.findIndex((block) => block.text === "notice"),
      }
    })

  for (const id of ["claude-opus-5-5", "claude-sonnet-4-5"])
    it.effect(`T-10 ${id}: a durable system update before a request-only message keeps the breakpoint before it`, () =>
      Effect.gen(function* () {
        const result = yield* wire(id, [Message.user("durable user"), Message.system("update"), only("user", "notice")])
        expect(result.blocks.filter((block) => block.cached)).toHaveLength(1)
        expect(result.breakpoint).toBeLessThan(result.notice)
        expect(result.blocks[result.breakpoint]).toMatchObject({ text: "durable user" })
        // The update still reaches the wire; only its cache marker moved.
        expect(result.blocks.some((block) => block.text.includes("update"))).toBe(true)
      }),
    )

  it.effect("T-10 control: without a request-only message the system update keeps the boundary", () =>
    Effect.gen(function* () {
      const result = yield* wire("claude-opus-5-5", [Message.user("durable user"), Message.system("update")])
      expect(result.blocks[result.breakpoint]).toMatchObject({ role: "system", text: "update" })
    }),
  )
})
