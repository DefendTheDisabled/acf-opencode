import type { SessionMessage } from "@opencode/schema/session-message"
import type {
  ContextRecord,
  LabelTemplate,
  PresentedRow,
  RecordView,
  SeqInterval,
  StoredRow,
} from "../../../../plugin/src/effect/acf-context-types.js"
import { contains, omitted } from "./intervals.js"
import { numbered } from "./labels.js"
import { live, type RecordEntry } from "./validate.js"

export interface PresentOptions {
  /** Render/applicability interval: main [effective boundary, MAX_SAFE_INTEGER], or kept [keepSeq, compactionSeq-1]. */
  readonly population?: SeqInterval
  /** Required with in-force bodies only: build from all unretired metadata, including masked records, for this population. */
  readonly lineage?: Lineage
  readonly template?: LabelTemplate | null
  /** Conversion knows which rows render reasoning as text; raw schema metadata does not encode this decision. */
  readonly reasoningAsText?: ReadonlySet<SessionMessage.ID>
}
/** Population-bound carrier applicability. Build once from all UNRETIRED metadata, including masked carriers.
 * The validated supersede DAG is reduced in O(records + edges), without materializing transitive root sets.
 * A missing key means no presenting carrier was reached, so a linked record keeps its own anchor test. */
export type Lineage = ReadonlyMap<string, boolean>
export type LineageEntry = Pick<RecordView, "id" | "kind" | "anchorSeq" | "supersedes" | "retired">
/** Bridge for the complete-body fake/pure call; Core's SelectionRecord metadata already has this flat shape. */
export const metadata = (entry: RecordEntry): LineageEntry => ({
  id: entry.record.id,
  kind: entry.record.kind,
  anchorSeq: entry.anchorSeq,
  supersedes: entry.supersedes,
  retired: entry.retired,
})
export function lineage(records: readonly LineageEntry[], population: SeqInterval): Lineage {
  const surviving = records.filter((entry) => !entry.retired)
  const carriers = new Map(surviving.filter((entry) => entry.kind === "carrier").map((entry) => [entry.id, entry]))
  const masked = new Set(surviving.flatMap((entry) => entry.supersedes))
  const pending = new Map([...carriers.keys()].map((id) => [id, 0]))
  // Keep target IDs even when their retired carrier is absent from this metadata read. They receive
  // a presenting result, but cannot propagate any retired supersede edges of their own.
  for (const entry of carriers.values())
    for (const id of new Set(entry.supersedes)) pending.set(id, (pending.get(id) ?? 0) + 1)
  const reached = new Map<string, { readonly found: boolean; readonly applicable: boolean }>()
  const ready = [...pending.keys()].filter((id) => pending.get(id) === 0)
  for (const id of ready) {
    const entry = carriers.get(id)
    const result =
      entry && !masked.has(id)
        ? { found: true, applicable: entry.anchorSeq !== undefined && contains([population], entry.anchorSeq) }
        : (reached.get(id) ?? { found: false, applicable: false })
    reached.set(id, result)
    if (!entry) continue
    for (const target of new Set(entry.supersedes)) {
      const previous = reached.get(target)
      reached.set(target, {
        found: (previous?.found ?? false) || result.found,
        applicable: (previous?.applicable ?? false) || result.applicable,
      })
      pending.set(target, pending.get(target)! - 1)
      if (pending.get(target) === 0) ready.push(target)
    }
  }
  return new Map([...reached].flatMap((entry) => (entry[1].found ? [[entry[0], entry[1].applicable] as const] : [])))
}
/** Unit gate for structurally live/unmasked records; use an index from the same snapshot and population.
 * Unlinked records pass through. Carrier products also keep their separate own-anchor population bound. */
export const applies = (entry: Pick<RecordEntry, "unit" | "anchorSeq">, population: SeqInterval, lineage: Lineage) =>
  entry.unit === undefined ||
  (lineage.get(entry.unit) ?? (entry.anchorSeq !== undefined && contains([population], entry.anchorSeq)))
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
          // Every text item is source text, even beside files or other content. Hosted output is untouched.
          if (item.type !== "tool" || item.executed === true || item.state.status !== "completed") return item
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
  return { ...row, message: { ...message, text: message.text.replace(pattern, "") } }
}

export function present(
  rows: readonly StoredRow[],
  records: readonly RecordEntry[],
  options: PresentOptions = {},
): PresentedRow[] {
  const population = options.population ?? { lo: 0, hi: Number.MAX_SAFE_INTEGER }
  // Masks stay structural; only an unmasked linked record can follow its unit's presenting lineage.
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
      return contains([population], row.seq) && !(omissions[sweep.index] && omissions[sweep.index]!.lo <= row.seq)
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
    if (original.type !== "assistant")
      return [
        {
          ...row,
          message: "text" in original && texts.has(undefined) ? { ...original, text: texts.get(undefined)! } : original,
        },
      ]
    const message: SessionMessage.Assistant = {
      ...original,
      // Absolute indices refer to the ORIGINAL content, even when an earlier tool item is dropped.
      content: original.content.flatMap((item, index): SessionMessage.AssistantContent[] => {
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
    return !message.content.length && dropped.size ? [] : [{ ...row, message }]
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
