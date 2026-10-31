import { Option, Schema } from "effect"
import { Message } from "../../../../ai/src/schema/messages.js"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Boundary, Population, StoredRow } from "../../../../plugin/src/effect/acf-context-types.js"

/** Test-only mirror of 9bbb history.ts:35-88,210-223. M1b uses upstream's own exports, never this copy. */
export const isNative = (message: SessionMessage.Info) =>
  message.type === "compaction" && message.status === "completed" && message.native?.messages !== undefined

// Reuse the actual upstream schema subtree, exported verbatim, rather than invent a native-window shape.
export const NativeWindow = Schema.toCodecJson(Schema.Array(Message))
const decode = Schema.decodeUnknownOption(NativeWindow)
export const replayable = (message: SessionMessage.Info, boundary: Boundary) =>
  !isNative(message) ||
  boundary === "latest" ||
  (message.type === "compaction" &&
    message.status === "completed" &&
    boundary !== "local" &&
    message.model?.providerID === boundary.providerID &&
    message.model.id === boundary.id &&
    Option.isSome(decode(message.native?.messages)))

export function select(rows: readonly StoredRow[], boundary: Boundary, before?: number): Population {
  const ordered = [...rows].sort((a, b) => a.seq - b.seq)
  const first = ordered.findLast((row) => {
    const message = row.message
    return (
      message.type === "compaction" &&
      message.status === "completed" &&
      (before === undefined || row.seq < before) &&
      (boundary === "latest" ||
        message.native?.messages == null ||
        (boundary !== "local" && message.model?.providerID === boundary.providerID && message.model.id === boundary.id))
    )
  })
  if (first && !replayable(first.message, boundary)) return select(rows, boundary, first.seq)
  const start = first?.seq ?? 0
  const entries = ordered.filter((row) => row.seq >= start)
  const native = entries.findLast((row) => isNative(row.message))
  const keepID = first?.message.metadata?.keepID
  const kept = typeof keepID === "string" ? ordered.find((row) => row.message.id === keepID) : undefined
  return {
    boundary: start,
    ...(kept && first ? { kept: { from: kept.seq, to: first.seq } } : {}),
    skipped: entries
      .filter(
        (row) =>
          (row.message.type === "system" && native && row.seq < native.seq) || !replayable(row.message, boundary),
      )
      .map((row) => row.seq),
  }
}
