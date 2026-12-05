export * as ContextView from "./view.js"

import { and, asc, eq, inArray, sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type {
  BodiesOptions,
  PresentedMessage,
  RecordView,
  View,
  ViewOptions,
  ViewRow,
} from "@opencode/plugin/effect/acf-context"
import { userOnly } from "@opencode/plugin/effect/acf-context"
import type { Database } from "../../database/database.js"
import { SessionMessageTable, SessionMessageUserOnly } from "../../session/sql.js"
import { keepOnly } from "./validate.js"
import { ContextStore } from "./store.js"
import { ContextLoad } from "./load.js"
import { ContextOrdinals } from "./ordinals.js"
import { ContextPopulation } from "./population.js"
import { SessionHistory } from "../../session/history.js"

export interface Key {
  readonly id: SessionMessage.ID
  readonly seq: number
  readonly type: ViewRow["type"]
  readonly goal?: string
  readonly userOnly?: true
}

/** Only keys, the note bit and the fields defining goal keep-only rows; no decoded conversation bodies. */
export const keys = Effect.fn("ContextView.keys")(function* (db: Database.Interface["db"], sessionID: Session.ID) {
  const rows = yield* db
    .select({
      id: SessionMessageTable.id,
      type: SessionMessageTable.type,
      seq: SessionMessageTable.seq,
      userOnly: SessionMessageUserOnly,
      source: sql<unknown>`CASE WHEN ${SessionMessageTable.type} IN ('user','synthetic') THEN json_extract(${SessionMessageTable.data}, '$.metadata.source') END`,
      goal: sql<
        string | null
      >`CASE WHEN ${SessionMessageTable.type} IN ('user','synthetic') THEN ${SessionMessageTable.data}->'$.metadata.goalID' END`,
    })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, sessionID))
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  return rows.map(
    (row): Key => ({
      id: row.id,
      type: row.type,
      seq: row.seq,
      ...(row.userOnly === 1 ? { userOnly: true } : {}),
      ...(row.userOnly !== 1 && row.source === "goal" ? { goal: String(JSON.parse(row.goal ?? "null") ?? "") } : {}),
    }),
  )
})

/** Metadata form of C0's keep-only rule; the fixture gate compares it to keepOnly over actual decoded rows. */
export function describe(rows: readonly Key[], ordinals: ReadonlyMap<string, number | undefined>): ViewRow[] {
  const protecteds = keepOnly(
    [],
    rows.flatMap((row) =>
      row.userOnly || row.goal === undefined ? [] : [{ id: row.id, seq: row.seq, goalID: row.goal }],
    ),
  )
  return rows.map((row) => ({
    id: row.id,
    seq: row.seq,
    type: row.type,
    keepOnly:
      ["system", "agent-switched", "model-switched", "location-switched", "compaction"].includes(row.type) ||
      protecteds.has(row.id),
    ...(row.userOnly ? { userOnly: true as const } : {}),
    ...(row.userOnly || ordinals.get(row.id) === undefined ? {} : { ordinal: ordinals.get(row.id)! }),
  }))
}

/** Public record view is intentionally narrower than the private Store read shape. */
const record = (row: ContextStore.StoredRecord): RecordView => {
  const {
    owner: _owner,
    commitRev: _revision,
    commitOrdinal: _ordinal,
    anchorTime: _time,
    omission: _omission,
    entry: _entry,
    ...view
  } = row
  return view
}

export const view = Effect.fn("ContextView.view")(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  options: ViewOptions,
): Effect.fn.Return<View> {
  if (options.presented && options.boundary === undefined)
    return yield* Effect.die(new Error("A presented read requires a Boundary"))
  return yield* db
    .transaction(() =>
      Effect.gen(function* () {
        const state = yield* ContextStore.session(db, sessionID)
        const records = yield* ContextStore.records(db, sessionID, { bodies: options.bodies })
        const raw = yield* keys(db, sessionID)
        const ordinals = yield* ContextOrdinals.resolve(db, sessionID, raw, {
          intervals: [{ lo: 0, hi: raw.at(-1)?.seq ?? 0 }],
        })
        const described = describe(raw, ordinals)
        const snapshot: ContextLoad.Snapshot = {
          state,
          ordinals,
          records: ContextLoad.metadata(
            records.filter((row) => !row.retired).map((row) => ({ ...row, target: row.targets[0] })),
          ),
          ...(options.bodies ? { entries: records.map((row) => row.entry!) } : {}),
        }
        const shown = options.presented
          ? yield* SessionHistory.presentedEntries(db, sessionID, options.boundary, snapshot)
          : undefined
        const stored = new Map(described.map((row) => [row.id, row]))
        const carriers = new Map(
          records.filter((row) => row.kind === "carrier").map((row) => [`ctx_${row.id}`, row.anchorSeq!]),
        )
        const rows = shown
          ? shown.entries
              .filter((entry) => !userOnly(entry.message))
              .map(
                (entry): ViewRow =>
                  stored.get(entry.message.id) ?? {
                    id: entry.message.id,
                    type: entry.message.type,
                    seq: carriers.get(entry.message.id) ?? entry.seq,
                    keepOnly: false,
                  },
              )
          : described
        const population =
          options.boundary === undefined
            ? undefined
            : (yield* ContextPopulation.select(db, sessionID, options.boundary, raw)).population
        return {
          revision: state?.revision ?? 0,
          ...(state?.owner ? { owner: state.owner, enrolledSeq: state.enrolledSeq } : {}),
          ...(state?.tenureStart === undefined ? {} : { tenureStart: state.tenureStart }),
          ...(state?.fork ? { fork: state.fork } : {}),
          ...(population ? { population } : {}),
          rows,
          records: records.map(record),
          commits: (yield* ContextStore.commits(db, sessionID)).filter(
            (commit) => options.since === undefined || commit.revision > options.since,
          ),
          template: state?.template ?? null,
          ...(state?.state ? { state: state.state } : {}),
        } satisfies View
      }),
      // A pure read: deferred keeps it on the committed snapshot while another connection writes (w1-db B1).
      { behavior: "deferred" },
    )
    .pipe(Effect.orDie)
})

export const bodies = Effect.fn("ContextView.bodies")(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  ids: readonly SessionMessage.ID[] | undefined,
  options: BodiesOptions,
): Effect.fn.Return<readonly PresentedMessage[]> {
  if (options.presented && options.boundary === undefined)
    return yield* Effect.die(new Error("A presented read requires a Boundary"))
  if (ids?.length === 0) return []
  if (options.presented) {
    const shown = yield* SessionHistory.loadPresented(db, sessionID, options.boundary)
    const selected = ids === undefined ? undefined : new Set<string>(ids)
    return shown.filter((message) => !userOnly(message) && (selected === undefined || selected.has(message.id)))
  }
  return yield* db
    .transaction(() =>
      Effect.gen(function* () {
        const rows = yield* db
          .select()
          .from(SessionMessageTable)
          .where(
            and(
              eq(SessionMessageTable.session_id, sessionID),
              ids === undefined ? undefined : inArray(SessionMessageTable.id, [...ids]),
            ),
          )
          .orderBy(asc(SessionMessageTable.seq))
          .all()
        return yield* SessionHistory.decodeMessageRows(db, rows)
      }),
      { behavior: "deferred" },
    )
    .pipe(Effect.orDie)
})
