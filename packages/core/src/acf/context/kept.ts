export * as ContextKept from "./kept.js"

import { and, eq, inArray } from "drizzle-orm"
import { Effect, Schema } from "effect"
import type { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import type { PresentedMessage, SeqInterval } from "@opencode/plugin/effect/acf-context"
import type { Database } from "../../database/database.js"
import { SessionMessageTable } from "../../session/sql.js"
import type { ContextStore } from "./store.js"
import type { ContextSelection } from "./selection.js"
import { applies, lineage, type Lineage } from "./present.js"

export interface Window {
  readonly population: SeqInterval
  readonly index: Lineage
}
/** References to the load's existing metadata, rows and indexes. No retention work is done at load time. */
export interface Facts {
  readonly records: readonly (ContextStore.SelectionRecord & ContextSelection.Record)[]
  readonly seqs: ReadonlyMap<PresentedMessage["id"], number>
  readonly windows: { readonly main?: Window; readonly kept?: Window }
  readonly newest: number
}

/** CP v0.22: try only anchor crossings; shared applicability is the entire retention policy. */
export const cut = Effect.fn("ContextKept.cut")(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  first: PresentedMessage | undefined,
  facts?: Facts,
) {
  if (!first) return { keepID: undefined, cutID: undefined, candidates: 0 }
  const stored = Schema.is(SessionMessage.ID)(first.id) ? first.id : undefined
  if (!facts) return { keepID: stored, cutID: stored, candidates: 0 }
  const start =
    facts.seqs.get(first.id) ??
    facts.records.find((record) => record.kind === "carrier" && `ctx_${record.id}` === first.id)?.anchorSeq
  if (start === undefined) return { keepID: stored, cutID: stored, candidates: 0 }

  const finish = Effect.fnUntraced(function* (seq: number, candidates: number) {
    const shown = [...facts.seqs].find((row) => row[1] >= seq && row[1] <= facts.newest)
    const raw =
      seq === start && stored
        ? stored
        : [...facts.seqs].find((row) => row[1] === seq && Schema.is(SessionMessage.ID)(row[0]))?.[0]
    const anchor = facts.records.find((record) => record.kind === "carrier" && record.anchorSeq === seq)?.target
    const known = raw && Schema.is(SessionMessage.ID)(raw) ? raw : anchor
    const row = known
      ? undefined
      : yield* db
          .select({ id: SessionMessageTable.id })
          .from(SessionMessageTable)
          .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.seq, seq)))
          .get()
          .pipe(Effect.orDie)
    const keepID = known ?? row?.id
    if (!keepID) return yield* Effect.die(new Error(`Missing stored kept anchor: ${sessionID}/${seq}`))
    return { keepID, cutID: shown?.[0], candidates }
  })

  const linked = facts.records.filter((record) => !record.masked && record.unit !== undefined)
  if (linked.length === 0) return yield* finish(start, 0)
  const windows = [facts.windows.main, facts.windows.kept].filter((window): window is Window => window !== undefined)
  const active = linked.filter((record) => windows.some((window) => applies(record, window.population, window.index)))
  const seqs = new Map(facts.seqs)
  const targets = [
    ...new Set(
      active.flatMap((record) =>
        (record.kind === "replace" || record.kind === "dropItem") && record.target && !seqs.has(record.target)
          ? [record.target]
          : [],
      ),
    ),
  ]
  if (targets.length) {
    const rows = yield* db
      .select({ id: SessionMessageTable.id, seq: SessionMessageTable.seq })
      .from(SessionMessageTable)
      .where(and(eq(SessionMessageTable.session_id, sessionID), inArray(SessionMessageTable.id, targets)))
      .all()
      .pipe(Effect.orDie)
    for (const row of rows) seqs.set(row.id, row.seq)
  }
  const anchors = [
    ...new Set(
      facts.records.flatMap((record) =>
        (record.kind === "carrier" || record.unit !== undefined) &&
        record.anchorSeq !== undefined &&
        record.anchorSeq < start
          ? [record.anchorSeq]
          : [],
      ),
    ),
  ].sort((left, right) => right - left)
  for (const [offset, seq] of [start, ...anchors].entries()) {
    const population = { lo: seq, hi: facts.newest }
    const index = lineage(facts.records, population)
    const valid = active.every((record) => {
      const reaches =
        record.kind === "omit"
          ? record.omission.intervals.some((span) => span.hi >= seq)
          : (record.kind === "replace" || record.kind === "dropItem") &&
            record.target !== undefined &&
            (seqs.get(record.target) ?? -1) >= seq
      return !reaches || applies(record, population, index)
    })
    if (valid) return yield* finish(seq, offset + 1)
  }
  return yield* Effect.die(new Error(`No valid stored kept anchor: ${sessionID}/${start}`))
})
