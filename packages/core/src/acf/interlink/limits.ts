export * as InterlinkLimits from "./limits.js"

import type { SessionSchema } from "../../session/schema.js"

// CP-ocp-103 §2.13: the per-pair count and its reset ask, in memory. Counts reset at restart (disclosed). Every gate
// here applies only to counted effects: a return or a cancel that closes its task never reaches it.

type SessionID = SessionSchema.ID

const RECENT = 5

/** One recent counted exchange, for the reset ask's metadata. */
export interface Exchange {
  readonly id: string
  readonly kind: string
  readonly from: SessionID
  readonly at: number
  /** The first line of its text (`InterlinkText.firstLine`), so the reset ask can show what the pair has been sending. */
  readonly first: string
}

interface Pair {
  count: number
  since: number
  recent: Exchange[]
  /** A reset ask is with the user: counted sends between the two are refused until it settles. */
  asking: boolean
}

/** What a counted send meets at the pair gate. */
export type Gate =
  | { readonly type: "pass" }
  | { readonly type: "ask"; readonly count: number; readonly since: number; readonly recent: readonly Exchange[] }
  | { readonly type: "asking" }
  | { readonly type: "rejected" }

export interface Ask {
  readonly pair: readonly [SessionID, SessionID]
  readonly count: number
  readonly limit: number
  readonly since: number
  readonly sender: SessionID
  readonly recent: readonly Exchange[]
}

export const key = (a: SessionID, b: SessionID) => (a < b ? `${a} ${b}` : `${b} ${a}`)

export function make(limit: number) {
  const pairs = new Map<string, Pair>()
  /** An explicit Reject latches the pair for the rest of that sender turn: `pair key` + sender → turn marker. */
  const latches = new Map<string, string>()
  const latch = (pair: string, sender: SessionID) => `${pair}|${sender}`

  return {
    limit,
    /**
     * The pair gate for one counted send. A pass reserves its slot at once, so concurrent sends between the same two
     * sessions cannot both pass at the limit; `release` returns the slot if the send then fails.
     */
    enter(input: {
      readonly sender: SessionID
      readonly recipient: SessionID
      readonly turn: string
      readonly at: number
    }): Gate {
      const id = key(input.sender, input.recipient)
      if (latches.get(latch(id, input.sender)) === input.turn) return { type: "rejected" }
      const pair = pairs.get(id) ?? { count: 0, since: input.at, recent: [], asking: false }
      pairs.set(id, pair)
      if (pair.asking) return { type: "asking" }
      if (pair.count >= limit) {
        pair.asking = true
        return { type: "ask", count: pair.count, since: pair.since, recent: [...pair.recent] }
      }
      pair.count += 1
      return { type: "pass" }
    },
    /** The reset ask settled. Allow once starts a new run with this send as its first; Reject latches the turn. */
    settle(input: {
      readonly sender: SessionID
      readonly recipient: SessionID
      readonly turn: string
      readonly at: number
      readonly outcome: "allowed" | "rejected" | "other"
    }) {
      const id = key(input.sender, input.recipient)
      const pair = pairs.get(id)
      if (pair === undefined) return
      pair.asking = false
      if (input.outcome === "allowed") {
        pair.count = 1
        pair.since = input.at
        pair.recent = []
      }
      if (input.outcome === "rejected") latches.set(latch(id, input.sender), input.turn)
    },
    /** A passed send that did not happen gives its slot back. */
    release(sender: SessionID, recipient: SessionID) {
      const pair = pairs.get(key(sender, recipient))
      if (pair !== undefined && pair.count > 0) pair.count -= 1
    },
    /** A counted send that happened: kept for the reset ask's `recent`. */
    record(sender: SessionID, recipient: SessionID, exchange: Exchange) {
      const pair = pairs.get(key(sender, recipient))
      if (pair === undefined) return
      pair.recent = [...pair.recent, exchange].slice(-RECENT)
    },
    /** User-channel input in a session resets its pair counts and latches; a pending ask stays pending. */
    reset(sessionID: SessionID, at: number) {
      for (const [id, pair] of pairs) {
        if (!id.split(" ").includes(sessionID)) continue
        pairs.set(id, { count: 0, since: at, recent: [], asking: pair.asking })
      }
      for (const id of [...latches.keys()]) if (id.split("|")[0].split(" ").includes(sessionID)) latches.delete(id)
    },
    /** A deleted session's entries are dropped. */
    drop(sessionID: SessionID) {
      for (const id of [...pairs.keys()]) if (id.split(" ").includes(sessionID)) pairs.delete(id)
      for (const id of [...latches.keys()]) if (id.split("|")[0].split(" ").includes(sessionID)) latches.delete(id)
    },
    count(a: SessionID, b: SessionID) {
      return pairs.get(key(a, b))?.count ?? 0
    },
  }
}

export type Limits = ReturnType<typeof make>
