import { expect } from "bun:test"
import { Effect } from "effect"
import { SessionMessage } from "@opencode/schema/session-message"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { SQLiteDialect } from "drizzle-orm/sqlite-core"
import type { SQL } from "drizzle-orm"
import { ContextView } from "@opencode/core/acf/context/view"
import { ContextOrdinals } from "@opencode/core/acf/context/ordinals"
import { SessionHistory } from "@opencode/core/session/history"
import { ordinals as nativeOrdinals } from "@opencode/core/acf/context/labels"
import { keepOnly } from "@opencode/core/acf/context/validate"
import { fixtureRows, template } from "./suite"
import { graph, observe, seed } from "./real-fixture"
import { testEffect } from "../../lib/effect"

const it = testEffect(graph)
it.effect("view row keys use C0 keep-only semantics and the presentation ordinal resolver", () =>
  Effect.gen(function* () {
    const raw = [...new Map(fixtureRows().map((row) => [row.seq, row])).values()].sort((a, b) => a.seq - b.seq)
    const host = yield* seed(raw)
    const keys = yield* ContextView.keys(host.db, host.sessionID)
    const ordinals = yield* ContextOrdinals.resolve(host.db, host.sessionID, keys, {
      intervals: [{ lo: 0, hi: keys.at(-1)!.seq }],
    })
    const described = ContextView.describe(keys, ordinals)
    const protecteds = keepOnly(raw)
    expect(described).toHaveLength(raw.length)
    for (const [index, row] of raw.entries()) {
      expect(described[index]!.keepOnly).toBe(protecteds.has(row.message.id))
      expect(described[index]!.ordinal).toBe(ordinals.get(row.message.id))
    }
  }),
)

it.effect("raw and presented view share one key scan and one ordinal resolution within their transaction", () =>
  Effect.gen(function* () {
    const wanted = ["msg_kept", "msg_summary", "msg_between_system", "msg_between", "msg_native", "msg_appended"]
    const rows = fixtureRows().filter((row) => wanted.includes(row.message.id))
    const host = yield* seed(rows)
    yield* host.bus.publish(AcfContextEvent.Enrolled, { sessionID: host.sessionID, owner: "icm", api: 1, template })
    const boundary = Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("b") })
    const expected: ReadonlyMap<string, number | undefined> = nativeOrdinals(rows)
    const dialect = new SQLiteDialect()
    const keys = (text: string) =>
      /^select "id", "(?:type|seq)", "(?:seq|type)"/.test(text) && text.includes('from "session_message"')
    expect(keys('select "id", "seq", "type" from "session_message"')).toBe(true)
    expect(keys('select "seq" from "session_message"')).toBe(false)
    const bounds = (text: string) =>
      text.includes("ORDER BY seq DESC LIMIT 1") && text.includes("ORDER BY ordinal DESC LIMIT 1")
    expect(
      bounds(
        "SELECT (SELECT seq FROM _acf_context_label ORDER BY seq DESC LIMIT 1), (SELECT ordinal FROM _acf_context_label ORDER BY ordinal DESC LIMIT 1)",
      ),
    ).toBe(true)
    expect(bounds("SELECT * FROM _acf_context_label WHERE session_id = ?")).toBe(false)
    for (const presented of [false, true]) {
      const queries: SQL[] = []
      const actual = yield* ContextView.view(observe(host.db, queries), host.sessionID, { presented, boundary })
      const statements = queries.map((query) => dialect.sqlToQuery(query).sql)
      expect(statements.filter(keys)).toHaveLength(1)
      expect(statements.filter((text) => text.includes("count(*)"))).toHaveLength(1)
      // C-6's empty-map path performs two covering seeks in one statement, not the old full-map SELECT.
      expect(statements.filter(bounds)).toHaveLength(1)
      expect(statements.filter((text) => text.includes('from "_acf_context_label"'))).toHaveLength(0)
      expect(actual.population).toEqual(
        (yield* SessionHistory.loadPresentedEntries(host.db, host.sessionID, boundary)).presentation!.population,
      )
      for (const row of actual.rows) expect(row.ordinal).toBe(expected.get(row.id))
    }
  }),
)

it.effect("view goal identity preserves JSON value types instead of conflating false with zero", () =>
  Effect.gen(function* () {
    const user = fixtureRows().find((row) => row.message.type === "user")!.message
    if (user.type !== "user") throw new Error("wrong fixture")
    const rows = [false, 0, false, 0].map((goalID, index) => ({
      seq: index + 1,
      message: { ...user, id: SessionMessage.ID.make(`msg_goal_${index}`), metadata: { source: "goal", goalID } },
    }))
    const host = yield* seed(rows)
    const keys = yield* ContextView.keys(host.db, host.sessionID)
    expect(keys.map((row) => row.goal)).toEqual(["false", "0", "false", "0"])
    const ordinals = yield* ContextOrdinals.resolve(host.db, host.sessionID, keys, {
      intervals: [{ lo: 0, hi: keys.at(-1)!.seq }],
    })
    expect(ContextView.describe(keys, ordinals).map((row) => row.keepOnly)).toEqual([true, true, true, true])
    expect([...keepOnly(rows)]).toHaveLength(4)
    expect(
      ContextView.describe(
        keys.map((row) => ({ ...row, goal: "0" })),
        ordinals,
      ).filter((row) => row.keepOnly),
    ).toHaveLength(2)
  }),
)
