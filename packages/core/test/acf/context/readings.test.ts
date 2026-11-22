// The reading Core offers a context owner before a load is the newest one on a stored row that is not refused.
// Request conversion never sends a refused response again (SessionRecentText.refused), so its usage is skipped.
import { expect } from "bun:test"
import { Effect } from "effect"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { TokenUsage } from "@opencode/schema/token-usage"
import { Database } from "@opencode/core/database/database"
import { ContextReadings } from "@opencode/core/acf/context/readings"
import { ContextFixture } from "./fixture"
import { fixtureRows } from "./suite"
import { testEffect } from "../../lib/effect"

const it = testEffect(ContextFixture.layer)

type Form = "kept" | "finish" | "error" | "other-error"
const source = () => {
  const found = fixtureRows().find((row) => row.message.type === "assistant" && row.message.error === undefined)
  if (!found || found.message.type !== "assistant") throw new Error("No unerrored assistant fixture")
  return found.message
}
const assistant = (seq: number, form: Form) => ({
  seq,
  message: {
    ...source(),
    id: SessionMessage.ID.make(`msg_reading_${seq}`),
    tokens: TokenUsage.Info.make({ input: seq, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }),
    // The two stored forms of a refusal, and an ordinary provider error, which conversion still sends.
    ...(form === "kept" ? { finish: "stop" as const } : {}),
    ...(form === "finish" ? { finish: "content-filter" as const } : {}),
    ...(form === "error"
      ? { finish: "error" as const, error: { type: "provider.content-filter", message: "blocked" } }
      : {}),
    ...(form === "other-error" ? { finish: "error" as const, error: { type: "provider.api", message: "failed" } } : {}),
  },
})
const latest = (sessionID: Session.ID) =>
  Database.Service.pipe(Effect.flatMap((db) => ContextReadings.latest(db.db, sessionID)))
const id = (seq: number) => SessionMessage.ID.make(`msg_reading_${seq}`)

it.effect("a refused response's reading is skipped in both stored forms; the newest kept row is the reading", () =>
  Effect.gen(function* () {
    const f = yield* ContextFixture.seed()
    yield* ContextFixture.rows(f.id, [assistant(100, "kept"), assistant(101, "finish"), assistant(102, "error")])
    const reading = yield* latest(f.id)
    expect(reading?.assistantMessageID).toBe(id(100))
    expect(reading?.seq).toBe(100)
    expect(reading?.tokens.input).toBe(100)
  }),
)

it.effect("an errored response that is not a refusal is still the reading", () =>
  Effect.gen(function* () {
    const f = yield* ContextFixture.seed()
    yield* ContextFixture.rows(f.id, [assistant(100, "kept"), assistant(101, "other-error")])
    expect((yield* latest(f.id))?.assistantMessageID).toBe(id(101))
  }),
)

it.effect("refusals filling several pages still reach the kept row behind them", () =>
  Effect.gen(function* () {
    const f = yield* ContextFixture.seed()
    // 40 refusals fill two 16-row pages and half a third; the kept row follows them on the third.
    const refusals = Array.from({ length: 40 }, (_, index) => assistant(101 + index, index % 2 ? "finish" : "error"))
    yield* ContextFixture.rows(f.id, [assistant(100, "kept"), ...refusals])
    expect((yield* latest(f.id))?.assistantMessageID).toBe(id(100))
  }),
)

for (const count of [1, 16, 17])
  it.effect(`only refusals (${count}) leave no reading`, () =>
    Effect.gen(function* () {
      const f = yield* ContextFixture.seed()
      yield* ContextFixture.rows(
        f.id,
        Array.from({ length: count }, (_, index) => assistant(100 + index, "finish")),
      )
      expect(yield* latest(f.id)).toBeUndefined()
    }),
  )
