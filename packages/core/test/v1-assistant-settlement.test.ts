import { describe, expect, test } from "bun:test"
import { DateTime, Effect, Schema } from "effect"
import { sql } from "drizzle-orm"
import path from "node:path"
import { Model } from "@opencode/schema/model"
import { userOnly } from "@opencode/plugin/effect/acf-context"
import { settled, validate } from "../src/acf/context/validate"
import { Database } from "../src/database/database"
import { V1Migration } from "../src/database/v1-migration"
import { Session } from "../src/session"
import { SessionMessage } from "../src/session/message"
import { toLLMMessagesWithSources } from "../src/session/runner/to-llm-message"
import { V1Database } from "./fixture/v1-database"
import { V1History } from "./fixture/v1-history"
import { tmpdir } from "./fixture/tmpdir"

function fixture(later = true, overrides: Record<string, unknown> = {}) {
  const messages = [
    V1History.user("msg_prompt", 1_000),
    {
      ...V1History.assistant("msg_interrupted", 2_000, {
        time: { created: 2_000 },
        finish: undefined,
        snapshotCoverage: { status: "pending" },
        ...overrides,
      }),
      time_updated: 3_456,
    },
    ...(later ? [V1History.user("msg_later", 4_000)] : []),
  ]
  const parts = [
    V1History.part("01_text", "msg_interrupted", {
      type: "text",
      text: "Text before interruption",
      metadata: { anthropic: { cacheControl: { type: "ephemeral" } } },
    }),
    V1History.part("02_reasoning", "msg_interrupted", {
      type: "reasoning",
      text: "Completed reasoning before interruption",
      time: { start: 2_001, end: 2_002 },
      metadata: { anthropic: { signature: "synthetic-qav-signature" } },
    }),
    V1History.part("03_tool", "msg_interrupted", {
      type: "tool",
      tool: "qav_fixture",
      callID: "call_qav",
      state: { status: "running", input: { query: "fixture" }, title: "Fixture", time: { start: 2_003 } },
    }),
  ]
  return { messages, parts }
}

function interrupted(messages: readonly SessionMessage.Info[]) {
  const message = messages.find((message) => message.id === "msg_interrupted")
  if (message?.type !== "assistant") throw new Error("Missing imported assistant")
  return message
}

const time = (message: SessionMessage.Assistant) => ({
  created: DateTime.toEpochMillis(message.time.created),
  ...(message.time.completed === undefined ? {} : { completed: DateTime.toEpochMillis(message.time.completed) }),
})

function record(messages: readonly SessionMessage.Info[]) {
  return validate(
    {
      base: 0,
      author: { kind: "import", anchor: interrupted(messages).id },
      records: [{ kind: "omit", id: "historical", intervals: [{ lo: 1, hi: 1 }] }],
      groups: [{ author: { legacy: "own-row" }, records: ["historical"] }],
    },
    {
      rows: messages.map((message, seq) => ({ message, seq })),
      entries: [],
      owner: "icm",
      newest: messages.length - 1,
      goals: [],
      commits: 0,
    },
  )
}

describe("CP106 Q-AV historical assistant settlement", () => {
  test("settles only completion to the stored update time and records content-free provenance", () => {
    const source = fixture()
    const result = V1History.transform(source.messages.toReversed(), source.parts)
    const message = interrupted(result.decoded)
    expect(time(message)).toEqual({ created: 2_000, completed: 3_456 })
    expect(message.error).toBeUndefined()
    expect(message.metadata).toEqual({ snapshotLegacy: { status: "pending" }, acf: { importedV1: true } })
    expect(message.content.find((item) => item.type === "tool")).toMatchObject({
      state: { status: "error", error: { type: "tool.interrupted" } },
    })
    expect(result.messages.map((row) => [row.id, row.seq])).toEqual([
      ["msg_prompt", 0],
      ["msg_interrupted", 1],
      ["msg_later", 2],
    ])
    expect(result.report.counts["assistant-interrupted-settled"]).toBe(1)
    expect(result.report.examples).toContainEqual({
      reason: "assistant-interrupted-settled",
      messageID: "msg_interrupted",
    })
  })

  test("Core accepts a historical record; withdrawing only completion restores not-settled", () => {
    const source = fixture()
    const result = V1History.transform(source.messages, source.parts)
    expect(settled(interrupted(result.decoded))).toBe(true)
    expect(record(result.decoded).rejected).toEqual([])
    expect(record(result.decoded).records.map((entry) => entry.record.id)).toEqual(["historical"])
    const previous = result.decoded.map((message) =>
      message.id === "msg_interrupted" ? { ...message, time: { created: message.time.created } } : message,
    )
    expect(settled(interrupted(previous))).toBe(false)
    expect(record(previous).rejected).toEqual([{ code: "not-settled", record: "historical" }])
  })

  test("a later ignored-only receipt also settles the newest non-note assistant under the specified rule", () => {
    const source = fixture(false)
    const result = V1History.transform(
      [...source.messages, V1History.user("msg_receipt", 4_000)],
      [...source.parts, V1History.part("receipt", "msg_receipt", { type: "text", text: "ICM receipt", ignored: true })],
    )
    expect(userOnly(result.decoded.at(-1)!)).toBe(true)
    expect(time(interrupted(result.decoded))).toEqual({ created: 2_000, completed: 3_456 })
    expect(settled(interrupted(result.decoded))).toBe(true)
    expect(record(result.decoded).rejected).toEqual([])
    expect(result.report.counts["assistant-interrupted-settled"]).toBe(1)
  })

  test.each([
    V1History.primary,
    V1History.fallback,
    Schema.decodeUnknownSync(Model.Ref)({ providerID: "openai", id: "other", variant: "default" }),
  ])("completion alone preserves lowering bytes on $providerID/$id", (model) => {
    const source = fixture()
    const result = V1History.transform(source.messages, source.parts)
    const previous = result.decoded.map((message) =>
      message.id === "msg_interrupted" ? { ...message, time: { created: message.time.created } } : message,
    )
    const current = JSON.stringify(toLLMMessagesWithSources(result.decoded, model))
    const original = JSON.stringify(toLLMMessagesWithSources(previous, model))
    expect(Buffer.from(current)).toEqual(Buffer.from(original))
    expect(current).toContain("Completed reasoning before interruption")
    expect(current).toContain("tool.interrupted")
    if (model.id === V1History.primary.id) expect(current).toContain("synthetic-qav-signature")
  })

  test("adding an abort error would fail the rendering control", () => {
    const source = fixture()
    const result = V1History.transform(source.messages, source.parts)
    const aborted = result.decoded.map((message) =>
      message.id === "msg_interrupted"
        ? { ...message, error: { type: "aborted", message: "Step interrupted" } }
        : message,
    )
    const current = JSON.stringify(toLLMMessagesWithSources(result.decoded, V1History.primary))
    const changed = JSON.stringify(toLLMMessagesWithSources(aborted, V1History.primary))
    expect(changed).not.toBe(current)
    expect(changed).not.toContain("Completed reasoning before interruption")
    expect(changed).not.toContain("synthetic-qav-signature")
  })

  test("the newest unfinished assistant has no later row and remains unsettled", () => {
    const source = fixture(false)
    const result = V1History.transform(source.messages, source.parts)
    expect(time(interrupted(result.decoded))).toEqual({ created: 2_000 })
    expect(interrupted(result.decoded).error).toBeUndefined()
    expect(settled(interrupted(result.decoded))).toBe(false)
    expect(result.report.counts["assistant-interrupted-settled"]).toBeUndefined()
  })

  test("an existing error remains unchanged even with a later row", () => {
    const source = fixture(true, { error: { name: "MessageAbortedError", data: { message: "Existing source abort" } } })
    const result = V1History.transform(source.messages, source.parts)
    const message = interrupted(result.decoded)
    expect(time(message)).toEqual({ created: 2_000 })
    expect(message.error).toEqual({ type: "aborted", message: "Step interrupted" })
    expect(message.metadata).toEqual({
      snapshotLegacy: { status: "pending" },
      v1_abort: "Existing source abort",
      acf: { importedV1: true },
    })
    expect(result.report.counts["assistant-interrupted-settled"]).toBeUndefined()
  })

  test("an already completed row keeps the existing update-time conversion, including a zero source timestamp", () => {
    const source = fixture(true, { time: { created: 2_000, completed: 0 } })
    const result = V1History.transform(source.messages, source.parts)
    expect(time(interrupted(result.decoded))).toEqual({ created: 2_000, completed: 3_456 })
    expect(result.report.counts["assistant-interrupted-settled"]).toBeUndefined()
  })

  test("real database import, reopen and fork preserve the settled target; withdrawal excludes it from a fork", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "legacy.sqlite")
    await V1Database.build(file, tmp.path, [{ session: V1History.session(), ...fixture() }])
    await V1Database.run(
      file,
      tmp.path,
      Effect.gen(function* () {
        yield* V1Migration.run()
      }),
    )
    await V1Database.run(
      file,
      tmp.path,
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const messages = yield* sessions.messages({ sessionID: V1History.session().id, order: "asc" })
        expect(time(interrupted(messages))).toEqual({ created: 2_000, completed: 3_456 })
        expect(settled(interrupted(messages))).toBe(true)
        expect(record(messages).rejected).toEqual([])
        const fork = yield* sessions.fork({ sessionID: V1History.session().id })
        const copied = yield* sessions.messages({ sessionID: fork.id, order: "asc" })
        const assistant = copied.filter((message) => message.type === "assistant")
        expect(assistant).toHaveLength(1)
        expect(time(assistant[0]!)).toEqual({ created: 2_000, completed: 3_456 })
        expect(assistant[0]!.content).toEqual(interrupted(messages).content)
        // Counterfactual old-import data in this disposable database; no production projector is changed.
        const db = (yield* Database.Service).db
        yield* db.run(
          sql`UPDATE session_message SET data = json_remove(data, '$.time.completed') WHERE id = 'msg_interrupted'`,
        )
        const previous = yield* sessions.fork({ sessionID: V1History.session().id })
        const omitted = yield* sessions.messages({ sessionID: previous.id, order: "asc" })
        expect(omitted.filter((message) => message.type === "assistant")).toEqual([])
      }),
    )
  })
})
