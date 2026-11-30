// ACF: CP-ocp-113 slice 1 (K 2.8.0, 2.8.3, 2.8.5): K's readiness transitions and the two guards' decisions as pure
// functions over fixture rows. Each rule is shown with the confusable case that must decide the other way.
import { describe, expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { InterlinkPeerScope } from "@opencode/core/acf/interlink/peer/scope"
import type { EnrollmentFact } from "@opencode/core/acf/interlink/network/contract"

const active: EnrollmentFact = {
  type: "active",
  own: {
    serviceID: "srv_fixture_b",
    hostID: "host_fixture",
    homeGrantID: "grant_fixture_b",
    context: "host:host_fixture",
    admission: "adm_fixture_b",
    profile: "local-1a-v1",
  },
}
const unavailable: EnrollmentFact = {
  type: "unavailable",
  failure: { cause: "vault", observation: "fixture", since: 1 },
}

describe("K's readiness transitions (K 2.8.0)", () => {
  const run = (from: InterlinkPeerScope.Readiness, to: InterlinkPeerScope.Readiness) => {
    const peer = InterlinkPeerScope.make()
    peer.readiness = from
    return { exit: Effect.runSyncExit(InterlinkPeerScope.advance(peer, to)), peer }
  }

  test("the boot path and the link path are allowed", () => {
    const path: InterlinkPeerScope.Readiness[] = [
      "storing",
      "stored",
      "classified",
      "publishing",
      "linked",
      "links-off",
    ]
    const peer = InterlinkPeerScope.make()
    for (const next of path) Effect.runSync(InterlinkPeerScope.advance(peer, next))
    expect(peer.readiness).toBe("links-off")
    expect(Exit.isSuccess(run("classified", "retired").exit)).toBe(true)
    expect(Exit.isSuccess(run("publishing", "links-off").exit)).toBe(true)
  })

  test("a skipped step, and any way back to `linked`, are defects that change nothing", () => {
    for (const [from, to] of [
      ["off", "stored"],
      ["storing", "classified"],
      ["classified", "linked"],
      ["links-off", "linked"],
      ["retired", "links-off"],
      ["linked", "publishing"],
    ] as const) {
      const { exit, peer } = run(from, to)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(peer.readiness).toBe(from)
    }
  })
})

describe("peerAdmission (K 2.8.5, CP-ocp-113 2.19)", () => {
  const now = 1_000_000
  const fresh = { epoch: 2, at: now - 1_000 }
  const decide = (over: Partial<Parameters<typeof InterlinkPeerScope.peerAdmission>[0]>) =>
    InterlinkPeerScope.peerAdmission({
      readiness: "classified",
      fact: active,
      kind: "message",
      epoch: 2,
      scope: { state: "valid", epoch: 2 },
      verified: true,
      sampled: fresh,
      now,
      sampleAgeMs: 60_000,
      ...over,
    })

  test("a valid scope in the row's lifetime admits from `classified`, whatever the link's state", () => {
    for (const readiness of ["classified", "publishing", "linked", "links-off"] as const)
      expect(decide({ readiness })).toBe("admit")
  })

  test("below `classified` every input waits, even on a valid, fresh scope", () => {
    for (const readiness of ["off", "storing", "stored"] as const) expect(decide({ readiness })).toBe("wait")
  })

  test("with N's fact not `active`, or the scope unverified, nothing is admitted", () => {
    expect(decide({ fact: unavailable })).toBe("wait")
    expect(decide({ fact: { type: "absent" } })).toBe("wait")
    expect(decide({ verified: false })).toBe("wait")
    expect(decide({ scope: undefined })).toBe("wait")
  })

  test("a `held` scope admits only while linked (the lead's decision, v0.10.7)", () => {
    expect(decide({ scope: { state: "held", epoch: 2 }, readiness: "linked" })).toBe("admit")
    for (const readiness of ["classified", "publishing", "links-off"] as const)
      expect(decide({ scope: { state: "held", epoch: 2 }, readiness })).toBe("wait")
  })

  test("an ended scope or an older lifetime withdraws a message, and leaves a task to the sweep", () => {
    expect(decide({ scope: { state: "ended", epoch: 2 } })).toBe("withdraw")
    expect(decide({ epoch: 1 })).toBe("withdraw")
    expect(decide({ scope: { state: "ended", epoch: 2 }, kind: "task" })).toBe("wait")
    expect(decide({ epoch: 1, kind: "task" })).toBe("wait")
    // With no active fact the guard still withdraws for a recorded end: nothing is verified, nothing is admitted.
    expect(decide({ scope: { state: "ended", epoch: 2 }, fact: { type: "absent" }, verified: false })).toBe("withdraw")
  })

  test("the sample must be of the row's lifetime and at most a minute old at the cut (V6-M1)", () => {
    expect(decide({ sampled: { epoch: 2, at: now - 60_000 } })).toBe("admit")
    expect(decide({ sampled: { epoch: 2, at: now - 60_001 } })).toBe("wait")
    expect(decide({ sampled: { epoch: 1, at: now } })).toBe("wait")
    expect(decide({ sampled: undefined })).toBe("wait")
  })
})

describe("the owed report: reportDue, reportWritable and the classification (K 2.8.3)", () => {
  const row = (over: Partial<InterlinkPeerScope.ReportFacts>): InterlinkPeerScope.ReportFacts => ({
    kind: "task",
    sender_session: null,
    peer_service: "srv_fixture_a",
    peer_epoch: 2,
    created: false,
    state: "stopped",
    reason: null,
    admitted: "read",
    owed: { type: "report" },
    ...over,
  })
  const valid: InterlinkPeerScope.ReportScope = { state: "valid", epoch: 2, end_cause: null }
  const held: InterlinkPeerScope.ReportScope = { state: "held", epoch: 2, end_cause: null }
  const other: InterlinkPeerScope.ReportScope = { state: "ended", epoch: 2, end_cause: "other" }
  const peerEnd: InterlinkPeerScope.ReportScope = { state: "ended", epoch: 2, end_cause: "peer" }
  const copy: InterlinkPeerScope.ReportScope = { state: "ended", epoch: 2, end_cause: "copy" }
  const due = InterlinkPeerScope.reportDue

  test("a stopped or closed task is recorded in a current or `other`-ended scope, and nowhere else", () => {
    for (const state of ["stopped", "closed"] as const) {
      expect(due(row({ state }), valid, false)).toBe(true)
      expect(due(row({ state }), held, false)).toBe(true)
      expect(due(row({ state }), other, false)).toBe(true)
      expect(due(row({ state }), peerEnd, false)).toBe(false)
      expect(due(row({ state }), copy, false)).toBe(false)
      expect(due(row({ state, peer_epoch: 1 }), valid, false)).toBe(false)
    }
  })

  test("an existing record discharges the duty", () => {
    expect(due(row({}), valid, true)).toBe(false)
  })

  test("a user's withdrawal is recorded; a peer-requested cancel is not; K's end constant only in an ended scope", () => {
    expect(due(row({ state: "cancelled", reason: InterlinkPeerScope.WITHDRAWN_BY_USER }), valid, false)).toBe(true)
    expect(due(row({ state: "cancelled", reason: null }), valid, false)).toBe(false)
    expect(due(row({ state: "cancelled", reason: "some caller text" }), valid, false)).toBe(false)
    expect(due(row({ state: "cancelled", reason: InterlinkPeerScope.RELATIONSHIP_ENDED }), other, false)).toBe(true)
    expect(due(row({ state: "cancelled", reason: InterlinkPeerScope.RELATIONSHIP_ENDED }), valid, false)).toBe(false)
  })

  test("an open or returned task, and a native row, owe nothing", () => {
    expect(due(row({ state: "open" }), valid, false)).toBe(false)
    expect(due(row({ state: "returned" }), valid, false)).toBe(false)
    expect(due(row({ sender_session: "ses_fixture_sender" }), valid, false)).toBe(false)
    expect(due(row({ kind: "notice" }), valid, false)).toBe(false)
  })

  test("a created start counts as due while its receipt is unsettled, and follows the settled decision", () => {
    const start = (receipt: InterlinkPeerScope.ReceiptDecision | undefined) => row({ created: true, receipt })
    expect(due(start("pending"), valid, false)).toBe(true)
    expect(due(start(undefined), valid, false)).toBe(true)
    expect(due(start("accepted"), valid, false)).toBe(true)
    for (const decision of ["refused", "tombstone", "closed-before-input", "closed-input-unconfirmed"] as const)
      expect(due(start(decision), valid, false)).toBe(false)
    expect(due(row({ created: true, receipt: "accepted", state: "cancelled", reason: null }), valid, false)).toBe(false)
  })

  test("an undeliverable message is recorded only in a current scope; other messages never", () => {
    expect(due(row({ kind: "message", state: null, admitted: "undeliverable" }), valid, false)).toBe(true)
    expect(due(row({ kind: "message", state: null, admitted: "undeliverable" }), other, false)).toBe(false)
    for (const admitted of ["withdrawn", "admitted", "read"] as const)
      expect(due(row({ kind: "message", state: null, admitted }), valid, false)).toBe(false)
  })

  test("eligibility: native debt first, a settled receipt, and an ended or verified scope", () => {
    const writable = InterlinkPeerScope.reportWritable
    expect(writable(row({}), valid, false, true)).toBe(true)
    expect(writable(row({}), valid, false, false)).toBe(false)
    expect(writable(row({}), other, false, false)).toBe(true)
    const withdrawal = row({ state: "cancelled", reason: InterlinkPeerScope.WITHDRAWN_BY_USER })
    expect(writable({ ...withdrawal, owed: { type: "withdrawal", seq: 3 } }, valid, false, true)).toBe(false)
    expect(writable({ ...withdrawal, owed: { type: "report" } }, valid, false, true)).toBe(true)
    expect(writable(row({ owed: { type: "cancel", text: "x" } }), other, false, true)).toBe(false)
    expect(writable(row({ created: true, receipt: "pending" }), valid, false, true)).toBe(false)
  })

  test("the classification: write, blocked, parked, clear a stale marker, or nothing", () => {
    const classify = InterlinkPeerScope.classify
    expect(classify(row({}), valid, false, true)).toBe("write")
    expect(classify(row({}), valid, false, false)).toBe("parked")
    expect(classify(row({ owed: { type: "withdrawal", seq: 1 } }), valid, false, true)).toBe("blocked")
    expect(classify(row({ created: true, receipt: "pending" }), valid, false, true)).toBe("blocked")
    // The facts no longer ask for it: the `report` marker is cleared, never native debt.
    expect(classify(row({}), peerEnd, false, true)).toBe("clear")
    expect(classify(row({ created: true, receipt: "refused" }), valid, false, true)).toBe("clear")
    expect(classify(row({ owed: { type: "cancel", text: "x" }, state: "cancelled" }), valid, false, true)).toBe("none")
    expect(classify(row({ owed: null, state: "returned" }), valid, false, true)).toBe("none")
  })
})
