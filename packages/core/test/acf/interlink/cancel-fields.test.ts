// CP-ocp-121 section 14.10, the standards check (ISC 1728): a cancel ignores fields that change nothing it does
// (description, kind, user) and refuses only those that could make it a send, naming them.
import { beforeEach, describe, expect } from "bun:test"
import { Effect } from "effect"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { call, enabled, execution, location, party, text, withDir, type Party } from "./harness"
import { config } from "./user-tasks-harness"

beforeEach(() => {
  execution.running.clear()
  execution.stopping.clear()
  execution.wakes.length = 0
})

const task = (from: Party, to: Party, prompt: string) =>
  Effect.gen(function* () {
    const sent = yield* call(from, "interlink", { kind: "task", sessionID: to.session.id, prompt })
    expect(text(sent)).toStartWith("Accepted task ")
    return (sent.metadata as { id: string }).id
  })

describe("CP-ocp-121 14.10: cancel tolerates harmless fields", () => {
  for (const [name, extra] of [
    ["description", { description: "Stop the layout work" }],
    ["kind", { kind: "task" }],
  ] as const)
    enabled.live(`a cancel with ${name} beside it cancels the task`, () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, config())
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          const id = yield* task(a, b, "work")
          const cancelled = yield* call(a, "interlink", { cancel: id, ...extra })
          expect(text(cancelled)).toBe(InterlinkText.receipt.cancelled(id))
          const again = yield* call(a, "interlink", { cancel: id })
          expect(text(again)).toBe(InterlinkText.receipt.alreadyClosed(id, "cancelled"))
        }),
      ),
    )

  enabled.live("a cancel with sessionID is refused, names sessionID, and leaves the task open", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const id = yield* task(a, b, "work")
        const refused = yield* call(a, "interlink", { cancel: id, sessionID: b.session.id })
        expect(text(refused)).toBe(InterlinkText.refusal.cancelAlone(["sessionID"]))
        // The refusal names the field and says what to send instead.
        expect(text(refused)).toContain("sessionID")
        expect(text(refused)).toContain("Give cancel, and optionally prompt as a reason.")
        const named = yield* call(a, "interlink", {
          cancel: id,
          description: "harmless",
          delivery: "queue",
          agent: "principal",
          sessionID: b.session.id,
        })
        expect(text(named)).toBe(InterlinkText.refusal.cancelAlone(["sessionID", "delivery", "agent"]))
        // Neither refusal touched the task: the plain cancel still finds it open.
        const cancelled = yield* call(a, "interlink", { cancel: id })
        expect(text(cancelled)).toBe(InterlinkText.receipt.cancelled(id))
      }),
    ),
  )
})
