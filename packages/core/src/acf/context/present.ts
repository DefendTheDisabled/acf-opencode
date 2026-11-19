import type { SessionMessage } from "@opencode/schema/session-message"
import type {
  ContextRecord,
  LabelTemplate,
  PresentedRow,
  SeqInterval,
  StoredRow,
} from "../../../../plugin/src/effect/acf-context-types.js"
import {
  applies,
  contains,
  userOnly,
  lineage,
  type Lineage,
  type LineageEntry,
} from "../../../../plugin/src/effect/acf-context.js"
export { applies, lineage, type Lineage, type LineageEntry }
import { omitted } from "./intervals.js"
import { numbered } from "./labels.js"
import { live, type RecordEntry } from "./validate.js"

export interface PresentOptions {
  /** Shared mechanism: main [effective boundary, MAX_SAFE_INTEGER], or a pre-enrollment kept slice. */
  readonly population?: SeqInterval
  /** Host integrity (coverage): required with in-force bodies only; all unretired metadata for this population. */
  readonly lineage?: Lineage
  readonly template?: LabelTemplate | null
  /** Conversion knows which rows render reasoning as text; raw schema metadata does not encode this decision. */
  readonly reasoningAsText?: ReadonlySet<SessionMessage.ID>
}
/** Bridge for the complete-body fake/pure call; Core's SelectionRecord metadata already has this flat shape. */
export const metadata = (entry: RecordEntry): LineageEntry => ({
  id: entry.record.id,
  kind: entry.record.kind,
  anchorSeq: entry.anchorSeq,
  supersedes: entry.supersedes,
  retired: entry.retired,
})
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
/** Shared mechanism: strip the supplied template's escaped literals before applying records.
 * ICM-originated default: the message-prefix/digits or block-prefix/digits handle grammar. */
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
            // Host integrity: changed assistant text loses signed/provider proof.
            return text === item.text ? item : { type: "text" as const, text }
          }
          // Every text item is source text, even beside files or other content. Hosted output is untouched.
          if (item.type !== "tool" || item.executed === true) return item
          if (item.state.status === "error") {
            const message = item.state.error.message.replace(pattern, "")
            return message === item.state.error.message
              ? item
              : { ...item, state: { ...item.state, error: { ...item.state.error, message } } }
          }
          if (item.state.status !== "completed") return item
          const rewrite = (content: SessionMessage.ToolStateCompleted["content"][number]) =>
            content.type === "text" ? { ...content, text: content.text.replace(pattern, "") } : content
          return {
            ...item,
            state: {
              ...item.state,
              content: [rewrite(item.state.content[0]), ...item.state.content.slice(1).map(rewrite)] as const,
            },
          }
        }),
      },
    }
  if (message.type === "compaction" && message.status === "completed")
    return message.native?.messages !== undefined
      ? row
      : {
          ...row,
          message: { ...message, summary: message.summary.replace(pattern, "") },
        }
  if (!numbered(message.type) || ["location-switched", "compaction"].includes(message.type) || !("text" in message))
    return row
  return {
    ...row,
    message: {
      ...message,
      text: message.text.replace(pattern, ""),
      ...(message.type === "user" && message.skills
        ? {
            skills: message.skills.map((skill) =>
              skill.text === undefined ? skill : { ...skill, text: skill.text.replace(pattern, "") },
            ),
          }
        : {}),
    },
  }
}

/** Shared mechanism: source echo stripping, records, then ordered carrier merge. */
export function present(
  rows: readonly StoredRow[],
  records: readonly RecordEntry[],
  options: PresentOptions = {},
): PresentedRow[] {
  const population = options.population ?? { lo: 0, hi: Number.MAX_SAFE_INTEGER }
  // Host integrity (coverage): masks stay structural; linked records use this population's presenting lineage.
  const resolved = options.lineage ?? lineage(records.map(metadata), population)
  const active = live(records).filter((entry) => applies(entry, population, resolved))
  const updates = new Map<SessionMessage.ID, Extract<ContextRecord, { kind: "replace" | "dropItem" }>[]>()
  for (const entry of active) {
    const record = entry.effective
    if (record.kind !== "replace" && record.kind !== "dropItem") continue
    const items = updates.get(record.target.messageID) ?? []
    items.push(record)
    updates.set(record.target.messageID, items)
  }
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
  // The loader supplies seq order. Preserve the public pure function's tolerance of unordered input as well.
  const ordered = rows.every((row, index) => !index || rows[index - 1]!.seq <= row.seq)
    ? rows
    : [...rows].sort((a, b) => a.seq - b.seq)
  const sweep = { index: 0 }
  const source = ordered
    .filter((row) => {
      while (sweep.index < omissions.length && omissions[sweep.index]!.hi < row.seq) sweep.index++
      return (
        !userOnly(row.message) &&
        contains([population], row.seq) &&
        !(omissions[sweep.index] && omissions[sweep.index]!.lo <= row.seq)
      )
    })
    .map((row) => strip(row, options))
  const changed = source.flatMap((row): StoredRow[] => {
    const changes = updates.get(row.message.id) ?? []
    if (!changes.length) return [row]
    const texts = new Map<number | undefined, string>()
    const calls = new Map<string, { input?: Readonly<Record<string, unknown>>; output?: string }>()
    const dropped = new Set<string>()
    for (const record of changes) {
      if (record.kind === "dropItem") {
        dropped.add(record.target.callID)
        continue
      }
      if (record.field === "text") {
        texts.set(record.target.ordinal, record.value)
        continue
      }
      const prior = calls.get(record.target.callID)
      calls.set(record.target.callID, {
        ...prior,
        ...(record.field === "tool.input" ? { input: record.value } : { output: record.value }),
      })
    }
    const original = row.message
    // Host integrity: Q-AF widens text replacement to a completed summary, never an opaque native window.
    if (original.type !== "assistant")
      return [
        {
          ...row,
          message:
            original.type === "compaction" &&
            original.status === "completed" &&
            original.native?.messages === undefined &&
            texts.has(undefined)
              ? { ...original, summary: texts.get(undefined)! }
              : "text" in original && texts.has(undefined)
                ? { ...original, text: texts.get(undefined)! }
                : original,
        },
      ]
    const message: SessionMessage.Assistant = {
      ...original,
      // Absolute indices refer to the ORIGINAL content, even when an earlier tool item is dropped.
      content: original.content.flatMap((item, index): SessionMessage.AssistantContent[] => {
        // Host integrity: changed assistant text loses signed/provider proof.
        if (item.type === "text" && texts.has(index)) return [{ type: "text", text: texts.get(index)! }]
        if (item.type !== "tool") return [item]
        if (dropped.has(item.id)) return []
        const change = calls.get(item.id)
        if (!change || (item.state.status !== "completed" && item.state.status !== "error")) return [item]
        const input = change.input ?? item.state.input
        if (change.output === undefined) return [{ ...item, state: { ...item.state, input } }]
        if (item.state.status === "error")
          return [
            {
              ...item,
              state: {
                ...item.state,
                input,
                error: { type: item.state.error.type, message: change.output },
                content: undefined,
              },
            },
          ]
        // ICM-originated default: replacing output preserves every original file item in place (v1 parity).
        const first = item.state.content.findIndex((part) => part.type === "text")
        const parts = item.state.content.flatMap(
          (part, index): SessionMessage.ToolStateCompleted["content"][number][] =>
            part.type === "file" ? [part] : index === first ? [{ type: "text", text: change.output! }] : [],
        )
        // Replacing a text item cannot empty this list; without one, insert text ahead of all original files.
        const content: SessionMessage.ToolStateCompleted["content"] =
          first === -1 ? [{ type: "text", text: change.output }, ...parts] : [parts[0]!, ...parts.slice(1)]
        return [{ ...item, state: { ...item.state, input, content } }]
      }),
    }
    // ICM-originated default: a drop-emptied turn retains identity for a trailing label when emit is enabled.
    // Originally empty rows are unchanged; N-1's host-integrity exception belongs to plan().
    return !message.content.length && dropped.size && !options.template?.emit ? [] : [{ ...row, message }]
  })
  // Shared mechanism: hide products independently, then place surviving carriers immediately before their anchors.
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
    if (entry.anchorTime === undefined) throw new Error(`Carrier ${record.id} lacks committed anchor time`)
    return [
      {
        seq: entry.anchorSeq!,
        message: { type: "synthetic", id: `ctx_${record.id}`, text: record.text, time: { created: entry.anchorTime } },
      },
    ]
  })
  // Merge sorted streams, keeping same-anchor carriers ahead of the anchor body, without a per-row join.
  const result: PresentedRow[] = []
  const cursor = { index: 0 }
  for (const row of changed) {
    while (cursor.index < products.length && products[cursor.index]!.seq <= row.seq)
      result.push(products[cursor.index++]!)
    result.push(row)
  }
  while (cursor.index < products.length) result.push(products[cursor.index++]!)
  return result
}
