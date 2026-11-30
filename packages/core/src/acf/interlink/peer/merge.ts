export * as InterlinkPeerMerge from "./merge.js"

import type {
  BeforeInputState,
  CancelResult,
  ClosedTaskState,
  FinalDecision,
  OriginalInputReceipt,
  SessionID,
  Timestamp,
} from "../network/contract.js"

// ACF: CP-ocp-113 (K 5.3, 7.2; slice 2). The caller-side outcome merge: one function, applied in every A-side
// transaction that changes a task view. It reads the view and one piece of evidence, and decides from K 5.3's table.
// Pure: the caller writes the result conditionally on the view it read, and K's text turns the typed labels into
// words (slice 7).

/** A's admission evidence for T (K 2.3): `reserved` is non-final; the rest after `unknown` are B's decisions. */
export type Admission =
  | "unknown"
  | "reserved"
  | "accepted"
  | "refused"
  | "tombstoned"
  | "closed-before-input"
  | "closed-input-unconfirmed"

/** Why A closed T, beside B's own states: A's view-only causes. */
export type LocalCause =
  | "not-delivered"
  | "relationship-ended"
  | "before-it-was-sent"
  | "before-first-input"
  | "input-unconfirmed"
  | "return-not-delivered"
  | "return-delivered-unrecorded"

/** A's view of T: B's last reported state, or A's own close with its cause. */
export interface View {
  readonly state: "open" | "returned" | "cancelled" | "stopped" | "closed"
  /** B's native reason when B reported one; for A's own closes, `local` says why. */
  readonly reason: string | null
  readonly local: LocalCause | null
  readonly admission: Admission
  readonly closedAt: Timestamp | null
  /** For a start: the session B created, once any accepted evidence named it. */
  readonly peerSession: SessionID | null
  /** A's own withdrawal of a possibly exposed item: `cancelling` until its cancel's outcome. */
  readonly cancelling: boolean
}

/** The view's columns on an outbox task or start row (K 2.3). */
export interface Columns {
  readonly task_state: View["state"] | null
  readonly task_reason: string | null
  readonly task_local: string | null
  readonly admission: string | null
  readonly time_closed: number | null
  readonly peer_session: string | null
  readonly cancel: Record<string, unknown> | null
}

/** A's view of T from its outbox row; `stamp` is N's time encoding. */
export const viewOf = (row: Columns, stamp: (ms: number) => Timestamp): View => ({
  state: row.task_state ?? "open",
  reason: row.task_reason,
  local: row.task_local as LocalCause | null,
  admission: (row.admission ?? "unknown") as Admission,
  closedAt: row.time_closed === null ? null : stamp(row.time_closed),
  peerSession: row.peer_session as SessionID | null,
  cancelling: row.cancel?.["state"] === "requested",
})

/**
 * The columns a merged view writes back. A cancel still `requested` when other evidence closed T is marked
 * `superseded`, its request kept; its own answer, when it comes, is merged as what it reports.
 */
export const columnsOf = (view: View, before: Columns) => ({
  task_state: view.state,
  task_reason: view.reason,
  task_local: view.local,
  admission: view.admission,
  time_closed: view.closedAt === null ? null : Date.parse(view.closedAt),
  peer_session: view.peerSession,
  cancel:
    before.cancel?.["state"] === "requested" && !view.cancelling
      ? { ...before.cancel, state: "superseded" }
      : before.cancel,
})

/** The write-back of a merged view, with A's own clock the first time T is seen closed (`closed_seen_at`, RK9). */
export const setOf = (view: View, before: Columns & { readonly closed_seen_at: number | null }, at: number) => ({
  ...columnsOf(view, before),
  ...(view.state !== "open" && before.closed_seen_at === null ? { closed_seen_at: at } : {}),
})

/** K 5.3's four views. */
export type Column = "open" | "returnable-closed" | "returned" | "closed"

export const column = (view: View): Column => {
  if (view.state === "open") return "open"
  if (view.state === "returned") return "returned"
  if (view.local !== null) return "closed"
  if (view.state === "stopped") return "returnable-closed"
  if (view.state === "closed" && view.reason === "no return tool") return "returnable-closed"
  return "closed"
}

/** One piece of evidence about T, whatever carried it (a report is merged as what it reports). */
export type Evidence =
  | { readonly kind: "accepted"; readonly sessionID?: SessionID }
  | { readonly kind: "reserved" }
  | { readonly kind: "refused" }
  | { readonly kind: "tombstoned" }
  | {
      readonly kind: "closed-before-input" | "closed-input-unconfirmed"
      readonly sessionID: SessionID
      readonly state: BeforeInputState
    }
  | { readonly kind: "no-record" }
  | { readonly kind: "return"; readonly at: Timestamp; readonly sessionID?: SessionID }
  | { readonly kind: "close-notice"; readonly state: ClosedTaskState; readonly sessionID?: SessionID }
  | { readonly kind: "failure-notice"; readonly sessionID?: SessionID }
  | { readonly kind: "cancel"; readonly outcome: CancelResult }
  | {
      readonly kind: "reconcile-returned"
      readonly at: Timestamp
      readonly returnDelivery: "expired" | "pending" | "delivered"
      readonly returnHere: boolean
    }
  /** B's report of T's close (a reconcile answer, or a cancel's "already closed"); `accepted` when it carries B's
   * accepted receipt for T. Without that it proves nothing about admission: a start's receipt may still settle
   * `closed-before-input`. */
  | { readonly kind: "reconcile-close"; readonly state: ClosedTaskState; readonly accepted: boolean }
  | { readonly kind: "relationship-end"; readonly at: Timestamp }
  | { readonly kind: "expiry"; readonly exposed: boolean; readonly at: Timestamp }
  | { readonly kind: "withdrawal"; readonly exposed: boolean; readonly at: Timestamp }

/** B's final decision as evidence; an acceptance binds `sessionID` when the carrier names B's session. */
export const fromDecision = (decision: FinalDecision, sessionID?: string): Evidence => {
  switch (decision.type) {
    case "accepted":
      return { kind: "accepted", ...(sessionID === undefined ? {} : { sessionID: sessionID as SessionID }) }
    case "refused":
      return { kind: "refused" }
    case "tombstone":
      return { kind: "tombstoned" }
    default:
      return {
        kind: decision.type,
        sessionID: decision.result.sessionID as SessionID,
        state: decision.result.taskState,
      }
  }
}

/** How an incoming return or notice is admitted, and where it falls in T's history (K 5.3's labels). */
export type Admit =
  | { readonly mode: "wake" }
  | { readonly mode: "wake-rule" }
  | { readonly mode: "passive"; readonly history: "earlier" | "earlier-since-returned" | "after-close" }

export interface Merged {
  readonly view: View
  /** Admission of the item that carried the evidence, when it is a return or notice. */
  readonly admit?: Admit
  /** Evidence that contradicts what A holds: kept, recorded and shown, never resolved by guessing. */
  readonly conflict?: Evidence["kind"]
  /** An observation recorded with no change (a reconcile's `no record`, a `reserved` on a decided task, ...). */
  readonly recorded?: boolean
  /** A start's session, bound for the first time by this evidence: the once-guard for its pair (K 7.2). */
  readonly bound?: SessionID
  /** A's own notice to its session, by kind (K 4.2, 4.4). */
  readonly notify?: "no-record" | "return-not-delivered" | "return-delivered-unrecorded" | "closed-before-input"
}

const final = (admission: Admission) => admission !== "unknown" && admission !== "reserved"

/** Sets B's decision; a different final decision already held is a conflict, not a replacement. */
const decide = (view: View, admission: Admission): View | undefined =>
  final(view.admission) && view.admission !== admission ? undefined : { ...view, admission }

/** Binds a start's session once, from any accepted evidence naming it. */
const bind = (view: View, sessionID: SessionID | undefined): { view: View; bound?: SessionID } =>
  sessionID === undefined || view.peerSession !== null
    ? { view }
    : { view: { ...view, peerSession: sessionID }, bound: sessionID }

const closedBy = (view: View, state: ClosedTaskState): View => ({
  ...view,
  state: state.state,
  reason: "reason" in state && state.reason !== undefined ? state.reason : null,
  local: null,
  closedAt: state.closedAt,
  cancelling: false,
})

const localClose = (view: View, state: View["state"], local: LocalCause, at: Timestamp | null): View => ({
  ...view,
  state,
  reason: null,
  local,
  closedAt: at,
  cancelling: false,
})

/** Accepted evidence carried by a settlement: admission `accepted`, and a start's session bound. */
const accepted = (view: View, sessionID?: SessionID): Merged | { conflict: true } => {
  const decided = decide(view, "accepted")
  if (decided === undefined) return { conflict: true }
  const { view: next, bound } = bind(decided, sessionID)
  return bound === undefined ? { view: next } : { view: next, bound }
}

/** The evidence a cancel's answer reports, by what it reports (K 5.3; RK3). */
export const cancelEvidence = (outcome: CancelResult): Evidence | "cancelled" | "already-returned" | "none" => {
  if (outcome.kind === "cancelled" || outcome.kind === "closed-before-session-created") return "cancelled"
  if (outcome.kind === "never-admitted") return { kind: "refused" }
  if (outcome.kind === "tombstoned") return { kind: "tombstoned" }
  if (outcome.kind === "already-delivered") return "none"
  const original: OriginalInputReceipt | null = outcome.original
  if (original?.decision.type === "closed-before-input" || original?.decision.type === "closed-input-unconfirmed")
    return {
      kind: original.decision.type,
      sessionID: original.decision.result.sessionID,
      state: original.decision.result.taskState,
    }
  if (outcome.state.state === "returned") return "already-returned"
  return { kind: "reconcile-close", state: outcome.state, accepted: original?.decision.type === "accepted" }
}

/** K 5.3's table. */
export const merge = (view: View, evidence: Evidence): Merged => {
  const where = column(view)
  const keep = (extra: Omit<Merged, "view"> = {}): Merged => ({ view, ...extra })
  const conflict = (): Merged => keep({ conflict: evidence.kind, recorded: true })

  switch (evidence.kind) {
    case "accepted": {
      const merged = accepted(view, evidence.sessionID)
      return "conflict" in merged ? conflict() : merged
    }
    case "reserved":
      // Possible admission: it moves only `unknown`, on an open view; a decision is never replaced by it.
      if (where === "open" && view.admission === "unknown") return { view: { ...view, admission: "reserved" } }
      return keep({ recorded: true })
    case "refused":
    case "tombstoned": {
      const admission = evidence.kind
      if (where === "returnable-closed" || where === "returned") return conflict()
      const decided = decide(view, admission)
      if (decided === undefined) return conflict()
      if (where === "closed") return { view: decided }
      return { view: localClose(decided, "closed", "not-delivered", view.closedAt) }
    }
    case "closed-before-input":
    case "closed-input-unconfirmed": {
      if (where === "returned") return conflict()
      const decided = decide(view, evidence.kind)
      if (decided === undefined) return conflict()
      const session = decided.peerSession ?? evidence.sessionID
      if (where === "closed") return { view: { ...decided, peerSession: session } }
      const local = evidence.kind === "closed-before-input" ? "before-first-input" : "input-unconfirmed"
      return {
        view: {
          ...localClose(decided, "closed", local, evidence.state.closedAt),
          reason: "reason" in evidence.state && evidence.state.reason !== undefined ? evidence.state.reason : null,
          // Bound for status only: no pair is bound for a session that never received the task (K 7.2).
          peerSession: session,
        },
        notify: "closed-before-input",
      }
    }
    case "no-record":
      return keep({ recorded: true, ...(where === "open" ? { notify: "no-record" as const } : {}) })
    case "return": {
      const merged = accepted(view, evidence.sessionID)
      if ("conflict" in merged) return conflict()
      if (where === "returned") return { ...merged, view: merged.view }
      if (where === "closed") return { ...merged, admit: { mode: "passive", history: "after-close" } }
      // A stopped or tool-less task may still return, as native allows (R3 S49): admitted by native's wake rule.
      return {
        ...merged,
        view: {
          ...merged.view,
          state: "returned",
          reason: null,
          local: null,
          closedAt: evidence.at,
          cancelling: false,
        },
        admit: where === "open" ? { mode: "wake" } : { mode: "wake-rule" },
      }
    }
    case "close-notice": {
      const merged = accepted(view, evidence.sessionID)
      if ("conflict" in merged) return conflict()
      if (where === "open") return { ...merged, view: closedBy(merged.view, evidence.state), admit: { mode: "wake" } }
      const history = where === "returned" ? "earlier-since-returned" : "earlier"
      return { ...merged, admit: { mode: "passive", history } }
    }
    case "failure-notice": {
      const merged = accepted(view, evidence.sessionID)
      if ("conflict" in merged) return conflict()
      if (where === "open" || where === "returnable-closed") return { ...merged, admit: { mode: "wake-rule" } }
      return {
        ...merged,
        admit: { mode: "passive", history: where === "returned" ? "earlier" : "after-close" },
      }
    }
    case "cancel": {
      const reported = cancelEvidence(evidence.outcome)
      if (reported === "none") return keep({ recorded: true })
      if (reported === "already-returned") return keep({ recorded: true })
      if (reported === "cancelled") {
        if (where === "returnable-closed" || where === "returned") return conflict()
        const decided = decide(
          view,
          evidence.outcome.kind === "closed-before-session-created" ? "tombstoned" : "accepted",
        )
        if (decided === undefined) return conflict()
        if (where === "closed") return { view: decided, recorded: true }
        const at = "at" in evidence.outcome ? evidence.outcome.at : null
        return { view: { ...decided, state: "cancelled", reason: null, local: null, closedAt: at, cancelling: false } }
      }
      return merge(view, reported)
    }
    case "reconcile-returned": {
      if (where === "returned") return keep()
      if (evidence.returnDelivery === "pending" || (evidence.returnDelivery === "delivered" && evidence.returnHere))
        return keep()
      const local = evidence.returnDelivery === "expired" ? "return-not-delivered" : "return-delivered-unrecorded"
      // On a closed view only B's account is told; an expired return's text stays fetchable (K 4.4).
      if (where === "closed")
        return keep({ recorded: true, ...(local === "return-not-delivered" ? { notify: local } : {}) })
      const decided = decide(view, "accepted") ?? view
      return { view: localClose(decided, "returned", local, evidence.at), notify: local }
    }
    case "reconcile-close": {
      if (where === "closed") return keep({ recorded: true })
      const decided = evidence.accepted ? decide(view, "accepted") : view
      if (decided === undefined) return conflict()
      if (where === "open") return { view: closedBy(decided, evidence.state) }
      return { view: decided, recorded: true }
    }
    case "relationship-end":
      if (where === "open" || where === "returnable-closed")
        return { view: localClose(view, "closed", "relationship-ended", evidence.at) }
      return keep()
    case "expiry":
      if (where !== "open" || evidence.exposed) return keep()
      return { view: localClose(view, "closed", "not-delivered", evidence.at) }
    case "withdrawal":
      if (where !== "open") return keep()
      if (evidence.exposed) return { view: { ...view, cancelling: true } }
      return { view: localClose(view, "cancelled", "before-it-was-sent", evidence.at) }
  }
}
