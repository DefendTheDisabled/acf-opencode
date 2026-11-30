import { expect } from "bun:test"
import { eq } from "drizzle-orm"
import { DateTime, Effect, Schema } from "effect"
import { ai } from "@opencode/ai/effect"
import { AnthropicMessages, Gemini, OpenAIResponses } from "@opencode/ai/protocols"
import { Auth } from "@opencode/ai/route"
import { compileRequest } from "../../../../ai/src/route/client.js"
import type { PresentedRow, StoredRow } from "@opencode/plugin/effect/acf-context"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { Event } from "@opencode/schema/event"
import { Money } from "@opencode/schema/money"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { Durable } from "@opencode/schema/durable-event-manifest"
import { Bus } from "@opencode/core/bus"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextHandover } from "@opencode/core/acf/context/handover"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextSnapshot } from "@opencode/core/acf/context/snapshot"
import { ContextView } from "@opencode/core/acf/context/view"
import { ContextSessionTable } from "@opencode/core/acf/context/tables"
import { InstructionState } from "@opencode/core/session/instruction-state"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { toLLMMessagesWithSources } from "@opencode/core/session/runner/to-llm-message"
import { BlobRefTable, SessionMessageTable } from "@opencode/core/session/sql"
import { SessionStats } from "@opencode/core/session/stats"
import { ContextFixture } from "./fixture"
import { convert } from "./a1"
import { materialize } from "./handover"
import { testEffect } from "../../lib/effect"

const it = testEffect(ContextFixture.layer)
const id = (name: string) => SessionMessage.ID.make(`msg_hand_${name}`)
const time = (value: number) => ({ created: DateTime.makeUnsafe(value) })
const usage = { input: 99, output: 8, reasoning: 7, cache: { read: 6, write: 5 } }
const zero = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
const template = { emit: true, separator: "\n", open: "[", prefix: "msg", blockPrefix: "b", minDigits: 4, close: "]" }

const setup = Effect.fn(function* (input: readonly StoredRow[] = []) {
  const f = yield* ContextFixture.seed()
  if (input.length) yield* ContextFixture.rows(f.id, input)
  yield* f.owners.register("icm", ContextFixture.registration())
  yield* f.bus.publish(AcfContextEvent.Enrolled, { sessionID: f.id, owner: "icm", api: 1, template: null })
  const commits = yield* ContextCommit.make(() => Effect.void).pipe(
    Effect.provideService(ContextOwners.Service, f.owners),
  )
  return { ...f, commits }
})
type Host = Effect.Success<ReturnType<typeof setup>>

const perform = Effect.fn(function* (f: Host, check: Effect.Effect<boolean> = Effect.succeed(true)) {
  const before = yield* SessionHistory.loadPresentedEntries(f.db, f.id, "local")
  return yield* ContextHandover.handover(f.id, {
    owner: "icm",
    revision: before.presentation!.revision,
    newestSeq: before.presentation!.watermark,
    check,
  })
})
const all = (f: Host) => f.raw.messages({ sessionID: f.id, order: "asc" })
const messages = (rows: readonly PresentedRow[], before?: SessionHistory.Presented) =>
  convert({ rows, labels: [], model: ContextFixture.model, items: before?.presentation?.items ?? new Map() }).messages
// ACF: v2.4.3. Provider messages no longer carry stored metadata; request hooks read it from upstream's attach
// (#63590), which `SessionModelRequest.baseTranscript` applies to the converted messages. With no labels this is
// `convert` plus that attach, so the oracle compares what hooks see before and after a handover.
const hooked = (rows: readonly PresentedRow[], before?: SessionHistory.Presented) => {
  const presented = rows.map((row) => row.message)
  return SessionModelRequest.withMetadata(
    presented,
    toLLMMessagesWithSources(
      presented,
      ContextFixture.model,
      undefined,
      true,
      before?.presentation?.items ?? new Map(),
      [],
    ),
  ).messages
}
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === "object" &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
// §17.16/17.18(8): three named exclusions plus a non-object SOURCE acf. `before` identifies that source side.
// Output arrays/scalars are never coerced or excluded, and content/provider metadata is never filtered.
const sent = (rows: readonly PresentedRow[], before?: SessionHistory.Presented) => {
  const head = rows.find((row) => row.message.type === "compaction" && row.message.status === "completed")?.message.id
  return hooked(rows, before).map((message) => {
    // The byte checks in `lowered` prove the excluded fields never reach a provider body.
    const metadata = message.metadata
    const acf = metadata?.acf
    const fields = object(acf)
      ? Object.fromEntries(Object.entries(acf).filter(([key]) => key !== "copyOf" && key !== "handover"))
      : before
        ? undefined
        : acf
    const kept =
      metadata === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(metadata).filter(([key]) => !(key === "keepID" && message.id === head) && key !== "acf"),
          )
    const result =
      kept === undefined
        ? undefined
        : {
            ...kept,
            ...(fields === undefined || (object(fields) && Object.keys(fields).length === 0) ? {} : { acf: fields }),
          }
    // Removing the last excluded field also removes its empty administrative container.
    return { ...message, id: undefined, metadata: result && Object.keys(result).length > 0 ? result : undefined }
  })
}
const lowered = Effect.fn(function* (rows: readonly PresentedRow[], before?: SessionHistory.Presented) {
  const models = [
    AnthropicMessages.route
      .with({
        endpoint: { baseURL: "https://anthropic.invalid/v1/" },
        auth: Auth.header("x-api-key", "fixture-not-a-credential"),
        providerMetadataKey: String(ContextFixture.model.providerID),
      })
      .model({ id: "claude-sonnet-4-5" }),
    OpenAIResponses.route
      .with({
        endpoint: { baseURL: "https://openai.invalid/v1/" },
        auth: Auth.header("authorization", "fixture-not-a-credential"),
      })
      .model({ id: "gpt-5" }),
    Gemini.route
      .with({
        endpoint: { baseURL: "https://gemini.invalid/v1beta/" },
        auth: Auth.header("x-goog-api-key", "fixture-not-a-credential"),
      })
      .model({ id: "gemini-2.5-pro" }),
  ]
  return yield* Effect.forEach(models, (model) =>
    Effect.gen(function* () {
      const request = yield* compileRequest(
        ai.request({
          id: "handover-fidelity",
          model,
          messages: messages(rows, before),
          cache: "none",
          maxTokens: 20,
        }),
      )
      const bytes = JSON.stringify(request.body)
      expect(bytes).not.toContain("copyOf")
      expect(bytes).not.toContain('"handover"')
      return bytes
    }),
  )
})

it.effect("handover is registered in the durable manifest", () =>
  Effect.sync(() => {
    expect(Durable.get(Event.versionedType("context.handedOver", 1))).toBe(AcfContextEvent.HandedOver)
  }),
)

it.effect("an empty managed history hands over to exactly one completed summary", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* f.db.delete(SessionMessageTable).where(eq(SessionMessageTable.session_id, f.id)).run()
    expect(yield* perform(f)).toBe("handed-over")
    const raw = yield* all(f)
    expect(raw).toHaveLength(1)
    expect(raw[0]).toMatchObject({
      type: "compaction",
      status: "completed",
      summary: "Context management handed over to native compaction.",
    })
  }),
)

it.effect("the canonical oracle preserves output acf array values and container types", () =>
  Effect.sync(() => {
    for (const acf of [["keep"], []]) {
      const rows: PresentedRow[] = [
        {
          seq: 1,
          message: { type: "user", id: id("oracle-array"), text: "request", metadata: { acf }, time: time(1) },
        },
      ]
      expect(sent(rows)[0]?.metadata?.acf).toEqual(acf)
    }
  }),
)

// Control: an object-valued output namespace keeps its own keys and loses only the two handover fields; removing
// the last of them removes the container. A row without stored metadata gets none.
it.effect("the canonical oracle keeps object acf keys and drops only copyOf and handover", () =>
  Effect.sync(() => {
    const row = (name: string, metadata?: Record<string, unknown>): PresentedRow => ({
      seq: 1,
      message: { type: "user", id: id(name), text: "request", ...(metadata ? { metadata } : {}), time: time(1) },
    })
    expect(sent([row("oracle-object", { acf: { custom: "keep", nested: ["keep"] } })])[0]?.metadata).toEqual({
      acf: { custom: "keep", nested: ["keep"] },
    })
    const copied: unknown = sent([
      row("oracle-copy", { other: 1, acf: { custom: "keep", copyOf: "msg_source", handover: "h" } }),
    ])[0]?.metadata
    expect(copied).toEqual({ other: 1, acf: { custom: "keep" } })
    expect(sent([row("oracle-emptied", { acf: { copyOf: "msg_source" } })])[0]?.metadata).toBeUndefined()
    expect(sent([row("oracle-none")])[0]?.metadata).toBeUndefined()
  }),
)

for (const entry of [
  {
    name: "object",
    acf: { custom: "keep", nested: ["keep array value"] },
    fields: { custom: "keep", nested: ["keep array value"] },
  },
  { name: "scalar", acf: "replace reserved scalar", fields: {} },
  { name: "array", acf: ["replace reserved array"], fields: {} },
])
  it.effect(`handover keeps object acf keys and replaces non-object namespaces: ${entry.name}`, () =>
    Effect.gen(function* () {
      const f = yield* setup([
        {
          seq: 10,
          message: {
            type: "compaction",
            id: id("namespace-head"),
            status: "completed",
            reason: "manual",
            summary: "namespace checkpoint",
            metadata: { other: "keep head", acf: entry.acf },
            time: time(10),
          },
        },
        {
          seq: 20,
          message: {
            type: "user",
            id: id("namespace-user"),
            text: "namespace request",
            metadata: { other: "keep user", acf: entry.acf },
            time: time(20),
          },
        },
      ])
      const before = yield* SessionHistory.loadPresentedEntries(f.db, f.id, "local")
      expect(yield* perform(f)).toBe("handed-over")
      const after = yield* SessionHistory.loadPresentedEntries(f.db, f.id, "local")
      expect(after.entries[0]!.message.metadata).toEqual({
        other: "keep head",
        acf: { ...entry.fields, handover: { owner: "icm" } },
      })
      expect(after.entries[1]!.message.metadata).toEqual({
        other: "keep user",
        acf: { ...entry.fields, copyOf: id("namespace-user") },
      })
      expect(sent(after.entries)).toEqual(sent(before.entries, before))
      expect(yield* lowered(after.entries)).toEqual(yield* lowered(before.entries, before))
    }),
  )

it.effect("local handover preserves native converter fidelity, edited recent text, media and copy authority", () =>
  Effect.gen(function* () {
    const f = yield* setup([
      { seq: 10, message: { type: "user", id: id("recent"), text: "recent original", time: time(10) } },
      {
        seq: 20,
        message: {
          type: "compaction",
          id: id("head"),
          status: "completed",
          reason: "manual",
          summary: "head summary",
          model: ContextFixture.model,
          metadata: { keepID: id("recent"), custom: "keep head metadata", acf: { custom: "keep head acf" } },
          time: time(20),
        },
      },
      {
        seq: 30,
        message: {
          type: "user",
          id: id("media"),
          text: "image question",
          files: [{ mime: "image/png", name: "user.png", data: "AQID", source: { type: "inline" } }],
          time: time(30),
        },
      },
      {
        seq: 40,
        message: {
          type: "assistant",
          id: id("assistant"),
          agent: ContextFixture.agent,
          model: ContextFixture.model,
          metadata: { custom: "keep" },
          native: { stop: "native" },
          cost: Money.USD.make(2),
          tokens: usage,
          snapshot: { start: "old" as never, end: "old" as never, files: [] },
          snapshotCoverage: { status: "covered" },
          snapshotNotice: { scope: "fixture", episode: "first", fingerprint: "f", condition: "c" },
          content: [
            {
              type: "reasoning",
              text: "reasoned",
              native: { signature: "reasoning-signature" },
              time: { ...time(40), completed: DateTime.makeUnsafe(41) },
            },
            {
              type: "tool",
              id: "call_keep",
              name: "read",
              native: { signature: "tool-signature" },
              state: {
                status: "completed",
                input: { file: "a" },
                content: [
                  { type: "text", text: "old output" },
                  { type: "file", mime: "image/png", name: "tool.png", uri: "data:image/png;base64,BAUG" },
                ],
              },
              time: { ...time(40), completed: DateTime.makeUnsafe(41) },
            },
            {
              type: "tool",
              id: "call_drop",
              name: "read",
              state: { status: "completed", input: {}, content: [{ type: "text", text: "dropped output" }] },
              time: time(40),
            },
            { type: "text", text: "answer", native: { nativeText: true } },
          ],
          time: { ...time(40), streamed: DateTime.makeUnsafe(41), completed: DateTime.makeUnsafe(42) },
        },
      },
      {
        seq: 50,
        message: {
          type: "system",
          id: id("date"),
          text: "Date is now: Wed Nov 4 2026",
          metadata: { notice: "instructions", instructionSources: ["core/date"] },
          time: time(50),
        },
      },
      {
        seq: 51,
        message: {
          type: "system",
          id: id("update"),
          text: "instruction change",
          metadata: { notice: "instructions", instructionSources: ["rules"] },
          time: time(51),
        },
      },
      {
        seq: 52,
        message: {
          type: "system",
          id: id("mixed"),
          text: "Date is now: Tue Nov 3 2026\n\nold rules",
          metadata: { notice: "instructions", instructionSources: ["core/date", "rules"] },
          time: time(52),
        },
      },
      { seq: 60, message: { type: "synthetic", id: id("omitted"), text: "withheld original", time: time(60) } },
      {
        seq: 70,
        message: {
          type: "compaction",
          id: id("failed"),
          status: "failed",
          reason: "manual",
          error: { type: "fixture", message: "failed before handover" },
          tokens: usage,
          cost: Money.USD.make(2),
          time: time(70),
        },
      },
      { seq: 80, message: { type: "synthetic", id: id("author"), text: "settled author", time: time(80) } },
    ])
    const result = yield* f.commits.commit("icm", f.id, {
      base: (yield* f.store.session(f.id))!.revision,
      author: { kind: "operator" },
      records: [
        { id: "head-carrier", kind: "carrier", anchor: id("head"), text: "ahead of checkpoint" },
        { id: "media-carrier", kind: "carrier", anchor: id("media"), text: "same-anchor carrier" },
        {
          id: "recent-edit",
          kind: "replace",
          target: { messageID: id("recent") },
          field: "text",
          value: "recent presented",
        },
        {
          id: "output-edit",
          kind: "replace",
          target: { messageID: id("assistant"), callID: "call_keep" },
          field: "tool.output",
          value: "presented output",
        },
        { id: "drop", kind: "dropItem", target: { messageID: id("assistant"), callID: "call_drop" } },
        { id: "omit", kind: "omit", intervals: [{ lo: 60, hi: 60 }] },
      ],
      state: { version: 3, blob: { normalizationsAdoptedThrough: 20, importedCompanions: ["opaque"] } },
    })
    expect(result.ok).toBe(true)
    const before = yield* SessionHistory.loadPresentedEntries(f.db, f.id, "local")
    expect(before.entries[0]!.message.id).toBe("ctx_head-carrier")
    const head = before.entries.find((row) => row.message.id === id("head"))!
    expect(head.message.metadata?.recent).toContain("recent presented")
    const readings = yield* ContextSnapshot.read(f.db, f.id)
    const stats = yield* SessionStats.get({ from: 0, to: 1000000, tools: "detail" })
    const events: Array<typeof AcfContextEvent.HandedOver.Type> = []
    yield* f.bus.listen((event) =>
      Effect.sync(() => {
        if (event.type === AcfContextEvent.HandedOver.type) events.push(event as typeof AcfContextEvent.HandedOver.Type)
      }),
    )
    yield* InstructionState.initialize(f.db, f.id, 0, {})
    expect(yield* perform(f)).toBe("handed-over")
    expect(events).toHaveLength(1)
    const event = events[0]!
    expect(JSON.stringify(Schema.encodeSync(AcfContextEvent.HandedOver.data)(event.data))).not.toContain("AQID")
    expect(JSON.stringify(Schema.encodeSync(AcfContextEvent.HandedOver.data)(event.data))).not.toContain("BAUG")
    const state = (yield* f.store.session(f.id))!
    expect(state.revision).toBe(event.durable.seq)
    expect(state.state).toEqual(
      readings!.session.state_version === null
        ? undefined
        : { version: readings!.session.state_version, blob: readings!.session.state },
    )
    const after = yield* SessionHistory.loadPresentedEntries(f.db, f.id, "local")
    expect(after.presentation).toBeUndefined()
    const checkpoint = after.entries[0]!
    expect(checkpoint.message).toMatchObject({
      type: "compaction",
      status: "completed",
      summary: "head summary",
      metadata: { recent: head.message.metadata?.recent, acf: { handover: { owner: "icm" } } },
    })
    expect(checkpoint.message.metadata?.keepID).toBeUndefined()
    expect(after.entries).toHaveLength(
      before.entries.filter((row) => InstructionState.kind(row.message) !== "update").length,
    )
    expect(after.entries.map((row) => row.message.metadata?.acf)).not.toContainEqual({ copyOf: id("head") })
    const copies = after.entries.slice(1)
    const expected = [
      head,
      ...before.entries.filter((row) => row !== head && InstructionState.kind(row.message) !== "update"),
    ]
    // The one stated order difference: the head precedes its pre-head carrier in the materialized unit.
    expect(sent(after.entries)).toEqual(sent(expected, before))
    const prior = yield* lowered(expected, before)
    expect(prior[0]).toContain("reasoning-signature")
    expect(yield* lowered(after.entries)).toEqual(prior)
    expect(JSON.stringify(sent(after.entries))).toContain("presented output")
    expect(JSON.stringify(sent(after.entries))).not.toContain("dropped output")
    expect(JSON.stringify(sent(after.entries))).not.toContain("withheld original")
    expect(JSON.stringify(sent(after.entries))).not.toContain("instruction change")
    expect(JSON.stringify(sent(after.entries))).toContain("reasoning-signature")
    const assistant = copies.find((row) => row.message.type === "assistant")!.message
    expect(assistant).toMatchObject({ tokens: zero, cost: 0, metadata: { custom: "keep" }, native: { stop: "native" } })
    if (assistant.type !== "assistant") throw new Error("missing copied assistant")
    expect(assistant.snapshot).toBeUndefined()
    expect(assistant.snapshotCoverage).toBeUndefined()
    expect(assistant.snapshotNotice).toBeUndefined()
    expect(assistant.content.flatMap((part) => (part.type === "tool" ? part.id : []))).toEqual(["call_keep"])
    const failed = copies.find((row) => row.message.type === "compaction")!.message
    expect(failed).toMatchObject({
      status: "failed",
      tokens: zero,
      cost: 0,
      error: { message: "failed before handover" },
    })
    const refs = yield* f.db.select().from(BlobRefTable).where(eq(BlobRefTable.session_id, f.id)).all()
    expect(refs.filter((ref) => copies.some((row) => row.message.id === ref.message_id))).toHaveLength(2)
    expect(yield* SessionStats.get({ from: 0, to: 1000000, tools: "detail" })).toEqual(stats)
    expect((yield* ContextSnapshot.read(f.db, f.id))!.records).toEqual(readings!.records)
    expect(yield* Bus.latestSequence(f.db, f.id)).toBe(copies.at(-1)!.seq)
    const appended = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.id, text: "after handover" })
    expect(Number(appended.durable.seq)).toBe(copies.at(-1)!.seq + 1)
    expect((yield* all(f)).filter((row) => row.type === "assistant")).toHaveLength(2)
  }),
)

it.effect("native checkpoints re-expand into a model-neutral local handover", () =>
  Effect.gen(function* () {
    const f = yield* setup([
      { seq: 10, message: { type: "user", id: id("native-original"), text: "original transcript", time: time(10) } },
      {
        seq: 20,
        message: {
          type: "compaction",
          id: id("native-checkpoint"),
          status: "completed",
          reason: "auto",
          model: ContextFixture.model,
          native: { messages: [{ role: "user", content: [{ type: "text", text: "native-only checkpoint" }] }] },
          summary: "not a textual summary",
          time: time(20),
        },
      },
      { seq: 30, message: { type: "synthetic", id: id("native-tail"), text: "tail", time: time(30) } },
    ])
    const local = yield* SessionHistory.loadPresentedEntries(f.db, f.id, "local")
    expect(local.entries.some((row) => row.message.type === "compaction")).toBe(false)
    expect(yield* perform(f)).toBe("handed-over")
    const after = yield* SessionHistory.loadPresentedEntries(f.db, f.id, "local")
    expect(after.entries[0]!.message).toMatchObject({
      type: "compaction",
      summary: "Context management handed over to native compaction.",
    })
    expect(sent(after.entries.slice(1))).toEqual(sent(local.entries, local))
    expect(yield* lowered(after.entries.slice(1))).toEqual(yield* lowered(local.entries, local))
    expect(JSON.stringify(sent(after.entries))).not.toContain("native-only checkpoint")
  }),
)

for (const reason of ["row", "revision"] as const)
  it.effect(`stale ${reason} publication retries one fresh local presentation`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const count = { value: 0 }
      const check = Effect.gen(function* () {
        if (count.value++ !== 0) return true
        if (reason === "row") yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.id, text: "raced row" })
        if (reason === "revision") {
          const state = (yield* f.store.session(f.id))!
          expect(
            (yield* f.commits.commit("icm", f.id, {
              base: state.revision,
              author: { kind: "operator" },
              records: [],
              state: { version: 1, blob: "raced state" },
            })).ok,
          ).toBe(true)
        }
        return true
      })
      expect(yield* perform(f, check)).toBe("handed-over")
      expect(count.value).toBe(3)
      const rows = yield* all(f)
      expect(
        rows.filter(
          (row) => row.metadata?.acf && typeof row.metadata.acf === "object" && "handover" in row.metadata.acf,
        ),
      ).toHaveLength(1)
      if (reason === "row")
        expect(JSON.stringify(yield* SessionHistory.loadPresented(f.db, f.id, "local"))).toContain("raced row")
      if (reason === "revision") expect((yield* f.store.session(f.id))!.state?.blob).toBe("raced state")
    }),
  )

it.effect("a changed signal at commit rolls back rows, revision, blob writes and sequence", () =>
  Effect.gen(function* () {
    const f = yield* setup([
      {
        seq: 10,
        message: {
          type: "user",
          id: id("rollback-media"),
          text: "media",
          files: [{ mime: "image/png", data: "AQID", source: { type: "inline" } }],
          time: time(10),
        },
      },
    ])
    const before = yield* ContextSnapshot.read(f.db, f.id)
    const seq = yield* Bus.latestSequence(f.db, f.id)
    const rows = yield* all(f)
    const count = { value: 0 }
    expect(
      yield* perform(
        f,
        Effect.sync(() => ++count.value === 1),
      ),
    ).toBe("stale")
    expect(yield* all(f)).toEqual(rows)
    expect(yield* ContextSnapshot.read(f.db, f.id)).toEqual(before)
    expect(yield* Bus.latestSequence(f.db, f.id)).toBe(seq)
    expect(yield* f.db.select().from(BlobRefTable).all()).toEqual([])
  }),
)

it.effect("a second stale publication exhausts the single retry without a handover", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const count = { value: 0 }
    const check = Effect.gen(function* () {
      count.value++
      yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.id, text: `raced row ${count.value}` })
      return true
    })
    expect(yield* perform(f, check)).toBe("stale")
    expect(count.value).toBe(2)
    expect((yield* f.store.session(f.id))!.handoverID).toBeUndefined()
    expect((yield* all(f)).filter((message) => message.type === "compaction")).toEqual([])
  }),
)

it.effect("an unsettled existing assistant defers without writing a boundary", () =>
  Effect.gen(function* () {
    const f = yield* setup([
      {
        seq: 10,
        message: {
          type: "assistant",
          id: id("resumed"),
          agent: ContextFixture.agent,
          model: ContextFixture.model,
          content: [],
          time: time(10),
        },
      },
    ])
    const before = yield* ContextSnapshot.read(f.db, f.id)
    expect(yield* perform(f)).toBe("deferred")
    expect(yield* ContextSnapshot.read(f.db, f.id)).toEqual(before)
    expect((yield* all(f)).some((message) => message.type === "compaction")).toBe(false)
  }),
)

it.effect("state-only native commits are refused after CAS and caller authorization", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const old = (yield* f.store.session(f.id))!.revision
    expect(yield* perform(f)).toBe("handed-over")
    const current = (yield* f.store.session(f.id))!.revision
    const before = yield* ContextSnapshot.read(f.db, f.id)
    const input = {
      base: current,
      author: { kind: "operator" as const },
      records: [],
      state: { version: 1, blob: "latent edit" },
    }
    expect(yield* f.commits.commit("icm", f.id, { ...input, base: old })).toEqual({
      ok: false,
      rejected: [{ code: "stale-base" }],
    })
    expect(yield* f.commits.commit("other", f.id, input)).toEqual({ ok: false, rejected: [{ code: "not-owner" }] })
    expect(yield* f.commits.commit("icm", f.id, input)).toEqual({ ok: false, rejected: [{ code: "handed-over" }] })
    expect(yield* ContextSnapshot.read(f.db, f.id)).toEqual(before)
    // P2-1 owns the real return writer; this fixture isolates active-pointer versus historical-mark refusal.
    yield* f.db
      .update(ContextSessionTable)
      .set({ handover_id: null })
      .where(eq(ContextSessionTable.session_id, f.id))
      .run()
    expect((yield* f.commits.commit("icm", f.id, input)).ok).toBe(true)
  }),
)

it.effect("native loads suppress but retain the stored template and owner state", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const result = yield* f.commits.commit("icm", f.id, {
      base: (yield* f.store.session(f.id))!.revision,
      author: { kind: "operator" },
      records: [],
      labels: template,
      state: { version: 1, blob: { normalizationsAdoptedThrough: 7, importedCompanions: ["x"] } },
    })
    expect(result.ok).toBe(true)
    expect(yield* perform(f)).toBe("handed-over")
    expect((yield* f.store.session(f.id))!.template).toEqual(template)
    expect((yield* ContextView.view(f.db, f.id, { presented: true, boundary: "local" })).state).toEqual({
      version: 1,
      blob: { normalizationsAdoptedThrough: 7, importedCompanions: ["x"] },
    })
    expect((yield* SessionHistory.loadPresentedEntries(f.db, f.id, "local")).presentation).toBeUndefined()
    yield* f.db
      .update(ContextSessionTable)
      .set({ handover_id: null })
      .where(eq(ContextSessionTable.session_id, f.id))
      .run()
    const returned = yield* SessionHistory.loadPresentedEntries(f.db, f.id, "local")
    expect(returned.presentation!.labels.some((item) => item.text.includes("msg"))).toBe(true)
  }),
)

it.effect("native materialization agrees with the adopted C0 handover driver", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const shown = yield* SessionHistory.loadPresentedEntries(f.db, f.id, "local")
    const eventID = Event.ID.create()
    const model = materialize(shown.entries, { owner: "icm", seq: 100, eventID, model: ContextFixture.model })
    const native = ContextHandover.copies(shown.entries, eventID)
    expect(
      native.messages.map((message) => ({ ...Schema.encodeSync(SessionMessage.Info)(message), id: undefined })),
    ).toEqual(model.copies.map((row) => ({ ...Schema.encodeSync(SessionMessage.Info)(row.message), id: undefined })))
  }),
)

it.effect("all statistics branches exclude inline and split-part copies, including their range start", () =>
  Effect.gen(function* () {
    const user: SessionMessage.User = { id: id("stats-user"), type: "user", text: "real user", time: time(100) }
    const assistant: SessionMessage.Assistant = {
      id: id("stats-assistant"),
      type: "assistant",
      agent: ContextFixture.agent,
      model: ContextFixture.model,
      cost: Money.USD.make(2),
      tokens: usage,
      content: [
        {
          type: "tool",
          id: "stats-success",
          name: "read",
          state: { status: "completed", input: {}, content: [{ type: "text", text: "ok" }] },
          time: { ...time(200), completed: DateTime.makeUnsafe(210) },
        },
        {
          type: "tool",
          id: "stats-error",
          name: "edit",
          state: { status: "error", input: {}, error: { type: "tool", message: "failed" } },
          time: { ...time(200), completed: DateTime.makeUnsafe(220) },
        },
      ],
      time: { ...time(200), completed: DateTime.makeUnsafe(220) },
    }
    const f = yield* setup([
      { seq: 10, message: user },
      { seq: 20, message: assistant },
    ])
    const modes = ["none", "summary", "detail"] as const
    const baseline = yield* Effect.forEach(modes, (tools) => SessionStats.get({ to: 1000, tools }))
    expect(DateTime.toEpochMillis(baseline[0]!.range.from)).toBe(100)
    expect(baseline[1]!.tools).toMatchObject({ totals: { calls: 2, succeeded: 1, failed: 1, unfinished: 0 } })
    expect(yield* perform(f)).toBe("handed-over")
    const seq = yield* Bus.latestSequence(f.db, f.id)
    // Genuine handover copies are inline. Plant schema-valid historical copies with split parts and nonzero
    // usage so neither zeroed usage nor testing only one storage branch can make this exclusion oracle pass.
    yield* ContextFixture.rows(f.id, [
      {
        seq: seq + 1,
        message: { ...user, id: id("stats-user-copy"), time: time(50), metadata: { acf: { copyOf: user.id } } },
      },
      {
        seq: seq + 2,
        message: { ...assistant, id: id("stats-assistant-copy"), metadata: { acf: { copyOf: assistant.id } } },
      },
    ])
    expect(yield* Effect.forEach(modes, (tools) => SessionStats.get({ to: 1000, tools }))).toEqual(baseline)
  }),
)

it.effect("a recovered snapshot notice becomes text at its converter position, never copied notice authority", () =>
  Effect.gen(function* () {
    const f = yield* setup([
      {
        seq: 10,
        message: {
          id: id("recovered"),
          type: "assistant",
          agent: ContextFixture.agent,
          model: ContextFixture.model,
          content: [{ type: "text", text: "completed answer" }],
          snapshotCoverage: { status: "covered" },
          snapshotNotice: {
            scope: "s",
            episode: "e",
            fingerprint: "f",
            condition: "c",
            resumed: true,
            acknowledge: true,
            notice: "first",
            text: "old capture warning",
          },
          time: { ...time(10), completed: DateTime.makeUnsafe(11) },
        },
      },
    ])
    const before = yield* SessionHistory.loadPresentedEntries(f.db, f.id, "local")
    expect(yield* perform(f)).toBe("handed-over")
    const after = yield* SessionHistory.loadPresentedEntries(f.db, f.id, "local")
    const copy = after.entries.findIndex((row) => row.message.type === "assistant")
    expect(after.entries[copy]!.message).toMatchObject({ type: "assistant" })
    expect(after.entries[copy]!.message).not.toHaveProperty("snapshotNotice")
    expect(after.entries[copy + 1]!.message).toMatchObject({
      type: "synthetic",
      text: "[Snapshot] Capture is working again.",
      metadata: { acf: { copyOf: id("recovered") } },
    })
    expect(sent(after.entries.slice(1))).toEqual(sent(before.entries, before))
    expect(yield* lowered(after.entries.slice(1))).toEqual(yield* lowered(before.entries, before))
    expect(JSON.stringify(after.entries)).not.toContain("old capture warning")
  }),
)
