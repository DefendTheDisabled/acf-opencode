// ACF: CP-ocp-113 slice 3. B's receipts (K 3.4 step 8, 3.6 step 4): a start's decision from its row's facts with the
// origin-qualified witness, the one conditional settlement every settler shares, and a cancel's outcome in K's order.
// K-FI-R1H1a, R1H1b (the settle's half), S62, R1M4, M8; NH4 (y3h), (y3j) on the decision.
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { InterlinkPeerReceipts } from "@opencode/core/acf/interlink/peer/receipts"
import {
  id,
  parts,
  peerMetadata,
  peerRow,
  promote,
  receipt,
  receiptOf,
  rowOf,
  routes,
  session,
  nativeInput,
} from "./harness"

const start = (facts: Partial<InterlinkPeerReceipts.StartFacts>): InterlinkPeerReceipts.StartFacts => ({
  id: id("msg_fixture_start"),
  kind: "task",
  task: null,
  created_at: 10,
  admitted: "pending",
  admitted_reason: null,
  enqueued_seq: null,
  read_seq: null,
  state: "open",
  reason: null,
  time_closed: null,
  ...facts,
})

describe("a start's decision from its facts", () => {
  test("pending, undeliverable and a withdrawal before creation", () => {
    expect(InterlinkPeerReceipts.startDecision(start({}), "none")).toEqual({ type: "pending" })
    expect(
      InterlinkPeerReceipts.startDecision(
        start({ admitted: "undeliverable", admitted_reason: "the first prompt failed", state: "closed" }),
        "none",
      ),
    ).toEqual({ type: "refused", reason: "the first prompt failed" })
    // S62: cancelled before its session existed.
    expect(
      InterlinkPeerReceipts.startDecision(
        start({ created_at: null, admitted: "withdrawn", state: "cancelled" }),
        "none",
      ),
    ).toEqual({ type: "tombstone" })
  })

  test("R1H1a: stopped before its first prompt was stored, against after it was admitted", () => {
    expect(InterlinkPeerReceipts.startDecision(start({ admitted: "withdrawn", state: "stopped" }), "none").type).toBe(
      "closed-before-input",
    )
    expect(
      InterlinkPeerReceipts.startDecision(start({ admitted: "admitted", enqueued_seq: 3, state: "stopped" }), "none")
        .type,
    ).toBe("accepted")
    // Admitted, then withdrawn by a cancel: the retained sequence is its witness.
    expect(
      InterlinkPeerReceipts.startDecision(start({ admitted: "withdrawn", enqueued_seq: 3, state: "cancelled" }), "none")
        .type,
    ).toBe("accepted")
    // A reply-tool loss during preparation (v0.10.1).
    expect(
      InterlinkPeerReceipts.startDecision(
        start({ admitted: "withdrawn", state: "closed", reason: "no return tool" }),
        "none",
      ).type,
    ).toBe("closed-before-input")
    // Native writes 0 when Session.Created carries no time: still created.
    expect(
      InterlinkPeerReceipts.startDecision(start({ created_at: 0, admitted: "withdrawn", state: "stopped" }), "none")
        .type,
    ).toBe("closed-before-input")
  })

  test("(y3h), (y3j): a projector-only `read` counts only with its own transcript message", () => {
    const read = start({ admitted: "read", read_seq: 4 })
    expect(InterlinkPeerReceipts.startDecision(read, "own").type).toBe("accepted")
    expect(InterlinkPeerReceipts.startDecision(read, "other").type).toBe("conflict")
    // Nothing left under the ID: open, it waits for native's undo close; closed, the input is unconfirmed.
    expect(InterlinkPeerReceipts.startDecision(read, "none").type).toBe("pending")
    expect(
      InterlinkPeerReceipts.startDecision(
        start({ admitted: "read", read_seq: 4, state: "closed", reason: "undo" }),
        "none",
      ).type,
    ).toBe("closed-input-unconfirmed")
    // A qualified admission, then its promotion: `enqueued_seq` is the witness.
    expect(
      InterlinkPeerReceipts.startDecision(start({ admitted: "read", enqueued_seq: 2, read_seq: 4 }), "other").type,
    ).toBe("accepted")
  })
})

describe("a cancel's outcome from its target's facts, in K's order (R1-M4)", () => {
  const stamp = (ms: number) => `t${ms}`
  const target = (facts: Partial<InterlinkPeerReceipts.TargetFacts>): InterlinkPeerReceipts.TargetFacts => ({
    kind: "task",
    created: false,
    created_at: null,
    state: "cancelled",
    reason: null,
    admitted: "withdrawn",
    owed: null,
    time_closed: 5,
    ...facts,
  })

  test("a first input still pending: it may still be delivered, whatever the session", () => {
    expect(
      InterlinkPeerReceipts.cancelOutcome(
        target({ created: true, admitted: "pending", owed: { type: "cancel", text: "x" } }),
        undefined,
        stamp,
      ),
    ).toEqual({ kind: "cancelled", at: "t5", input: { kind: "first-input-may-still-be-delivered" } })
  })

  test("S62: a start cancelled before its session existed; a plain task is never read that way", () => {
    expect(InterlinkPeerReceipts.cancelOutcome(target({ created: true }), undefined, stamp)).toEqual({
      kind: "closed-before-session-created",
      at: "t5",
    })
    expect(InterlinkPeerReceipts.cancelOutcome(target({}), undefined, stamp)).toEqual({
      kind: "cancelled",
      at: "t5",
      input: { kind: "withdrawn-before-read" },
    })
  })

  test("R1M4: a read input is 'notice stored' only once the cancel's obligation is discharged", () => {
    expect(
      InterlinkPeerReceipts.cancelOutcome(
        target({ admitted: "read", owed: { type: "cancel", text: "x" } }),
        undefined,
        stamp,
      ),
    ).toEqual({ kind: "cancelled", at: "t5", input: { kind: "notice-still-owed", inputState: "read" } })
    expect(InterlinkPeerReceipts.cancelOutcome(target({ admitted: "read" }), undefined, stamp)).toEqual({
      kind: "cancelled",
      at: "t5",
      input: { kind: "notice-stored" },
    })
    expect(
      InterlinkPeerReceipts.cancelOutcome(
        target({ admitted: "admitted", owed: { type: "cancel", text: "x" } }),
        undefined,
        stamp,
      ),
    ).toEqual({ kind: "cancelled", at: "t5", input: { kind: "withdrawal-still-owed", inputState: "admitted" } })
    expect(InterlinkPeerReceipts.cancelOutcome(target({ admitted: "undeliverable" }), undefined, stamp)).toEqual({
      kind: "cancelled",
      at: "t5",
      input: { kind: "not-delivered", inputState: "undeliverable" },
    })
  })

  test("closed otherwise: already closed with its actual state, and the original receipt", () => {
    const original = {
      peer_service: "service-fixture-b",
      id: id("msg_fixture_target"),
      context: "host:host-fixture",
      kind: "task",
      digest: "sha-fixture",
      decision: "accepted" as const,
      result: { kind: "task-input" },
      result_sealed_at: null,
      row_id: null,
      target: null,
      epoch: 1,
      pending_input: null,
      reason: null,
      time_created: 1,
      time_decided: 2,
    }
    const stopped = InterlinkPeerReceipts.cancelOutcome(target({ state: "stopped", admitted: "read" }), original, stamp)
    expect(stopped?.kind).toBe("already-closed")
    expect(stopped?.kind === "already-closed" && stopped.state).toEqual({ state: "stopped", closedAt: "t5" })
    expect(stopped?.kind === "already-closed" && stopped.original?.decision.type).toBe("accepted")
    const withdrawn = InterlinkPeerReceipts.cancelOutcome(target({ reason: "withdrawn by user" }), undefined, stamp)
    expect(withdrawn?.kind === "already-closed" && withdrawn.state).toMatchObject({ cause: "user-withdrawal" })
    expect(withdrawn?.kind === "already-closed" && withdrawn.original).toBeNull()
  })

  test("M8: two cancels of one closed target settle the same outcome; neither names which closed it", () => {
    const facts = target({ admitted: "read" })
    expect(InterlinkPeerReceipts.cancelOutcome(facts, undefined, stamp)).toEqual(
      InterlinkPeerReceipts.cancelOutcome(facts, undefined, stamp),
    )
  })

  test("an open target leaves the cancel pending; a message is already delivered once admitted", () => {
    expect(InterlinkPeerReceipts.cancelOutcome(target({ state: "open", admitted: "admitted" }), undefined, stamp)).toBe(
      undefined,
    )
    expect(
      InterlinkPeerReceipts.cancelOutcome(
        target({ kind: "message", state: null, admitted: "admitted" }),
        undefined,
        stamp,
      ),
    ).toEqual({ kind: "already-delivered" })
    expect(
      InterlinkPeerReceipts.cancelOutcome(
        target({ kind: "message", state: null, admitted: "pending" }),
        undefined,
        stamp,
      ),
    ).toBe(undefined)
  })
})

describe("the one conditional settlement (R1H1b, the settle's half)", () => {
  routes.live("two settlers reach one decision: the loser's update matches nothing, and it reads the winner's", () =>
    Effect.gen(function* () {
      const { base } = yield* parts("classified")
      yield* receipt(base, { id: "msg_fixture_two_settlers", kind: "start", decision: "pending" })
      const key = { peer_service: "service-fixture-b", id: id("msg_fixture_two_settlers") }
      const first = yield* base.atomically(
        InterlinkPeerReceipts.settle(base.db, key, { decision: "closed-before-input", result: { sessionID: "x" } }, 7),
      )
      const second = yield* base.atomically(
        InterlinkPeerReceipts.settle(base.db, key, { decision: "accepted", result: { kind: "start-input" } }, 8),
      )
      expect(first.decision).toBe("closed-before-input")
      expect(second.decision).toBe("closed-before-input")
      expect(second.time_decided).toBe(7)
      expect((yield* receiptOf(base, "msg_fixture_two_settlers"))?.decision).toBe("closed-before-input")
    }),
  )
})

describe("the transcript witness, read by primary key (y3h)", () => {
  routes.live("own, other and none, on a promoted entry", () =>
    Effect.gen(function* () {
      const { base } = yield* parts("classified")
      const holder = yield* session
      yield* nativeInput(holder, "msg_fixture_witness_own", "user", peerMetadata("task", "msg_fixture_witness_own"))
      yield* nativeInput(holder, "msg_fixture_witness_other", "user")
      // Queued `user` inputs promote one per turn.
      expect(((yield* promote(holder)) ?? 0) + ((yield* promote(holder)) ?? 0)).toBe(2)
      const facts = (value: string) =>
        start({ id: id(value), admitted: "read", read_seq: 1 }) satisfies InterlinkPeerReceipts.StartFacts
      expect(
        yield* InterlinkPeerReceipts.transcriptOf(base.db, facts("msg_fixture_witness_own"), "service-fixture-b"),
      ).toBe("own")
      expect(
        yield* InterlinkPeerReceipts.transcriptOf(base.db, facts("msg_fixture_witness_other"), "service-fixture-b"),
      ).toBe("other")
      expect(
        yield* InterlinkPeerReceipts.transcriptOf(base.db, facts("msg_fixture_witness_none"), "service-fixture-b"),
      ).toBe("none")
      // A row the projector marked `read` keeps its own `read_seq`; the witness is still the message's origin.
      yield* peerRow(base, {
        id: "msg_fixture_witness_row",
        kind: "task",
        recipient: holder,
        admitted: "read",
        read_seq: 1,
      })
      expect((yield* rowOf(base, "msg_fixture_witness_row"))?.enqueued_seq).toBeNull()
    }),
  )
})
