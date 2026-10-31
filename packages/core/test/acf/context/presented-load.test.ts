import { expect } from "bun:test"
import { DateTime, Effect } from "effect"
import { SQLiteDialect } from "drizzle-orm/sqlite-core"
import type { SQL } from "drizzle-orm"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { SessionMessage } from "@opencode/schema/session-message"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import type { ContextRecord, StoredRow } from "@opencode/plugin/effect/acf-context"
import { ContextLoad } from "@opencode/core/acf/context/load"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextStore } from "@opencode/core/acf/context/store"
import { ContextView } from "@opencode/core/acf/context/view"
import { Instructions } from "@opencode/core/instructions/index"
import { SessionHistory } from "@opencode/core/session/history"
import { InstructionState } from "@opencode/core/session/instruction-state"
import { testEffect } from "../../lib/effect"
import { fixtureRows, template } from "./suite"
import { graph, observe, project, read, seed as seedRows } from "./real-fixture"

const it = testEffect(graph)
const a = Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("a") })
const b = Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("b") })
const instructions = Instructions.combine([])
const seed = (rows: readonly StoredRow[]) =>
  Effect.gen(function* () {
    const host = yield* seedRows(rows)
    yield* InstructionState.prepare(host.db, host.bus, instructions, host.sessionID)
    return host
  })
const dialect = new SQLiteDialect()
const queries = (captured: SQL[]) => captured.map((query) => dialect.sqlToQuery(query))
const user = (id: string, seq: number, text: string): StoredRow => ({
  seq,
  message: { id: SessionMessage.ID.make(id), type: "user", text, time: { created: DateTime.makeUnsafe(0) } },
})
const target = SessionMessage.ID.make("msg_link_target")
const anchor = SessionMessage.ID.make("msg_link_anchor")

const rows = (): StoredRow[] => {
  const raw = fixtureRows()
  const tools = raw.find((row) => row.message.id === "msg_tools")!
  return [
    ...raw.filter((row) => ["msg_summary", "msg_between_system", "msg_native"].includes(row.message.id)),
    user(anchor, 60, "question\n<icm-id>msg0000</icm-id>"),
    { seq: 96, message: { ...tools.message, id: target } },
    user("msg_link_author", 100, "later input"),
  ].sort((left, right) => left.seq - right.seq)
}

const records = (): ContextRecord[] => [
  { kind: "carrier", id: "c", anchor, text: "compression carrier" },
  { kind: "omit", id: "o", intervals: [{ lo: 60, hi: 96 }], keep: [target], unit: "c" },
  {
    kind: "replace",
    id: "p",
    target: { messageID: target, callID: "c1" },
    field: "tool.output",
    value: "covered output",
    unit: "c",
  },
  { kind: "dropItem", id: "d", target: { messageID: target, callID: "c2" }, unit: "c" },
]

for (const stock of ["unenrolled", "released", "null-template"] as const) {
  it.effect(`default loaders are stock-equal: ${stock}`, () =>
    Effect.gen(function* () {
      const input = rows().map((row) =>
        row.message.id === target
          ? { ...row, message: { ...row.message, time: { created: row.message.time.created } } }
          : row,
      )
      const host = yield* seed(input)
      if (stock !== "unenrolled")
        yield* host.bus.publish(AcfContextEvent.Enrolled, {
          sessionID: host.sessionID,
          owner: "icm",
          api: 1,
          template: stock === "released" ? template : null,
        })
      if (stock === "released")
        yield* host.bus.publish(AcfContextEvent.Released, { sessionID: host.sessionID, owner: "icm" })
      for (const boundary of [a, b, "latest", "local"] as const) {
        const raw = yield* SessionHistory.messageEntries(host.db, host.sessionID, boundary)
        const expected = raw.map((row) => row.message)
        const captured: SQL[] = []
        const db = observe(host.db, captured)
        expect(yield* SessionHistory.loadPresented(db, host.sessionID, boundary)).toEqual(expected)
        expect(queries(captured).filter((query) => query.sql.includes('from "_acf_context_session"'))).toHaveLength(1)
        expect(
          queries(captured).filter((query) => /select.*\bbody\b.*from "_acf_context_record"/is.test(query.sql)),
        ).toHaveLength(0)
        if (stock !== "null-template")
          expect(queries(captured).some((query) => query.sql.includes('from "_acf_context_record"'))).toBe(false)
        const bundle = yield* SessionHistory.loadPresentedEntries(host.db, host.sessionID, boundary)
        expect(bundle.entries).toEqual(raw)
        expect(bundle.presentation).toBeUndefined()
        const runner = yield* SessionHistory.entriesForRunner(host.db, host.sessionID, instructions, boundary)
        expect(runner).toEqual({ initial: [], entries: [...raw] })
        const unsettled = expected.findIndex(
          (message) => message.type === "assistant" && message.time.completed === undefined,
        )
        expect(yield* SessionHistory.preview(host.db, host.sessionID, instructions, boundary)).toEqual({
          initial: [],
          messages: unsettled === -1 ? expected : expected.slice(0, unsettled),
          instructionUpdates: [],
        })
        expect(yield* ContextView.bodies(host.db, host.sessionID, undefined, { presented: true, boundary })).toEqual(
          expected,
        )
        const view = yield* ContextView.view(host.db, host.sessionID, { presented: true, boundary })
        expect(view.rows.map((row) => row.id)).toEqual(expected.map((message) => message.id))
      }
      expect(yield* ContextView.bodies(host.db, host.sessionID, [target], { presented: false })).toEqual(
        (yield* read(host)).filter((row) => row.message.id === target).map((row) => row.message),
      )
    }),
  )
}

it.effect("default template-only loads strip echoes, report stored state and keep selection raw", () =>
  Effect.gen(function* () {
    const host = yield* seed(rows())
    yield* host.bus.publish(AcfContextEvent.Enrolled, { sessionID: host.sessionID, owner: "icm", api: 1, template })
    const captured: SQL[] = []
    const shown = yield* SessionHistory.entriesForRunner(observe(host.db, captured), host.sessionID, instructions, b)
    expect(shown.entries.find((row) => row.message.id === anchor)?.message).toMatchObject({ text: "question\n" })
    expect(shown.presentation?.labels.length).toBeGreaterThan(0)
    expect(shown.presentation?.watermark).toBe(100)
    expect(shown.presentation?.revision).toBe((yield* ContextStore.session(host.db, host.sessionID))!.revision)
    expect(queries(captured).some((query) => query.sql.includes("SELECT m.* FROM"))).toBe(false)
    expect(queries(captured).some((query) => /select.*\bbody\b.*from "_acf_context_record"/is.test(query.sql))).toBe(
      false,
    )
    expect(
      (yield* SessionHistory.load(host.db, host.sessionID, b)).find((message) => message.id === anchor),
    ).toMatchObject({ text: "question\n<icm-id>msg0000</icm-id>" })
  }),
)

it.effect("real linked records apply before selection, by their stored carrier anchor on a model switch", () =>
  Effect.gen(function* () {
    const host = yield* seed(rows())
    yield* host.bus.publish(AcfContextEvent.Enrolled, {
      sessionID: host.sessionID,
      owner: "icm",
      api: 1,
      template: null,
    })
    expect((yield* project(host, { author: { kind: "operator" }, records: records() })).rejected).toEqual([])
    const metadata = yield* ContextStore.selections(host.db, host.sessionID)
    for (const id of ["o", "p", "d"])
      expect(metadata.find((record) => record.id === id)).toMatchObject({ unit: "c", anchorSeq: 60 })
    const captured: SQL[] = []
    const shown = yield* SessionHistory.entriesForRunner(observe(host.db, captured), host.sessionID, instructions, b)
    expect(queries(captured).filter((query) => query.sql.includes("SELECT m.* FROM"))).toHaveLength(1)
    expect(shown.entries.some((row) => row.message.id === anchor)).toBe(false)
    expect(shown.entries.some((row) => row.message.id === "ctx_c")).toBe(true)
    const rewritten = shown.entries.find((row) => row.message.id === target)?.message
    expect(rewritten?.type).toBe("assistant")
    if (rewritten?.type !== "assistant") throw new Error("missing assistant")
    expect(rewritten.content.some((item) => item.type === "tool" && item.id === "c2")).toBe(false)
    expect(rewritten.content.find((item) => item.type === "tool" && item.id === "c1")).toMatchObject({
      state: { content: [{ type: "text", text: "covered output" }] },
    })
    const view = yield* ContextView.view(host.db, host.sessionID, { presented: true, boundary: b })
    expect(view.population).toEqual(shown.presentation?.population)
    expect(view.rows.map((row) => row.id)).toEqual(shown.entries.map((row) => row.message.id))
    expect(view.rows.find((row) => row.id === "ctx_c")?.ordinal).toBeUndefined()
    const switched: SQL[] = []
    const actual = yield* SessionHistory.loadPresented(observe(host.db, switched), host.sessionID, a)
    expect(actual).toEqual(yield* SessionHistory.load(host.db, host.sessionID, a))
    expect(queries(switched).some((query) => /select.*\bbody\b.*from "_acf_context_record"/is.test(query.sql))).toBe(
      false,
    )
    const preview = yield* SessionHistory.preview(host.db, host.sessionID, instructions, b)
    expect(preview.messages).toEqual(shown.entries.map((row) => row.message))
    expect(yield* ContextView.bodies(host.db, host.sessionID, [target], { presented: true, boundary: b })).toEqual([
      rewritten,
    ])
    expect(yield* ContextView.bodies(host.db, host.sessionID, [anchor], { presented: true, boundary: b })).toEqual([])
    expect((yield* ContextView.bodies(host.db, host.sessionID, [target], { presented: false }))[0]).toEqual(
      rows().find((row) => row.message.id === target)!.message,
    )
    const full: SQL[] = []
    const detailed = yield* ContextView.view(observe(host.db, full), host.sessionID, {
      presented: true,
      boundary: b,
      bodies: true,
    })
    expect(detailed.records.find((record) => record.id === "o")?.record).toEqual(records()[1])
    expect(
      detailed.records.some(
        (record) => "entry" in record || "owner" in record || "omission" in record || "commitOrdinal" in record,
      ),
    ).toBe(false)
    expect(queries(full).filter((query) => query.sql.includes('from "_acf_context_record"'))).toHaveLength(1)
  }),
)

it.effect("structural masks never revive an earlier unit when its superseder is outside the boundary", () =>
  Effect.gen(function* () {
    const host = yield* seed(rows())
    yield* host.bus.publish(AcfContextEvent.Enrolled, {
      sessionID: host.sessionID,
      owner: "icm",
      api: 1,
      template: null,
    })
    expect(
      (yield* project(host, {
        author: { kind: "operator" },
        records: [
          { kind: "carrier", id: "p", anchor: target, text: "old compression" },
          { kind: "omit", id: "po", intervals: [{ lo: 96, hi: 96 }], unit: "p" },
        ],
      })).rejected,
    ).toEqual([])
    expect(
      (yield* project(host, {
        author: { kind: "operator" },
        supersede: [{ by: "u", ids: ["p", "po"] }],
        records: [
          { kind: "carrier", id: "u", anchor, text: "consuming compression" },
          { kind: "omit", id: "uo", intervals: [{ lo: 60, hi: 96 }], unit: "u" },
        ],
      })).rejected,
    ).toEqual([])
    const metadata = yield* ContextStore.selections(host.db, host.sessionID)
    expect(
      metadata
        .filter((record) => record.masked)
        .map((record) => record.id)
        .sort(),
    ).toEqual(["p", "po"])
    expect(yield* SessionHistory.loadPresented(host.db, host.sessionID, a)).toEqual(
      yield* SessionHistory.load(host.db, host.sessionID, a),
    )
    const shown = yield* SessionHistory.loadPresented(host.db, host.sessionID, b)
    expect(shown.some((message) => message.id === target || message.id === "ctx_p")).toBe(false)
    expect(shown.some((message) => message.id === "ctx_u")).toBe(true)
  }),
)

it.effect("selected-body loads include hideCarrier; owner hiding leaves the linked omissions and updates active", () =>
  Effect.gen(function* () {
    const host = yield* seed(rows())
    yield* host.bus.publish(AcfContextEvent.Enrolled, {
      sessionID: host.sessionID,
      owner: "icm",
      api: 1,
      template: null,
    })
    expect((yield* project(host, { author: { kind: "operator" }, records: records() })).rejected).toEqual([])
    expect(
      (yield* project(host, {
        author: { kind: "operator" },
        records: [{ kind: "hideCarrier", id: "h", carrier: "c" }],
      })).rejected,
    ).toEqual([])
    const captured: SQL[] = []
    const shown = yield* SessionHistory.loadPresented(observe(host.db, captured), host.sessionID, b)
    expect(shown.some((message) => message.id === "ctx_c" || message.id === anchor)).toBe(false)
    expect(
      queries(captured).find((query) => /select.*\bbody\b.*from "_acf_context_record"/is.test(query.sql))?.params,
    ).toContain("h")
  }),
)

it.effect("the enrollment call receives the serving ref once and its returned state avoids a second PK lookup", () =>
  Effect.gen(function* () {
    const host = yield* seed(rows())
    yield* host.bus.publish(AcfContextEvent.Enrolled, { sessionID: host.sessionID, owner: "icm", api: 1, template })
    const state = (yield* ContextStore.session(host.db, host.sessionID))!
    const owners = yield* ContextOwners.make()
    const calls: ContextOwners.EnrollmentInput[] = []
    const input = { sessionID: host.sessionID, agent: Agent.ID.make("build"), model: b }
    const captured: SQL[] = []
    const db = observe(host.db, captured)
    const shown = yield* SessionHistory.entriesForRunner(
      db,
      host.sessionID,
      instructions,
      b,
      ContextLoad.enroll(db, input),
    ).pipe(
      Effect.provideService(ContextOwners.Service, {
        ...owners,
        enroll: (request) =>
          Effect.sync(() => {
            calls.push(request)
            return state
          }),
      }),
    )
    expect(calls).toEqual([input])
    expect(shown.presentation?.revision).toBe(state.revision)
    expect(queries(captured).some((query) => query.sql.includes('from "_acf_context_session"'))).toBe(false)
    yield* SessionHistory.entriesForRunner(
      db,
      host.sessionID,
      instructions,
      a,
      ContextLoad.enroll(db, { ...input, model: a }),
    ).pipe(
      Effect.provideService(ContextOwners.Service, {
        ...owners,
        enroll: (request) =>
          Effect.sync(() => {
            calls.push(request)
            return state
          }),
      }),
    )
    expect(calls.map((call) => call.model)).toEqual([b, a])
  }),
)

it.effect("the default presented loader reports the stored watermark even when the newest raw row is omitted", () =>
  Effect.gen(function* () {
    const host = yield* seed(rows())
    yield* host.bus.publish(AcfContextEvent.Enrolled, {
      sessionID: host.sessionID,
      owner: "icm",
      api: 1,
      template: null,
    })
    expect(
      (yield* project(host, {
        author: { kind: "operator" },
        records: [{ kind: "omit", id: "tail", intervals: [{ lo: 100, hi: 100 }] }],
      })).rejected,
    ).toEqual([])
    const shown = yield* SessionHistory.entriesForRunner(host.db, host.sessionID, instructions, b)
    expect(shown.entries.some((row) => row.seq === 100)).toBe(false)
    expect(Math.max(...shown.entries.map((row) => row.seq))).toBe(96)
    expect(shown.presentation?.watermark).toBe(100)
    expect(shown.presentation?.tailSeq).toBe(100)
  }),
)
