import { DateTime } from "effect"
import type { SessionMessage } from "@opencode/schema/session-message"
import type {
  LabelTemplate,
  PresentedRow,
  SeqInterval,
  StoredRow,
} from "../../../../plugin/src/effect/acf-context-types.js"
import { contains, omitted } from "./intervals.js"
import { numbered } from "./labels.js"
import { live, type RecordEntry } from "./validate.js"

export interface PresentOptions {
  /** The effective boundary AFTER native-window fallback, not the initially requested boundary. */
  readonly population?: SeqInterval
  readonly template?: LabelTemplate | null
  /** Conversion knows which rows render reasoning as text; raw schema metadata does not encode this decision. */
  readonly reasoningAsText?: ReadonlySet<SessionMessage.ID>
}
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
export const stripPattern = (template: LabelTemplate) =>
  new RegExp(
    `${escape(template.open)}(?:${escape(template.prefix)}\\d{${template.minDigits},}|${escape(template.blockPrefix)}\\d+)${escape(template.close)}`,
    "g",
  )

function strip(row: StoredRow, options: PresentOptions): StoredRow {
  if (!options.template) return row
  const pattern = stripPattern(options.template)
  const message = row.message
  if (message.type === "assistant")
    return {
      ...row,
      message: {
        ...message,
        content: message.content.map((item) => {
          if (item.type === "text" && !options.reasoningAsText?.has(message.id)) {
            const text = item.text.replace(pattern, "")
            return text === item.text ? item : { type: "text" as const, text }
          }
          // Stored local outputs are always Content[]. Only a single text lowers to a string result.
          if (
            item.type !== "tool" ||
            item.executed === true ||
            item.state.status !== "completed" ||
            item.state.content.length !== 1 ||
            item.state.content[0]?.type !== "text"
          )
            return item
          return {
            ...item,
            state: {
              ...item.state,
              content: [{ type: "text" as const, text: item.state.content[0].text.replace(pattern, "") }] as const,
            },
          }
        }),
      },
    }
  if (!numbered(message.type) || ["location-switched", "compaction"].includes(message.type) || !("text" in message))
    return row
  return { ...row, message: { ...message, text: message.text.replace(pattern, "") } }
}

export function present(
  rows: readonly StoredRow[],
  records: readonly RecordEntry[],
  options: PresentOptions = {},
): PresentedRow[] {
  const active = live(records)
  const seqs = new Map(rows.map((row) => [row.message.id, row.seq]))
  const omissions = omitted(
    active.flatMap((entry) =>
      entry.effective.kind === "omit"
        ? [
            {
              intervals: entry.effective.intervals,
              keep: (entry.effective.keep ?? []).flatMap((id) => (seqs.has(id) ? [seqs.get(id)!] : [])),
            },
          ]
        : [],
    ),
  )
  const population = options.population ?? { lo: 0, hi: Number.MAX_SAFE_INTEGER }
  const source = rows
    .filter((row) => contains([population], row.seq) && !contains(omissions, row.seq))
    .map((row) => strip(row, options))
  const changed = source.flatMap((row): StoredRow[] => {
    const updates = active
      .map((entry) => entry.effective)
      .filter(
        (record) =>
          (record.kind === "replace" || record.kind === "dropItem") && record.target.messageID === row.message.id,
      )
    const message = updates.reduce<SessionMessage.Info>((message, record) => {
      if (record.kind === "dropItem" && message.type === "assistant")
        return {
          ...message,
          content: message.content.filter((item) => item.type !== "tool" || item.id !== record.target.callID),
        }
      if (record.kind !== "replace") return message
      if (record.field === "text" && typeof record.value === "string") {
        const text = record.value
        if (message.type === "assistant")
          return {
            ...message,
            content: message.content.map((item, index) =>
              item.type === "text" && index === (record.target.ordinal ?? 0) ? { type: "text", text } : item,
            ),
          }
        if ("text" in message) return { ...message, text }
      }
      if (record.field === "shell.output" && message.type === "shell" && typeof record.value === "string")
        return {
          ...message,
          output: { output: record.value, cursor: record.value.length, size: record.value.length, truncated: false },
        }
      if (message.type !== "assistant") return message
      return {
        ...message,
        content: message.content.map((item) => {
          if (
            item.type !== "tool" ||
            item.id !== record.target.callID ||
            (item.state.status !== "completed" && item.state.status !== "error")
          )
            return item
          if (record.field === "tool.input" && typeof record.value !== "string")
            return { ...item, state: { ...item.state, input: record.value } }
          if (record.field === "tool.output")
            return {
              ...item,
              state: {
                ...item.state,
                content: [
                  {
                    type: "text" as const,
                    text: typeof record.value === "string" ? record.value : JSON.stringify(record.value),
                  },
                ] as const,
              },
            }
          return item
        }),
      }
    }, row.message)
    return message.type === "assistant" &&
      message.content.length === 0 &&
      updates.some((item) => item.kind === "dropItem")
      ? []
      : [{ ...row, message }]
  })
  const hidden = new Set(active.flatMap((entry) => (entry.record.kind === "hideCarrier" ? [entry.record.carrier] : [])))
  const carriers = active
    .filter(
      (entry) =>
        entry.record.kind === "carrier" &&
        entry.anchorSeq !== undefined &&
        contains([population], entry.anchorSeq) &&
        !hidden.has(entry.record.id),
    )
    .sort(
      (a, b) =>
        a.anchorSeq! - b.anchorSeq! ||
        a.createdSeq - b.createdSeq ||
        (a.record.id < b.record.id ? -1 : a.record.id > b.record.id ? 1 : 0),
    )
  const products: PresentedRow[] = carriers.flatMap((entry): PresentedRow[] => {
    const record = entry.record
    if (record.kind !== "carrier") return []
    const anchor = rows.find((row) => row.message.id === record.anchor)
    // Time is not semantically used for placement. Reuse a decoded time, never invent a stored row.
    const time = anchor?.message.time ?? { created: DateTime.makeUnsafe(0) }
    return [
      {
        seq: entry.anchorSeq!,
        message: { type: "synthetic", id: `ctx_${record.id}`, text: record.text, time: { created: time.created } },
      },
    ]
  })
  // Stable sort keeps same-anchor carriers in their revision/ID order, ahead of the anchor body.
  return [...products, ...changed].sort((a, b) => a.seq - b.seq)
}
