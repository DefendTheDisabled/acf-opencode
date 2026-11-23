// CP-ocp-115 §30: a stored creation time bounds a former absence. If the stopped row's stored time is later than the
// cut's wall time, the row did not exist at the cut. Premise (product source, checked): every durable event's `created`
// is the writing process's `Clock.currentTimeMillis` at publish (core/src/bus.ts publish/publishAll); session_v2 and
// session_message rows take that value at insert and are never rewritten to an earlier one; Interlink rows take `at`
// at insert. A user or synthetic history row's time is its *delivery*, not its enqueue: it bounds when the row reached
// history, never when the input was first admitted.
//
// Two kinds of order. A same-process monotonic fence compares two readings of one child's own monotonic clock (a hook
// event and a control beacon): no wall clock is involved, and it is exact. A wall order compares wall readings (stored
// times and stamps), which every writer takes from the one host wall clock; it holds only if that clock did not move
// between them. Each process's own wall/monotonic readings bound that by their offset range, and the controller's
// ClockWatch samples the clock every tick: its offset range over the interval bounds every excursion that lasted longer
// than one tick gap. An excursion that both began and ended inside one gap is NOT seen; that residual is the watch's
// stated limit (its gaps are kept, and a gap over `blindMs` leaves the interval unsettled). Past 200 ms nothing settles.
import { Database } from "bun:sqlite"
import { fixtureClock, type ClockStamp } from "../../../../../cli/script/interlink-homes-controls"

export const STOPPED_TIME_TOLERANCE_MS = 200

export type TimeGuard = {
  readonly kind: string
  /** The range of the process's wall-minus-monotonic offsets: the most its wall readings can disagree in order. */
  readonly drift: number
  readonly low: number
  readonly high: number
  readonly pairs: number
}

/** One process's wall/monotonic readings as a guard: the full range of their offsets, not distance from the first. */
export function pairGuard(kind: string, readings: readonly ClockStamp[]): TimeGuard {
  if (readings.length < 2) throw new Error(`${kind}: a guard needs at least two readings from one process`)
  const offsets = readings.map((reading) => reading.at - reading.mono)
  const ats = readings.map((reading) => reading.at)
  return { kind, drift: Math.max(...offsets) - Math.min(...offsets), low: Math.min(...ats), high: Math.max(...ats), pairs: readings.length }
}

/** A wall step the watch saw between two ticks: it happened somewhere in [from, to] (wall). */
export type WatchStep = { readonly from: number; readonly to: number; readonly step: number }
/** A span the watch did not sample within its blind limit. */
export type WatchGap = { readonly from: number; readonly to: number; readonly gap: number }
export type WatchRecord = {
  readonly started: number
  readonly ended: number | null
  readonly samples: number
  readonly everyMs: number
  readonly recordMs: number
  readonly blindMs: number
  readonly maxGapMs: number
  readonly steps: readonly WatchStep[]
  readonly blind: readonly WatchGap[]
  /** Every sample's wall time and wall-minus-monotonic offset, in order. */
  readonly series: readonly { readonly at: number; readonly offset: number }[]
}

/**
 * The controller's wall-clock watch: a sample every tick. Between successive ticks the wall and monotonic advances must
 * agree; a difference of at least `recordMs` is listed as a step. The offset series bounds the wall's movement over any
 * interval at the tick's resolution; an event-loop stall moves wall and monotonic alike, but a gap over `blindMs` is a
 * span sampled too coarsely to bound, and a comparison touching it is unsettled. Unref'd: it never keeps the
 * controller alive.
 */
export class ClockWatch {
  readonly #steps: WatchStep[] = []
  readonly #blind: WatchGap[] = []
  readonly #series: { at: number; offset: number }[] = []
  #last: ClockStamp
  #started: number
  #ended: number | null = null
  #maxGap = 0
  #timer: ReturnType<typeof setInterval> | undefined

  constructor(
    readonly read: () => ClockStamp = fixtureClock,
    readonly everyMs = 20,
    readonly recordMs = 3,
    readonly blindMs = 250,
  ) {
    this.#last = read()
    this.#started = this.#last.at
    this.#series.push({ at: this.#last.at, offset: this.#last.at - this.#last.mono })
  }

  start() {
    if (this.#timer || this.#ended !== null) throw new Error("A clock watch starts once")
    this.#timer = setInterval(() => this.tick(), this.everyMs)
    this.#timer.unref?.()
    return this
  }

  tick() {
    if (this.#ended !== null) return
    const now = this.read()
    const gap = now.mono - this.#last.mono
    const step = (now.at - this.#last.at) - gap
    this.#maxGap = Math.max(this.#maxGap, gap)
    if (Math.abs(step) >= this.recordMs) this.#steps.push({ from: this.#last.at, to: now.at, step })
    if (gap > this.blindMs) this.#blind.push({ from: Math.min(this.#last.at, now.at), to: Math.max(this.#last.at, now.at), gap })
    this.#series.push({ at: now.at, offset: now.at - now.mono })
    this.#last = now
  }

  /** Ends the watch with one last tick; the record is what it saw. */
  stop(): WatchRecord {
    if (this.#ended === null) {
      if (this.#timer) clearInterval(this.#timer)
      this.tick()
      this.#ended = this.#last.at
    }
    return this.record()
  }

  record(): WatchRecord {
    return {
      started: this.#started, ended: this.#ended, samples: this.#series.length, everyMs: this.everyMs, recordMs: this.recordMs,
      blindMs: this.blindMs, maxGapMs: this.#maxGap, steps: [...this.#steps], blind: [...this.#blind], series: [...this.#series],
    }
  }
}

/** The record without its sample series, for a written report. */
export function watchSummary(record: WatchRecord) {
  const { series, ...rest } = record
  return { ...rest, series: series.length }
}

/**
 * What the watch says about one wall interval: the offset range of its samples inside the interval and the one each
 * side of it (any excursion longer than a tick gap lands in that range), the listed steps and blind gaps touching it,
 * and whether the watch ran over all of it.
 */
export function watchOver(record: WatchRecord, low: number, high: number) {
  const touches = (from: number, to: number) => from <= high && to >= low
  const steps = record.steps.filter((step) => touches(Math.min(step.from, step.to), Math.max(step.from, step.to)))
  const blind = record.blind.filter((gap) => touches(gap.from, gap.to))
  const covered = record.started <= low && (record.ended === null || record.ended >= high)
  const first = record.series.findIndex((sample) => sample.at >= low)
  const last = record.series.findLastIndex((sample) => sample.at <= high)
  const from = Math.max(0, (first === -1 ? record.series.length : first) - 1)
  const to = Math.min(record.series.length - 1, (last === -1 ? -1 : last) + 1)
  const offsets = record.series.slice(from, to + 1).map((sample) => sample.offset)
  const range = offsets.length ? Math.max(...offsets) - Math.min(...offsets) : 0
  return { steps, blind, covered, range, samples: offsets.length }
}

export type TimeLabel = "stopped-timed" | "mismatch" | "missing" | "inconclusive"

export type TimedFact = {
  readonly fact: string
  readonly stored: number | null
  readonly cut: number | null
  readonly cutLabel: string
  readonly margin: number | null
  readonly band: number | null
  readonly label: TimeLabel
  /**
   * `monotonic`: one child's own monotonic clock, exact. `wall`: an order on the host wall clock, bounded by the guards
   * and watch. `anchor`: a consistency check that a stored row did not precede its own causal anchor; not an order claim.
   * `cut-order`: one child's own cut stream against a beacon it answered, exact; no clock is read.
   */
  readonly basis: "monotonic" | "wall" | "anchor" | "cut-order"
  readonly why?: string
}

export type Clocks = { readonly guards: readonly TimeGuard[]; readonly watch: WatchRecord }

/**
 * Is `later` after `earlier` on the host wall clock? The band is the largest guard's offset range plus the watch's
 * offset range over the interval. Settled only outside the band, in either direction: a margin above it holds, one
 * below its negative contradicts, anything within (an exact tie included) is inconclusive.
 */
export function judgeOrder(fact: string, later: number | undefined, earlier: number | undefined, earlierLabel: string,
  clocks: Clocks): TimedFact {
  const base = { fact, stored: later ?? null, cut: earlier ?? null, cutLabel: earlierLabel, basis: "wall" as const,
    margin: later === undefined || earlier === undefined ? null : later - earlier }
  if (later === undefined || earlier === undefined) return { ...base, band: null, label: "missing", why: "stored value absent" }
  const watched = watchOver(clocks.watch, Math.min(later, earlier), Math.max(later, earlier))
  const drift = Math.max(0, ...clocks.guards.map((guard) => guard.drift))
  const band = drift + watched.range
  const settled = { ...base, band }
  if (!watched.covered) return { ...settled, label: "inconclusive", why: "the controller's clock watch did not cover the interval" }
  // Any blind gap anywhere in the watch vetoes a wall order: a transient offset inside a long gap can move an endpoint
  // outside the gap's sampled wall range, so a gap cannot be placed by its wall endpoints alone.
  if (clocks.watch.blind.length)
    return { ...settled, label: "inconclusive", why: `the clock watch sampled no tick for ${clocks.watch.blind[0]!.gap} ms during the run` }
  if (band > STOPPED_TIME_TOLERANCE_MS) return { ...settled, label: "inconclusive", why: `clock band ${band} ms (guard ${drift}, watch ${watched.range})` }
  const margin = later - earlier
  if (margin > band) return { ...settled, label: "stopped-timed" }
  if (margin < -band) return { ...settled, label: "mismatch", why: "the recorded order is contradicted outside the clock band" }
  return { ...settled, label: "inconclusive", why: "margin within the clock band or the clock's resolution" }
}

/**
 * A same-process monotonic fence: `later` after `earlier`, both readings of ONE child's own monotonic clock. Exact: no
 * wall clock is read. Not after it settles nothing (the fence is a sufficient witness, not a contradiction).
 */
export function monoFence(fact: string, later: ClockStamp | undefined, earlier: ClockStamp | undefined, earlierLabel: string): TimedFact {
  const base = { fact, stored: later?.mono ?? null, cut: earlier?.mono ?? null, cutLabel: earlierLabel, basis: "monotonic" as const, band: 0,
    margin: later === undefined || earlier === undefined ? null : later.mono - earlier.mono }
  if (later === undefined || earlier === undefined) return { ...base, label: "missing", why: "fence reading absent" }
  if (later.mono > earlier.mono) return { ...base, label: "stopped-timed" }
  return { ...base, label: "inconclusive", why: "the event did not follow the fence on the child's monotonic clock" }
}

/**
 * A presence bound: a stored time before the probe shows the row was there by then. A stored time after it does not
 * contradict a live "present" (the live read may have found it queued, before its history row was written), so it
 * settles nothing rather than failing.
 */
export function judgePresent(fact: string, probe: number, stored: number | undefined, storedLabel: string, clocks: Clocks): TimedFact {
  const order = judgeOrder(fact, probe, stored, storedLabel, clocks)
  return order.label === "mismatch" ? { ...order, label: "inconclusive", why: "stored after the probe: the live read may have found it queued" } : order
}

/**
 * A causal order from one child's own cut stream, no clock read: the boot emitted the named cut exactly once, and at or
 * before the sequence it had reached when it answered `beacon` (a beacon the controller awaited before taking its own
 * stamp). The cut's work, and any time it read before the cut, then came first in real time. After the beacon is a
 * contradiction; more than one hit cannot name the write; none is missing.
 */
export function cutBeforeBeacon(fact: string, hits: readonly { readonly sequence: number }[],
  beacon: { readonly cutSequence: number } | undefined, beaconLabel: string): TimedFact {
  const only = hits.length === 1 ? hits[0]!.sequence : null
  const base = { fact, stored: only, cut: beacon?.cutSequence ?? null, cutLabel: beaconLabel, basis: "cut-order" as const, band: 0,
    margin: only === null || beacon === undefined ? null : beacon.cutSequence - only }
  if (!beacon || !hits.length) return { ...base, label: "missing", why: beacon ? "the boot emitted no such cut" : "beacon absent" }
  if (hits.length > 1) return { ...base, label: "inconclusive", why: `${hits.length} hits of the cut on this boot` }
  if (only! <= beacon.cutSequence) return { ...base, label: "stopped-timed" }
  return { ...base, label: "mismatch", why: "the cut followed the beacon in the child's own order" }
}

/**
 * A causal anchor: a stored row that must follow `anchor` (its own hook's end, written by the same child). A stored
 * time earlier than the anchor, by any amount, means the wall clock went back between them: nothing is settled.
 */
export function judgeAnchor(fact: string, stored: number | undefined, anchor: number | undefined, anchorLabel: string): TimedFact {
  const base = { fact, stored: stored ?? null, cut: anchor ?? null, cutLabel: anchorLabel, basis: "anchor" as const, band: 0,
    margin: stored === undefined || anchor === undefined ? null : stored - anchor }
  if (stored === undefined || anchor === undefined) return { ...base, label: "missing", why: "stored value or anchor absent" }
  if (stored >= anchor) return { ...base, label: "stopped-timed" }
  return { ...base, label: "inconclusive", why: "stored time precedes its own causal anchor: the wall clock went back" }
}
export type StoredTimes = {
  readonly sessions: ReadonlyMap<string, number>
  readonly firstUser: ReadonlyMap<string, { readonly id: string; readonly time: number; readonly seq: number }>
  readonly messages: ReadonlyMap<string, { readonly session: string; readonly type: string; readonly seq: number; readonly time: number; readonly data: string }>
  readonly nextAssistant: ReadonlyMap<string, { readonly id: string; readonly seq: number; readonly time: number; readonly data: string }>
  readonly kernel: ReadonlyMap<string, { readonly created_at: number | null; readonly time_created: number; readonly time_admitted: number | null }>
  /** For each asked input ID, every native row holding it, in the inbox or history. */
  readonly inputs: ReadonlyMap<string, readonly { readonly where: "inbox" | "history"; readonly session: string }[]>
}

type Ask = {
  readonly sessions?: readonly string[]
  readonly messages?: readonly string[]
  readonly kernel?: readonly string[]
  readonly inputs?: readonly string[]
}

const storedSQL = {
  session: "SELECT time_created FROM session_v2 WHERE id = ?",
  first: "SELECT id, time_created, seq FROM session_message WHERE session_id = ? AND type = 'user' ORDER BY seq LIMIT 1",
  message: "SELECT session_id, type, seq, time_created, data FROM session_message WHERE id = ?",
  next: "SELECT id, seq, time_created, data FROM session_message WHERE session_id = ? AND type = 'assistant' AND seq > ? ORDER BY seq LIMIT 1",
  kernel: "SELECT created_at, time_created, time_admitted FROM _acf_interlink WHERE id = ?",
  inputs: `SELECT 'history' AS location, session_id FROM session_message WHERE id = ?
    UNION ALL SELECT 'inbox' AS location, session_id FROM session_inbox WHERE id = ?`,
} as const

/** One read-only pass over a stopped database. Only the asked queries are prepared, all inside the closing scope. */
export function storedTimes(file: string, ask: Ask): StoredTimes {
  const database = new Database(file, { readonly: true, create: false, strict: true })
  const prepared: { finalize(): void }[] = []
  const prepare = <T>(sql: string) => {
    const statement = database.query<T, (string | number)[]>(sql)
    prepared.push(statement)
    return statement
  }
  try {
    const sessions = new Map<string, number>()
    const firstUser = new Map<string, { id: string; time: number; seq: number }>()
    if (ask.sessions?.length) {
      const session = prepare<{ time_created: number }>(storedSQL.session)
      const first = prepare<{ id: string; time_created: number; seq: number }>(storedSQL.first)
      for (const id of ask.sessions) {
        const rows = session.all(id)
        if (rows.length === 1) sessions.set(id, rows[0]!.time_created)
        const found = first.all(id)
        if (found.length === 1) firstUser.set(id, { id: found[0]!.id, time: found[0]!.time_created, seq: found[0]!.seq })
      }
    }
    const messages = new Map<string, { session: string; type: string; seq: number; time: number; data: string }>()
    const nextAssistant = new Map<string, { id: string; seq: number; time: number; data: string }>()
    if (ask.messages?.length) {
      const message = prepare<{ session_id: string; type: string; seq: number; time_created: number; data: string }>(storedSQL.message)
      const next = prepare<{ id: string; seq: number; time_created: number; data: string }>(storedSQL.next)
      for (const id of ask.messages) {
        const rows = message.all(id)
        if (rows.length !== 1) continue
        const row = rows[0]!
        messages.set(id, { session: row.session_id, type: row.type, seq: row.seq, time: row.time_created, data: row.data })
        const found = next.all(row.session_id, row.seq)
        if (found.length === 1) nextAssistant.set(id, { id: found[0]!.id, seq: found[0]!.seq, time: found[0]!.time_created, data: found[0]!.data })
      }
    }
    const kernel = new Map<string, { created_at: number | null; time_created: number; time_admitted: number | null }>()
    if (ask.kernel?.length) {
      const statement = prepare<{ created_at: number | null; time_created: number; time_admitted: number | null }>(storedSQL.kernel)
      for (const id of ask.kernel) {
        const rows = statement.all(id)
        if (rows.length === 1) kernel.set(id, rows[0]!)
      }
    }
    const inputs = new Map<string, { where: "inbox" | "history"; session: string }[]>()
    if (ask.inputs?.length) {
      const statement = prepare<{ location: "inbox" | "history"; session_id: string }>(storedSQL.inputs)
      for (const id of ask.inputs) inputs.set(id, statement.all(id, id).map((row) => ({ where: row.location, session: row.session_id })))
    }
    return { sessions, firstUser, messages, nextAssistant, kernel, inputs }
  } finally {
    for (const statement of prepared) statement.finalize()
    database.close(true)
  }
}

/** Every native session and input ID a stopped database holds: what existed when it stopped. */
export type StoredIDs = { readonly sessions: ReadonlySet<string>; readonly inputs: ReadonlySet<string> }

export function storedIDs(file: string): StoredIDs {
  const database = new Database(file, { readonly: true, create: false, strict: true })
  const prepared: { finalize(): void }[] = []
  try {
    const sessions = database.query<{ id: string }, []>("SELECT id FROM session_v2")
    prepared.push(sessions)
    const inputs = database.query<{ id: string }, []>("SELECT id FROM session_message UNION ALL SELECT id FROM session_inbox")
    prepared.push(inputs)
    return { sessions: new Set(sessions.all().map((row) => row.id)), inputs: new Set(inputs.all().map((row) => row.id)) }
  } finally {
    for (const statement of prepared) statement.finalize()
    database.close(true)
  }
}

/** A stored row's text: a synthetic's `text`, else its text parts joined. */
export function storedText(data: string) {
  const value = JSON.parse(data) as { text?: unknown; content?: unknown }
  if (typeof value.text === "string") return value.text
  const parts = Array.isArray(value.content) ? value.content : []
  const texts = parts.flatMap((part) =>
    part !== null && typeof part === "object" && (part as { type?: unknown }).type === "text" &&
      typeof (part as { text?: unknown }).text === "string" ? [(part as { text: string }).text] : [])
  return texts.length ? texts.join("") : undefined
}

/** Facts a verdict may not score: a mismatch or missing value fails; anything not settled is inconclusive. */
export function timedOutcome(facts: readonly TimedFact[]) {
  const failed = facts.filter((fact) => fact.label === "mismatch" || fact.label === "missing")
  const unsettled = facts.filter((fact) => fact.label === "inconclusive")
  return { failed, unsettled }
}

/**
 * A live boolean K judges, derived again from stopped timed evidence. `holds` names the timed facts that, all settled,
 * establish `value`. The derived value must equal the live one; a difference is a finding, an unsettled fact makes the
 * derivation inconclusive.
 */
export function derivedFact(name: string, live: unknown, value: boolean, basis: readonly TimedFact[]) {
  const settled = basis.every((fact) => fact.label === "stopped-timed")
  const contradicted = basis.some((fact) => fact.label === "mismatch" || fact.label === "missing")
  return {
    name, live, derived: settled ? value : null, basis: basis.map((fact) => fact.fact),
    label: contradicted ? "contradicted" as const : !settled ? "inconclusive" as const : live === value ? "equal" as const : "different" as const,
  }
}
