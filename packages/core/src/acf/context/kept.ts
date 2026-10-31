export * as ContextKept from "./kept.js"

import { Schema } from "effect"
import { SessionMessage } from "@opencode/schema/session-message"
import type { PresentedMessage, PresentedRow, SeqInterval } from "@opencode/plugin/effect/acf-context"
import type { RecordEntry } from "./validate.js"
import { live } from "./validate.js"
import { contains } from "./intervals.js"

export interface Unit {
  readonly id: `ctx_${string}`
  readonly anchor: SessionMessage.ID
  readonly seq: number
  readonly spans: readonly SeqInterval[]
}
export interface Facts {
  readonly seqs: ReadonlyMap<string, number>
  readonly units: readonly Unit[]
}

/** Only entries already selected for this population are supplied; the carrier's anchor body need not be shown. */
export const facts = (rows: readonly PresentedRow[], entries: readonly RecordEntry[]): Facts => {
  const records = live(entries)
  const spans = new Map<string, SeqInterval[]>()
  for (const entry of records) {
    const record = entry.effective
    if (record.kind !== "omit" || !("unit" in record) || typeof record.unit !== "string") continue
    spans.set(record.unit, [...(spans.get(record.unit) ?? []), ...record.intervals])
  }
  return {
    seqs: new Map(rows.map((row) => [row.message.id, row.seq])),
    units: records
      .flatMap((entry): (Unit & { readonly createdSeq: number })[] =>
        entry.record.kind === "carrier" && entry.anchorSeq !== undefined
          ? [
              {
                id: `ctx_${entry.record.id}`,
                anchor: entry.record.anchor,
                seq: entry.anchorSeq,
                createdSeq: entry.createdSeq,
                spans: spans.get(entry.record.id) ?? [],
              },
            ]
          : [],
      )
      .sort((a, b) => a.seq - b.seq || a.createdSeq - b.createdSeq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  }
}

/** D26: a stored kept-range start and a separate identity at which to cut the converted summary request. */
export function cut(first: PresentedMessage | undefined, facts?: Facts) {
  if (!first) return { keepID: undefined, cutID: undefined }
  const seq = facts?.seqs.get(first.id)
  const unit = facts?.units.find((unit) => unit.id === first.id || (seq !== undefined && contains(unit.spans, seq)))
  if (unit) return { keepID: unit.anchor, cutID: unit.id }
  // A carrier without its load facts cannot safely become a persistent keepID. Summarize it instead of losing it.
  const stored = Schema.is(SessionMessage.ID)(first.id) ? first.id : undefined
  return { keepID: stored, cutID: stored }
}
