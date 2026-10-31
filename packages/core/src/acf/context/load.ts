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
import { ContextKept } from "./kept.js"
import type { LabelTemplate } from "@opencode/plugin/effect/acf-context"
import type { RecordEntry } from "./validate.js"
import { present } from "./present.js"
import { ContextStore } from "./store.js"
import { ContextSelection } from "./selection.js"
import { ContextOrdinals } from "./ordinals.js"
import { ContextIdentity } from "./identity.js"
import { plan } from "./labels.js"
import { ContextOwners } from "./owners.js"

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

export const metadata = (records: readonly ContextStore.SelectionRecord[]): Metadata[] =>
  records.map((record) => {
    if (record.kind !== "omit") return { ...record, kind: record.kind, omission: undefined }
    if (!record.omission) throw new Error(`Missing context omission geometry: ${record.id}`)
    return { ...record, kind: "omit", omission: record.omission }
  })

/** Phase B supplies the owner service. An absent runtime owner never disables durable presentation. */
export const enroll = Effect.fn("ContextLoad.enroll")(function* (
  db: Database.Interface["db"],
  input: ContextOwners.EnrollmentInput,
) {
  const owners = yield* Effect.serviceOption(ContextOwners.Service)
  return owners._tag === "Some" ? yield* owners.value.enroll(input) : yield* ContextStore.session(db, input.sessionID)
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
  const bodies = (rows: readonly RecentRow[], window: SeqInterval) => {
    const ids = new Set(rows.map((row) => row.message.id))
    const selected = ContextSelection.active(records, window).filter((record) => {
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
          rows: (lo: number, hi = watermark) =>
            ContextSelection.read(db, sessionID, ContextSelection.intervals(records, { lo, hi })),
        }
      : {}),
    recent: (rows, window) =>
      Effect.gen(function* () {
        clock.population = { ...clock.population, kept: { from: window.lo, to: window.hi + 1 } }
        return recent(rows, yield* bodies(rows, window), window, state.template)
      }),
    observe: (boundary, rows, shown) => {
      const seqs = new Set(shown.map((row) => row.seq))
      clock.population = {
        ...clock.population,
        boundary,
        skipped: rows.filter((row) => !seqs.has(row.seq)).map((row) => row.seq),
      }
      clock.intervals = ContextSelection.intervals(records, { lo: boundary, hi: watermark })
    },
  }
  const render = Effect.fn("ContextLoad.render")(function* (rows: readonly StoredRow[]) {
    const window = { lo: clock.population.boundary, hi: watermark }
    const entries = yield* bodies(rows, window)
    const shown = present(rows, entries, { population: window, template: state.template })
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
        kept: ContextKept.facts(shown, entries),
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
) {
  const files = new Map(
    rows.flatMap((row) => (row.message.type === "user" ? [[row.message.id, row.message.files] as const] : [])),
  )
  const input: StoredRow[] = rows.map((row) =>
    row.message.type === "user"
      ? { ...row, message: { ...row.message, files: undefined } }
      : { ...row, message: row.message },
  )
  return present(input, records, { population: window, template }).map((row): PresentedMessage | SessionStored.User =>
    row.message.type === "user" ? { ...row.message, files: files.get(row.message.id) } : row.message,
  )
}
