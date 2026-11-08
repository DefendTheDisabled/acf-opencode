import { Schema } from "effect"
import { SessionMessage } from "@opencode/schema/session-message"
import type { Model } from "@opencode/schema/model"
import type { ContextRowMetadata, PresentedRow, StoredRow } from "../../../../plugin/src/effect/acf-context-types.js"
import { userOnly } from "../../../../plugin/src/effect/acf-context.js"

export interface HandoverInput {
  readonly eventID?: string
  /** A resumed assistant defers the handover to the next step. */
  readonly resuming?: boolean
}
export interface HandoverResult {
  readonly boundary: { readonly id: SessionMessage.ID; readonly seq: number }
  readonly copies: readonly SessionMessage.ID[]
}
export const marking = (message: SessionMessage.Info): ContextRowMetadata | undefined => {
  const value = message.metadata?.acf
  return value !== null && typeof value === "object" ? (value as ContextRowMetadata) : undefined
}

/** Test model of the administrative row unit, not an additional persisted group table. */
export function handovers(rows: readonly StoredRow[]) {
  const ordered = [...rows].sort((a, b) => a.seq - b.seq)
  return ordered.flatMap((row, index) => {
    const owner = marking(row.message)?.handover?.owner
    if (row.message.type !== "compaction" || row.message.status !== "completed" || typeof owner !== "string") return []
    const suffix = ordered.slice(index + 1)
    const stop = suffix.findIndex((entry) => typeof marking(entry.message)?.copyOf !== "string")
    const copies = stop < 0 ? suffix : suffix.slice(0, stop)
    return [{ id: row.message.id, from: row.seq, to: copies.at(-1)?.seq ?? row.seq, owner }]
  })
}

/** Materialize an already-selected local presentation. This does not rebuild upstream metadata.recent or media. */
export function materialize(
  rows: readonly PresentedRow[],
  input: { readonly owner: string; readonly seq: number; readonly eventID: string; readonly model: Model.Ref },
) {
  const id = SessionMessage.ID.fromEvent(input.eventID)
  const head = rows.find((row) => row.message.type === "compaction" && row.message.status === "completed")
  const checkpoint =
    head?.message.type === "compaction" && head.message.status === "completed" ? head.message : undefined
  const boundary: StoredRow = {
    seq: input.seq,
    message: Schema.decodeUnknownSync(SessionMessage.Info)({
      id,
      type: "compaction",
      status: "completed",
      reason: "auto",
      model: checkpoint?.model ?? input.model,
      summary: checkpoint?.summary ?? "Context management handed over to native compaction.",
      metadata: {
        ...(checkpoint?.metadata?.recent === undefined ? {} : { recent: checkpoint.metadata.recent }),
        acf: { handover: { owner: input.owner } },
      },
      // A deterministic fake event time, not a production clock or a performance measurement.
      time: { created: input.seq, completed: input.seq },
    }),
  }
  const selected = rows.filter((row) => {
    if (row === head || userOnly(row.message)) return false
    const message = row.message
    // Exact CP-094 InstructionState.kind(): only rebaselinable updates are skipped, not dates or mixed legacy rows.
    return !(
      message.type === "system" &&
      message.metadata?.notice === "instructions" &&
      !message.metadata.instructionsRebaselined &&
      !(Array.isArray(message.metadata.instructionSources) && message.metadata.instructionSources.includes("core/date"))
    )
  })
  const copies: StoredRow[] = selected.map((row, index) => {
    const seq = input.seq + index + 1
    const message = row.message
    const metadata = message.metadata ?? {}
    const acf = metadata.acf !== null && typeof metadata.acf === "object" ? metadata.acf : {}
    const copy = {
      ...message,
      id: SessionMessage.ID.make(`${id}_${seq}`),
      metadata: { ...metadata, acf: { ...acf, copyOf: message.id } },
      ...(message.type === "assistant" || (message.type === "compaction" && message.status !== "running")
        ? { tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 }
        : {}),
      ...(message.type === "assistant" ? { snapshot: undefined } : {}),
    }
    // Encode/decode every generated stored row through the real codec, including carrier -> msg_ conversion.
    if (!Schema.is(SessionMessage.Info)(copy)) throw new Error("Handover produced an invalid decoded stored row")
    return {
      seq,
      message: Schema.decodeUnknownSync(SessionMessage.Info)(Schema.encodeSync(SessionMessage.Info)(copy)),
    }
  })
  return { boundary, copies }
}
