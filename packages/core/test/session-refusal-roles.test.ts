// ACF: CP-ocp-075 and CP-ocp-097 on v2.4.3's role-split messages. Upstream replaced the single `Message` class with
// one class per role and made `Message` a schema value, so the refusal barrier's copy domain and Core's identity
// carriage are re-derived on the role classes. These cases load without the session runtime.
import { describe, expect, test } from "bun:test"
import {
  AssistantMessage,
  Media,
  Message,
  SystemMessage,
  ToolCallPart,
  ToolMessage,
  ToolResultPart,
  UserMessage,
} from "@opencode/ai"
import type { SessionContext } from "@opencode/plugin/effect/session"
import type { Source } from "@opencode/plugin/effect/acf-context"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import type { Bus } from "@opencode/core/bus"
import { SessionRefusal } from "@opencode/core/session/refusal"
import { ContextIdentity } from "@opencode/core/acf/context/identity"
import { Effect } from "effect"

const bus = { publish: () => Effect.void } as unknown as Bus.Interface
const pixel = new Media.Asset({ source: { type: "bytes", data: new Uint8Array([1, 2, 3]), mediaType: "image/png" } })
const roles = () => [
  Message.make({ id: "msg_system", role: "system", content: "stored instruction update" }),
  Message.make({ id: "msg_user", role: "user", content: [Message.text("look"), Message.media(pixel)] }),
  Message.make({
    id: "msg_assistant",
    role: "assistant",
    content: ToolCallPart.make({ id: "call_1", name: "read", input: { path: "a" } }),
  }),
  // A tool result has no ID of its own; its key comes from the stored row.
  Message.tool(ToolResultPart.make({ id: "call_1", name: "read", result: { type: "text", value: "contents" } })),
]
const sources = ["msg_system", "msg_user", "msg_assistant", "msg_assistant"]
const context = (messages: SessionContext["messages"]): SessionContext => ({
  sessionID: Session.ID.make(`ses_roles_${crypto.randomUUID()}`),
  agent: Agent.ID.make("build"),
  model: { id: Model.ID.make("claude-opus-5-5"), providerID: Provider.ID.make("anthropic") },
  notices: { requestOnly: "refuse", source: "plugin" },
  system: [],
  messages,
  tail: [],
  tools: {},
  options: {},
})
const identities = (messages: ReadonlyArray<Message>) =>
  new Map<Message, Source>(
    messages.map((message, index) => [
      message,
      { row: SessionMessage.ID.make(sources[index]!), ...(index === 3 ? { item: 0 } : {}) },
    ]),
  )
const run = (event: SessionContext, sourced: Map<Message, Source>, change: (draft: SessionContext) => void) => {
  const barrier = SessionRefusal.guard(event, sources, bus, undefined, sourced)
  return Effect.runPromise(
    barrier
      .run({ id: "fixture", builtin: false }, (draft) => Effect.sync(() => change(draft)))
      .pipe(Effect.andThen(barrier.finish)),
  )
}

describe("refusal copy domain on role classes", () => {
  test("each role instance copies to its own class, equal and detached", () => {
    for (const message of roles()) {
      const copied = SessionRefusal.copy(message)
      expect(copied).not.toBe(message)
      expect(Object.getPrototypeOf(copied)).toBe(Object.getPrototypeOf(message))
      expect(copied).toStrictEqual(message)
      expect(copied.content).not.toBe(message.content)
    }
    const user = SessionRefusal.copy(roles()[1]!) as UserMessage
    const media = user.content[1]
    expect(media?.type === "media" && media.media instanceof Media.Asset).toBe(true)
  })

  test("a metadata-bearing plain record stays a plain record", () => {
    const plain = { ...roles()[1]!, metadata: { acf: { stored: true } } }
    const copied = SessionRefusal.copy(plain)
    expect(Object.getPrototypeOf(copied)).toBe(Object.prototype)
    expect(copied).toStrictEqual(plain)
  })

  test("other classes stay outside the domain", () => {
    class Other {
      readonly role = "user"
      readonly content = []
    }
    expect(() => SessionRefusal.copy(new Other())).toThrow(SessionRefusal.CopyError)
  })
})

describe("refusal barrier on role classes", () => {
  test("a hook that changes nothing leaves every original object and source in place", async () => {
    const messages = roles()
    const sourced = identities(messages)
    const event = context([...messages])
    const provenance = await run(event, sourced, () => {})
    expect(event.messages).toHaveLength(4)
    event.messages.forEach((message, index) => expect(message).toBe(messages[index]!))
    messages.forEach((message) => expect(provenance.get(message)).toEqual(sourced.get(message)))
  })

  test("an undeclared same-ID clone of a role instance is undone, even when its fields are equal", async () => {
    const messages = roles()
    const event = context([...messages])
    await run(event, identities(messages), (draft) => {
      const first = draft.messages[1]!
      if (first.role !== "user") throw new Error("wrong fixture")
      // Confusable: same class, same ID, edited content; and a plain record equal field by field.
      draft.messages[1] = new UserMessage({ ...first, content: [Message.text("edited")] })
      draft.messages[0] = { ...draft.messages[0]! }
    })
    expect(event.messages[0]).toBe(messages[0]!)
    expect(event.messages[1]).toBe(messages[1]!)
  })

  test("a declared edit is kept as a detached copy that takes the original's source", async () => {
    const messages = roles()
    const sourced = identities(messages)
    const event = context([...messages])
    const provenance = await run(event, sourced, (draft) => {
      const first = draft.messages[1]!
      if (first.role !== "user") throw new Error("wrong fixture")
      draft.messages[1] = new UserMessage({ ...first, content: [Message.text("declared edit")] })
      draft.declare?.(["msg_user"])
    })
    const kept = event.messages[1]!
    expect(kept).not.toBe(messages[1]!)
    expect(kept).toBeInstanceOf(UserMessage)
    expect(kept.content).toEqual([Message.text("declared edit")])
    expect(provenance.get(kept)).toEqual(sourced.get(messages[1]!))
  })

  test("an ID-less tool result is keyed by its row and restored after an undeclared edit", async () => {
    const messages = roles()
    const event = context([...messages])
    await run(event, identities(messages), (draft) => {
      draft.messages[3] = Message.tool(ToolResultPart.make({ id: "call_1", name: "read", result: "rewritten" }))
    })
    expect(event.messages[3]).toBe(messages[3]!)
  })
})

describe("identity carriage on role classes", () => {
  test("carry moves a source to a rebuilt message and leaves an unchanged one alone", () => {
    const messages = roles()
    const sourced = identities(messages)
    const before = messages[1]!
    if (before.role !== "user") throw new Error("wrong fixture")
    const rebuilt = new UserMessage({ ...before, content: [Message.text("x")] })
    expect(ContextIdentity.carry(before, rebuilt, sourced)).toBe(rebuilt)
    expect(sourced.get(rebuilt)).toEqual({ row: SessionMessage.ID.make("msg_user") })
    expect(ContextIdentity.carry(messages[0]!, messages[0]!, sourced)).toBe(messages[0]!)
    expect(sourced.size).toBe(5)
    // An unsourced message stays unsourced.
    const loose = Message.user("loose")
    expect(
      sourced.has(ContextIdentity.carry(loose, new UserMessage({ ...loose, content: [Message.text("y")] }), sourced)),
    ).toBe(false)
  })

  test("labels rebuild each role in its own class", () => {
    const messages = roles()
    const sourced = identities(messages)
    const plan = [
      { messageID: SessionMessage.ID.make("msg_system"), kind: "trailing" as const, text: " <icm-id>msg1</icm-id>" },
      { messageID: SessionMessage.ID.make("msg_user"), kind: "trailing" as const, text: " <icm-id>msg2</icm-id>" },
      {
        messageID: SessionMessage.ID.make("msg_assistant"),
        kind: "tool" as const,
        callID: "call_1",
        format: "text" as const,
        text: " <icm-id>msg3</icm-id>",
      },
    ]
    const labelled = ContextIdentity.apply(messages, plan, sourced)
    expect(labelled[0]).toBeInstanceOf(SystemMessage)
    expect(labelled[1]).toBeInstanceOf(UserMessage)
    expect(labelled[2]).toBe(messages[2]!)
    expect(labelled[3]).not.toBe(messages[3]!)
    expect(labelled[3]).toBeInstanceOf(ToolMessage)
    expect(JSON.stringify(labelled[3])).toContain("contents <icm-id>msg3</icm-id>")
    labelled.forEach((message, index) => expect(sourced.get(message)).toEqual(sourced.get(messages[index]!)))
    expect(labelled[2]).toBeInstanceOf(AssistantMessage)
  })
})
