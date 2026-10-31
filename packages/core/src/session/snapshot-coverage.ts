export * as SessionSnapshot from "./snapshot-coverage.js"

import { Message } from "@opencode/ai"
import { Effect } from "effect"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import { Snapshot } from "../snapshot.js"
import type { PresentedMessage } from "@opencode/plugin/effect/acf-context"
import { SessionNotice } from "./notice.js"

type Failure = {
  readonly episode: string
  readonly fingerprint: string
  readonly condition: string
  readonly total: number
  readonly last: number
}
export interface Capture {
  readonly snapshot?: Snapshot.ID
  readonly error?: Snapshot.Error
  readonly unavailable?: boolean
  readonly observed?: Failure
}
const failing = new Map<string, Failure>()
const locks = KeyedMutex.makeUnsafe<string>()
/** Model-only chronological correction; transcript wording is owned by the native clients. */
export const RECOVERED = "[Snapshot] Capture is working again."

/** Normalize once BEFORE forking: typed capture failures never become provider failures. */
export const capture = (snapshots: Snapshot.Interface): Effect.Effect<Capture> =>
  Effect.suspend(() => {
    const observed = failing.get(snapshots.scopeKey)
    return snapshots.capture().pipe(
      Effect.map((snapshot) => ({ snapshot, unavailable: snapshot === undefined, observed })),
      Effect.catchTag("Snapshot.Error", (error) => Effect.succeed({ error, observed })),
    )
  })

/** Only exceptional condition transitions serialize publication; no Git lock is held here. */
export const publish = <A, E, R>(
  scope: string,
  outcome: Capture,
  coverage: Snapshot.Coverage | undefined,
  previous: Snapshot.Presentation | undefined,
  write: (fields: {
    snapshotCoverage?: Snapshot.Coverage
    snapshotNotice?: Snapshot.Presentation
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.suspend(() => {
    const store = (notice?: Snapshot.Presentation) =>
      write({ snapshotCoverage: coverage, snapshotNotice: notice }).pipe(Effect.map((value) => ({ value, notice })))
    if (outcome.unavailable) {
      const current = failing.get(scope)
      const notice = current
        ? previous?.episode === current.episode
          ? previous
          : {
              scope,
              episode: current.episode,
              fingerprint: current.fingerprint,
              condition: current.condition,
            }
        : previous
      // Retain the episode on an unavailable record so clients can suppress its queued acknowledgement there.
      // No ordinal is assigned to a newly unavailable assistant: it was not affected by a capture failure.
      return store(notice && { ...notice, acknowledge: false })
    }
    if (!outcome.error && !failing.has(scope)) return store(previous)
    return locks
      .withLock(scope)(
        Effect.gen(function* () {
          const current = failing.get(scope)
          if (!outcome.error) {
            if (!outcome.snapshot || !current || outcome.observed !== current) return yield* store(previous)
            // A captured tree does not retest the changed-path comparison that failed.
            if (current.fingerprint.startsWith("files:") && coverage?.status !== "covered")
              return yield* store(previous)
            const notice: Snapshot.Presentation = {
              ...(previous?.episode === current.episode
                ? previous
                : {
                    scope,
                    episode: current.episode,
                    fingerprint: current.fingerprint,
                    condition: current.condition,
                  }),
              resumed: true,
            }
            const published = yield* store(notice)
            failing.delete(scope)
            return published
          }
          const fingerprint = `${outcome.error.operation}:${outcome.error.code ?? outcome.error.operation}`
          const condition = `${outcome.error.operation} (${outcome.error.code ?? outcome.error.operation})`
          const episode = current?.episode ?? crypto.randomUUID()
          // The already-projected message is the count-once token, not an unbounded in-memory ID ledger.
          const same = previous?.scope === scope && previous.episode === episode
          const counted = same && previous.ordinal !== undefined
          const total = (current?.total ?? 0) + (counted ? 0 : 1)
          const kind = !current
            ? "first"
            : current.fingerprint !== fingerprint
              ? "changed"
              : total % 6 === 0 && current.last < total
                ? "cadence"
                : undefined
          const more = total - (current?.last ?? 0)
          const text =
            kind === "first"
              ? `Snapshot capture failed — ${condition}.\nCapture failure prevents /undo from reverting file changes made during this turn.`
              : kind === "changed"
                ? `Snapshot failure changed — ${condition}.\nCapture failure prevents /undo from reverting file changes made during this turn.`
                : kind === "cadence"
                  ? `Snapshot still failing — ${condition}.\n${more} more assistant ${more === 1 ? "message" : "messages"} affected since the last notice; ${total} in total.\nCapture failure prevents /undo from reverting file changes made during any affected turn.`
                  : same
                    ? previous.text
                    : undefined
          const notice: Snapshot.Presentation = {
            scope,
            episode,
            ordinal: counted ? previous.ordinal : total,
            fingerprint,
            condition,
            notice: kind ?? (same ? previous.notice : undefined),
            text,
            acknowledge: kind === "first" || (same && previous.acknowledge === true),
          }
          const published = yield* store(notice)
          // Failed publication consumes neither first/change/cadence nor an assistant ordinal.
          failing.set(scope, { episode, fingerprint, condition, total, last: kind ? total : (current?.last ?? 0) })
          return published
        }),
      )
      .pipe(Effect.uninterruptible)
  })

/** Known current condition only; intentional off/non-Git suppresses stale warnings without claiming recovery. */
export const tail = (snapshots: Snapshot.Interface): Message[] => {
  const current = snapshots.isEnabled() ? failing.get(snapshots.scopeKey) : undefined
  return current
    ? [
        Message.make({
          role: "user",
          requestOnly: true,
          content: `[Snapshot] Capture is failing — ${current.condition}. Capture failure prevents /undo from reverting file changes made during this turn.`,
        }),
      ]
    : []
}

/** ACF CP-ocp-075: session-local, restart/fork-stable cadence. Keys are opaque; the warned condition is positional. */
export const due = (rows: ReadonlyArray<PresentedMessage>) => {
  const warning = rows.findLastIndex(
    (row) =>
      SessionNotice.is(row) &&
      SessionNotice.marker(row.metadata)?.producer === "opencode" &&
      SessionNotice.marker(row.metadata)!.key.startsWith("snapshot:"),
  )
  const recovered = rows.findLastIndex(
    (row) =>
      row.type === "assistant" && (row.snapshotNotice?.resumed === true || row.snapshotCoverage?.status === "covered"),
  )
  const affected = rows.flatMap((row, index) =>
    row.type === "assistant" && row.snapshotCoverage?.status === "uncovered" ? [{ row, index }] : [],
  )
  const since = affected.filter((item) => item.index > Math.max(warning, recovered))
  const latest = since.at(-1)?.row
  if (!latest?.snapshotNotice) return
  const previous = affected.findLast((item) => item.index < warning)?.row.snapshotNotice
  if (
    warning >= 0 &&
    recovered < warning &&
    previous?.fingerprint === latest.snapshotNotice.fingerprint &&
    since.length < 6
  )
    return
  return {
    key: `snapshot:${latest.id}`,
    text: `[Snapshot] Capture is failing — ${latest.snapshotNotice.condition}. Capture failure prevents /undo from reverting file changes made during this turn.`,
  }
}
