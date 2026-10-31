import { expect } from "bun:test"
import { DateTime, Effect } from "effect"
import type { SQL } from "drizzle-orm"
import { SQLiteDialect } from "drizzle-orm/sqlite-core"
import { SessionMessage } from "@opencode/schema/session-message"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { ContextKept } from "@opencode/core/acf/context/kept"
import { SessionHistory } from "@opencode/core/session/history"
import type { ContextRecord, StoredRow } from "@opencode/plugin/effect/acf-context"
import { lineage } from "@opencode/core/acf/context/present"
import { testEffect } from "../../lib/effect"
import { graph, observe, project, seed } from "./real-fixture"
import { fixtureRows } from "./suite"

const it = testEffect(graph)
const dialect = new SQLiteDialect()
const anchor = SessionMessage.ID.make("msg_anchor")
const kept = SessionMessage.ID.make("msg_kept")
const later = SessionMessage.ID.make("msg_later")
const user = (id: string, seq: number): StoredRow => ({
  seq,
  message: { id: SessionMessage.ID.make(id), type: "user", text: id, time: { created: DateTime.makeUnsafe(0) } },
})
const ids = (shown: SessionHistory.Presented) => shown.entries.map((row) => row.message.id)
const setup = Effect.fn(function* (linked = true, hi = 20) {
  const host = yield* seed([
    user("msg_before", 1),
    user(anchor, 10),
    user("msg_target", 12),
    user(kept, 15),
    user(later, 25),
  ])
  yield* host.bus.publish(AcfContextEvent.Enrolled, { sessionID: host.sessionID, owner: "icm", api: 1, template: null })
  expect(
    (yield* project(host, {
      author: { kind: "operator" },
      records: [
        { kind: "carrier", id: "c", anchor, text: "summary" },
        {
          kind: "omit",
          id: "o",
          intervals: [{ lo: 10, hi }],
          keep: hi >= 25 ? [kept, later] : [kept],
          ...(linked ? { unit: "c" } : {}),
        },
      ],
    })).rejected,
  ).toEqual([])
  const shown = yield* SessionHistory.loadPresentedEntries(host.db, host.sessionID, "local")
  return { ...host, shown, facts: shown.presentation!.kept }
})

for (const carrier of [true, false])
  it.effect(`D26 metadata cut uses its stored anchor and actual presented rank (carrier=${carrier})`, () =>
    Effect.gen(function* () {
      const host = yield* setup()
      const first = host.shown.entries.find((row) => row.message.id === (carrier ? "ctx_c" : kept))!.message
      const queries: SQL[] = []
      expect(
        yield* ContextKept.cut(observe(host.db, queries), host.sessionID, first, ids(host.shown), host.facts),
      ).toEqual({
        keepID: anchor,
        cutID: "ctx_c",
        candidates: carrier ? 1 : 2,
      })
      expect(queries).toEqual([])
      if (carrier) return
      expect(yield* ContextKept.cut(host.db, host.sessionID, first, ids(host.shown))).toEqual({
        keepID: kept,
        cutID: kept,
        candidates: 0,
      })
    }),
  )

it.effect("D26 k0 already valid builds only the first candidate and never moves to an earlier anchor", () =>
  Effect.gen(function* () {
    const host = yield* setup()
    const first = host.shown.entries.find((row) => row.message.id === later)!.message
    const queries: SQL[] = []
    expect(
      yield* ContextKept.cut(observe(host.db, queries), host.sessionID, first, ids(host.shown), host.facts),
    ).toEqual({
      keepID: later,
      cutID: later,
      candidates: 1,
    })
    expect(queries).toEqual([])
  }),
)

it.effect("D26 no unit-linked records pays no lineage builds or metadata lookups", () =>
  Effect.gen(function* () {
    const host = yield* setup(false)
    const first = host.shown.entries.find((row) => row.message.id === kept)!.message
    const queries: SQL[] = []
    expect(
      yield* ContextKept.cut(observe(host.db, queries), host.sessionID, first, ids(host.shown), host.facts),
    ).toEqual({
      keepID: kept,
      cutID: kept,
      candidates: 0,
    })
    expect(queries).toEqual([])
  }),
)

it.effect("D26 no chosen kept tail takes the whole request without a lineage build", () =>
  Effect.gen(function* () {
    const host = yield* setup()
    const queries: SQL[] = []
    expect(
      yield* ContextKept.cut(observe(host.db, queries), host.sessionID, undefined, ids(host.shown), host.facts),
    ).toEqual({
      keepID: undefined,
      cutID: undefined,
      candidates: 0,
    })
    expect(queries).toEqual([])
  }),
)

it.effect("D26 chosen stored anchor with no remaining presented tail returns no request cut", () =>
  Effect.gen(function* () {
    const host = yield* setup()
    const first = host.shown.entries.find((row) => row.message.id === "ctx_c")!.message
    expect(
      yield* ContextKept.cut(host.db, host.sessionID, first, ids(host.shown), {
        ...host.facts,
        seqs: new Map([...host.facts.seqs].filter((row) => row[1] < 10)),
      }),
    ).toEqual({ keepID: anchor, cutID: undefined, candidates: 1 })
  }),
)

it.effect("D26 never descends below the main boundary for a unit active only in the old kept population", () =>
  Effect.gen(function* () {
    const host = yield* setup(true, 25)
    const first = host.shown.entries.find((row) => row.message.id === later)!.message
    const main = { lo: 21, hi: Number.MAX_SAFE_INTEGER }
    const range = { lo: 10, hi: 20 }
    const facts = {
      ...host.facts,
      windows: {
        main: { population: main, index: lineage(host.facts.records, main) },
        kept: { population: range, index: lineage(host.facts.records, range) },
      },
    }
    const queries: SQL[] = []
    expect(yield* ContextKept.cut(observe(host.db, queries), host.sessionID, first, ids(host.shown), facts)).toEqual({
      keepID: undefined,
      cutID: undefined,
      candidates: 1,
    })
    expect(queries).toEqual([])
  }),
)

for (const first of ["z", "a"] as const)
  it.effect(`D26 same-anchor cut follows actual presented order (${first})`, () =>
    Effect.gen(function* () {
      const host = yield* seed([user(anchor, 10), user(kept, 15), user(later, 25)])
      yield* host.bus.publish(AcfContextEvent.Enrolled, {
        sessionID: host.sessionID,
        owner: "icm",
        api: 1,
        template: null,
      })
      for (const id of first === "z" ? ["z", "a"] : ["a", "z"]) {
        const records: ContextRecord[] = [
          { kind: "carrier", id, anchor, text: `carrier ${id}` },
          { kind: "omit", id: `omit_${id}`, intervals: [{ lo: 10, hi: 20 }], keep: [kept], unit: id },
        ]
        expect((yield* project(host, { author: { kind: "operator" }, records })).rejected).toEqual([])
      }
      const shown = yield* SessionHistory.loadPresentedEntries(host.db, host.sessionID, "local")
      const message = shown.entries.find((row) => row.message.id === kept)!.message
      expect(yield* ContextKept.cut(host.db, host.sessionID, message, ids(shown), shown.presentation!.kept)).toEqual({
        keepID: anchor,
        cutID: `ctx_${first}`,
        candidates: 2,
      })
    }),
  )

for (const kind of ["replace", "dropItem"] as const)
  it.effect(`D26 checks a unit-linked ${kind} target even when its body is not selected`, () =>
    Effect.gen(function* () {
      const target = SessionMessage.ID.make("msg_target")
      const tools = fixtureRows().find((row) => row.message.id === "msg_tools")!
      const host = yield* seed([
        user(anchor, 10),
        user(kept, 15),
        { seq: 16, message: { ...tools.message, id: target } },
        user(later, 25),
      ])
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
            { kind: "carrier", id: "c", anchor, text: "summary" },
            kind === "replace"
              ? {
                  kind,
                  id: "r",
                  target: { messageID: target, callID: "c1" },
                  field: "tool.output",
                  value: "replacement",
                  unit: "c",
                }
              : { kind, id: "r", target: { messageID: target, callID: "c1" }, unit: "c" },
            { kind: "omit", id: "independent", intervals: [{ lo: 16, hi: 16 }] },
          ],
        })).rejected,
      ).toEqual([])
      const shown = yield* SessionHistory.loadPresentedEntries(host.db, host.sessionID, "local")
      expect(shown.entries.some((row) => row.message.id === target)).toBe(false)
      const queries: SQL[] = []
      const message = shown.entries.find((row) => row.message.id === kept)!.message
      expect(
        yield* ContextKept.cut(
          observe(host.db, queries),
          host.sessionID,
          message,
          ids(shown),
          shown.presentation!.kept,
        ),
      ).toEqual({
        keepID: anchor,
        cutID: "ctx_c",
        candidates: 2,
      })
      expect(queries).toHaveLength(1)
      expect(dialect.sqlToQuery(queries[0]!).sql).toMatch(/^select "id", "seq" from "session_message"/)
      expect(dialect.sqlToQuery(queries[0]!).sql).not.toMatch(/\b(data|body|session_part)\b/)
    }),
  )

it.effect("D26 missing stored anchors fall back to a whole-request summary instead of dying", () =>
  Effect.gen(function* () {
    const host = yield* setup()
    const first = {
      id: "ctx_missing" as const,
      type: "synthetic" as const,
      text: "missing",
      time: { created: DateTime.makeUnsafe(0) },
    }
    const queries: SQL[] = []
    expect(
      yield* ContextKept.cut(observe(host.db, queries), host.sessionID, first, [first.id], {
        ...host.facts,
        records: [],
        seqs: new Map([[first.id, 99]]),
        newest: 99,
      }),
    ).toEqual({ keepID: undefined, cutID: undefined, candidates: 0 })
    expect(queries).toHaveLength(1)
    expect(dialect.sqlToQuery(queries[0]!).sql).toMatch(/^select "id" from "session_message"/)
  }),
)
