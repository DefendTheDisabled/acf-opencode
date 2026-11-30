// CP-ocp-075 T-9–T-16/T-24: canonical groups, per-callback declarations and detached media.
import { describe, expect } from "bun:test"
import { Media, Message, ToolCallPart, ToolResultPart } from "@opencode/ai"
import type { SessionContext } from "@opencode/plugin/effect/session"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import { Bus } from "@opencode/core/bus"
import { SessionRefusal } from "@opencode/core/session/refusal"
import { Effect, Logger, References } from "effect"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(PluginTestLayer)
const row = (id: string, text = id) => Message.make({ id, role: "user", content: text })
const text = (message: Message) => message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
const tool = (id: string, value: string) => Message.tool(ToolResultPart.make({ id, name: "read", result: value }))
const assistant = (id: string, call: string) =>
  Message.make({
    id,
    role: "assistant",
    content: ToolCallPart.make({ id: call, name: "read", input: { path: "original" } }),
  })
const fixture = Effect.fnUntraced(function* (messages: Message[], sources = messages.map((message) => message.id)) {
  const bus = yield* Bus.Service
  const toasts: unknown[] = []
  const publish: Bus.Interface["publish"] = (definition, data, options) =>
    bus.publish(definition, data, options).pipe(Effect.tap(() => Effect.sync(() => void toasts.push(data))))
  const service = { ...bus, publish }
  const event: SessionContext = {
    sessionID: Session.ID.make(`ses_refusal_${crypto.randomUUID()}`),
    agent: Agent.ID.make("build"),
    model: { id: Model.ID.make("claude-opus-5-5"), providerID: Provider.ID.make("anthropic") },
    notices: { requestOnly: "refuse", source: "plugin" },
    system: [],
    messages,
    tail: [],
    tools: {},
    options: {},
  }
  const barrier = SessionRefusal.guard(event, sources, service)
  const reports: unknown[] = []
  const logger = Logger.layer([Logger.make((entry) => void reports.push(entry.message))])
  const run = (change: (draft: SessionContext) => void, id = "fixture") =>
    barrier.run({ id, builtin: false }, (draft) => Effect.sync(() => change(draft))).pipe(Effect.provide(logger))
  return { event, barrier, run, reports, toasts, bus: service, logger }
})

describe("SessionRefusal declaration barrier", () => {
  it.effect("T-9 warning repeats per request, while the toast is once per plugin/session", () =>
    Effect.gen(function* () {
      const f = yield* fixture([row("r")])
      yield* f.run((draft) => {
        draft.messages.push(Message.user("first volatile addition"))
      })
      expect(f.toasts).toHaveLength(1)
      expect(f.toasts[0]).toMatchObject({ variant: "warning", message: expect.stringContaining("fixture") })
      const again = SessionRefusal.guard(f.event, ["r"], f.bus)
      yield* again
        .run({ id: "fixture", builtin: false }, (draft) =>
          Effect.sync(() => {
            draft.messages.push(Message.user("second volatile addition"))
          }),
        )
        .pipe(Effect.provide(f.logger))
      expect(f.toasts).toHaveLength(1)
      expect(
        f.reports.filter((entry) => Array.isArray(entry) && entry[0] === "context hook: request-only changes undone"),
      ).toHaveLength(2)
      expect(f.event.messages.map(text)).toEqual(["r"])
    }),
  )

  it.effect("T-9 the warning says what was undone: a removal or edit is restored, an addition dropped", () =>
    Effect.gen(function* () {
      const removed = yield* fixture([row("r"), row("s"), row("t")])
      yield* removed.run((draft) => {
        draft.messages = [draft.messages[0]!, row("t", "edited")]
      })
      expect(removed.event.messages.map(text)).toEqual(["r", "s", "t"])
      expect(removed.toasts).toEqual([
        expect.objectContaining({
          title: "Plugin change undone",
          message: expect.stringContaining(
            "fixture's changes to this request: restored 1 removed message, restored 1 changed message.",
          ),
        }),
      ])
      expect(JSON.stringify(removed.toasts)).not.toContain("added")
      const added = yield* fixture([row("r")])
      yield* added.run((draft) => {
        draft.messages.push(Message.user("one"), Message.user("two"))
      })
      expect(added.toasts).toEqual([
        expect.objectContaining({
          message: expect.stringContaining("fixture's changes to this request: dropped 2 added messages."),
        }),
      ])
      expect(
        SessionRefusal.undone({
          added: 0,
          changed: 0,
          removed: 0,
          moved: 1,
          duplicated: 0,
          requestOnly: 1,
          undetachable: 0,
          tail: 2,
        }),
      ).toBe("put 1 moved message back in order, dropped 1 request-only message, dropped 2 request-tail messages")
    }),
  )

  it.effect("T-9 declaration of R never licenses an adjacent anonymous or fresh-ID addition", () =>
    Effect.gen(function* () {
      const f = yield* fixture([row("r"), row("last")])
      yield* f.run((draft) => {
        draft.messages[0] = row("r", "declared edit")
        draft.messages.splice(1, 0, Message.user("anonymous"), row("undeclared", "fresh"))
        draft.declare!(["r"])
      })
      expect(f.event.messages.map(text)).toEqual(["declared edit", "last"])
      expect(f.reports.flat()).toContainEqual(
        expect.objectContaining({ counts: expect.objectContaining({ added: 2 }) }),
      )
    }),
  )

  it.effect("T-9 declared additions keep anchor/leading order even when a preceding group is omitted", () =>
    Effect.gen(function* () {
      const f = yield* fixture([row("r"), row("omit"), row("last")])
      yield* f.run((draft) => {
        draft.messages = [row("leading"), draft.messages[0]!, row("one"), row("two"), draft.messages[2]!]
        draft.declare!(["leading", "omit", "one", "two"])
      })
      expect(f.event.messages.map((message) => message.id)).toEqual(["leading", "r", "one", "two", "last"])
    }),
  )

  for (const field of ["content", "metadata", "providerMetadata", "native"] as const)
    for (const reconstructed of [false, true])
      it.effect(`T-10 undeclared ${field} edit is restored (${reconstructed ? "reconstructed" : "in place"})`, () =>
        Effect.gen(function* () {
          const original = row("r")
          const f = yield* fixture([original])
          yield* f.run((draft) => {
            const message = reconstructed ? SessionRefusal.copy(draft.messages[0]!) : draft.messages[0]!
            Object.assign(message, { [field]: field === "content" ? [Message.text("changed")] : { changed: true } })
            draft.messages = [message]
          })
          expect(f.event.messages).toEqual([original])
          expect(f.reports.flat()).toContainEqual(
            expect.objectContaining({ counts: expect.objectContaining({ changed: 1 }) }),
          )
        }),
      )

  it.effect("T-10 declared edits are copied again; late references cannot mutate the result", () =>
    Effect.gen(function* () {
      const f = yield* fixture([row("r")])
      const retained: Message[] = []
      yield* f.run((draft) => {
        Object.assign(draft.messages[0]!, { content: [Message.text("accepted")] })
        retained.push(draft.messages[0]!)
        draft.declare!(["r"])
      })
      Object.assign(retained[0]!, { content: [Message.text("late edit")] })
      expect(f.event.messages.map(text)).toEqual(["accepted"])
    }),
  )

  it.effect("T-10 byte-backed Asset copies isolate both undeclared and late mutations", () =>
    Effect.gen(function* () {
      const original = Buffer.from([1, 2, 3])
      const asset = new Media.Asset({ source: { type: "bytes", data: original, mediaType: "image/png" } })
      const f = yield* fixture([Message.make({ id: "r", role: "user", content: Message.media(asset) })])
      yield* f.run(() => {})
      expect(f.reports).toEqual([])
      const retained: Media.Asset[] = []
      yield* f.run((draft) => {
        const part = draft.messages[0]!.content[0]!
        if (part.type !== "media" || part.media.source.type !== "bytes") throw new Error("missing bytes")
        part.media.source.data[0] = 9
        retained.push(part.media)
      })
      expect([...original]).toEqual([1, 2, 3])
      yield* f.run((draft) => {
        const part = draft.messages[0]!.content[0]!
        if (part.type !== "media") throw new Error("missing asset")
        retained.push(part.media)
        draft.declare!(["r"])
      })
      for (const item of retained) if (item.source.type === "bytes") item.source.data[1] = 8
      const result = f.event.messages[0]!.content[0]!
      if (result.type !== "media") throw new Error("missing copied asset")
      expect(result.media.inline()).toEqual(asset.inline())
      expect([...original]).toEqual([1, 2, 3])
    }),
  )

  it.effect("T-11/T-24 omission covers the assistant, ID-less result AND recovered line", () =>
    Effect.gen(function* () {
      const messages = [
        row("before"),
        assistant("r", "call"),
        tool("call", "body"),
        Message.user("[Snapshot] Capture resumed"),
        row("after"),
      ]
      const sources = ["before", "r", "r", "r", "after"]
      for (const declared of [false, true]) {
        const f = yield* fixture(SessionRefusal.copy(messages), sources)
        yield* f.run((draft) => {
          draft.messages.splice(1, 3, row("carrier", "compressed summary"))
          draft.declare!(declared ? ["r", "carrier"] : ["carrier"])
        })
        expect(f.event.messages.map((message) => message.id)).toEqual(
          declared ? ["before", "carrier", "after"] : ["before", "carrier", "r", undefined, undefined, "after"],
        )
      }
      const partial = yield* fixture(SessionRefusal.copy(messages), sources)
      yield* partial.run((draft) => {
        // A faulty writer drops only ID-bearing/tool members: the guard correctly retains its declared partial R.
        draft.messages.splice(1, 2)
        draft.declare!(["r"])
      })
      expect(partial.event.messages.map(text)).toEqual(["before", "[Snapshot] Capture resumed", "after"])
    }),
  )

  it.effect("T-11 compound preserve keeps exactly the selected members of a declared row", () =>
    Effect.gen(function* () {
      const f = yield* fixture(
        [assistant("r", "one"), tool("one", "one"), tool("two", "two"), Message.user("recovered")],
        ["r", "r", "r", "r"],
      )
      yield* f.run((draft) => {
        draft.messages.splice(1, 1)
        draft.declare!(["r"])
      })
      expect(f.event.messages).toHaveLength(3)
      expect(f.event.messages[1]).toEqual(tool("two", "two"))
      expect(text(f.event.messages[2]!)).toBe("recovered")
    }),
  )

  for (const declared of ["first", "second", "call_1"])
    it.effect(`T-12 repeated call ID uses handed-copy provenance, declaration ${declared}`, () =>
      Effect.gen(function* () {
        const f = yield* fixture(
          [
            assistant("first", "call_1"),
            tool("call_1", "first"),
            assistant("second", "call_1"),
            tool("call_1", "second"),
          ],
          ["first", "first", "second", "second"],
        )
        yield* f.run((draft) => {
          Object.assign(draft.messages[3]!, { content: tool("call_1", "edited").content })
          draft.declare!([declared])
        })
        expect(f.event.messages[1]).toEqual(tool("call_1", "first"))
        expect(f.event.messages[3]).toEqual(tool("call_1", declared === "second" ? "edited" : "second"))
      }),
    )

  it.effect("T-12 host negative: ambiguous reconstructed result is an undeclared addition", () =>
    Effect.gen(function* () {
      const f = yield* fixture(
        [
          assistant("first", "call_1"),
          tool("call_1", "first"),
          assistant("second", "call_1"),
          tool("call_1", "second"),
        ],
        ["first", "first", "second", "second"],
      )
      yield* f.run((draft) => {
        draft.messages[3] = tool("call_1", "reconstructed")
        draft.declare!(["second"])
      })
      expect(f.event.messages).toHaveLength(3)
      expect(f.event.messages[1]).toEqual(tool("call_1", "first"))
      expect(f.reports.flat()).toContainEqual(
        expect.objectContaining({ counts: expect.objectContaining({ added: 1 }) }),
      )
    }),
  )

  it.effect("T-13 declared moves and duplicated reconstructed rows keep certified order/content", () =>
    Effect.gen(function* () {
      const f = yield* fixture([row("a"), row("b")])
      yield* f.run((draft) => {
        draft.messages = [draft.messages[1]!, row("a", "one"), row("a", "two")]
        draft.declare!(["a", "b"])
      })
      expect(f.event.messages.map(text)).toEqual(["a", "b"])
      expect(f.reports.flat()).toContainEqual(
        expect.objectContaining({ counts: expect.objectContaining({ duplicated: 1 }) }),
      )
    }),
  )

  it.effect("T-13 native-window members share their source group, not embedded IDs", () =>
    Effect.gen(function* () {
      const f = yield* fixture([row("embedded-one"), row("embedded-two"), row("last")], ["window", "window", "last"])
      yield* f.run((draft) => {
        draft.messages.splice(0, 2)
        draft.declare!(["window"])
      })
      expect(f.event.messages.map(text)).toEqual(["last"])
    }),
  )

  it.effect("T-14/T-15 tail is dropped and requestOnly invalidates the whole declared group", () =>
    Effect.gen(function* () {
      const f = yield* fixture([row("r")])
      yield* f.run((draft) => {
        draft.messages[0] = Message.make({ id: "r", role: "user", content: "flagged", requestOnly: true })
        draft.messages.push(Message.make({ id: "new", role: "user", content: "new", requestOnly: true }))
        draft.tail = [Message.user("tail")]
        draft.declare!(["r", "new"])
      })
      expect(f.event.messages.map(text)).toEqual(["r"])
      expect(f.event.tail).toEqual([])
      expect(f.reports.flat()).toContainEqual(
        expect.objectContaining({ counts: expect.objectContaining({ requestOnly: 2, tail: 1 }) }),
      )
      yield* f.barrier.run({ id: "builtin", builtin: true }, (draft) =>
        Effect.sync(() => {
          draft.messages.push(Message.make({ role: "user", content: "host defect", requestOnly: true }))
          draft.tail = [Message.user("host tail")]
        }),
      )
      yield* f.barrier.finish
      expect(f.event.messages.map(text)).toEqual(["r"])
      expect(f.event.tail).toEqual([])
    }),
  )

  it.effect("T-16 declarations expire and later undeclared edits restore the accepted carrier and row", () =>
    Effect.gen(function* () {
      const f = yield* fixture([row("r")])
      const late: Array<NonNullable<SessionContext["declare"]>> = []
      yield* f.run((draft) => {
        draft.messages[0] = row("r", "ICM tag")
        draft.messages.push(row("carrier", "ICM summary"))
        draft.declare!(["r", "carrier"])
        late.push(draft.declare!)
      }, "icm")
      late[0]!(["other"])
      yield* f.run((draft) => {
        draft.messages = [row("r", "tampered"), row("other", "late declaration")]
      }, "later")
      expect(f.event.messages.map(text)).toEqual(["ICM tag", "ICM summary"])
    }),
  )

  it.effect("T-22 cost samples exclude actual callback time and skip builtin cost slots", () =>
    Effect.gen(function* () {
      const f = yield* fixture([row("r")])
      const clock = { value: 0 }
      const samples: number[] = []
      const calls: string[] = []
      const barrier = SessionRefusal.guard(f.event, ["r"], f.bus, () => {
        samples.push(clock.value)
        return clock.value++
      })
      yield* barrier.run({ id: "accounted", builtin: false }, (draft) =>
        Effect.sync(() => {
          expect(draft).not.toBe(f.event)
          calls.push("external")
          clock.value += 1000
          Object.assign(draft.messages[0]!, { content: [Message.text("declared edit")] })
          draft.declare!(["r"])
        }),
      )
      yield* barrier.run({ id: "host", builtin: true }, (draft) =>
        Effect.sync(() => {
          expect(draft).toBe(f.event)
          calls.push("builtin")
          clock.value += 2000
        }),
      )
      yield* barrier.finish.pipe(Effect.provide(f.logger), Effect.provideService(References.MinimumLogLevel, "Debug"))
      expect(calls).toEqual(["external", "builtin"])
      expect(f.event.messages.map(text)).toEqual(["declared edit"])
      expect(f.reports.flat()).toContain("context hook: refusal barrier cost")
      expect(f.reports.flat()).toContainEqual({
        session: f.event.sessionID,
        messages: 1,
        plugins: [{ plugin: "accounted", copy: 1, apply: 1 }],
      })
      expect(samples).toEqual([0, 1, 1002, 1003])
      expect(clock.value).toBe(3004)
    }),
  )

  it.effect(
    "T-24 a canonical ICM-like writer keeps tags, products, scrubs, removals and a carrier without reports",
    () =>
      Effect.gen(function* () {
        const messages = [
          Message.make({
            id: "user",
            role: "user",
            content: [Message.text("equal skill/typed text"), Message.text("equal skill/typed text")],
          }),
          Message.make({
            id: "plain",
            role: "assistant",
            content: [
              {
                type: "text",
                text: "answer [hallucinated]",
                providerMetadata: { anthropic: { signature: "old proof" } },
              },
            ],
          }),
          assistant("read", "read-call"),
          tool("read-call", "large read output"),
          assistant("question", "question-call"),
          tool("question-call", "question output"),
          assistant("edit", "edit-call"),
          tool("edit-call", "edit output"),
          assistant("omit", "omit-call"),
          tool("omit-call", "omitted output"),
          Message.user("[Snapshot] Capture is working again."),
          row("callback", "async callback region"),
          row("last"),
        ]
        const sources = [
          "user",
          "plain",
          "read",
          "read",
          "question",
          "question",
          "edit",
          "edit",
          "omit",
          "omit",
          "omit",
          "callback",
          "last",
        ]
        const f = yield* fixture(messages, sources)
        yield* f.run((draft) => {
          const original = [...draft.messages]
          Object.assign(original[0]!, { content: [...original[0]!.content, Message.text(" [tag 1]")] })
          Object.assign(original[1]!, { content: [Message.text("answer"), Message.text(" [tag 2]")] })
          Object.assign(original[3]!, {
            content: tool("read-call", "[extract-distill output] product [tag 3]").content,
          })
          const call = original[4]!.content[0]!
          if (call.type !== "tool-call") throw new Error("missing question call")
          Object.assign(call, { input: { pruned: true } })
          Object.assign(original[5]!, { content: tool("question-call", "[overflow-withheld output]").content })
          // Remove an edit call and its result together; a declared empty group remains omitted.
          Object.assign(original[6]!, { content: [] })
          Object.assign(original[11]!, { content: [Message.text("replacement async callback region")] })
          draft.messages = [
            ...original.slice(0, 6),
            original[6]!,
            row("carrier", "compress summary"),
            original[11]!,
            original[12]!,
          ]
          draft.declare!(["user", "plain", "read", "question", "edit", "omit", "callback", "carrier"])
        }, "icm")
        expect(f.reports).toEqual([])
        expect(
          f.event.messages
            // Upstream v2.4 splits `Message` by role, so `content` is a union of arrays; spread it for one element type.
            .flatMap((message) => [...message.content])
            .filter((part) => part.type === "text" && part.text === "equal skill/typed text"),
        ).toHaveLength(2)
        expect(f.event.messages.map(text)).toContain("answer [tag 2]")
        expect(
          f.event.messages[1]!.content.every((part) => part.type !== "text" || part.providerMetadata === undefined),
        ).toBe(true)
        expect(
          f.event.messages.some((message) => message.id === "omit" || text(message).includes("Capture is working")),
        ).toBe(false)
        const accepted = SessionRefusal.copy(f.event.messages)
        yield* f.run((draft) => {
          const read = draft.messages.find((message) => message.role === "tool")!
          Object.assign(read, { content: tool("read-call", "tampered stub").content })
          draft.messages = draft.messages.filter((message) => message.id !== "carrier")
          draft.tail = [Message.user("volatile status")]
        }, "later")
        expect(f.event.messages).toEqual(accepted)
      }),
  )

  it.effect("undetachable declared edits restore history; unchanged input reports nothing", () =>
    Effect.gen(function* () {
      const f = yield* fixture([row("r")])
      yield* f.run(() => {})
      expect(f.reports).toEqual([])
      yield* f.run((draft) => {
        Object.assign(draft.messages[0]!, { metadata: { map: new Map() } })
        draft.declare!(["r"])
      })
      expect(f.event.messages.map(text)).toEqual(["r"])
      expect(f.reports.flat()).toContainEqual(
        expect.objectContaining({ counts: expect.objectContaining({ undetachable: 1 }) }),
      )
    }),
  )

  it.effect("T-18/T-21 unknown owners are guarded, but system/tools/options replacements compose", () =>
    Effect.gen(function* () {
      const f = yield* fixture([row("r")])
      yield* f.barrier.run(undefined, (draft) =>
        Effect.sync(() => {
          draft.messages.push(Message.user("unknown volatile addition"))
          draft.system = [{ type: "text", text: "stable system shaping" }]
          draft.tools = { shape: { description: "changed description", input: { type: "object" } } }
          draft.options = { temperature: 0.2 }
        }),
      )
      expect(f.event.messages.map(text)).toEqual(["r"])
      expect(f.event.system[0]!.text).toBe("stable system shaping")
      expect(f.event.tools.shape?.description).toBe("changed description")
      expect(f.event.options).toEqual({ temperature: 0.2 })
    }),
  )
})
