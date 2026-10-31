import { expect } from "bun:test"
import { Effect } from "effect"
import { SessionMessage } from "@opencode/schema/session-message"
import { ContextView } from "@opencode/core/acf/context/view"
import { ContextOrdinals } from "@opencode/core/acf/context/ordinals"
import { keepOnly } from "@opencode/core/acf/context/validate"
import { fixtureRows } from "./suite"
import { graph, seed } from "./real-fixture"
import { testEffect } from "../../lib/effect"

const it = testEffect(graph)
it.effect("view row keys use C0 keep-only semantics and the presentation ordinal resolver", () =>
  Effect.gen(function* () {
    const raw = [...new Map(fixtureRows().map((row) => [row.seq, row])).values()].sort((a, b) => a.seq - b.seq)
    const host = yield* seed(raw)
    const keys = yield* ContextView.keys(host.db, host.sessionID)
    const ordinals = yield* ContextOrdinals.resolve(host.db, host.sessionID, keys)
    const described = ContextView.describe(keys, ordinals)
    const protecteds = keepOnly(raw)
    expect(described).toHaveLength(raw.length)
    for (const [index, row] of raw.entries()) {
      expect(described[index]!.keepOnly).toBe(protecteds.has(row.message.id))
      expect(described[index]!.ordinal).toBe(ordinals.get(row.message.id))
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
    const ordinals = yield* ContextOrdinals.resolve(host.db, host.sessionID, keys)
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
