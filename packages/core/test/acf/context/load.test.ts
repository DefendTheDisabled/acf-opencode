import { expect } from "bun:test"
import type { SQL } from "drizzle-orm"
import { SQLiteDialect } from "drizzle-orm/sqlite-core"
import { Effect } from "effect"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import type { ContextRecord } from "@opencode/plugin/effect/acf-context"
import { ContextLoad } from "@opencode/core/acf/context/load"
import { ContextStore } from "@opencode/core/acf/context/store"
import { ContextPopulation } from "@opencode/core/acf/context/population"
import { SessionHistory } from "@opencode/core/session/history"
import { present } from "@opencode/core/acf/context/present"
import { contains } from "@opencode/core/acf/context/intervals"
import { testEffect } from "../../lib/effect"
import { fixtureRows, template } from "./suite"
import { graph, observe, seed } from "./real-fixture"

const it = testEffect(graph)
const b = Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("b") })

// Fixture-only bridge until M1a supplies committed selection metadata. Production never reads bodies to select.
const metadata = Effect.fn(function* (host: Effect.Success<ReturnType<typeof seed>>) {
  const records = yield* ContextStore.records(host.db, host.sessionID, { bodies: true, unretired: true })
  return records.map((entry): ContextLoad.Metadata => {
    if (entry.kind !== "omit") return { ...entry, kind: entry.kind, omission: undefined }
    if (entry.entry?.effective.kind !== "omit") throw new Error("missing fixture omit")
    return {
      ...entry,
      kind: "omit",
      omission: {
        intervals: entry.entry.effective.intervals,
        keep: (entry.entry.effective.keep ?? []).flatMap((id) =>
          host.rows.filter((row) => row.message.id === id).map((row) => row.seq),
        ),
      },
    }
  })
})
const commit = Effect.fn(function* (host: Effect.Success<ReturnType<typeof seed>>, records: readonly ContextRecord[]) {
  const state = (yield* ContextStore.session(host.db, host.sessionID))!
  const author = host.rows.reduce((left, right) => (left.seq > right.seq ? left : right))
  yield* host.bus.publish(AcfContextEvent.Committed, {
    sessionID: host.sessionID,
    owner: "icm",
    base: state.revision,
    author: { kind: "operator", messageID: author.message.id, seq: author.seq },
    records: records.map((record) => {
      const anchor = record.kind === "carrier" ? host.rows.find((row) => row.message.id === record.anchor) : undefined
      return {
        id: record.id,
        kind: record.kind,
        body: record,
        targets:
          record.kind === "omit"
            ? host.rows.filter((row) => contains(record.intervals, row.seq)).map((row) => row.message.id)
            : record.kind === "carrier"
              ? [record.anchor]
              : record.kind === "replace" || record.kind === "dropItem"
                ? [record.target.messageID]
                : [],
        authorMessageID: author.message.id,
        authorSeq: author.seq,
        anchorSeq: anchor?.seq,
        anchorTime: anchor?.message.time.created,
      }
    }),
    retire: [],
    closure: [],
    supersede: [],
    normalized: [],
  })
})

it.effect("source on real history: shown-only rows precede parts, present agrees with C0, watermark stays stored", () =>
  Effect.gen(function* () {
    const rows = fixtureRows().filter((row) =>
      ["msg_user", "msg_text", "msg_tools", "msg_tail"].includes(row.message.id),
    )
    const host = yield* seed(rows)
    yield* host.bus.publish(AcfContextEvent.Enrolled, { sessionID: host.sessionID, owner: "icm", api: 1, template })
    yield* commit(host, [
      {
        id: "o",
        kind: "omit",
        intervals: [
          { lo: 1, hi: 2 },
          { lo: rows.at(-1)!.seq, hi: rows.at(-1)!.seq },
        ],
      },
      { id: "c", kind: "carrier", anchor: rows[0]!.message.id, text: "summary <icm-id>b1</icm-id>" },
    ])
    const state = (yield* ContextStore.session(host.db, host.sessionID))!
    const queries: SQL[] = []
    const db = observe(host.db, queries)
    const built = yield* ContextLoad.build(db, host.sessionID, state, yield* metadata(host))
    const selected = yield* SessionHistory.messageEntries(db, host.sessionID, "latest", undefined, built.source)
    const result = yield* built.render(selected)
    const statements = queries.map((query) => new SQLiteDialect().sqlToQuery(query))
    const parts = statements.filter((query) => /from\s+"session_part"/i.test(query.sql))
    expect(parts).toHaveLength(1)
    expect(parts[0]!.params).toEqual(["msg_tools"])
    expect(statements.findIndex((query) => query.sql.includes("CROSS JOIN session_message"))).toBeLessThan(
      statements.indexOf(parts[0]!),
    )
    const control: SQL[] = []
    const raw = yield* SessionHistory.messageEntries(observe(host.db, control), host.sessionID, "latest")
    const controlParts = control
      .map((query) => new SQLiteDialect().sqlToQuery(query))
      .filter((query) => /from\s+"session_part"/i.test(query.sql))
    expect(controlParts).toHaveLength(1)
    expect(controlParts[0]!.params).toEqual(["msg_text", "msg_tools", "msg_tail"])
    const all = (yield* ContextStore.records(host.db, host.sessionID, { bodies: true })).map((row) => row.entry!)
    expect(result.entries).toEqual(present(raw, all, { template }))
    expect(result.entries.some((row) => row.message.id === "ctx_c")).toBe(true)
    expect(selected.map((row) => String(row.message.id))).toEqual(["msg_tools"])
    expect(result.presentation.watermark).toBe(rows.at(-1)!.seq)
    expect(Math.max(...selected.map((row) => row.seq))).toBeLessThan(result.presentation.watermark)
  }),
)

it.effect("source presents the kept slice, and its effective population agrees with the metadata view", () =>
  Effect.gen(function* () {
    const ids = ["msg_kept", "msg_summary", "msg_between_system", "msg_between", "msg_native", "msg_appended"]
    const host = yield* seed(fixtureRows().filter((row) => ids.includes(row.message.id)))
    yield* host.bus.publish(AcfContextEvent.Enrolled, { sessionID: host.sessionID, owner: "icm", api: 1, template })
    yield* commit(host, [
      {
        id: "c",
        kind: "carrier",
        anchor: host.rows.find((row) => row.message.id === "msg_kept")!.message.id,
        text: "kept carrier",
      },
    ])
    const state = (yield* ContextStore.session(host.db, host.sessionID))!
    const built = yield* ContextLoad.build(host.db, host.sessionID, state, yield* metadata(host))
    const selected = yield* SessionHistory.messageEntries(host.db, host.sessionID, b, undefined, built.source)
    const result = yield* built.render(selected)
    const summary = result.entries[0]!.message
    expect(summary.type).toBe("compaction")
    expect(summary.metadata?.recent).toBe("[Synthetic context]: kept carrier\n\n[Synthetic context]: kept ")
    expect(result.presentation.population).toEqual(
      (yield* ContextPopulation.select(host.db, host.sessionID, b)).population,
    )
    expect(result.presentation.population).toEqual({ boundary: 40, kept: { from: 35, to: 40 }, skipped: [50, 90] })
    expect(result.entries.some((row) => row.message.id === "ctx_c")).toBe(false)
  }),
)

it.effect("template-only source leaves selection raw, but still strips and labels", () =>
  Effect.gen(function* () {
    const host = yield* seed(fixtureRows().filter((row) => ["msg_user", "msg_text"].includes(row.message.id)))
    yield* host.bus.publish(AcfContextEvent.Enrolled, { sessionID: host.sessionID, owner: "icm", api: 1, template })
    const state = (yield* ContextStore.session(host.db, host.sessionID))!
    const built = yield* ContextLoad.build(host.db, host.sessionID, state, [])
    expect(built.source.rows).toBeUndefined()
    const raw = yield* SessionHistory.messageEntries(host.db, host.sessionID, "latest")
    const selected = yield* SessionHistory.messageEntries(host.db, host.sessionID, "latest", undefined, built.source)
    expect(selected).toEqual(raw)
    const result = yield* built.render(selected)
    expect(result.presentation.labels).toHaveLength(2)
    expect(JSON.stringify(result.entries)).not.toContain("<icm-id>msg")
    const stock = yield* ContextLoad.build(host.db, host.sessionID, { ...state, template: null }, [])
    const unchanged = yield* stock.render(selected)
    expect(unchanged.entries).toEqual([...raw])
    expect(unchanged.presentation.labels).toEqual([])
  }),
)

it.effect("stored watermark includes the in-flight assistant, while the author tail excludes it", () =>
  Effect.gen(function* () {
    const rows = fixtureRows()
      .filter((row) => ["msg_tools", "msg_tail"].includes(row.message.id))
      .map((row) =>
        row.message.id === "msg_tail"
          ? { ...row, message: { ...row.message, time: { created: row.message.time.created } } }
          : row,
      )
    const host = yield* seed(rows)
    yield* host.bus.publish(AcfContextEvent.Enrolled, {
      sessionID: host.sessionID,
      owner: "icm",
      api: 1,
      template: null,
    })
    const state = (yield* ContextStore.session(host.db, host.sessionID))!
    const built = yield* ContextLoad.build(host.db, host.sessionID, state, [])
    const selected = yield* SessionHistory.messageEntries(host.db, host.sessionID, "latest", undefined, built.source)
    const result = yield* built.render(selected)
    expect(result.presentation.watermark).toBe(rows.find((row) => row.message.id === "msg_tail")!.seq)
    expect(result.presentation.tailSeq).toBe(rows.find((row) => row.message.id === "msg_tools")!.seq)
  }),
)
