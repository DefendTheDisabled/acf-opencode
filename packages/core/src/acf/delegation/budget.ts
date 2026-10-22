export * as DelegationBudget from "./budget.js"

import { Effect } from "effect"
import type { Session } from "../../session.js"
import type { SessionMessage } from "../../session/message.js"
import type { SessionSchema } from "../../session/schema.js"
import { SessionNotice } from "../../session/notice.js"

// ACF delegation governance (CP-ocp-055 §3.4, D-12): a subagent caller with `task_budget: N` may start at most N fresh
// subagents per turn. A turn begins at the caller's latest user prompt or subagent-result delivery, the two messages
// that began a new turn in v1 (an async result was admitted as a user message there). Counts live in memory in the
// plugin's location-scoped activation, as v1's per-instance state did, so a restart or reload restores budgets.

const page = 50

// A stored notice is never a turn (CP-ocp-060), whatever source it claims.
const begins = (message: SessionMessage.Info) =>
  message.type === "user" ||
  (message.type === "synthetic" && message.metadata?.source === "subagent" && !SessionNotice.is(message))

/** The message that began the caller's turn, walking back from the tool's assistant message; undefined if none. */
export const turn = (
  sessions: Pick<Session.Interface, "messages">,
  sessionID: SessionSchema.ID,
  messageID: SessionMessage.ID,
): Effect.Effect<SessionMessage.ID | undefined> =>
  sessions.messages({ sessionID, order: "desc", limit: page, cursor: { id: messageID, direction: "next" } }).pipe(
    Effect.orElseSucceed(() => [] as SessionMessage.Info[]),
    Effect.flatMap((messages) => {
      const found = messages.find(begins)
      if (found) return Effect.succeed(found.id)
      const last = messages.at(-1)
      if (messages.length < page || last === undefined) return Effect.succeed(undefined)
      return turn(sessions, sessionID, last.id)
    }),
  )

export interface Slot {
  readonly caller: string
  readonly turn: string
}

/**
 * Per caller session: the turn being counted, children consumed in it and calls holding a pending slot. The
 * operations are synchronous so a caller can combine one with its own bookkeeping in a single uninterruptible step.
 */
export function make() {
  const counts = new Map<string, { turn: string; consumed: number; pending: number }>()
  const entry = (slot: Slot) => {
    const current = counts.get(slot.caller)
    if (current?.turn === slot.turn) return current
    const fresh = { turn: slot.turn, consumed: 0, pending: 0 }
    counts.set(slot.caller, fresh)
    return fresh
  }
  return {
    /** Calls already counted against the turn: consumed plus pending. */
    used: (slot: Slot) => {
      const current = entry(slot)
      return current.consumed + current.pending
    },
    /** Re-checks the cap and holds a pending slot; false when the turn is exhausted. */
    reserve: (slot: Slot, budget: number) => {
      const current = entry(slot)
      if (current.consumed + current.pending >= budget) return false
      current.pending++
      return true
    },
    /** The child exists: the pending slot becomes a consumed one. */
    consume: (slot: Slot) => {
      const current = counts.get(slot.caller)
      if (current?.turn !== slot.turn) return
      current.pending--
      current.consumed++
    },
    /** The call ended before a child was committed. */
    release: (slot: Slot) => {
      const current = counts.get(slot.caller)
      if (current?.turn !== slot.turn) return
      current.pending--
    },
  }
}
