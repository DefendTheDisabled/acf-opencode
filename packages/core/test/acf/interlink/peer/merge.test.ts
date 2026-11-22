// ACF: CP-ocp-113 slice 2 (K 5.3, 7.2): the caller-side outcome merge, row by row of K 5.3's table, and its rules:
// nothing reopens a task or replaces `returned`, `reserved` moves only `unknown`, conflicts are recorded and never
// resolved by guessing, a start's session is bound once.
import { describe, expect, test } from "bun:test"
import type { CancelResult, ClosedTaskState } from "@opencode/core/acf/interlink/network/contract"
import { InterlinkPeerMerge } from "@opencode/core/acf/interlink/peer/merge"
import { fixtures } from "../network/contract.fixtures"

type View = InterlinkPeerMerge.View
const at = "t1"
const open: View = {
  state: "open",
  reason: null,
  local: null,
  admission: "unknown",
  closedAt: null,
  peerSession: null,
  cancelling: false,
}
const views: Record<InterlinkPeerMerge.Column, View> = {
  open,
  "returnable-closed": { ...open, state: "stopped", admission: "accepted", closedAt: "t0" },
  returned: { ...open, state: "returned", admission: "accepted", closedAt: "t0" },
  closed: { ...open, state: "cancelled", admission: "accepted", closedAt: "t0" },
}
const stopped: ClosedTaskState = { state: "stopped", closedAt: at }
const deleted: ClosedTaskState = { state: "closed", closedAt: at, cause: "deleted", reason: "deleted" }
const merge = InterlinkPeerMerge.merge
const column = (view: View) => InterlinkPeerMerge.column(view)

describe("K 5.3's table", () => {
  test("decided `accepted` sets admission in every view and changes none", () => {
    for (const view of Object.values(views)) {
      const merged = merge({ ...view, admission: "unknown" }, { kind: "accepted" })
      expect(merged.view).toEqual({ ...view, admission: "accepted" })
    }
  })

  test("`reserved` moves only `unknown`, on an open view; a decision is never replaced by it", () => {
    expect(merge(open, { kind: "reserved" }).view.admission).toBe("reserved")
    expect(merge({ ...open, admission: "accepted" }, { kind: "reserved" })).toMatchObject({
      view: { admission: "accepted" },
      recorded: true,
    })
    expect(merge({ ...open, admission: "reserved" }, { kind: "refused" }).view.admission).toBe("refused")
    expect(merge({ ...views.closed, admission: "unknown" }, { kind: "reserved" }).view.admission).toBe("unknown")
  })

  test("a refusal or tombstone closes an open task not delivered; after a stop or return it is a conflict", () => {
    for (const kind of ["refused", "tombstoned"] as const) {
      expect(merge(open, { kind }).view).toMatchObject({ state: "closed", local: "not-delivered", admission: kind })
      for (const where of ["returnable-closed", "returned"] as const) {
        const merged = merge({ ...views[where], admission: "unknown" }, { kind })
        expect(merged.view).toEqual({ ...views[where], admission: "unknown" })
        expect(merged.conflict).toBe(kind)
      }
      expect(merge({ ...views.closed, admission: "unknown" }, { kind }).view).toEqual({
        ...views.closed,
        admission: kind,
      })
    }
    // B's receipt is final: a refusal after an acceptance is recorded, never applied.
    expect(merge({ ...open, admission: "accepted" }, { kind: "refused" })).toMatchObject({
      view: { state: "open" },
      conflict: "refused",
    })
  })

  test("closed before its first input: an open or returnable view closes, not returnable; the session is shown only", () => {
    for (const kind of ["closed-before-input", "closed-input-unconfirmed"] as const) {
      const evidence = { kind, sessionID: fixtures.fSession, state: stopped }
      for (const where of ["open", "returnable-closed"] as const) {
        const merged = merge({ ...views[where], admission: "unknown" }, evidence)
        expect(column(merged.view)).toBe("closed")
        expect(merged.view.admission).toBe(kind)
        expect(merged.view.peerSession).toBe(fixtures.fSession)
        expect(merged.bound).toBeUndefined()
      }
      expect(merge({ ...views.returned, admission: "unknown" }, evidence).conflict).toBe(kind)
    }
  })

  test("a reconcile's `no record` changes nothing; on an open task A is told how to foreclose it", () => {
    expect(merge(open, { kind: "no-record" })).toEqual({ view: open, recorded: true, notify: "no-record" })
    expect(merge(views.closed, { kind: "no-record" })).toEqual({ view: views.closed, recorded: true })
  })

  test("a return: open and returnable views become `returned`; it never replaces a return; after a close it is passive", () => {
    expect(merge(open, { kind: "return", at })).toMatchObject({
      view: { state: "returned", admission: "accepted" },
      admit: { mode: "wake" },
    })
    expect(merge(views["returnable-closed"], { kind: "return", at })).toMatchObject({
      view: { state: "returned" },
      admit: { mode: "wake-rule" },
    })
    expect(merge(views.returned, { kind: "return", at }).view).toEqual(views.returned)
    expect(merge(views.closed, { kind: "return", at })).toMatchObject({
      view: views.closed,
      admit: { mode: "passive", history: "after-close" },
    })
  })

  test("a close notice closes an open task; later it is history, never applied over a return (S50)", () => {
    expect(merge(open, { kind: "close-notice", state: stopped })).toMatchObject({
      view: { state: "stopped" },
      admit: { mode: "wake" },
    })
    expect(merge(views.returned, { kind: "close-notice", state: stopped })).toMatchObject({
      view: views.returned,
      admit: { mode: "passive", history: "earlier-since-returned" },
    })
    expect(merge(views["returnable-closed"], { kind: "close-notice", state: deleted })).toMatchObject({
      view: views["returnable-closed"],
      admit: { mode: "passive", history: "earlier" },
    })
  })

  test("a failure notice is never terminal (S51)", () => {
    for (const where of ["open", "returnable-closed"] as const)
      expect(merge(views[where], { kind: "failure-notice" })).toMatchObject({
        view: { state: views[where].state },
        admit: { mode: "wake-rule" },
      })
    expect(merge(views.returned, { kind: "failure-notice" }).view).toEqual(views.returned)
  })

  test("a cancel's answer is merged as what it reports (RK3)", () => {
    const cancelled: CancelResult = { kind: "cancelled", at, input: { kind: "withdrawn-before-read" } }
    expect(merge(open, { kind: "cancel", outcome: cancelled }).view).toMatchObject({
      state: "cancelled",
      admission: "accepted",
    })
    expect(merge(views["returnable-closed"], { kind: "cancel", outcome: cancelled }).conflict).toBe("cancel")
    const beforeSession: CancelResult = { kind: "closed-before-session-created", at }
    expect(merge(open, { kind: "cancel", outcome: beforeSession }).view).toMatchObject({
      state: "cancelled",
      admission: "tombstoned",
    })
    // "Already stopped" is Stop evidence: still returnable at A, as native B can still return it.
    const alreadyStopped: CancelResult = { kind: "already-closed", state: stopped, original: null }
    expect(column(merge(open, { kind: "cancel", outcome: alreadyStopped }).view)).toBe("returnable-closed")
    const alreadyReturned: CancelResult = {
      kind: "already-closed",
      state: { state: "returned", closedAt: at },
      original: null,
    }
    expect(merge(open, { kind: "cancel", outcome: alreadyReturned }).view).toEqual(open)
    const alreadyDeleted: CancelResult = { kind: "already-closed", state: deleted, original: null }
    expect(merge(open, { kind: "cancel", outcome: alreadyDeleted }).view).toMatchObject({
      state: "closed",
      reason: "deleted",
    })
    // An "already stopped" with no accepted receipt proves nothing about admission (a start's may still be pending),
    // so a later closed-before-input closes the view it made look returnable.
    const looked = merge(open, { kind: "cancel", outcome: alreadyStopped }).view
    expect(looked).toMatchObject({ state: "stopped", admission: "unknown" })
    const beforeInput: CancelResult = { kind: "already-closed", state: stopped, original: fixtures.fBeforeReceipt }
    expect(merge(looked, { kind: "cancel", outcome: beforeInput }).view).toMatchObject({
      local: "before-first-input",
      admission: "closed-before-input",
    })
    // With B's accepted receipt it is acceptance; closed-before-input after that is a recorded conflict.
    const withReceipt: CancelResult = { kind: "already-closed", state: stopped, original: fixtures.fOrigin }
    const accepted = merge(open, { kind: "cancel", outcome: withReceipt }).view
    expect(accepted.admission).toBe("accepted")
    expect(merge(accepted, { kind: "cancel", outcome: beforeInput }).conflict).toBe("closed-before-input")
  })

  test("reconcile: an expired return closes an open task `returned (not delivered)`; one on its way changes nothing", () => {
    const expired = { kind: "reconcile-returned", at, returnDelivery: "expired", returnHere: false } as const
    expect(merge(open, expired)).toMatchObject({
      view: { state: "returned", local: "return-not-delivered" },
      notify: "return-not-delivered",
    })
    expect(merge(views.closed, expired)).toMatchObject({ view: views.closed, notify: "return-not-delivered" })
    expect(merge(open, { ...expired, returnDelivery: "pending" }).view).toEqual(open)
    expect(merge(open, { ...expired, returnDelivery: "delivered", returnHere: true }).view).toEqual(open)
    expect(merge(open, { ...expired, returnDelivery: "delivered" }).view.local).toBe("return-delivered-unrecorded")
    expect(merge(open, { kind: "reconcile-close", state: deleted, accepted: true }).view).toMatchObject({
      state: "closed",
      reason: "deleted",
    })
  })

  test("a relationship end closes open and returnable views; A's own expiry and withdrawal depend on exposure", () => {
    for (const where of ["open", "returnable-closed"] as const)
      expect(merge(views[where], { kind: "relationship-end", at }).view.local).toBe("relationship-ended")
    expect(merge(views.returned, { kind: "relationship-end", at }).view).toEqual(views.returned)
    expect(merge(open, { kind: "expiry", exposed: false, at }).view.local).toBe("not-delivered")
    expect(merge(open, { kind: "expiry", exposed: true, at }).view).toEqual(open)
    expect(merge(open, { kind: "withdrawal", exposed: false, at }).view).toMatchObject({
      state: "cancelled",
      local: "before-it-was-sent",
    })
    expect(merge(open, { kind: "withdrawal", exposed: true, at }).view).toEqual({ ...open, cancelling: true })
  })
})

describe("the merge's rules", () => {
  const every: InterlinkPeerMerge.Evidence[] = [
    { kind: "accepted" },
    { kind: "reserved" },
    { kind: "refused" },
    { kind: "tombstoned" },
    { kind: "closed-before-input", sessionID: fixtures.fSession, state: stopped },
    { kind: "no-record" },
    { kind: "return", at },
    { kind: "close-notice", state: stopped },
    { kind: "failure-notice" },
    { kind: "cancel", outcome: { kind: "cancelled", at, input: { kind: "notice-stored" } } },
    { kind: "reconcile-returned", at, returnDelivery: "expired", returnHere: false },
    { kind: "reconcile-close", state: deleted, accepted: true },
    { kind: "relationship-end", at },
    { kind: "expiry", exposed: false, at },
    { kind: "withdrawal", exposed: false, at },
  ]

  test("no evidence reopens a task, and nothing replaces `returned`", () => {
    for (const evidence of every) {
      for (const where of ["returnable-closed", "returned", "closed"] as const)
        expect({ evidence: evidence.kind, where, open: merge(views[where], evidence).view.state === "open" }).toEqual({
          evidence: evidence.kind,
          where,
          open: false,
        })
      // On a returned view nothing but admission evidence changes anything: no label, time or state.
      const after = merge(views.returned, evidence).view
      expect({ evidence: evidence.kind, view: { ...after, admission: views.returned.admission } }).toEqual({
        evidence: evidence.kind,
        view: views.returned,
      })
    }
  })

  test("a start's session is bound once, by the first accepted evidence naming it (K 7.2)", () => {
    const first = merge(open, { kind: "accepted", sessionID: fixtures.fSession })
    expect(first.bound).toBe(fixtures.fSession)
    const again = merge(first.view, { kind: "return", at, sessionID: fixtures.fSession })
    expect(again.bound).toBeUndefined()
    expect(merge(open, { kind: "accepted" }).bound).toBeUndefined()
  })
})
