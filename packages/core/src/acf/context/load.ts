export * as ContextLoad from "./load.js"

import { Effect } from "effect"
import { desc, eq, sql } from "drizzle-orm"
import type { Session } from "@opencode/schema/session"
import type { PresentedMessage, Population, SeqInterval, StoredRow } from "@opencode/plugin/effect/acf-context"
import { SessionMessageTable } from "../../session/sql.js"
import type { Database } from "../../database/database.js"
import type { SessionStored } from "../../session/stored.js"
import type { ItemPositions } from "./identity.js"
import type { LabelPlan } from "./labels.js"
import type { ContextKept } from "./kept.js"
import type { LabelTemplate } from "@opencode/plugin/effect/acf-context"
import type { RecordEntry } from "./validate.js"
import { lineage, type Lineage } from "./present.js"
import { ContextPresentation } from "./presentation.js"
import { ContextStore } from "./store.js"
import { ContextSelection } from "./selection.js"
import { ContextOrdinals } from "./ordinals.js"
import { ContextIdentity } from "./identity.js"
import { plan } from "./labels.js"

export type RecentRow = { readonly seq: number; readonly message: StoredRow["message"] | SessionStored.User }
export interface Presentation {
  readonly revision: number
  readonly population: Population
  readonly intervals: readonly SeqInterval[]
  readonly tailSeq: number
  readonly watermark: number
  readonly labels: readonly LabelPlan[]
  readonly items: ItemPositions
  readonly kept: ContextKept.Facts
}
export interface Source {
  /** Absent for template-only presentation: the upstream SELECT then runs unchanged. */
  readonly rows?: (lo: number, hi?: number) => Effect.Effect<readonly (typeof SessionMessageTable.$inferSelect)[]>
  readonly recent: (
    rows: readonly RecentRow[],
    window: SeqInterval,
  ) => Effect.Effect<readonly (PresentedMessage | SessionStored.User)[]>
  readonly observe: (boundary: number, rows: readonly StoredRow[], shown: readonly StoredRow[]) => void
}

export type Metadata = ContextStore.SelectionRecord & ContextSelection.Record
/** Management reads may already have the metadata and exact bodies they return to the caller. */
export interface Snapshot {
  readonly records: readonly Metadata[]
  readonly entries?: readonly RecordEntry[]
}
interface Window {
  readonly population: SeqInterval
  readonly index: Lineage
}

export const metadata = (records: readonly ContextStore.SelectionRecord[]): Metadata[] =>
  records.map((record) => {
    if (record.kind !== "omit") return { ...record, kind: record.kind, omission: undefined }
    if (!record.omission) throw new Error(`Missing context omission geometry: ${record.id}`)
    return { ...record, kind: "omit", omission: record.omission }
  })

/** All reads run in the caller's history transaction, including an optional enrollment call. */
export const open = Effect.fn("ContextLoad.open")(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  enrollment?: Effect.Effect<ContextStore.SessionState | undefined>,
  snapshot?: Snapshot,
) {
  const state = enrollment ? yield* enrollment : yield* ContextStore.session(db, sessionID)
  if (state?.owner === undefined || state.releasedSeq !== undefined) return
  const records = snapshot?.records ?? metadata(yield* ContextStore.selections(db, sessionID))
  if (!state.template && !records.some((record) => !record.masked)) return
  return yield* build(db, sessionID, state, records, snapshot?.entries)
})

/** Caller supplies the one lean metadata read; no covered-ID arrays or historical bodies enter this path. */
export const build = Effect.fn("ContextLoad.build")(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  state: ContextStore.SessionState,
  records: readonly Metadata[],
  supplied?: readonly RecordEntry[],
) {
  const tail = yield* db
    .select({
      seq: SessionMessageTable.seq,
      type: SessionMessageTable.type,
      completed: sql<unknown>`CASE WHEN ${SessionMessageTable.type}='assistant' THEN json_extract(${SessionMessageTable.data}, '$.time.completed') END`,
    })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, sessionID))
    .orderBy(desc(SessionMessageTable.seq))
    .limit(2)
    .all()
    .pipe(Effect.orDie)
  const watermark = tail[0]?.seq ?? 0
  const tailSeq = tail.find((row) => row.type !== "assistant" || row.completed !== null)?.seq ?? 0
  const clock: { population: Population; intervals: readonly SeqInterval[] } = {
    population: { boundary: 0, skipped: [] },
    intervals: [],
  }
  // Recursion replaces the main slot; kept text has its own population-bound index. Neither is a body cache.
  const windows: { main?: Window; kept?: Window } = {}
  const index = (population: SeqInterval, slot: "main" | "kept") => {
    const current = windows[slot]
    if (current?.population.lo === population.lo && current.population.hi === population.hi) return current.index
    const next = { population, index: lineage(records, population) }
    windows[slot] = next
    return next.index
  }
  const bodies = (rows: readonly RecentRow[], window: SeqInterval, resolved: Lineage) => {
    const ids = new Set(rows.map((row) => row.message.id))
    const selected = ContextSelection.active(records, window, resolved).filter((record) => {
      if (record.kind === "replace" || record.kind === "dropItem")
        return record.target !== undefined && ids.has(record.target)
      if (record.kind === "omit")
        return record.omission.intervals.some((span) => span.lo <= window.hi && span.hi >= window.lo)
      return true
    })
    if (supplied) {
      const ids = new Set(selected.map((record) => record.id))
      return Effect.succeed(supplied.filter((entry) => ids.has(entry.record.id)))
    }
    return ContextStore.entries(
      db,
      sessionID,
      selected.map((record) => record.id),
    )
  }
  const source: Source = {
    ...(records.some((record) => !record.masked)
      ? {
          rows: (lo: number, hi?: number) => {
            const population = { lo, hi: hi ?? Number.MAX_SAFE_INTEGER }
            const resolved = index(population, hi === undefined ? "main" : "kept")
            return ContextSelection.read(
              db,
              sessionID,
              ContextSelection.intervals(records, population, resolved, hi ?? watermark),
            )
          },
        }
      : {}),
    recent: (rows, window) =>
      Effect.gen(function* () {
        clock.population = { ...clock.population, kept: { from: window.lo, to: window.hi + 1 } }
        const resolved = index(window, "kept")
        return recent(rows, yield* bodies(rows, window, resolved), window, state.template, resolved)
      }),
    observe: (boundary, rows, shown) => {
      const seqs = new Set(shown.map((row) => row.seq))
      clock.population = {
        ...clock.population,
        boundary,
        skipped: rows.filter((row) => !seqs.has(row.seq)).map((row) => row.seq),
      }
      const population = { lo: boundary, hi: Number.MAX_SAFE_INTEGER }
      clock.intervals = ContextSelection.intervals(records, population, index(population, "main"), watermark)
    },
  }
  const render = Effect.fn("ContextLoad.render")(function* (rows: readonly StoredRow[]) {
    const window = { lo: clock.population.boundary, hi: Number.MAX_SAFE_INTEGER }
    const resolved = index(window, "main")
    const entries = yield* bodies(rows, window, resolved)
    const shown = ContextPresentation.render(rows, entries, {
      population: window,
      lineage: resolved,
      template: state.template,
    })
    const ordinals = state.template?.emit
      ? yield* ContextOrdinals.resolve(
          db,
          sessionID,
          rows.map((row) => ({ id: row.message.id, type: row.message.type, seq: row.seq })),
        )
      : new Map<StoredRow["message"]["id"], number | undefined>()
    return {
      entries: shown,
      presentation: {
        revision: state.revision,
        population: clock.population,
        intervals: clock.intervals,
        tailSeq,
        watermark,
        labels: plan(shown, ordinals, state.template),
        items: ContextIdentity.items(rows.map((row) => row.message)),
        kept: { records, seqs: new Map(shown.map((row) => [row.message.id, row.seq])), windows, newest: watermark },
      } satisfies Presentation,
    }
  })
  return { source, render }
})

/** Present kept text without reading attachment bytes. User file refs pass around the pure function unchanged. */
export function recent(
  rows: readonly RecentRow[],
  records: readonly RecordEntry[],
  window: SeqInterval,
  template: LabelTemplate | null,
  index: Lineage,
) {
  const files = new Map(
    rows.flatMap((row) => (row.message.type === "user" ? [[row.message.id, row.message.files] as const] : [])),
  )
  const input: StoredRow[] = rows.map((row) =>
    row.message.type === "user"
      ? { ...row, message: { ...row.message, files: undefined } }
      : { ...row, message: row.message },
  )
  return ContextPresentation.render(input, records, { population: window, lineage: index, template }).map(
    (row): PresentedMessage | SessionStored.User =>
      row.message.type === "user" ? { ...row.message, files: files.get(row.message.id) } : row.message,
  )
}
