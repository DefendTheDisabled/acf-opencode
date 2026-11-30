// CP-ocp-115: the two native continuations of a real cancel, shared by the canonical smoke and the H driver so they
// cannot drift. Natively the cancel tool either reports the accepted outcome inline (its inline first attempt was
// decided inside the call) or returns the pending acknowledgement, after which the worker delivers the cancel and an
// accepted notice is admitted separately (K 2.8.8: a busy inline claim commits nothing and the worker rereads).
import { Database } from "bun:sqlite"
import { peerDefaults } from "../../../../src/acf/interlink/contract"
import { defaults as networkDefaults } from "../../../../src/acf/interlink/network/settings"
import { InterlinkText } from "../../../../src/acf/interlink/text"
import { type Call, idle, nativeNoticeReceipt, nativeReplyBetween, requireFact, seen, settleTool, type Source } from "./assert"
import type { Home } from "./home"
import { acceptedCancelReply, cancelOutcomeItem, type CancelText, type scriptedModel } from "./model"

type Model = ReturnType<typeof scriptedModel>
export type CancelShape = "inline" | "pending"

/** One retry step, one attempt and a margin: the latest a pending cancel's accepted notice is waited for. */
export const cancelRetryWindow = peerDefaults.retrySteps[0]! + networkDefaults.attemptMs + 5_000

/** The exact accepted outcome and pending acknowledgement for cancelling `task`, an unread input on `receiver`. */
export function cancelTexts(task: string, receiver: string): CancelText {
  return {
    task,
    accepted: InterlinkText.peer.outcome.cancelled(task, receiver, {
      kind: "cancelled", at: "2000-01-01T00:00:00.000Z", input: { kind: "withdrawn-before-read" },
    }),
    pending: InterlinkText.peer.withdrawn.requested(task, receiver),
  }
}

/**
 * The armed cancel's observed continuation shape and its persisted tool result, which must be the exact text of that
 * shape. `check` sees the shape before the tool settles (a case that requires one shape refuses the other there).
 */
export async function cancelContinuation(home: Home, session: string, model: Model, label: string, expected: CancelText,
  check?: (shape: CancelShape) => void) {
  const complete = await seen(model, `${label}-Complete`)
  const shape = complete.cancelShape
  requireFact(shape, "No observed exact native cancel continuation shape")
  check?.(shape)
  const result = await settleTool(home, session, model, label, "interlink")
  requireFact(result.state === "completed" && result.output === expected[shape === "inline" ? "accepted" : "pending"],
    "Persisted cancel tool result disagrees with the exact scripted continuation")
  return { shape, result: result satisfies Call & { readonly state: "completed" } }
}

/** The model's own accepted-outcome request for the shape: the continuation itself inline, else the separate notice. */
export async function cancelOutcomeItemSeen(model: Model, label: string, shape: CancelShape, within: number) {
  const outcome = await seen(model, shape === "inline" ? `${label}-Complete` : `${label}-Complete-Accepted`, within)
  const item = outcome.noticeItem
  requireFact(item, "The real cancel case did not name its accepted native notice item")
  return item
}

/**
 * The accepted notice in the caller's native history, by its exact item and outcome text, and its successful reply;
 * for the pending shape also the separate successful acknowledgement between the tool message and the notice.
 * Runs on a live home (after the caller is idle) or a stopped one alike.
 */
export async function cancelOutcomeNotice(source: Source, caller: string, item: string, expected: CancelText,
  shape: CancelShape, toolMessage: string) {
  const notice = await nativeNoticeReceipt(source, caller, item,
    (text) => cancelOutcomeItem(text, expected.task, expected.accepted) === item,
    shape === "inline" ? "Fixture completed" : acceptedCancelReply)
  // The pending shape's separate acknowledgement, by its own row ID, so a stopped replay compares that exact row.
  const acknowledgement = shape === "pending"
    ? await nativeReplyBetween(source, caller, toolMessage, notice.seq, "Fixture completed")
    : null
  return { ...notice, acknowledgement }
}

/**
 * The stored delivery history of the accepted cancel row and its notice, from a stopped caller's file (read-only,
 * finalized). `first_sent_at` is the first committed claim, not a byte witness. Inline, the tool's own claim decided
 * the cancel, so no missed-claim cause applies. Pending, K stores no record of a busy inline claim (it commits
 * nothing), so these rows cannot name why the tool did not decide it: the cause is not established, never inferred.
 */
export function storedCancelTiming(file: string, cancel: string, notice: string, shape: CancelShape) {
  const database = new Database(file, { readonly: true, create: false, strict: true })
  try {
    const out = database.query<Record<string, unknown>, [string]>(
      `SELECT time_created, first_sent_at, last_attempt_at, next_attempt_at, decided_at, attempts, in_flight, delivery,
              last_observation FROM _acf_interlink_out WHERE id = ? AND kind = 'cancel'`)
    const stored = database.query<{ time_created: number }, [string]>(
      "SELECT time_created FROM session_message WHERE id = ? AND type = 'synthetic'")
    try {
      const rows = out.all(cancel)
      const notices = stored.all(notice)
      requireFact(rows.length === 1 && notices.length === 1, "The stopped caller does not hold exactly one accepted cancel row and its notice")
      const row = rows[0]!
      const observation = typeof row.last_observation === "string" ? JSON.parse(row.last_observation) : row.last_observation
      return {
        created: row.time_created, firstClaim: row.first_sent_at, lastAttempt: row.last_attempt_at, nextAttempt: row.next_attempt_at,
        decided: row.decided_at, attempts: row.attempts, inFlight: row.in_flight, delivery: row.delivery, lastObservation: observation,
        notice: notices[0]!.time_created,
        cause: shape === "inline"
          ? "not applicable: the tool's inline attempt decided the cancel"
          : "not established: no stored record names why the tool's inline attempt did not decide the cancel",
      }
    } finally {
      out.finalize()
      stored.finalize()
    }
  } finally {
    database.close(true)
  }
}

/** Live: wait for the outcome request, then the caller's idle, then the notice receipt. */
export async function settleCancelOutcome(home: Home, caller: string, model: Model, label: string, expected: CancelText,
  shape: CancelShape, toolMessage: string, within: number) {
  const item = await cancelOutcomeItemSeen(model, label, shape, within)
  await idle(home, caller)
  return { item, notice: await cancelOutcomeNotice(home, caller, item, expected, shape, toolMessage) }
}
