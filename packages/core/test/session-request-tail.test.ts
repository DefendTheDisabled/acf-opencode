// ACF CP-ocp-063: request hooks get `event.tail`; the host appends it last and keeps cache breakpoints off it.
import { describe, expect } from "bun:test"
import { Message } from "@opencode/ai"
import { Auth } from "@opencode/ai/route"
import { compileRequest } from "@opencode/ai/testing"
import { AnthropicMessages } from "@opencode/ai/protocols"
import { Agent } from "@opencode/schema/agent"
import { Money } from "@opencode/schema/money"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import type { SessionRequestKind } from "@opencode/plugin/effect/session"
import { Location } from "@opencode/core/location"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { DateTime, Effect } from "effect"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(PluginTestLayer)

const session = Session.Info.make({
  id: Session.ID.make("ses_request_tail"),
  projectID: Project.ID.global,
  cost: Money.USD.zero,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
  location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
})
// CP-ocp-108: request tails are the request-only (allow) path, which a model now opts in to; refusing cases override.
const model = {
  ...SessionRunnerModel.resolved(
    AnthropicMessages.route
      .with({ endpoint: { baseURL: "https://api.anthropic.test/v1/" }, auth: Auth.header("x-api-key", "test") })
      .model({ id: "claude-sonnet-4-5", provider: "anthropic" }),
    {
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      cost: [],
      limit: { context: 200_000, output: 32_000 },
    },
  ),
  notices: { requestOnly: "allow" as const },
}
const transport = SessionModelTransport.Service.of({
  bind: () => ({ execute: () => Effect.die("unused WebSocket execution") }),
  close: () => Effect.void,
  closeAll: Effect.void,
})
const history = () => [
  Message.make({ id: "msg_1", role: "user", content: "first question" }),
  Message.make({ id: "msg_2", role: "assistant", content: "first answer" }),
  Message.make({ id: "msg_3", role: "user", content: "second question" }),
]
const input = (messages: Array<Message>) => ({
  session,
  agent: Agent.ID.make("build"),
  model,
  system: [{ type: "text" as const, text: "Base agent" }],
  messages,
})

type Block = { readonly role: string; readonly text: unknown; readonly cached: boolean }
const blocks = (body: unknown): Block[] =>
  (body as { messages: Array<{ role: string; content: Array<Record<string, unknown>> }> }).messages.flatMap((message) =>
    message.content.map((part) => ({ role: message.role, text: part.text, cached: part.cache_control !== undefined })),
  )

const prepare = (kind: SessionRequestKind, messages: Array<Message>) =>
  Effect.gen(function* () {
    const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
    const prepared = yield* requests[kind](input(messages))
    return { prepared, body: (yield* compileRequest(prepared.request)).body }
  }).pipe(Effect.provideService(SessionModelTransport.Service, transport))

describe("SessionModelRequest request tail (CP-ocp-063)", () => {
  it.effect("CP-075 T-3/T-19 only primary gets policy/declarations and rejects message/tail mutation", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const seen: unknown[] = []
      for (const hook of ["context", "compaction", "generate", "title"] as const)
        yield* hooks.register("session", hook, (event) =>
          Effect.sync(() => {
            seen.push([
              hook,
              "notices" in event ? event.notices : undefined,
              "declare" in event ? typeof event.declare : "undefined",
            ])
            event.messages.push(Message.user("undeclared addition"))
            event.tail?.push(Message.user("volatile tail"))
          }),
        )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      for (const kind of ["primary", "compaction", "generate", "title"] as const) {
        const prepared = yield* requests[kind]({
          ...input(history()),
          model: { ...model, notices: { default: "refuse" } },
        })
        expect(prepared.request.messages).toHaveLength(kind === "primary" ? 3 : 5)
        expect(prepared.request.messages.at(-1)?.requestOnly).toBe(kind === "primary" ? undefined : true)
      }
      expect(seen).toEqual([
        ["context", { requestOnly: "refuse", source: "plugin" }, "function"],
        ["compaction", undefined, "undefined"],
        ["generate", undefined, "undefined"],
        ["title", undefined, "undefined"],
      ])
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect(
    "CP-075 T-25 (DD-1 A) refusing Claude holds updates natively; from the first kept reply on, every request places them identically",
    () =>
      Effect.gen(function* () {
        const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
        const serving = SessionRunnerModel.resolved(
          AnthropicMessages.route.model({ id: "claude-opus-5-5", provider: "anthropic" }),
          {
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            cost: [],
            limit: { context: 200_000, output: 32_000 },
          },
        )
        // An update stored before the user's message; the first reply is refused and not kept, and its recovery
        // notice is stored; the retry's reply is kept; then two more requests.
        const first = [Message.user("before"), Message.system("stored instruction update"), Message.user("later input")]
        const retry = [...first, Message.user("stored recovery notice")]
        const kept = [
          ...retry,
          Message.make({ id: "msg_kept", role: "assistant", content: "kept reply" }),
          Message.user("next"),
        ]
        const later = [
          ...kept,
          Message.make({ id: "msg_more", role: "assistant", content: "more" }),
          Message.user("again"),
        ]
        const lowered: Block[][] = []
        for (const messages of [first, retry, kept, later]) {
          const prepared = yield* requests.primary({
            ...input(messages),
            model: { ...serving, notices: { default: "refuse" } },
          })
          lowered.push(blocks((yield* compileRequest(prepared.request)).body))
        }
        const at = (body: Block[], text: string) =>
          body.findIndex((block) => typeof block.text === "string" && block.text.includes(text))
        for (const body of lowered) {
          const updates = body.filter(
            (block) => typeof block.text === "string" && block.text.includes("stored instruction update"),
          )
          // A native system message, never text wrapped into a user turn.
          expect(updates.map((block) => block.role)).toEqual(["system"])
        }
        // Before a kept reply exists the update follows the latest user-side input, so the retry moves it past the
        // recovery notice stored later (the accepted deviation).
        expect(at(lowered[0]!, "stored instruction update")).toBeGreaterThan(at(lowered[0]!, "later input"))
        expect(at(lowered[1]!, "stored instruction update")).toBeGreaterThan(at(lowered[1]!, "stored recovery notice"))
        // From the first kept reply on, every request has the same blocks through the update.
        const through = (body: Block[]) =>
          JSON.stringify(
            body
              .slice(0, at(body, "stored instruction update") + 1)
              .map((block) => ({ role: block.role, text: block.text })),
          )
        expect(through(lowered[2]!)).toBe(through(lowered[1]!))
        expect(through(lowered[3]!)).toBe(through(lowered[2]!))
      }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("T-9a every request hook sees an empty tail array", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const seen: Array<unknown> = []
      for (const name of ["context", "compaction", "generate", "title"] as const)
        yield* hooks.register("session", name, (event) => Effect.sync(() => void seen.push(event.tail)))
      for (const kind of ["primary", "compaction", "generate", "title"] as const) yield* prepare(kind, history())
      expect(seen).toEqual([[], [], [], []])
    }),
  )

  it.effect("T-9b a tail message goes last, unmarked, and the boundary stays on the last history message", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "context", (event) =>
        Effect.sync(() => void event.tail?.push(Message.user("status: phase indicator"))),
      )
      const result = yield* prepare("primary", history())
      expect(result.prepared.request.messages.map((message) => message.requestOnly === true)).toEqual([
        false,
        false,
        false,
        true,
      ])
      expect(blocks(result.body).map((block) => [block.text, block.cached])).toEqual([
        ["first question", false],
        ["first answer", false],
        ["second question", true],
        ["status: phase indicator", false],
      ])
    }),
  )

  it.effect("T-9c control: the same message pushed onto messages takes the boundary, as before", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "context", (event) =>
        Effect.sync(() => void event.messages.push(Message.user("status: phase indicator"))),
      )
      const result = yield* prepare("primary", history())
      expect(blocks(result.body).map((block) => [block.text, block.cached])).toEqual([
        ["first question", false],
        ["first answer", false],
        ["second question", false],
        ["status: phase indicator", true],
      ])
    }),
  )

  // ACF: v2.4.3. Upstream's stored-metadata attach (#63590) hands hooks plain records, so a hook can alias a stored
  // item onto the tail and force Core to build a new class instance from it. Only that new item is request-only and
  // unsourced; the stored occurrence keeps its flag-free class, its source and the boundary.
  for (const policy of ["allow", "refuse"] as const)
    it.effect(`T-9g an aliased stored item on the tail is a new, unsourced request-only copy (${policy})`, () =>
      Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        yield* hooks.register("session", "context", (event) =>
          Effect.sync(() => void event.tail?.push(event.messages[2]!)),
        )
        const stored = {
          ...Message.make({ id: "msg_3", role: "user", content: "second question" }),
          metadata: { k: 1 },
        }
        const messages = [...history().slice(0, 2), stored]
        const source = { row: SessionMessage.ID.make("msg_3") }
        const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
        const prepared = yield* requests.primary({
          ...input(messages),
          model: policy === "allow" ? model : { ...model, notices: { default: "refuse" } },
          sources: ["msg_1", "msg_2", "msg_3"],
          identities: new Map([[stored, source]]),
        })
        const body = (yield* compileRequest(prepared.request)).body
        const sent = prepared.request.messages
        const durable = sent[2]!
        // The caller's stored item is reused by later requests, so flagging it in place would mark history request-only.
        expect(stored).toEqual({
          ...Message.make({ id: "msg_3", role: "user", content: "second question" }),
          metadata: { k: 1 },
        })
        expect("requestOnly" in stored).toBe(false)
        expect(durable).not.toBe(stored)
        expect(durable.requestOnly).toBeUndefined()
        expect(prepared.sources?.get(durable)).toEqual(source)
        expect(JSON.stringify(sent)).not.toContain('"metadata"')
        expect(JSON.stringify(body)).not.toContain("requestOnly")
        if (policy === "refuse") {
          expect(sent).toHaveLength(3)
          expect(blocks(body).map((block) => [block.text, block.cached])).toEqual([
            ["first question", false],
            ["first answer", false],
            ["second question", true],
          ])
          return
        }
        const copy = sent[3]!
        expect(sent).toHaveLength(4)
        expect(copy).not.toBe(durable)
        expect(copy.requestOnly).toBe(true)
        expect(prepared.sources?.has(copy)).toBe(false)
        expect(blocks(body).map((block) => [block.text, block.cached])).toEqual([
          ["first question", false],
          ["first answer", false],
          ["second question", true],
          ["second question", false],
        ])
      }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
    )

  it.effect("T-9d a durable synthetic last message keeps the boundary when the tail is empty", () =>
    Effect.gen(function* () {
      const notice = Message.make({ id: "msg_4", role: "user", content: "stored notice text" })
      const result = yield* prepare("primary", [...history(), Message.assistant("second answer"), notice])
      expect(blocks(result.body).at(-1)).toEqual({ role: "user", text: "stored notice text", cached: true })
    }),
  )

  it.effect("T-9e two hooks' tails keep their order, and a reassigned tail is honoured", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "context", (event) =>
        Effect.sync(() => void event.tail?.push(Message.user("one"))),
      )
      yield* hooks.register("session", "context", (event) =>
        Effect.sync(() => {
          event.tail = [...(event.tail ?? []), Message.user("two")]
        }),
      )
      const result = yield* prepare("primary", history())
      expect(blocks(result.body).map((block) => [block.text, block.cached])).toEqual([
        ["first question", false],
        ["first answer", false],
        ["second question", true],
        ["one", false],
        ["two", false],
      ])
    }),
  )

  for (const [kind, hook] of [
    ["compaction", "compaction"],
    ["generate", "generate"],
    ["title", "title"],
  ] as const)
    it.effect(`T-9f the ${kind} request appends and flags its hook's tail too`, () =>
      Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        yield* hooks.register("session", hook, (event) =>
          Effect.sync(() => void event.tail?.push(Message.user("tail"))),
        )
        const result = yield* prepare(kind, history())
        const last = result.prepared.request.messages.at(-1)!
        expect(last.requestOnly).toBe(true)
        expect(last.content).toMatchObject([{ type: "text", text: "tail" }])
      }),
    )
})
