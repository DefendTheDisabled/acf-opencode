export * as InstructionState from "./instruction-state.js"

import { and, asc, desc, eq, gte, inArray, lt, sql, type SQL } from "drizzle-orm"
import { Cause, Effect, Option, Schema } from "effect"
import type { Database } from "../database/database.js"
import type { Bus } from "../bus.js"
import { Instructions } from "../instructions/index.js"
import { InstructionBuiltIns } from "../instructions/builtins.js"
import { SessionChangeLog } from "./change-log.js"
import { SessionEvent } from "./event.js"
import { SessionSchema } from "./schema.js"
import { InstructionBlobTable, InstructionStateTable, SessionMessageTable, SessionTable } from "./sql.js"

type DatabaseService = Database.Interface["db"]

export interface Observation extends Instructions.Admission {
  readonly sessionID: SessionSchema.ID
  readonly initial: boolean
  readonly previous: Instructions.Values
  readonly current: Instructions.Values
  /** The observed `core/date` value, when the date source is present and read (CP-ocp-094). */
  readonly today?: string
}

export type Refreshed = { readonly status: "refreshed"; readonly retired: number } | { readonly status: "unchanged" }

const dateKey = InstructionBuiltIns.dateKey

const observedDate = (observed: Instructions.ReadResult) => {
  const value = observed.find((entry) => entry.key === dateKey)?.value
  return typeof value === "string" ? value : undefined
}

export const observe = Effect.fn("InstructionState.observe")(function* (
  db: DatabaseService,
  instructions: Instructions.List,
  sessionID: SessionSchema.ID,
): Effect.fn.Return<Observation, Instructions.InitializationBlocked> {
  const [observed, stored] = yield* Effect.all([Instructions.read(instructions), find(db, sessionID)], {
    concurrency: "unbounded",
  })
  const result = yield* observeAgainst(observed, stored?.current_values)
  return {
    sessionID,
    initial: !stored,
    previous: stored?.current_values ?? {},
    today: observedDate(observed),
    ...result,
  }
})

export const commit = Effect.fn("InstructionState.commit")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  instructions: Instructions.List,
  observation: Observation,
) {
  // ACF CP-ocp-094: one observation publishes, in one batch, the baseline (first: it seeds the front), the date state
  // (a line of its own when the latest date in view is not today, else silent), and every other change without it.
  const hash = observation.current[dateKey]
  const date =
    observation.today === undefined || hash === undefined
      ? undefined
      : observation.today ===
          latestDate(yield* dateTexts(db, observation.sessionID), yield* start(db, observation.sessionID))
        ? undefined
        : observation.today
  const moved = observation.initial ? undefined : observation.delta[dateKey]
  const rest = Object.fromEntries(
    Object.entries(observation.delta).filter(([key]) => !observation.initial && key !== dateKey),
  )
  // The rendered text is frozen into the durable event because re-rendering it
  // later would require the original Location-scoped instruction sources.
  const text =
    Object.keys(rest).length === 0 ? "" : yield* renderUpdateText(db, instructions, { ...observation, delta: rest })
  const items: ReadonlyArray<{ readonly delta: Instructions.Delta; readonly text?: string }> = [
    ...(observation.initial ? [{ delta: observation.delta }] : []),
    ...(date && hash
      ? [{ delta: { [dateKey]: hash }, text: InstructionBuiltIns.dated(date) }]
      : moved !== undefined
        ? [{ delta: { [dateKey]: moved } }]
        : []),
    ...(Object.keys(rest).length > 0 ? [{ delta: rest, ...(text.length > 0 ? { text } : {}) }] : []),
  ]
  const inputs = items.map(
    (item) =>
      [
        SessionEvent.InstructionsUpdated,
        { sessionID: observation.sessionID, ...item },
        {
          // Initial admission establishes the baseline and belongs to this request: no cached prefix predates it.
          ...(observation.initial ? { metadata: { instructions: { initial: true } } } : {}),
          commit: () => insertBlobs(db, observation.blobs),
        },
      ] as const,
  )
  const first = inputs[0]
  if (!first) return
  if (inputs.length === 1) return yield* bus.publish(first[0], first[1], first[2])
  yield* bus.publishAll([first, ...inputs.slice(1)])
})

const omit = (delta: Instructions.Delta, key: string): Instructions.Delta =>
  Object.fromEntries(Object.entries(delta).filter(([entry]) => entry !== key))

type Row = { readonly type: string; readonly text?: string; readonly metadata?: unknown }

/**
 * CP-ocp-094's one rule for instruction rows, used by the stored path and the preview alike: an unretired update is
 * a date row (it carries `core/date`; never retired) or an update that a refresh or a baseline retires.
 */
export function kind(row: Row): "date" | "update" | undefined {
  const metadata = row.metadata as
    | { notice?: unknown; instructionSources?: unknown; instructionsRebaselined?: unknown }
    | undefined
  if (row.type !== "system" || metadata?.notice !== "instructions" || metadata.instructionsRebaselined) return undefined
  return Array.isArray(metadata.instructionSources) && metadata.instructionSources.includes(dateKey) ? "date" : "update"
}

/** Texts of the date rows among `rows` (oldest first), newest first. */
export const dateTextsOf = (rows: ReadonlyArray<Row>) =>
  rows.flatMap((row) => (kind(row) === "date" && typeof row.text === "string" ? [row.text] : [])).reverse()

/** A session's system rows, oldest first, within `bound`. */
const systemRows = Effect.fnUntraced(function* (db: DatabaseService, sessionID: SessionSchema.ID, bound?: SQL) {
  const rows = yield* db
    .select({ id: SessionMessageTable.id, seq: SessionMessageTable.seq, data: SessionMessageTable.data })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "system"), bound))
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  return rows.map((row) => ({ ...(row.data as Omit<Row, "type">), type: "system", id: row.id }))
})

/** Rows before the latest completed compaction are out of every model reader's view. */
const viewStart = Effect.fnUntraced(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  const row = yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "compaction"),
        sql`json_extract(${SessionMessageTable.data}, '$.status') = 'completed'`,
      ),
    )
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return row ? gte(SessionMessageTable.seq, row.seq) : undefined
})

/** Marks every earlier unretired non-date update with S2's mark and records the change; returns how many. */
export const retire = Effect.fnUntraced(function* (db: DatabaseService, sessionID: SessionSchema.ID, seq: number) {
  const rows = yield* systemRows(db, sessionID, lt(SessionMessageTable.seq, seq))
  const ids = rows.filter((row) => kind(row) === "update").map((row) => row.id)
  // Batches keep each statement within SQLite's bound-parameter limit.
  for (const offset of Array.from({ length: Math.ceil(ids.length / 500) }, (_, index) => index * 500)) {
    const batch = ids.slice(offset, offset + 500)
    yield* db
      .update(SessionMessageTable)
      .set({
        data: sql`json_set(${SessionMessageTable.data}, '$.metadata.instructionsRebaselined', json_object('by', ${sessionID}, 'seq', ${seq}))`,
      })
      .where(inArray(SessionMessageTable.id, batch))
      .run()
      .pipe(Effect.orDie)
    yield* SessionChangeLog.updated(db, sessionID, batch, seq)
  }
  return ids.length
})

class Unchanged extends Error {}

/**
 * ACF CP-ocp-094: the current values replace the start copy; earlier non-date updates leave view. The count of rows
 * in view that this event marked is taken inside the publishing transaction; zero rolls the event back.
 */
export const refresh = Effect.fn("InstructionState.refresh")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
): Effect.fn.Return<Refreshed> {
  const unchanged: Refreshed = { status: "unchanged" }
  const inView = Effect.flatMap(viewStart(db, sessionID), (bound) => systemRows(db, sessionID, bound))
  if (!(yield* inView).some((row) => kind(row) === "update")) return unchanged
  const result = { retired: 0 }
  return yield* bus
    .publish(
      SessionEvent.InstructionsRefreshed,
      { sessionID },
      {
        commit: (seq) =>
          Effect.gen(function* () {
            result.retired = (yield* inView).filter((row) => {
              const mark = (row.metadata as { instructionsRebaselined?: { by?: unknown; seq?: unknown } } | undefined)
                ?.instructionsRebaselined
              return mark?.by === sessionID && mark.seq === seq
            }).length
            if (result.retired === 0) return yield* Effect.die(new Unchanged())
          }),
      },
    )
    .pipe(
      Effect.map((): Refreshed => ({ status: "refreshed", retired: result.retired })),
      // Only the hook's own rollback signal, alone, means unchanged; interruptions and other failures propagate.
      Effect.catchCause((cause) =>
        cause.reasons.length === 1 &&
        Cause.isDieReason(cause.reasons[0]) &&
        cause.reasons[0].defect instanceof Unchanged
          ? Effect.succeed(unchanged)
          : Effect.failCause(cause),
      ),
    )
})

/**
 * The local date the conversation began: the earliest of this session's creation, the creation of each fork source
 * still present, and its first stored message. A fork's copied first message keeps its original time, so a fork
 * whose sources are gone, or that was imported, still starts no later than the history it carries.
 */
export const start = Effect.fnUntraced(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  // Bounded: fork chains are short, and a cycle could only come from corrupt rows.
  const chain = { id: sessionID as SessionSchema.ID | null | undefined, times: [] as number[] }
  for (const _ of Array.from({ length: 64 })) {
    if (!chain.id) break
    const row = yield* db
      .select({ created: SessionTable.time_created, source: SessionTable.fork_session_id })
      .from(SessionTable)
      .where(eq(SessionTable.id, chain.id))
      .get()
      .pipe(Effect.orDie)
    if (row) chain.times.push(row.created)
    chain.id = row?.source
  }
  const first = yield* db
    .select({ created: SessionMessageTable.time_created })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, sessionID))
    .orderBy(asc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  const times = [...chain.times, ...(first ? [first.created] : [])]
  return times.length === 0 ? undefined : new Date(Math.min(...times)).toDateString()
})

/** Texts of the date rows in view, newest first. */
const dateTexts = Effect.fnUntraced(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  return dateTextsOf(yield* systemRows(db, sessionID, yield* viewStart(db, sessionID)))
})

const DATE_LINE = /^(?:Date is now|Today's date is now): (.+)$/

/**
 * The latest date the model can see: the newest row holding exactly one date paragraph (legacy wording and legacy
 * mixed rows too; a row with several date-like paragraphs is ambiguous and skipped), else the start.
 */
export function latestDate(texts: ReadonlyArray<string>, first: string | undefined) {
  for (const text of texts) {
    const found = text
      .split(/\r?\n(?:[ \t]*\r?\n)+/)
      .flatMap((paragraph) => DATE_LINE.exec(paragraph.trim())?.[1] ?? [])
    if (found.length === 1) return found[0]
  }
  return first
}

/** The front's date line: the conversation's start, never the instruction epoch's date. */
const front = Effect.fnUntraced(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  const first = yield* start(db, sessionID)
  return first === undefined ? {} : { [dateKey]: InstructionBuiltIns.started(first) }
})

const renderUpdateText = Effect.fnUntraced(function* (
  db: DatabaseService,
  instructions: Instructions.List,
  observation: Observation,
) {
  const replaced = Object.entries(observation.previous).filter(([key]) => Object.hasOwn(observation.delta, key))
  const blobs = yield* loadBlobs(
    db,
    replaced.map(([, hash]) => hash),
  )
  const previous = Object.fromEntries(replaced.map(([key, hash]) => [key, requireBlob(blobs, hash)]))
  const admitted = new Map(
    Object.entries(observation.blobs).map(([hash, value]) => [Instructions.Hash.make(hash), value]),
  )
  return Instructions.renderUpdate(instructions, previous, dereferenceDelta(observation.delta, admitted))
})

export const prepare = Effect.fn("InstructionState.prepare")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  instructions: Instructions.List,
  sessionID: SessionSchema.ID,
) {
  yield* commit(db, bus, instructions, yield* observe(db, instructions, sessionID))
})

export const apply = Effect.fn("InstructionState.apply")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  seq: number,
  delta: Instructions.Delta,
) {
  const stored = yield* find(db, sessionID)
  const current = Instructions.applyHashDelta(stored?.current_values ?? {}, delta)
  if (!stored) return yield* initialize(db, sessionID, seq, current)
  yield* db
    .update(InstructionStateTable)
    .set({ through_seq: seq, current_values: current })
    .where(eq(InstructionStateTable.session_id, sessionID))
    .run()
    .pipe(Effect.orDie)
})

export const initialize = Effect.fn("InstructionState.initialize")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  seq: number,
  values: Instructions.Values,
) {
  yield* db
    .insert(InstructionStateTable)
    .values({
      session_id: sessionID,
      epoch_start: seq,
      through_seq: seq,
      initial_values: values,
      current_values: values,
    })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
})

export const advanceEpoch = Effect.fn("InstructionState.advanceEpoch")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  epochStart: number,
) {
  yield* db
    .update(InstructionStateTable)
    .set({
      epoch_start: epochStart,
      through_seq: epochStart,
      initial_values: sql`${InstructionStateTable.current_values}`,
    })
    .where(eq(InstructionStateTable.session_id, sessionID))
    .run()
    .pipe(Effect.orDie)
})

/**
 * Clears the fold only when a committed revert removed an update or the epoch start. Otherwise the
 * fold still matches the surviving history, and keeping its baseline keeps the prompt cache.
 */
export const rewind = Effect.fn("InstructionState.rewind")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  boundary: number,
) {
  yield* db
    .delete(InstructionStateTable)
    .where(and(eq(InstructionStateTable.session_id, sessionID), gte(InstructionStateTable.through_seq, boundary)))
    .run()
    .pipe(Effect.orDie)
})

/** Renders the epoch baseline shown at the start of every model request. */
export const initial = Effect.fn("InstructionState.initial")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  instructions: Instructions.List,
) {
  const state = yield* find(db, sessionID)
  if (!state) return yield* Effect.die(new Error(`Instruction state not found during assembly: ${sessionID}`))
  const blobs = yield* loadBlobs(db, Object.values(state.initial_values))
  return Instructions.renderInitial(instructions, dereference(state.initial_values, blobs), yield* front(db, sessionID))
})

/** The current instruction values, used to seed a fork's baseline. */
export const current = Effect.fn("InstructionState.current")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  return (yield* find(db, sessionID))?.current_values
})

/** Where the current baseline starts; updates before it are already folded into the baseline. */
export const epochStart = Effect.fn("InstructionState.epochStart")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  return (yield* find(db, sessionID))?.epoch_start
})

/**
 * ACF (CP-ocp-094): the front and the pending update texts the next preparation would store, in order.
 * `dates` are the texts of the date-bearing instruction rows the caller's view keeps, newest first.
 */
export const preview = Effect.fn("InstructionState.preview")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  instructions: Instructions.List,
  observed: Instructions.ReadResult,
  dates: ReadonlyArray<string>,
) {
  const state = yield* find(db, sessionID)
  const result = yield* observeAgainst(observed, state?.current_values)
  const observedBlobs = new Map<Instructions.Hash, Schema.Json>(
    Object.entries(result.blobs).map(([hash, value]) => [Instructions.Hash.make(hash), value]),
  )
  const replace = yield* front(db, sessionID)
  const today = observedDate(observed)
  const date =
    today === undefined || today === latestDate(dates, yield* start(db, sessionID))
      ? []
      : [InstructionBuiltIns.dated(today)]
  if (!state) {
    const values = dereference(result.current, observedBlobs)
    return { initial: Instructions.renderInitial(instructions, values, replace), updates: date }
  }
  const stored = yield* loadBlobs(db, [...Object.values(state.initial_values), ...Object.values(state.current_values)])
  const update = Instructions.renderUpdate(
    instructions,
    dereference(state.current_values, stored),
    dereferenceDelta(omit(result.delta, dateKey), observedBlobs),
  )
  return {
    initial: Instructions.renderInitial(instructions, dereference(state.initial_values, stored), replace),
    updates: [...date, ...(update.length > 0 ? [update] : [])],
  }
})

const observeAgainst = Effect.fnUntraced(function* (observed: Instructions.ReadResult, previous?: Instructions.Values) {
  const admission = yield* Instructions.diff(observed, previous)
  return {
    current: Instructions.applyHashDelta(previous ?? {}, admission.delta),
    ...admission,
  }
})

const find = Effect.fnUntraced(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  return yield* db
    .select()
    .from(InstructionStateTable)
    .where(eq(InstructionStateTable.session_id, sessionID))
    .get()
    .pipe(Effect.orDie)
})

const insertBlobs = Effect.fnUntraced(function* (db: DatabaseService, blobs: Readonly<Record<string, Schema.Json>>) {
  const rows = Object.entries(blobs).map(([hash, value]) => ({ hash: Instructions.Hash.make(hash), value }))
  if (rows.length === 0) return
  yield* db.insert(InstructionBlobTable).values(rows).onConflictDoNothing().run().pipe(Effect.orDie)
})

const loadBlobs = Effect.fnUntraced(function* (db: DatabaseService, values: ReadonlyArray<Instructions.Hash>) {
  const hashes = [...new Set(values)]
  const batches = Array.from({ length: Math.ceil(hashes.length / 500) }, (_, index) =>
    hashes.slice(index * 500, (index + 1) * 500),
  )
  const rows = (yield* Effect.forEach(
    batches,
    (batch) =>
      db.select().from(InstructionBlobTable).where(inArray(InstructionBlobTable.hash, batch)).all().pipe(Effect.orDie),
    { concurrency: 4 },
  )).flat()
  const blobs = new Map(rows.map((row) => [row.hash, row.value]))
  for (const hash of hashes) {
    if (!blobs.has(hash)) return yield* Effect.die(new Error(`Instruction blob not found: ${hash}`))
  }
  return blobs
})

function dereference(
  values: Instructions.Values,
  blobs: ReadonlyMap<Instructions.Hash, Schema.Json>,
): Readonly<Record<string, Schema.Json>> {
  return Object.fromEntries(Object.entries(values).map(([key, hash]) => [key, requireBlob(blobs, hash)]))
}

function dereferenceDelta(
  delta: Instructions.Delta,
  blobs: ReadonlyMap<Instructions.Hash, Schema.Json>,
): Readonly<Record<string, Option.Option<Schema.Json>>> {
  return Object.fromEntries(
    Object.entries(delta).map(([key, hash]) => [
      key,
      hash === "removed" ? Option.none() : Option.some(requireBlob(blobs, hash)),
    ]),
  )
}

function requireBlob(blobs: ReadonlyMap<Instructions.Hash, Schema.Json>, hash: Instructions.Hash) {
  const value = blobs.get(hash)
  if (value === undefined) throw new Error(`Instruction blob not found: ${hash}`)
  return value
}
