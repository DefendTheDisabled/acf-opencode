// ACF: CP-ocp-113 slice 3. The outbox's first part at B (K 2.8.3, 3.4 step 8, 3.5, 3.7): the report writer by
// `classify`, the terminal-evidence rule, the holder's return under N's snapshot with the start settler and the
// report-first order, and failure notices to remote senders. K-FI-NH2 (u), (v) on the writer, (m), (u4b); R1H1a and
// R1H1b's holder side; S55's holder side. The worker and the sweep that call the writer are slices 5 and 6.
import { describe, expect } from "bun:test"
import { Cause, Effect } from "effect"
import { InterlinkPeerScope } from "@opencode/core/acf/interlink/peer/scope"
import type { Session } from "@opencode/core/session"
import {
  id,
  notices,
  outbox,
  parts,
  peerRow,
  receipt,
  receiptOf,
  routes,
  rowOf,
  sampled,
  scope,
  session,
  valid,
  validityDouble,
  type PeerRowInput,
} from "./harness"

const report = { type: "report" } as const

describe("the report writer", () => {
  routes.live("a current scope: one `close` report, owed, under N's snapshot; the marker cleared; once", () =>
    Effect.gen(function* () {
      const read = validityDouble(() => valid)
      const { base, sendPart } = yield* parts("classified", { validity: read.read })
      const holder = yield* session
      yield* scope(base)
      yield* sampled(base)
      yield* peerRow(base, {
        id: "msg_fixture_stopped",
        kind: "task",
        recipient: holder,
        admitted: "read",
        state: "stopped",
        owed: report,
        time_closed: 9,
      })
      yield* receipt(base, { id: "msg_fixture_stopped", kind: "task", decision: "accepted", sessionID: holder })
      expect(yield* sendPart.outbox.writeReport(id("msg_fixture_stopped"))).toBe("written")
      const rows = yield* outbox(base)
      expect(rows.map((row) => [row.kind, row.task, row.notice_key, row.delivery])).toEqual([
        ["notice", "msg_fixture_stopped", "close", "owed"],
      ])
      const payload = rows[0].payload as { payload: { type: string; state: { state: string } } }
      expect(payload.payload.type).toBe("task-closed")
      expect(payload.payload.state.state).toBe("stopped")
      expect((yield* rowOf(base, "msg_fixture_stopped"))?.owed).toBeNull()
      expect(read.calls).toEqual({ reads: 1, released: 1 })
      expect(yield* sendPart.outbox.writeReport(id("msg_fixture_stopped"))).toBe("none")
      expect(yield* outbox(base)).toHaveLength(1)
    }),
  )

  routes.live("an `other`-ended scope: delivery `ended`, never sent; the holder told once, passively", () =>
    Effect.gen(function* () {
      const { base, sendPart } = yield* parts("classified")
      const holder = yield* session
      yield* scope(base, { state: "ended", end_cause: "other" })
      yield* peerRow(base, {
        id: "msg_fixture_ended",
        kind: "task",
        recipient: holder,
        admitted: "read",
        state: "stopped",
        owed: report,
      })
      yield* receipt(base, { id: "msg_fixture_ended", kind: "task", decision: "accepted", sessionID: holder })
      expect(yield* sendPart.outbox.writeReport(id("msg_fixture_ended"))).toBe("written")
      const rows = yield* outbox(base)
      expect(rows.map((row) => row.delivery)).toEqual(["ended"])
      const told = yield* notices(base, holder)
      expect(told.map((row) => [row.notice, row.task])).toEqual([["delivery", rows[0].id]])
      expect(told[0].payload === null || told[0].payload.wake === false).toBe(true)
    }),
  )

  routes.live("a relationship-end cancel in an `other` end records its report, with no second holder notice", () =>
    Effect.gen(function* () {
      const { base, sendPart } = yield* parts("classified")
      const holder = yield* session
      yield* scope(base, { state: "ended", end_cause: "other" })
      yield* peerRow(base, {
        id: "msg_fixture_end_cancel",
        kind: "task",
        recipient: holder,
        admitted: "withdrawn",
        state: "cancelled",
        reason: InterlinkPeerScope.RELATIONSHIP_ENDED,
        owed: report,
      })
      yield* receipt(base, { id: "msg_fixture_end_cancel", kind: "task", decision: "accepted", sessionID: holder })
      expect(yield* sendPart.outbox.writeReport(id("msg_fixture_end_cancel"))).toBe("written")
      expect(yield* notices(base, holder)).toEqual([])
    }),
  )

  routes.live("an end the peer made itself: nothing recorded; the stale marker cleared", () =>
    Effect.gen(function* () {
      const { base, sendPart } = yield* parts("classified")
      const holder = yield* session
      yield* scope(base, { state: "ended", end_cause: "peer" })
      yield* peerRow(base, {
        id: "msg_fixture_peer_end",
        kind: "task",
        recipient: holder,
        admitted: "read",
        state: "stopped",
        owed: report,
      })
      expect(yield* sendPart.outbox.writeReport(id("msg_fixture_peer_end"))).toBe("cleared")
      expect(yield* outbox(base)).toEqual([])
      expect((yield* rowOf(base, "msg_fixture_peer_end"))?.owed).toBeNull()
    }),
  )

  routes.live("(u) blocked by native withdrawal debt, and parked in an unverified scope: nothing written", () =>
    Effect.gen(function* () {
      const read = validityDouble(() => valid)
      const { base, sendPart } = yield* parts("classified", { validity: read.read })
      const holder = yield* session
      yield* scope(base)
      yield* peerRow(base, {
        id: "msg_fixture_blocked",
        kind: "task",
        recipient: holder,
        admitted: "withdrawn",
        state: "cancelled",
        reason: InterlinkPeerScope.WITHDRAWN_BY_USER,
        owed: { type: "withdrawal", seq: 0 },
      })
      yield* peerRow(base, {
        id: "msg_fixture_parked",
        kind: "task",
        recipient: holder,
        admitted: "read",
        state: "stopped",
        owed: report,
      })
      expect(yield* sendPart.outbox.writeReport(id("msg_fixture_blocked"))).toBe("blocked")
      expect(yield* sendPart.outbox.writeReport(id("msg_fixture_parked"))).toBe("parked")
      expect(yield* outbox(base)).toEqual([])
      expect((yield* rowOf(base, "msg_fixture_parked"))?.owed).toEqual(report)
      expect(read.calls.reads).toBe(0)
    }),
  )

  routes.live("(v) no marker: the duty is derived from the facts, so the writer finds it", () =>
    Effect.gen(function* () {
      const { base, sendPart } = yield* parts("classified", { validity: validityDouble(() => valid).read })
      const holder = yield* session
      yield* scope(base)
      yield* sampled(base)
      yield* peerRow(base, {
        id: "msg_fixture_unmarked",
        kind: "message",
        recipient: holder,
        admitted: "undeliverable",
      })
      yield* receipt(base, { id: "msg_fixture_unmarked", kind: "message", decision: "accepted", sessionID: holder })
      expect(yield* sendPart.outbox.writeReport(id("msg_fixture_unmarked"))).toBe("written")
      const rows = yield* outbox(base)
      expect((rows[0].payload as { payload: { type: string } }).payload.type).toBe("message-undeliverable")
    }),
  )
})

describe("the holder's return on a peer task (answerRemote)", () => {
  const sender = (holder: Session.ID) => ({
    sessionID: holder,
    messageID: id("msg_fixture_return_call"),
    callID: "call_fixture_return",
    identity: {} as never,
  })

  const returned = (row: PeerRowInput, settled?: "accepted" | "pending") =>
    Effect.gen(function* () {
      const read = validityDouble(() => valid)
      const ready = yield* parts("classified", { validity: read.read })
      const holder = yield* session
      yield* scope(ready.base)
      yield* sampled(ready.base)
      yield* peerRow(ready.base, { ...row, recipient: holder })
      if (settled !== undefined)
        yield* receipt(ready.base, {
          id: row.id,
          kind: row.created ? "start" : "task",
          decision: settled,
          sessionID: holder,
        })
      const result = yield* Effect.exit(
        ready.sendPart.answer({ task: id(row.id), sender: sender(holder), prompt: "the answer (fixture)" }),
      )
      return { ...ready, holder, read, result }
    })

  routes.live("an open task: closed `returned`, the outbound `return` written, the snapshot released", () =>
    Effect.gen(function* () {
      const { base, read, result } = yield* returned(
        { id: "msg_fixture_return_open", kind: "task", recipient: "" as Session.ID, admitted: "read" },
        "accepted",
      )
      expect(result._tag).toBe("Success")
      const row = yield* rowOf(base, "msg_fixture_return_open")
      expect(row?.state).toBe("returned")
      const rows = yield* outbox(base)
      expect(rows.map((item) => [item.kind, item.notice_key, item.id === row?.return_id])).toEqual([
        ["return", "return", true],
      ])
      expect(
        (rows[0].payload as { payload: { originDecision: { itemID: string } } }).payload.originDecision.itemID,
      ).toBe("msg_fixture_return_open")
      expect(read.calls).toEqual({ reads: 1, released: 1 })
    }),
  )

  routes.live("(m) a stopped task owing its report: the report first, from the stopped facts, then the return", () =>
    Effect.gen(function* () {
      const { base, result } = yield* returned(
        {
          id: "msg_fixture_return_stopped",
          kind: "task",
          recipient: "" as Session.ID,
          admitted: "read",
          state: "stopped",
          owed: report,
          time_closed: 4,
        },
        "accepted",
      )
      expect(result._tag).toBe("Success")
      const rows = yield* outbox(base)
      expect(rows.map((item) => item.notice_key).toSorted()).toEqual(["close", "return"])
      const close = rows.find((item) => item.notice_key === "close")!
      expect((close.payload as { payload: { state: { state: string } } }).payload.state.state).toBe("stopped")
      expect((yield* rowOf(base, "msg_fixture_return_stopped"))?.owed).toBeNull()
    }),
  )

  routes.live(
    "(u4b) a stopped start whose receipt is pending, with a witness: accepted, the report, then the return",
    () =>
      Effect.gen(function* () {
        const { base, result } = yield* returned(
          {
            id: "msg_fixture_return_start",
            kind: "task",
            recipient: "" as Session.ID,
            created: true,
            created_at: 3,
            admitted: "admitted",
            enqueued_seq: 2,
            state: "stopped",
            owed: report,
          },
          "pending",
        )
        expect(result._tag).toBe("Success")
        expect((yield* receiptOf(base, "msg_fixture_return_start"))?.decision).toBe("accepted")
        expect((yield* outbox(base)).map((item) => item.notice_key).toSorted()).toEqual(["close", "return"])
      }),
  )

  routes.live("R1H1a: a start stopped before its first prompt was stored: settled closed-before-input; no return", () =>
    Effect.gen(function* () {
      const { base, result } = yield* returned(
        {
          id: "msg_fixture_return_before",
          kind: "task",
          recipient: "" as Session.ID,
          created: true,
          created_at: 3,
          admitted: "withdrawn",
          state: "stopped",
          owed: report,
        },
        "pending",
      )
      expect(result._tag).toBe("Failure")
      expect((yield* receiptOf(base, "msg_fixture_return_before"))?.decision).toBe("closed-before-input")
      expect((yield* rowOf(base, "msg_fixture_return_before"))?.state).toBe("stopped")
      expect(yield* outbox(base)).toEqual([])
    }),
  )

  routes.live("a start still being prepared: refused retryably, nothing written or settled", () =>
    Effect.gen(function* () {
      const { base, result } = yield* returned(
        {
          id: "msg_fixture_return_pending",
          kind: "task",
          recipient: "" as Session.ID,
          created: true,
          created_at: 3,
          admitted: "pending",
        },
        "pending",
      )
      expect(result._tag).toBe("Failure")
      // Retryable, and never "not accepted": the start may still be accepted.
      expect(result._tag === "Failure" && Cause.pretty(result.cause)).toContain("still being recorded")
      expect((yield* receiptOf(base, "msg_fixture_return_pending"))?.decision).toBe("pending")
      expect((yield* rowOf(base, "msg_fixture_return_pending"))?.state).toBe("open")
      expect(yield* outbox(base)).toEqual([])
    }),
  )

  routes.live("an ended relationship: refused at the tool, nothing closes", () =>
    Effect.gen(function* () {
      const read = validityDouble(() => valid)
      const { base, sendPart } = yield* parts("classified", { validity: read.read })
      const holder = yield* session
      yield* scope(base, { state: "ended", end_cause: "other" })
      yield* peerRow(base, { id: "msg_fixture_return_ended", kind: "task", recipient: holder, admitted: "read" })
      yield* receipt(base, { id: "msg_fixture_return_ended", kind: "task", decision: "accepted", sessionID: holder })
      const result = yield* Effect.exit(
        sendPart.answer({ task: id("msg_fixture_return_ended"), sender: sender(holder), prompt: "x" }),
      )
      expect(result._tag).toBe("Failure")
      expect((yield* rowOf(base, "msg_fixture_return_ended"))?.state).toBe("open")
      expect(yield* outbox(base)).toEqual([])
    }),
  )

  routes.live("a task no longer closable: undefined, as native reports it, so the tool's conversion runs", () =>
    Effect.gen(function* () {
      const { base, result } = yield* returned(
        {
          id: "msg_fixture_return_closed",
          kind: "task",
          recipient: "" as Session.ID,
          admitted: "read",
          state: "cancelled",
        },
        "accepted",
      )
      expect(result._tag === "Success" && result.value).toBeUndefined()
      expect(yield* outbox(base)).toEqual([])
    }),
  )
})

describe("failure notices to remote senders", () => {
  routes.live(
    "one `turn-failed` notice per peer session and context, keyed by the failure, citing its first task",
    () =>
      Effect.gen(function* () {
        const { base, sendPart } = yield* parts("classified", { validity: validityDouble(() => valid).read })
        const holder = yield* session
        yield* scope(base)
        for (const value of ["msg_fixture_failed_a", "msg_fixture_failed_b"]) {
          yield* peerRow(base, { id: value, kind: "task", recipient: holder, admitted: "read" })
          yield* receipt(base, { id: value, kind: "task", decision: "accepted", sessionID: holder })
        }
        yield* sendPart.outbox.failureNotices(holder, { seq: 7, error: "provider error (fixture)" }, [
          { id: id("msg_fixture_failed_a"), kind: "task" },
          { id: id("msg_fixture_failed_b"), kind: "task" },
        ])
        const rows = yield* outbox(base)
        expect(rows.map((row) => [row.task, row.notice_key])).toEqual([["msg_fixture_failed_a", "failed:7"]])
        expect((rows[0].payload as { payload: { type: string; error: string } }).payload).toMatchObject({
          type: "turn-failed",
          error: "provider error (fixture)",
        })
      }),
  )

  routes.live("S55's holder side: a start whose receipt cannot be accepted gets no failure notice", () =>
    Effect.gen(function* () {
      const { base, sendPart } = yield* parts("classified", { validity: validityDouble(() => valid).read })
      const holder = yield* session
      yield* scope(base)
      yield* peerRow(base, {
        id: "msg_fixture_failed_start",
        kind: "task",
        recipient: holder,
        created: true,
        created_at: 2,
        admitted: "undeliverable",
        state: "closed",
        reason: "undeliverable",
      })
      yield* receipt(base, { id: "msg_fixture_failed_start", kind: "start", decision: "pending" })
      yield* sendPart.outbox.failureNotices(holder, { seq: 8, error: null }, [
        { id: id("msg_fixture_failed_start"), kind: "task" },
      ])
      expect(yield* outbox(base)).toEqual([])
      expect((yield* receiptOf(base, "msg_fixture_failed_start"))?.decision).toBe("refused")
    }),
  )
})
