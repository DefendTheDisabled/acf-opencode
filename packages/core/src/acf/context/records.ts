export * as ContextRecords from "./records.js"

import type { CommitInput, StoredRow } from "@opencode/plugin/effect/acf-context"
import type { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { contains } from "./intervals.js"
import type { RecordEntry, validate } from "./validate.js"

/** Publish the complete stamp plan. result.closure is only the public newly-retired report. */
export function retire(
  input: Pick<CommitInput, "retire">,
  result: Pick<ReturnType<typeof validate>, "retire">,
): Pick<typeof AcfContextEvent.Committed.data.Type, "retire" | "closure"> {
  const roots = new Set(input.retire ?? [])
  return {
    retire: result.retire.filter((id) => roots.has(id)),
    closure: result.retire.filter((id) => !roots.has(id)),
  }
}

/** Resolve load-facing metadata after C0 validation. Projectors only write these facts. */
export function resolve(
  entries: readonly RecordEntry[],
  rows: readonly StoredRow[],
): (typeof AcfContextEvent.Committed.data.Type)["records"] {
  const seqs = new Map(rows.map((row) => [row.message.id, row.seq]))
  // All carriers are new in this validated batch; resolution is independent of submission order.
  // Only metadata leaves this helper. The projector never looks a carrier or a raw row up.
  const anchors = new Map(
    entries.filter((entry) => entry.record.kind === "carrier").map((entry) => [entry.record.id, entry.anchorSeq]),
  )
  return entries.map((entry) => {
    const record = entry.effective
    const targets =
      record.kind === "omit"
        ? rows
            .filter((row) => contains(record.intervals, row.seq) && !record.keep?.includes(row.message.id))
            .map((row) => row.message.id)
        : record.kind === "carrier"
          ? [record.anchor]
          : record.kind === "replace" || record.kind === "dropItem"
            ? [record.target.messageID]
            : []
    return {
      id: entry.record.id,
      kind: entry.record.kind,
      body: entry.record,
      targets,
      authorMessageID: entry.authorMessageID,
      authorSeq: entry.authorSeq,
      anchorSeq: entry.unit === undefined ? entry.anchorSeq : anchors.get(entry.unit),
      anchorTime: entry.anchorTime,
      unit: entry.unit,
      ...(record.kind === "omit"
        ? { omission: { intervals: record.intervals, keep: (record.keep ?? []).map((id) => seqs.get(id)!) } }
        : {}),
    }
  })
}
