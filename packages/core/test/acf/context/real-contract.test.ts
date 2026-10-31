import { expect, test } from "bun:test"
import { and, asc, eq } from "drizzle-orm"
import { Cause, Effect, Exit, Schema } from "effect"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionMessageTable, SessionPartTable } from "@opencode/core/session/sql"
import { ContextFixture } from "./fixture.js"
import { RealContextAdapter } from "./real-adapter.js"
import { decodeRow, equal, fixtureRows } from "./suite.js"
import { testEffect } from "../../lib/effect.js"

const it = testEffect(ContextFixture.layer)

// Identical completed rows for both controls; only the named bind changes. Never mutate frozen JSON.
const binding = (id: string): RealContextAdapter.Contract => ({
  name: `control-binding-${id}`,
  slice: "M1a",
  rows: ["msg_text", "msg_tools"],
  steps: [{ op: "bind", id }],
})

test("real-Core M1a census includes every frozen tagged case (23 + 11 + 1 + 7), without skips", () => {
  expect(
    RealContextAdapter.sources.map((source) => [
      source.file,
      source.cases.filter((item) => item.slice === "M1a").length,
    ]),
  ).toEqual([
    ["fixtures.json", 23],
    ["audit-fixtures.json", 11],
    ["consumer-fixtures.json", 1],
    ["reaudit-fixtures.json", 7],
  ])
  expect(RealContextAdapter.contracts).toHaveLength(42)
  expect(new Set(RealContextAdapter.contracts.map((item) => item.name)).size).toBe(42)
  expect(RealContextAdapter.contracts.every((item) => item.enroll !== false)).toBe(true)
  expect(
    [...new Set(RealContextAdapter.contracts.flatMap((item) => item.steps.map((step) => step.op)))].sort(),
  ).toEqual(["append", "bind", "commit", "invalidations", "present", "view"])
})

for (const fixture of RealContextAdapter.contracts)
  it.effect(`real-Core M1a frozen/${fixture.name}`, () => RealContextAdapter.run(fixture))

it.effect(
  "real-Core seed gate: exact raw rows/seqs and split parts pass; schema-valid wrong part fails the SAME gate",
  () =>
    Effect.gen(function* () {
      const selected = fixtureRows().filter((row) => ["msg_user", "msg_multi_text"].includes(row.message.id))
      const host = yield* RealContextAdapter.create(selected)
      yield* RealContextAdapter.fidelity(host, selected)
      const source = selected.find((row) => row.message.id === "msg_multi_text")!
      const encoded = Schema.encodeSync(SessionMessage.Info)(source.message)
      if (encoded.type !== "assistant") throw new Error("Missing assistant calibration row")
      const envelope = yield* host.db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.id, source.message.id))
        .get()
      expect(envelope?.seq).toBe(source.seq)
      expect(envelope && "content" in envelope.data && envelope.data.content).toEqual([])
      const parts = yield* host.db
        .select()
        .from(SessionPartTable)
        .where(eq(SessionPartTable.message_id, source.message.id))
        .orderBy(asc(SessionPartTable.ordinal))
        .all()
      equal(
        parts.map((part) => part.data),
        encoded.content,
        "actual session_part data",
      )
      expect(parts.map((part) => part.ordinal)).toEqual([0, 1, 2, 3])
      expect(parts.map((part) => part.call_id)).toEqual([null, null, "multi", null])
      const part = parts[1]!
      if (part.data.type !== "text") throw new Error("Missing text calibration part")
      const durable = yield* RealContextAdapter.snapshot(host)
      yield* host.db
        .update(SessionPartTable)
        .set({ data: { ...part.data, text: "wrong but schema-valid seed" } })
        .where(and(eq(SessionPartTable.message_id, source.message.id), eq(SessionPartTable.ordinal, part.ordinal)))
        .run()
      const wrong = yield* host.raw.message(source.message.id)
      if (!wrong) throw new Error("Wrong seed did not reach native reader")
      // Decode + lossless roundtrip succeeds, so rejection below is fidelity, not a schema/reader exception.
      equal(
        decodeRow(Schema.encodeSync(SessionMessage.Info)(wrong.message)),
        wrong.message,
        "wrong seed is schema-valid",
      )
      const exit = yield* RealContextAdapter.fidelity(host, selected).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("native seed fidelity")
      expect(() => equal(wrong.message, source.message, "wrong seed is not original")).toThrow()
      const changed = yield* RealContextAdapter.snapshot(host)
      expect(() => equal(changed, durable, "durable side-effect control")).toThrow()
      yield* host.db
        .update(SessionPartTable)
        .set({ data: part.data, time_updated: part.time_updated })
        .where(and(eq(SessionPartTable.message_id, source.message.id), eq(SessionPartTable.ordinal, part.ordinal)))
        .run()
      yield* RealContextAdapter.fidelity(host, selected)
      equal(yield* RealContextAdapter.snapshot(host), durable, "restored native seed")
    }),
)

it.effect("real-Core driver positive calibration: valid frozen own-row omission commits and presents", () =>
  Effect.gen(function* () {
    const positive = RealContextAdapter.contracts.find(
      (fixture) => fixture.name === "at-or-before-omit-upper-bound-positive",
    )!
    const result = yield* RealContextAdapter.run(positive)
    expect(result.commits).toBe(1)
    expect(result.rejected).toBe(0)
    expect(result.presentations).toBe(1)
  }),
)

it.effect("real-Core driver negative calibration: the same commit with a false-rejection oracle must fail", () =>
  Effect.gen(function* () {
    const positive = RealContextAdapter.contracts.find(
      (fixture) => fixture.name === "at-or-before-omit-upper-bound-positive",
    )!
    const negative = {
      ...positive,
      name: "control-false-rejection",
      steps: positive.steps.map((step) => (step.op === "commit" ? { ...step, expectCodes: ["after-author"] } : step)),
    }
    const exit = yield* RealContextAdapter.run(negative).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit))
      expect(Cause.pretty(exit.cause)).toContain("control-false-rejection/0:commit: accepted invalid commit")
  }),
)

it.effect("real-Core bind positive calibration: completed msg_text@2/msg_tools@3 binds newest msg_tools", () =>
  Effect.gen(function* () {
    const result = yield* RealContextAdapter.run(binding("msg_tools"))
    expect(result.binds).toBe(1)
    expect(result.commits).toBe(0)
  }),
)

it.effect(
  "real-Core bind negative calibration: identical completed rows reject msg_text as an R-C4 fixture defect",
  () =>
    Effect.gen(function* () {
      const exit = yield* RealContextAdapter.run(binding("msg_text")).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const message = Cause.pretty(exit.cause)
        expect(message).toContain(
          "control-binding-msg_text/0:bind: fixture defect: R-C4 requires the newest settled row; fixture names msg_text, native binding is msg_tools@3",
        )
        expect(message).not.toContain("accepted invalid commit")
      }
    }),
)
