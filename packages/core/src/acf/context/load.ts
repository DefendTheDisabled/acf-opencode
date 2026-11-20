export * as ContextLoad from "./load.js"

import { Effect } from "effect"
import { desc, eq, sql } from "drizzle-orm"
import type { Session } from "@opencode/schema/session"
import type { PresentedMessage, Population, SeqInterval, StoredRow } from "@opencode/plugin/effect/acf-context"
import { SessionMessageTable, SessionMessageUserOnly } from "../../session/sql.js"
import type { Database } from "../../database/database.js"
import type { SessionStored } from "../../session/stored.js"
import type { ItemPositions } from "./identity.js"
import type { LabelPlan } from "./labels.js"
import type { LabelTemplate } from "@opencode/plugin/effect/acf-context"
import type { RecordEntry } from "./validate.js"
import { lineage, present, type Lineage } from "./present.js"
import { ContextPresentation } from "./presentation.js"
import { ContextStore } from "./store.js"
import { ContextSelection } from "./selection.js"
import { ContextOrdinals } from "./ordinals.js"
import { ContextIdentity } from "./identity.js"
import { plan } from "./labels.js"
import { CONTEXT_API_VERSION, userOnly } from "@opencode/plugin/effect/acf-context"

export type RecentRow = { readonly seq: number; readonly message: StoredRow["message"] | SessionStored.User }
export interface Presentation {
  readonly state: ContextStore.SessionState
  readonly revision: number
  readonly population: Population
  readonly intervals: readonly SeqInterval[]
  readonly tailSeq: number
  readonly watermark: number
  readonly labels: readonly LabelPlan[]
  readonly ordinalTail?: ContextOrdinals.Tail
  readonly items: ItemPositions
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
  readonly state: ContextStore.SessionState | undefined
  readonly records: readonly Metadata[]
  readonly entries?: readonly RecordEntry[]
  readonly ordinals?: ReadonlyMap<StoredRow["message"]["id"], number | undefined>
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

/** Reads run in the history transaction; a management snapshot was read in this same transaction. */
export const open = Effect.fn("ContextLoad.open")(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  snapshot?: Snapshot,
) {
  const state = snapshot ? snapshot.state : yield* ContextStore.session(db, sessionID)
  if (state?.owner === undefined || state.handoverID !== undefined) return
  ContextStore.retry(db, sessionID)
  if (state.apiVersion !== CONTEXT_API_VERSION || state.schemaVersion !== ContextStore.CONTEXT_SCHEMA_VERSION)
    return yield* Effect.die(new ContextStore.ContextRecordIncompatible({ sessionID, recordID: "schema" }))
  const records = snapshot?.records ?? metadata(yield* ContextStore.selections(db, sessionID))
  return yield* build(db, sessionID, state, records, snapshot?.entries, snapshot?.ordinals)
})

/** Caller supplies the one lean metadata read; no covered-ID arrays or historical bodies enter this path. */
export const build = Effect.fn("ContextLoad.build")(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  state: ContextStore.SessionState,
  records: readonly Metadata[],
  supplied?: readonly RecordEntry[],
  numbering?: Snapshot["ordinals"],
) {
  const tail = yield* db
    .select({
      seq: SessionMessageTable.seq,
      settled: sql<number | null>`(SELECT ${SessionMessageTable.seq} FROM ${SessionMessageTable}
        WHERE ${SessionMessageTable.session_id}=${sessionID} AND NOT ${SessionMessageUserOnly}
        AND (${SessionMessageTable.type}<>'assistant' OR json_extract(${SessionMessageTable.data},'$.time.completed') IS NOT NULL)
        ORDER BY ${SessionMessageTable.seq} DESC LIMIT 1)`,
    })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, sessionID))
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  const watermark = tail?.seq ?? 0
  const tailSeq = tail?.settled ?? 0
  const clock: {
    population: Population
    intervals: readonly SeqInterval[]
    skipped: readonly Pick<ContextOrdinals.RowKey, "seq" | "type" | "userOnly">[]
  } = {
    population: { boundary: 0, skipped: [] },
    intervals: [],
    skipped: [],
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
      const skipped = rows.filter((row) => !seqs.has(row.seq))
      clock.skipped = skipped.map((row) => ({
        seq: row.seq,
        type: row.message.type,
        ...(userOnly(row.message) ? { userOnly: true as const } : {}),
      }))
      clock.population = {
        ...clock.population,
        boundary,
        skipped: skipped.map((row) => row.seq),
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
    const numbered =
      state.template?.emit && !numbering
        ? yield* ContextOrdinals.resolveWithTail(
            db,
            sessionID,
            rows.map((row) => ({
              id: row.message.id,
              type: row.message.type,
              seq: row.seq,
              ...(userOnly(row.message) ? { userOnly: true as const } : {}),
            })),
            { intervals: clock.intervals, skipped: clock.skipped },
          )
        : undefined
    const ordinals = numbering ?? numbered?.ordinals ?? new Map<StoredRow["message"]["id"], number | undefined>()
    return {
      entries: shown,
      presentation: {
        state,
        revision: state.revision,
        population: clock.population,
        intervals: clock.intervals,
        tailSeq,
        watermark,
        labels: plan(shown, ordinals, state.template),
        ordinalTail: numbered?.tail,
        items: ContextIdentity.items(rows.map((row) => row.message)),
      } satisfies Presentation,
    }
  })
  return { source, render }
})

/** Decorate fresh host rows without loading history again or changing the text the runner pushed. */
export const appendLabels = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  presentation: Presentation | undefined,
  rows: readonly PresentedMessage[],
  loadedCount: number,
) {
  const template = presentation?.state.template
  if (!presentation || !template?.emit || rows.length === loadedCount) return presentation?.labels
  const appended = rows
    .slice(loadedCount)
    .filter((message): message is StoredRow["message"] => !message.id.startsWith("ctx_"))
  const last = appended.at(-1)
  if (!last) return presentation.labels
  const numbered = yield* ContextOrdinals.fromTail(
    db,
    presentation.state.sessionID,
    presentation.watermark,
    presentation.ordinalTail,
    last.id,
  )
  const seqs = new Map(numbered.keys.map((row) => [row.id, row.seq]))
  const stored = appended.flatMap((message) => {
    const seq = seqs.get(message.id)
    return seq === undefined ? [] : [{ seq, message }]
  })
  // Existing records can't cover fresh IDs or future seqs. Reuse echo stripping and visibility for placement.
  const labels = plan(present(stored, [], { template }), numbered.ordinals, template)
  return labels.length ? [...presentation.labels, ...labels] : presentation.labels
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
