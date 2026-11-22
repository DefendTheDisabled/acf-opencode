// CP-ocp-115 §30: a stored creation time bounds a former absence. If the stopped row's stored time is later than the
// cut's wall time, the row did not exist at the cut. Premise (product source, checked): every durable event's `created`
// is the writing process's `Clock.currentTimeMillis` at publish (core/src/bus.ts publish/publishAll); session_v2 and
// session_message rows take that value at insert and are never rewritten to an earlier one; Interlink rows take `at`
// at insert. Each comparison runs under a wall/monotonic guard from one process that brackets both instants.
import { Database } from "bun:sqlite"
import type { ClockStamp } from "../../../../../cli/script/interlink-homes-controls"

export const STOPPED_TIME_TOLERANCE_MS = 200

export type TimeGuard = {
  readonly kind: string
  readonly drift: number
  readonly low: number
  readonly high: number
  readonly pairs: number
}

/** One process's wall/monotonic readings as a guard: the largest drift of any reading from the first. */
export function pairGuard(kind: string, readings: readonly ClockStamp[]): TimeGuard {
  if (readings.length < 2) throw new Error(`${kind}: a guard needs at least two readings from one process`)
  const sorted = [...readings].sort((left, right) => left.mono - right.mono)
  const first = sorted[0]!
  const drift = Math.max(...sorted.map((reading) => Math.abs((reading.at - first.at) - (reading.mono - first.mono))))
  return { kind, drift, low: first.at, high: sorted.at(-1)!.at, pairs: sorted.length }
}

export type TimeLabel = "stopped-timed" | "mismatch" | "missing" | "inconclusive"

export type TimedFact = {
  readonly fact: string
  readonly stored: number | null
  readonly cut: number
  readonly cutLabel: string
  readonly margin: number | null
  readonly label: TimeLabel
  readonly why?: string
  readonly anchor?: { readonly at: number; readonly label: string; readonly tail: number }
}

/**
 * The stored time must be later than the cut. Inside the guard's span the margin must exceed its drift; a stored time
 * after the span is settled only through a causal anchor (an event the stored row must follow), which must itself be
 * inside the span, later than the cut by more than the drift, and not later than the stored time.
 */
export function judgeTime(fact: string, stored: number | undefined, cut: number, cutLabel: string, guard: TimeGuard,
  anchor?: { readonly at: number; readonly label: string }): TimedFact {
  const base = { fact, stored: stored ?? null, cut, cutLabel, margin: stored === undefined ? null : stored - cut }
  if (stored === undefined) return { ...base, label: "missing", why: "stored value absent" }
  if (guard.drift > STOPPED_TIME_TOLERANCE_MS) return { ...base, label: "inconclusive", why: `clock step: drift ${guard.drift} ms` }
  const inside = (at: number) => guard.low <= at && at <= guard.high
  if (!inside(cut)) return { ...base, label: "inconclusive", why: "cut outside the guarded span" }
  // A stored row that must follow its anchor but reads earlier saw the clock go back between them.
  if (anchor && stored < anchor.at)
    return { ...base, anchor: { ...anchor, tail: stored - guard.high }, label: "inconclusive", why: "stored time precedes its causal anchor" }
  if (inside(stored)) {
    if (stored > cut && stored - cut > guard.drift) return { ...base, label: "stopped-timed" }
    if (stored <= cut - guard.drift) return { ...base, label: "mismatch", why: "stored time not after the cut" }
    return { ...base, label: "inconclusive", why: "margin within the guard's drift or resolution" }
  }
  if (!anchor) return { ...base, label: "inconclusive", why: "stored time outside the guarded span, no causal anchor" }
  const tail = { ...anchor, tail: stored - guard.high }
  if (!inside(anchor.at)) return { ...base, anchor: tail, label: "inconclusive", why: "anchor outside the guarded span" }
  if (anchor.at - cut > guard.drift) return { ...base, anchor: tail, label: "stopped-timed" }
  return { ...base, anchor: tail, label: "inconclusive", why: "anchor margin within the guard's drift" }
}

export type StoredTimes = {
  readonly sessions: ReadonlyMap<string, number>
  readonly firstUser: ReadonlyMap<string, { readonly id: string; readonly time: number; readonly seq: number }>
  readonly messages: ReadonlyMap<string, { readonly session: string; readonly type: string; readonly seq: number; readonly time: number; readonly data: string }>
  readonly nextAssistant: ReadonlyMap<string, { readonly id: string; readonly seq: number; readonly time: number; readonly data: string }>
  readonly kernel: ReadonlyMap<string, { readonly created_at: number | null; readonly time_created: number; readonly time_admitted: number | null }>
}

/** One read-only pass over a stopped database: statements finalized, connection closed. */
export function storedTimes(file: string, ask: { readonly sessions?: readonly string[]; readonly messages?: readonly string[]; readonly kernel?: readonly string[] }): StoredTimes {
  const database = new Database(file, { readonly: true, create: false, strict: true })
  const statements = {
    session: database.prepare("SELECT time_created FROM session_v2 WHERE id = ?"),
    first: database.prepare("SELECT id, time_created, seq FROM session_message WHERE session_id = ? AND type = 'user' ORDER BY seq LIMIT 1"),
    message: database.prepare("SELECT session_id, type, seq, time_created, data FROM session_message WHERE id = ?"),
    next: database.prepare("SELECT id, seq, time_created, data FROM session_message WHERE session_id = ? AND type = 'assistant' AND seq > ? ORDER BY seq LIMIT 1"),
    kernel: database.prepare("SELECT created_at, time_created, time_admitted FROM _acf_interlink WHERE id = ?"),
  }
  try {
    const sessions = new Map<string, number>()
    const firstUser = new Map<string, { id: string; time: number; seq: number }>()
    for (const id of ask.sessions ?? []) {
      const rows = statements.session.all(id) as { time_created: number }[]
      if (rows.length === 1) sessions.set(id, rows[0]!.time_created)
      const first = statements.first.all(id) as { id: string; time_created: number; seq: number }[]
      if (first.length === 1) firstUser.set(id, { id: first[0]!.id, time: first[0]!.time_created, seq: first[0]!.seq })
    }
    const messages = new Map<string, { session: string; type: string; seq: number; time: number; data: string }>()
    const nextAssistant = new Map<string, { id: string; seq: number; time: number; data: string }>()
    for (const id of ask.messages ?? []) {
      const rows = statements.message.all(id) as { session_id: string; type: string; seq: number; time_created: number; data: string }[]
      if (rows.length !== 1) continue
      const row = rows[0]!
      messages.set(id, { session: row.session_id, type: row.type, seq: row.seq, time: row.time_created, data: row.data })
      const next = statements.next.all(row.session_id, row.seq) as { id: string; seq: number; time_created: number; data: string }[]
      if (next.length === 1) nextAssistant.set(id, { id: next[0]!.id, seq: next[0]!.seq, time: next[0]!.time_created, data: next[0]!.data })
    }
    const kernel = new Map<string, { created_at: number | null; time_created: number; time_admitted: number | null }>()
    for (const id of ask.kernel ?? []) {
      const rows = statements.kernel.all(id) as { created_at: number | null; time_created: number; time_admitted: number | null }[]
      if (rows.length === 1) kernel.set(id, rows[0]!)
    }
    return { sessions, firstUser, messages, nextAssistant, kernel }
  } finally {
    for (const statement of Object.values(statements)) statement.finalize()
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
