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
  /**
   * The run this count belongs to. Every restart of the count (a user-channel reset, an Allow) starts a new run, so a
   * slot reserved in an earlier run is never refunded from this one (SH-03).
   */
  generation: number
}

/** What a counted send meets at the pair gate. A pass holds a slot in the run named by `generation`. */
export type Gate =
  | { readonly type: "pass"; readonly generation: number }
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
  /** Run numbers are never reused, even after a pair is dropped and made again. */
  const runs = { last: 0 }
  const run = () => ++runs.last
  /** ACF: CP-ocp-113 (K 7.2). The last remote reset taken per pair and service, on that service's clock. */
  const resets = new Map<string, number>()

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
      /** The sender Location's pair limit, when it sets one (2.13); otherwise the service's. */
      readonly limit?: number
    }): Gate {
      const id = key(input.sender, input.recipient)
      if (latches.get(latch(id, input.sender)) === input.turn) return { type: "rejected" }
      const pair = pairs.get(id) ?? { count: 0, since: input.at, recent: [], asking: false, generation: run() }
      pairs.set(id, pair)
      if (pair.asking) return { type: "asking" }
      if (pair.count >= (input.limit ?? limit)) {
        pair.asking = true
        return { type: "ask", count: pair.count, since: pair.since, recent: [...pair.recent] }
      }
      pair.count += 1
      return { type: "pass", generation: pair.generation }
    },
    /**
     * The reset ask settled. Allow once starts a new run with this send as its first, and returns that run, whose slot
     * the send now holds; Reject latches the turn.
     */
    settle(input: {
      readonly sender: SessionID
      readonly recipient: SessionID
      readonly turn: string
      readonly at: number
      readonly outcome: "allowed" | "rejected" | "other"
    }): number | undefined {
      const id = key(input.sender, input.recipient)
      const pair = pairs.get(id)
      if (pair === undefined) return undefined
      pair.asking = false
      if (input.outcome === "rejected") latches.set(latch(id, input.sender), input.turn)
      if (input.outcome !== "allowed") return undefined
      pair.count = 1
      pair.since = input.at
      pair.recent = []
      pair.generation = run()
      return pair.generation
    },
    /** A passed send that did not happen gives its slot back, only to the run it was taken from. */
    release(sender: SessionID, recipient: SessionID, generation: number) {
      const pair = pairs.get(key(sender, recipient))
      if (pair !== undefined && pair.generation === generation && pair.count > 0) pair.count -= 1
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
        pairs.set(id, { count: 0, since: at, recent: [], asking: pair.asking, generation: run() })
      }
      for (const id of [...latches.keys()]) if (id.split("|")[0].split(" ").includes(sessionID)) latches.delete(id)
    },
    /** A deleted session's entries are dropped. */
    drop(sessionID: SessionID) {
      for (const id of [...pairs.keys()]) if (id.split(" ").includes(sessionID)) pairs.delete(id)
      for (const id of [...resets.keys()]) if (id.split("|")[0].split(" ").includes(sessionID)) resets.delete(id)
      for (const id of [...latches.keys()]) if (id.split("|")[0].split(" ").includes(sessionID)) latches.delete(id)
    },
    count(a: SessionID, b: SessionID) {
      return pairs.get(key(a, b))?.count ?? 0
    },
    /**
     * ACF: CP-ocp-113 (K 7.2 point 2). A counted item accepted from a remote party (`<service>/<session>`), counted
     * once after its decision commits, never at a refusal: what it observes limits only the local holder's replies.
     */
    observe(local: SessionID, remote: SessionID, exchange: Exchange) {
      const id = key(local, remote)
      const pair = pairs.get(id) ?? { count: 0, since: exchange.at, recent: [], asking: false, generation: run() }
      pairs.set(id, pair)
      pair.count += 1
      pair.recent = [...pair.recent, exchange].slice(-RECENT)
    },
    /**
     * ACF: CP-ocp-113 (K 7.2 point 4). A remote user's reset carried as `pairReset`, applied first and only when
     * later, on the sender's clock, than the last one taken from that service for the pair. A new run, so a refund
     * goes only to the run that took the slot (SH-03); a pending ask stays its user's.
     */
    resetPair(local: SessionID, remote: SessionID, service: string, at: number) {
      const id = key(local, remote)
      const last = resets.get(`${id}|${service}`)
      if (last !== undefined && at <= last) return false
      resets.set(`${id}|${service}`, at)
      const pair = pairs.get(id)
      if (pair !== undefined) pairs.set(id, { count: 0, since: at, recent: [], asking: pair.asking, generation: run() })
      return true
    },
  }
}

export type Limits = ReturnType<typeof make>
