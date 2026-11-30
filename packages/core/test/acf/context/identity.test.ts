import { expect, test } from "bun:test"
import { AssistantMessage, Media, Message, UserMessage } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Money } from "@opencode/schema/money"
import { Session } from "@opencode/schema/session"
import { Project } from "@opencode/schema/project"
import { SessionMessage } from "@opencode/schema/session-message"
import type { PresentedMessage, Source } from "@opencode/plugin/effect/acf-context"
import { DateTime, Effect } from "effect"
import { AbsolutePath } from "@opencode/core/schema"
import { Location } from "@opencode/core/location"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { toLLMMessagesWithSources } from "@opencode/core/session/runner/to-llm-message"
import { ContextIdentity } from "@opencode/core/acf/context/identity"
import { ordinals, plan } from "@opencode/core/acf/context/labels"
import { ContextPresentation } from "@opencode/core/acf/context/presentation"
import { fixtureRows, template } from "./suite"
import { PluginTestLayer } from "../../plugin/fixture"
import { testEffect } from "../../lib/effect"

const it = testEffect(PluginTestLayer)
const ref = Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("model") })
const rows = () => fixtureRows().filter((row) => ["msg_user", "msg_tools", "msg_reasoning"].includes(row.message.id))
const carrier: PresentedMessage = {
  id: "ctx_block",
  type: "synthetic",
  text: "Summary\n<icm-id>b1</icm-id>",
  time: { created: DateTime.makeUnsafe(123) },
}

test("N-2: every real-converter carrier message is sourced to ctx_ itself, without an item", () => {
  const converted = toLLMMessagesWithSources([carrier], ref)
  expect(converted.messages).toHaveLength(1)
  expect(converted.sources).toEqual(["ctx_block"])
  for (const message of converted.messages) expect(converted.identities.get(message)).toEqual({ row: "ctx_block" })
})

test("real converter records absolute tool item identity, row identity for aggregates", () => {
  const selected = rows()
  const converted = toLLMMessagesWithSources(
    selected.map((row) => row.message),
    ref,
  )
  for (const message of converted.messages) {
    const source = converted.identities.get(message)!
    expect(source).toBeDefined()
    if (message.role !== "tool") {
      expect(source.item).toBeUndefined()
      continue
    }
    const row = selected.find((row) => row.message.id === source.row)!
    expect(row.message.type).toBe("assistant")
    if (row.message.type !== "assistant") throw new Error("wrong fixture")
    const item = row.message.content[source.item!]!
    expect(item.type).toBe("tool")
    expect(message.content[0]!.type).toBe("tool-result")
    if (item.type === "tool" && message.content[0]!.type === "tool-result") expect(item.id).toBe(message.content[0]!.id)
  }
})

test("identity application never labels an inserted or same-ID replacement object", () => {
  const selected = rows()
  const converted = toLLMMessagesWithSources(
    selected.map((row) => row.message),
    ref,
  )
  const labels = plan(selected, ordinals(selected), template)
  const original = converted.messages[0]!
  if (original.role !== "user") throw new Error("wrong fixture")
  const replaced = new UserMessage({ ...original, content: [Message.text("replacement")] })
  const inserted = Message.user("inserted")
  const messages = ContextIdentity.apply(
    [inserted, replaced, ...converted.messages.slice(1)],
    labels,
    converted.identities,
  )
  expect(messages[0]).toBe(inserted)
  expect(messages[1]).toBe(replaced)
  expect(JSON.stringify(messages.slice(2))).toContain("<icm-id>msg")
})

test("tool-result sources keep stored ordinals when dropItem removes an earlier item", () => {
  const raw = rows().filter((row) => row.message.id === "msg_tools")
  const row = raw[0]!
  if (row.message.type !== "assistant") throw new Error("wrong fixture")
  const target = row.message.content.findIndex((item) => item.type === "tool" && item.id === "c2")
  const record = { id: "drop", kind: "dropItem" as const, target: { messageID: row.message.id, callID: "c1" } }
  const presented = ContextPresentation.render(
    raw,
    [
      {
        record,
        effective: record,
        owner: "icm",
        authorMessageID: row.message.id,
        authorSeq: 100,
        createdSeq: 101,
        supersedes: [],
      },
    ],
    { population: { lo: 0, hi: Number.MAX_SAFE_INTEGER }, lineage: new Map() },
  )
  const convert = (positions?: ContextIdentity.ItemPositions) =>
    toLLMMessagesWithSources(
      presented.map((row) => row.message),
      ref,
      undefined,
      true,
      positions,
    )
  const tracked = convert(ContextIdentity.items(raw.map((row) => row.message)))
  const found = tracked.messages.find((message) => message.role === "tool")!
  expect(tracked.identities.get(found)).toEqual({ row: row.message.id, item: target })
  const local = convert()
  expect(local.identities.get(local.messages.find((message) => message.role === "tool")!)?.item).not.toBe(target)
})

test("unmanaged conversion leaves object identities untracked and messages byte-equal", () => {
  const raw = rows().map((row) => row.message)
  const tracked = toLLMMessagesWithSources(raw, ref)
  const plain = toLLMMessagesWithSources(raw, ref, undefined, false)
  expect(plain.messages).toEqual(tracked.messages)
  expect(plain.sources).toEqual(tracked.sources)
  expect(plain.identities.size).toBe(0)
})

const session = Session.Info.make({
  id: Session.ID.make("ses_context_identity"),
  projectID: Project.ID.global,
  cost: Money.USD.zero,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
  location: Location.Ref.make({ directory: AbsolutePath.make("/fixture") }),
})
const model = SessionRunnerModel.resolved(OpenAIChat.route.model({ id: "model", provider: "test" }), {
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  cost: [],
  limit: { context: 100000, output: 10000 },
})
const transport = SessionModelTransport.Service.of({
  bind: () => ({ execute: () => Effect.die("unused") }),
  close: () => Effect.void,
  closeAll: Effect.void,
})

for (const after of ["nothing", "user", "request-only"] as const)
  it.effect(`label-only turns use the final post-hook request position (${after})`, () =>
    Effect.gen(function* () {
      const raw = fixtureRows().filter((row) => row.message.id === "msg_empty_assistant")
      const target = raw[0]!.message.id
      const labels = plan(raw, ordinals(raw), template)
      const converted = toLLMMessagesWithSources(
        raw.map((row) => row.message),
        ref,
        undefined,
        true,
        undefined,
        labels,
      )
      const observed: Message[][] = []
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "context", (event) =>
        Effect.sync(() => {
          observed.push([...event.messages])
          if (after === "user") event.messages.push(Message.user("user follows placeholder"))
          if (after === "request-only") event.tail = [Message.user("request-only follows placeholder")]
        }),
      )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const prepared = yield* requests.primary({
        session,
        agent: Agent.ID.make("build"),
        model,
        system: [],
        ...converted,
        labels,
        notices: { requestOnly: "allow", source: "user" },
      })
      // Conversion must leave the decision until after hooks can append an ordinary or request-only user tail.
      expect(observed[0]?.[0]).toMatchObject({ id: target, role: "assistant", content: [] })
      const placeholder = prepared.request.messages.find((message) => message.id === target)
      if (after === "nothing") {
        expect(prepared.request.messages).toEqual([])
        expect(prepared.sources?.size).toBe(0)
        return
      }
      expect(placeholder).toMatchObject({ role: "assistant", content: [{ type: "text", text: labels[0]!.text }] })
      expect(prepared.sources?.get(placeholder!)).toEqual({ row: target })
      expect(prepared.request.messages.at(-1)?.role).toBe("user")
      expect(prepared.request.messages.at(-1)?.requestOnly ?? false).toBe(after === "request-only")
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

test("consecutive terminal label-only turns all drop, without changing unmanaged messages", () => {
  const original = fixtureRows().find((row) => row.message.id === "msg_empty_assistant")!
  const raw = [
    original,
    {
      ...original,
      seq: original.seq + 1,
      message: { ...original.message, id: SessionMessage.ID.make("msg_terminal_second") },
    },
  ]
  const labels = plan(raw, ordinals(raw), template)
  const converted = toLLMMessagesWithSources(
    raw.map((row) => row.message),
    ref,
    undefined,
    true,
    undefined,
    labels,
  )
  expect(converted.messages).toHaveLength(2)
  expect(ContextIdentity.apply(converted.messages, labels, converted.identities)).toEqual([])
  expect(ContextIdentity.apply(converted.messages, [], converted.identities)).toBe(converted.messages)
})

for (const policy of ["allow", "refuse"] as const)
  it.effect(`labels follow real context hooks under ${policy}, never mid-list position`, () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "context", (event) =>
        Effect.sync(() => {
          const first = event.messages[0]!
          if (first.role !== "user") throw new Error("wrong fixture")
          event.messages[0] = new UserMessage({ ...first, content: [Message.text("replaced by hook")] })
          event.messages.splice(1, 0, Message.user("inserted by hook"))
          event.tail = [Message.user("tail")]
          // Under refuse the certified replacement gets the original source; additions remain unsourced.
          event.declare?.(["msg_user"])
        }),
      )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const selected = rows()
      const presented = [...selected.map((row) => row.message), carrier]
      const converted = toLLMMessagesWithSources(presented, ref)
      const prepared = yield* requests.primary({
        session,
        agent: Agent.ID.make("build"),
        model,
        system: [],
        ...converted,
        labels: plan(selected, ordinals(selected), template),
        notices: { requestOnly: policy, source: "user" },
      })
      const text = (message: Message) =>
        message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
      const first = prepared.request.messages[0]!
      expect(text(first)).toContain("replaced by hook")
      expect(text(first).includes("<icm-id>msg")).toBe(policy === "refuse")
      expect(prepared.request.messages.some((message) => text(message) === "inserted by hook")).toBe(policy === "allow")
      for (const message of prepared.request.messages) {
        if (text(message).includes("inserted by hook") || text(message) === "tail")
          expect(prepared.sources?.has(message)).toBe(false)
        if (text(message).includes("Summary")) {
          expect(prepared.sources?.get(message)).toEqual({ row: "ctx_block" })
          expect(text(message)).not.toContain("<icm-id>msg")
        }
      }
      const tool = prepared.request.messages.find((message) =>
        message.content.some(
          (part) => part.type === "tool-result" && JSON.stringify(part.result).includes("<icm-id>msg"),
        ),
      )
      expect(tool).toBeDefined()
      expect(prepared.sources?.get(tool!)?.item).toBeNumber()
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

test("Core media rewrites carry identity without reassigning hook-created messages", () => {
  const before = Message.user("ordinary")
  const sources = new Map<Message, Source>([[before, { row: rows()[0]!.message.id }]])
  const after = SessionModelRequest.unsupportedParts([before], model.capabilities, "test", sources)
  expect(ContextIdentity.current(after, sources).get(before)).toEqual(sources.get(before))
  expect(ContextIdentity.current([Message.user("new")], sources).size).toBe(0)
})

test("actual Core media clones retain the source and label; an identical unsourced hook addition does not", () => {
  const raw = rows().find((row) => row.message.id === "msg_user")!
  const before = Message.user({ type: "media", media: Media.base64("aGVsbG8=", "image/png"), filename: "image.png" })
  const added = Message.user({ type: "media", media: Media.base64("aGVsbG8=", "image/png"), filename: "image.png" })
  const sources = new Map<Message, Source>([[before, { row: raw.message.id }]])
  const after = SessionModelRequest.unsupportedParts([before, added], model.capabilities, "test", sources)
  expect(after[0]).not.toBe(before)
  expect(after[1]).not.toBe(added)
  expect(JSON.stringify(after[0])).toContain("Cannot read")
  const labels = plan([raw], ordinals([raw]), template)
  const labeled = ContextIdentity.apply(after, labels, sources)
  const text = (message: Message) =>
    message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
  expect(text(labeled[0]!)).toContain(labels[0]!.text)
  expect(text(labeled[1]!)).not.toContain(labels[0]!.text)
  expect(ContextIdentity.current(labeled, sources).get(labeled[0]!)).toEqual({ row: raw.message.id })
  expect(ContextIdentity.current(labeled, sources).has(labeled[1]!)).toBe(false)
  const allowed = SessionModelRequest.unsupportedParts(
    [before],
    { ...model.capabilities, input: ["text", "image"] },
    "test",
    sources,
  )
  expect(allowed[0]).toBe(before)
})

for (const policy of ["allow", "refuse"] as const)
  it.effect(`Q-AD labels a drop-emptied placeholder after context hooks (${policy})`, () =>
    Effect.gen(function* () {
      const raw = fixtureRows().filter((row) => ["msg_user", "msg_error", "msg_tail"].includes(row.message.id))
      const target = raw.find((row) => row.message.id === "msg_error")!
      const record = { id: "d", kind: "dropItem" as const, target: { messageID: target.message.id, callID: "bad" } }
      const shown = ContextPresentation.render(
        raw,
        [
          {
            record,
            effective: record,
            owner: "icm",
            authorMessageID: raw.at(-1)!.message.id,
            authorSeq: 100,
            createdSeq: 101,
            supersedes: [],
          },
        ],
        { population: { lo: 0, hi: Number.MAX_SAFE_INTEGER }, lineage: new Map(), template },
      )
      const labels = plan(shown, ordinals(raw), template)
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "context", (event) =>
        Effect.sync(() => {
          const empty = event.messages.find((message) => message.id === target.message.id)
          expect(empty).toBeDefined()
          expect(empty!.content).toEqual([])
          event.messages.splice(1, 0, Message.user("unsourced insertion"))
        }),
      )
      const converted = toLLMMessagesWithSources(
        shown.map((row) => row.message),
        ref,
        undefined,
        true,
        ContextIdentity.items(raw.map((row) => row.message)),
        labels,
      )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const result = yield* requests.primary({
        session,
        agent: Agent.ID.make("build"),
        model,
        system: [],
        ...converted,
        labels,
        notices: { requestOnly: policy, source: "user" },
      })
      const empty = result.request.messages.find((message) => message.id === target.message.id)!
      expect(empty.role).toBe("assistant")
      expect(empty.content).toEqual([
        { type: "text", text: labels.find((item) => item.messageID === target.message.id)!.text },
      ])
      expect(result.sources?.get(empty)).toEqual({ row: target.message.id })
      const ids = result.request.messages.map((message) => message.id)
      expect(ids.indexOf(target.message.id)).toBeGreaterThan(ids.indexOf("msg_user"))
      expect(ids.indexOf(target.message.id)).toBeLessThan(ids.indexOf("msg_tail"))
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

// Review R1: a certified plain hook result keeps its source through normalization. The aggregate assistant item of a
// row with text and completed local calls is replaced by a plain record; only its paired result takes a tool label, so
// no Core copy before `ai.request` rebuilds the aggregate. The user row carries stored metadata (upstream #63590).
for (const policy of ["refuse-declared", "refuse-undeclared", "allow"] as const)
  it.effect(`a plain hook replacement keeps its source only when certified (${policy})`, () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const seen: unknown[] = []
      yield* hooks.register("session", "context", (event) =>
        Effect.sync(() => {
          seen.push(event.messages.find((message) => message.id === "msg_user")?.metadata)
          const index = event.messages.findIndex((message) => message.id === "msg_tools")
          const aggregate = event.messages[index]!
          if (aggregate.role !== "assistant") throw new Error("wrong fixture")
          event.messages[index] = { ...aggregate, content: [Message.text("edited"), ...aggregate.content.slice(1)] }
          if (policy === "refuse-declared") event.declare?.(["msg_tools"])
        }),
      )
      const selected = rows().filter((row) => row.message.id !== "msg_reasoning")
      const stored = selected.map((row) =>
        row.message.id === "msg_user" ? { ...row.message, metadata: { fixture: "stored" } } : row.message,
      )
      const labels = plan(selected, ordinals(selected), template)
      const transcript = SessionModelRequest.baseTranscript({
        // baseTranscript reads only the agent's system prompt.
        agent: { system: "fixed agent" } as unknown as Parameters<
          typeof SessionModelRequest.baseTranscript
        >[0]["agent"],
        model,
        tools: { definitions: [], execute: () => Effect.die("unused") },
        initial: [],
        messages: stored,
        identities: true,
        items: ContextIdentity.items(stored),
        labels,
      })
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const prepared = yield* requests.primary({
        session,
        agent: Agent.ID.make("build"),
        model,
        system: transcript.system,
        messages: transcript.messages,
        sources: transcript.sources,
        identities: transcript.identities,
        labels,
        notices: { requestOnly: policy === "allow" ? "allow" : "refuse", source: "user" },
      })
      expect(seen).toEqual([{ fixture: "stored" }])
      const user = prepared.request.messages.find((message) => message.id === "msg_user")!
      expect(user).toBeInstanceOf(UserMessage)
      expect("metadata" in user).toBe(false)
      expect(prepared.sources?.get(user)).toEqual({ row: SessionMessage.ID.make("msg_user") })
      const aggregate = prepared.request.messages.find((message) => message.id === "msg_tools")!
      expect(aggregate).toBeInstanceOf(AssistantMessage)
      const edited = aggregate.content[0]?.type === "text" && aggregate.content[0].text === "edited"
      expect(edited).toBe(policy !== "refuse-undeclared")
      expect(prepared.sources?.get(aggregate)).toEqual(
        policy === "allow" ? undefined : { row: SessionMessage.ID.make("msg_tools") },
      )
      const results = prepared.request.messages.filter((message) => message.role === "tool")
      expect(results.length).toBeGreaterThan(0)
      for (const result of results) expect(prepared.sources?.get(result)?.row).toBe(SessionMessage.ID.make("msg_tools"))
      expect(results.map((result) => prepared.sources?.get(result)?.item).filter((item) => item !== undefined)).toEqual(
        results.length === 2 ? [1, 2] : [],
      )
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )
