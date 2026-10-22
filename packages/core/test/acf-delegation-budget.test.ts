// ACF delegation governance (CP-ocp-055 3.4) with stored notices (CP-ocp-060 C-6, T-8): a stored notice never begins a
// caller's turn, whatever source its metadata claims; a real subagent completion still does.
import { describe, expect, test } from "bun:test"
import { DateTime, Effect } from "effect"
import { DelegationBudget } from "@opencode/core/acf/delegation/budget"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"

const sessionID = Session.ID.make("ses_budget_turn")
const time = { created: DateTime.makeUnsafe(0) }
const user = SessionMessage.User.make({ id: SessionMessage.ID.create(), type: "user", text: "Do the work", time })
const synthetic = (metadata: Record<string, unknown>) =>
  SessionMessage.Synthetic.make({ id: SessionMessage.ID.create(), type: "synthetic", text: "returned", metadata, time })

// Newest first, as `turn` reads them.
const sessions = (messages: SessionMessage.Info[]) => ({
  messages: () => Effect.succeed(messages),
})

describe("DelegationBudget.turn", () => {
  test("a stored notice claiming a subagent source does not begin a turn", async () => {
    const notice = synthetic({ source: "subagent", stored_notice: { producer: "x", key: "k", kind: "event" } })
    const found = await Effect.runPromise(
      DelegationBudget.turn(sessions([notice, user]) as never, sessionID, SessionMessage.ID.create()),
    )
    expect(found).toBe(user.id)
  })

  test("a real subagent completion begins a turn", async () => {
    const completion = synthetic({ source: "subagent" })
    const found = await Effect.runPromise(
      DelegationBudget.turn(sessions([completion, user]) as never, sessionID, SessionMessage.ID.create()),
    )
    expect(found).toBe(completion.id)
  })
})
