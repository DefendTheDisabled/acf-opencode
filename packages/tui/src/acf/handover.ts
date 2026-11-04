import type { SessionMessageInfo, SessionMessageUser } from "@opencode/client"
import { isRecord } from "../util/record"

// CP-ocp-097 17.4: when Core hands a session over from its context owner to native compaction, it writes one unit of
// stored rows: a completed compaction marked `metadata.acf.handover = { owner }` (the boundary), then one copy of
// every message the model was being shown, each marked `metadata.acf.copyOf = <original ID>`. The marks are the only
// identity. The session's context pointer is cleared when the owner returns, and the unit still stands.
//
// Administrative carry rows are summarized by count, with no inner fork/revert targets. Replacements and carriers can
// contain presented-only text; full bodies and their marks remain available in the raw JSON export.
const marks = (message: SessionMessageInfo) => {
  const acf = message.metadata?.acf
  return isRecord(acf) ? acf : undefined
}

/** A materialized presentation row, not another executed conversation turn. */
export function isCarriedCopy(message: SessionMessageInfo) {
  return typeof marks(message)?.copyOf === "string"
}

/** A prompt the user sent, not the copy of one that a handover wrote: the only kind a fork or revert can target. */
export function isSentPrompt(message: SessionMessageInfo): message is SessionMessageUser {
  return message.type === "user" && !isCarriedCopy(message)
}

/** The first row of a handover unit. */
export function isHandoverBoundary(message: SessionMessageInfo) {
  if (message.type !== "compaction" || message.status !== "completed") return false
  const handover = marks(message)?.handover
  return isRecord(handover) && typeof handover.owner === "string"
}

/**
 * How many copies each handover boundary carries: the run of copies right after it, which ends at the first message
 * that is not one. Copies with no boundary before them (a history page that starts inside a unit) count for none.
 */
export function handoverUnits(messages: readonly SessionMessageInfo[]) {
  const units = new Map<string, number>()
  let boundary: string | undefined
  for (const message of messages) {
    if (isHandoverBoundary(message)) {
      boundary = message.id
      continue
    }
    if (boundary !== undefined && isCarriedCopy(message)) {
      units.set(boundary, (units.get(boundary) ?? 0) + 1)
      continue
    }
    boundary = undefined
  }
  return units
}

export function carriedOverLine(count: number) {
  return `${count} message${count === 1 ? "" : "s"} carried over from context management`
}
