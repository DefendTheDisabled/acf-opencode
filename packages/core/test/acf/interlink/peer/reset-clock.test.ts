// ACF: CP-ocp-113 slice 8 (the guard-fitness review's finding 7; K 7.2 point 4). A user's pair reset is carried to
// the remote pair on the sender's wall clock and applied there only when later than the last one taken. A backward
// step of that clock can swallow a genuine reset: the 1a residual, whose cost is an extra ask, never a refusal. This
// pins that the degradation never becomes a duplicate application, and that a delayed older reset is still ignored.
// Synthetic IDs only.
import { describe, expect, test } from "bun:test"
import type { SessionID } from "@opencode/core/acf/interlink/contract"
import { InterlinkLimits } from "@opencode/core/acf/interlink/limits"
import { InterlinkPeerScope } from "@opencode/core/acf/interlink/peer/scope"

const LOCAL = "ses_000000000000FixtureLocal01" as SessionID
const REMOTE = "ses_000000000000FixtureRemote1" as SessionID
const SERVICE = "srv_" + "b".repeat(52)

const exchange = (id: string, at: number): InterlinkLimits.Exchange => ({
  id,
  kind: "message",
  from: REMOTE,
  at,
  first: "fixture",
})

describe("K-T-RESETCLOCK: a pair reset across a wall-clock step", () => {
  test("the sender: a reset is carried once; a genuine reset stamped earlier after a backward step is not carried (the residual); a later one is", () => {
    const peer = InterlinkPeerScope.make()
    peer.resets.set(LOCAL, 2_000)
    const first = InterlinkPeerScope.carry(peer, LOCAL, REMOTE)
    expect(first?.at).toBe(2_000)
    first!.done()
    // Never carried twice: the next item carries nothing.
    expect(InterlinkPeerScope.carry(peer, LOCAL, REMOTE)).toBeUndefined()
    // The clock stepped back; the user resets the pair again, stamped 1,500. Not carried: the remote pair's count
    // runs on, and it may ask its user again. That is the 1a residual: an extra ask, never a refusal.
    peer.resets.set(LOCAL, 1_500)
    expect(InterlinkPeerScope.carry(peer, LOCAL, REMOTE)).toBeUndefined()
    expect(peer.carried.get(`${LOCAL} ${REMOTE}`)).toBe(2_000)
    // Once the clock passes the last carried reset, a reset is carried again.
    peer.resets.set(LOCAL, 2_500)
    expect(InterlinkPeerScope.carry(peer, LOCAL, REMOTE)?.at).toBe(2_500)
  })

  test("the receiver: a reset applies once; its retry, and a delayed older reset on another item, change nothing", () => {
    const limits = InterlinkLimits.make(10)
    limits.observe(LOCAL, REMOTE, exchange("msg_fixture_one", 1_000))
    limits.observe(LOCAL, REMOTE, exchange("msg_fixture_two", 1_100))
    expect(limits.count(LOCAL, REMOTE)).toBe(2)
    expect(limits.resetPair(LOCAL, REMOTE, SERVICE, 2_000)).toBe(true)
    expect(limits.count(LOCAL, REMOTE)).toBe(0)
    limits.observe(LOCAL, REMOTE, exchange("msg_fixture_three", 2_100))
    // The same reset again (a retried item): no second application, the count kept.
    expect(limits.resetPair(LOCAL, REMOTE, SERVICE, 2_000)).toBe(false)
    expect(limits.count(LOCAL, REMOTE)).toBe(1)
    // A delayed older reset, carried on another item that arrives late: ignored.
    expect(limits.resetPair(LOCAL, REMOTE, SERVICE, 1_500)).toBe(false)
    expect(limits.count(LOCAL, REMOTE)).toBe(1)
    // A later reset applies.
    expect(limits.resetPair(LOCAL, REMOTE, SERVICE, 2_500)).toBe(true)
    expect(limits.count(LOCAL, REMOTE)).toBe(0)
  })
})
