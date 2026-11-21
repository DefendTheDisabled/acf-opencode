export * as EventLoop from "./event-loop.js"

import { Effect } from "effect"

// ACF: early warning and attribution for a blocked service thread. One service process serves every session in every
// project on one JavaScript thread. Any synchronous call that runs for seconds delays every window, agent and health
// check, and a client can take the silence for a dead service. A timer on the same thread cannot report a delay until
// the thread resumes, nor at all if the process is killed first; it measures how late the thread was, not why. The
// labels it reports name kinds of work that were running, as candidates, never contents.

const MAX_LABEL = 80
const MAX_RUNNING = 6
const RECENT = 32

const active = new Map<number, { readonly label: string; readonly started: number }>()
const recent: { readonly label: string; readonly ended: number }[] = []
// Work is recorded only while a sampler runs, so a process without the monitor pays nothing for its labels.
const counter = { next: 0, samplers: 0 }
const nothing = () => {}

/** Marks `label` as running until the returned function is called. */
export function enter(label: string) {
  if (counter.samplers === 0) return nothing
  const id = counter.next++
  active.set(id, {
    label: label.length > MAX_LABEL ? label.slice(0, MAX_LABEL - 1) + "…" : label,
    started: performance.now(),
  })
  return () => {
    const entry = active.get(id)
    if (entry === undefined) return
    active.delete(id)
    recent.push({ label: entry.label, ended: performance.now() })
    if (recent.length > RECENT) recent.shift()
  }
}

/** Runs `effect` with `label` marked as running, however it ends. */
export const track = <A, E, R>(label: string, effect: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => (counter.samplers === 0 ? effect : Effect.ensuring(effect, Effect.sync(enter(label)))))

export type Line = {
  readonly level: "warn" | "info"
  readonly message: string
  readonly fields: Record<string, string | number>
}

export type Options = {
  /** How often the thread is sampled, in ms. */
  readonly interval: number
  /** A sample this much later than due, in ms, is reported. */
  readonly threshold: number
  /** How often a memory line is written, in ms. */
  readonly memoryEvery: number
  /** At most this many delay warnings a minute; the rest are counted in the next memory line. */
  readonly maxWarnings: number
}

export const defaults: Options = { interval: 250, threshold: 1_000, memoryEvery: 10 * 60_000, maxWarnings: 6 }

/**
 * The sampler, apart from its timer: `tick` is called every `interval` and returns the lines to log. Work is recorded
 * from creation until `close`.
 */
export function create(options: Options = defaults, now = () => performance.now()) {
  const state = { last: now(), memory: now(), delays: 0, longest: 0, suppressed: 0, warned: [] as number[], open: true }
  counter.samplers++
  const close = () => {
    if (!state.open) return
    state.open = false
    counter.samplers--
  }
  return {
    close,
    [Symbol.dispose]: close,
    tick() {
      const at = now()
      const delay = at - state.last - options.interval
      state.last = at
      const lines: Line[] = []
      if (delay >= options.threshold) {
        state.delays++
        state.longest = Math.max(state.longest, delay)
        state.warned = state.warned.filter((time) => at - time < 60_000)
        if (state.warned.length >= options.maxWarnings) state.suppressed++
        if (state.warned.length < options.maxWarnings) {
          state.warned.push(at)
          lines.push({
            level: "warn",
            message: "event loop delayed; the work listed was running and is a candidate, not a proven cause",
            fields: { delayMs: Math.round(delay), running: running(at, at - delay - options.interval) },
          })
        }
      }
      if (at - state.memory < options.memoryEvery) return lines
      state.memory = at
      const usage = process.memoryUsage()
      lines.push({
        level: "info",
        message: "service memory",
        fields: {
          rssMB: megabytes(usage.rss),
          heapUsedMB: megabytes(usage.heapUsed),
          heapTotalMB: megabytes(usage.heapTotal),
          externalMB: megabytes(usage.external),
          delays: state.delays,
          longestDelayMs: Math.round(state.longest),
          unreported: state.suppressed,
        },
      })
      state.delays = 0
      state.longest = 0
      state.suppressed = 0
      return lines
    },
  }
}

/** Samples the thread for as long as the calling scope lives, logging through the current Effect loggers. */
export const monitor = (options: Options = defaults) =>
  Effect.suspend(() => {
    const sampler = create(options)
    return Effect.sleep(options.interval).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          Effect.forEach(sampler.tick(), (line) =>
            line.level === "warn"
              ? Effect.logWarning(line.message, line.fields)
              : Effect.logInfo(line.message, line.fields),
          ),
        ),
      ),
      Effect.forever,
      Effect.ensuring(Effect.sync(sampler.close)),
    )
  })

// Running work, newest first, then work that ended while the thread was held: the continuation of a blocking call
// can finish its work before the late timer runs.
function running(at: number, since: number) {
  const labels = [
    ...[...active.values()]
      .toSorted((left, right) => right.started - left.started)
      .map((entry) => `${entry.label} (${Math.round((at - entry.started) / 1000)} s)`),
    ...recent.filter((entry) => entry.ended >= since).map((entry) => `${entry.label} (ended)`),
  ]
  if (labels.length === 0) return "none recorded"
  const shown = labels.slice(0, MAX_RUNNING).join("; ")
  return labels.length > MAX_RUNNING ? `${shown}; and ${labels.length - MAX_RUNNING} more` : shown
}

function megabytes(bytes: number) {
  return Math.round(bytes / 1_048_576)
}
