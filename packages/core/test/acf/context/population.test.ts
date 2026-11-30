import { expect } from "bun:test"
import { Effect } from "effect"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import type { Boundary } from "@opencode/plugin/effect/acf-context"
import { ContextPopulation } from "@opencode/core/acf/context/population"
import { SessionHistory } from "@opencode/core/session/history"
import { InstructionState } from "@opencode/core/session/instruction-state"
import { Session } from "@opencode/schema/session"
import { testEffect } from "../../lib/effect"
import { decodeRow, fixtureRows } from "./suite"
import { graph, seed } from "./real-fixture"

const it = testEffect(graph)
const a = Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("a") })
const b = Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("b") })
const wanted = ["msg_kept", "msg_summary", "msg_between_system", "msg_between", "msg_native", "msg_appended"]

it.effect("population: actual upstream selector and predicate follow the named serving model", () =>
  Effect.gen(function* () {
    const fixture = yield* seed(fixtureRows().filter((row) => wanted.includes(row.message.id)))
    const choices: readonly [Boundary, number, readonly number[]][] = [
      [a, 90, []],
      [b, 40, [50, 90]],
      ["local", 40, [50, 90]],
      ["latest", 90, []],
    ]
    for (const [boundary, seq, skipped] of choices) {
      const selected = yield* ContextPopulation.select(fixture.db, fixture.sessionID, boundary)
      const supplied = fixture.rows
        .map((row) => ({ id: row.message.id, type: row.message.type, seq: row.seq }))
        .sort((left, right) => left.seq - right.seq)
      expect(yield* ContextPopulation.select(fixture.db, fixture.sessionID, boundary, supplied)).toEqual(selected)
      expect(selected.population.boundary).toBe(seq)
      expect(selected.population.skipped).toEqual(skipped)
      expect(selected.population.kept).toEqual(seq === 40 ? { from: 35, to: 40 } : undefined)
      const raw = yield* SessionHistory.load(fixture.db, fixture.sessionID, boundary)
      expect(raw.map((row) => row.id)).toEqual(
        selected.rows.filter((row) => !skipped.includes(row.seq)).map((row) => row.id),
      )
    }
  }),
)

it.effect("population: malformed native window recurses to the effective boundary, preserving later system rows", () =>
  Effect.gen(function* () {
    const ids = [
      ...wanted.filter((id) => id !== "msg_between"),
      "msg_native_system",
      "msg_bad_native",
      "msg_after_native_system",
    ]
    const fixture = yield* seed(fixtureRows().filter((row) => ids.includes(row.message.id)))
    const selected = yield* ContextPopulation.select(fixture.db, fixture.sessionID, a)
    expect(
      yield* ContextPopulation.select(
        fixture.db,
        fixture.sessionID,
        a,
        fixture.rows
          .map((row) => ({ id: row.message.id, type: row.message.type, seq: row.seq }))
          .sort((left, right) => left.seq - right.seq),
      ),
    ).toEqual(selected)
    expect(selected.population).toEqual({ boundary: 90, skipped: [92, 95] })
    const latest = yield* ContextPopulation.select(fixture.db, fixture.sessionID, "latest")
    expect(latest.population).toEqual({ boundary: 95, skipped: [] })
    const raw = yield* SessionHistory.load(fixture.db, fixture.sessionID, a)
    expect(raw.map((row) => String(row.id))).toEqual(["msg_native", "msg_after_native_system", "msg_appended"])
    expect(selected.population).not.toEqual(latest.population)
  }),
)

// ACF: `skipped` names the rows upstream leaves out. Upstream #63667 hides an instruction update before the
// instruction epoch (its baseline covers it). Under CP-ocp-094 only an unretired non-date update is hidden: a row a
// refresh or rebaseline retired stays in the window for history, and a date row is never superseded. An update after
// the epoch is shown.
it.effect("population: only an unretired non-date instruction update before the epoch is skipped", () =>
  Effect.gen(function* () {
    const instructions = (id: string, seq: number, metadata: Record<string, unknown> = {}) => ({
      seq,
      message: decodeRow({
        id,
        type: "system",
        text: `instruction update ${id}`,
        metadata: { notice: "instructions", instructionSources: ["AGENTS.md"], ...metadata },
        time: { created: seq },
      }),
    })
    const user = (id: string, seq: number) => ({
      seq,
      message: decodeRow({ id, type: "user", text: `prompt ${id}`, time: { created: seq } }),
    })
    const fixture = yield* seed(
      [
        user("msg_first", 1),
        instructions("msg_update_before", 2),
        instructions("msg_retired_before", 3, { instructionsRebaselined: true }),
        instructions("msg_date_before", 4, { instructionSources: ["core/date"] }),
        instructions("msg_update_after", 6),
        user("msg_last", 7),
      ],
      Session.ID.make("ses_population_epoch"),
    )
    yield* InstructionState.initialize(fixture.db, fixture.sessionID, 5, {})
    const selected = yield* ContextPopulation.select(fixture.db, fixture.sessionID, "latest")
    expect(selected.population.skipped).toEqual([2])
    const supplied = fixture.rows
      .map((row) => ({ id: row.message.id, type: row.message.type, seq: row.seq }))
      .sort((left, right) => left.seq - right.seq)
    expect(yield* ContextPopulation.select(fixture.db, fixture.sessionID, "latest", supplied)).toEqual(selected)
    const raw = yield* SessionHistory.load(fixture.db, fixture.sessionID, "latest")
    expect(raw.map((row) => String(row.id))).toEqual([
      "msg_first",
      "msg_retired_before",
      "msg_date_before",
      "msg_update_after",
      "msg_last",
    ])
  }),
)
