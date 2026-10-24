import type { SessionSteps } from "@opencode/plugin/tui/context"
import { errorMessage } from "../util/error"

// Plugin steps around the TUI's own session creation and forking (Context.session). With no step
// registered and the startup plugins loaded, both runs return undefined and the TUI proceeds as if
// this module did not exist.
//
// Only a step that is present and refuses (rejects, throws or runs out of time) abandons a creation:
// the plugin said no. Anything this module merely cannot know fails open with a visible warning,
// because a session on default settings is a smaller loss than a session that cannot be opened:
// plugins still starting or reloading when the wait runs out, a plugin list that could not be read,
// and a plugin that once registered a creation step but has since failed to load. A creation's
// warning is shown once the session exists; a creation a step refused shows only the refusal.

/** How long one step may take. */
export const SESSION_STEP_TIMEOUT_MS = 5_000
/** How long a creation or fork waits for plugins still starting or reloading before going on without them. */
export const SESSION_STEP_WAIT_MS = 15_000

export const STARTUP_WARNING = "Plugins were still starting; this session was created without their new-session steps."
/** Why a startup wait failed when the server's plugin lists could not be read. */
export const PLUGINS_UNAVAILABLE = "OpenCode could not list its plugins"
export const UNAVAILABLE_WARNING = `${PLUGINS_UNAVAILABLE}, so this session was created without their new-session steps.`

export type SessionStepKind = keyof SessionSteps
type Inputs = {
  readonly beforeCreate: { readonly sessionID: string }
  readonly afterFork: { readonly sessionID: string; readonly sourceID: string }
}
export type SessionStep<K extends SessionStepKind> = (input: Inputs[K]) => void | Promise<void>

export type SessionStepFailure = { readonly plugin: string; readonly message: string }

export class SessionStepError extends Error {
  constructor(readonly failures: readonly SessionStepFailure[]) {
    super(`A plugin could not prepare the new session (${describe(failures)}).`)
    this.name = "SessionStepError"
  }
}

export type SessionStepRegistry = {
  register<K extends SessionStepKind>(kind: K, plugin: string, step: SessionStep<K>): () => void
}

function describe(failures: readonly SessionStepFailure[]) {
  return failures.map((failure) => `${failure.plugin}: ${failure.message}`).join("; ")
}

/** The warning a fork shows when a plugin step did not complete; undefined when every step did. */
export function forkStepWarning(failures: readonly SessionStepFailure[] | undefined) {
  if (!failures?.length) return undefined
  return `Forked session, but a plugin step did not complete (${describe(failures)}).`
}

export function createSessionSteps(input: {
  // Undefined once the plugins present at startup have finished activating; until then, a promise
  // that settles when they have, or rejects when that cannot be known. Startup forks run before then.
  readonly loading: () => Promise<void> | undefined
  // Plugins whose load failed: their steps cannot have been registered.
  readonly failed: () => readonly string[]
  // Settles when the plugin lifecycle has no work left. Consulted only while a plugin that had
  // registered a step is gone (a reload replacing it), so its replacement's step is not skipped.
  readonly settling?: () => Promise<void>
  // Shows a creation's warnings (the TUI's toast). Absent, they are dropped.
  readonly warn?: (message: string) => void
  readonly timeoutMs?: number
  readonly waitMs?: number
}) {
  const timeout = input.timeoutMs ?? SESSION_STEP_TIMEOUT_MS
  const waitLimit = input.waitMs ?? SESSION_STEP_WAIT_MS
  type Entry<K extends SessionStepKind> = { readonly plugin: string; readonly step: SessionStep<K> }
  const steps = {
    beforeCreate: new Map<symbol, Entry<"beforeCreate">>(),
    afterFork: new Map<symbol, Entry<"afterFork">>(),
  }
  // Plugins whose step was unregistered and not registered again yet: a reload in progress, or a
  // plugin turned off. Cleared once the lifecycle has settled without them.
  const departed = new Set<string>()
  // How often each plugin's steps were unregistered: a replacement registers anew, and a run tells
  // a replacement of a step it already ran from a genuinely new one by this count.
  const departures = new Map<string, number>()
  // Plugins that registered a creation step during this TUI's life. One of them that is failed and
  // has no step now is reported on every creation until it loads again (a plugin turned off is not
  // failed and is not reported).
  const participants = new Set<string>()
  const registered = (plugin: string) =>
    [...steps.beforeCreate.values(), ...steps.afterFork.values()].some((entry) => entry.plugin === plugin)
  const lost = (kind: SessionStepKind) =>
    kind !== "beforeCreate"
      ? []
      : input
          .failed()
          .filter(
            (plugin) =>
              participants.has(plugin) && ![...steps.beforeCreate.values()].some((entry) => entry.plugin === plugin),
          )
  // Sessions whose creation a step abandoned, so the session view does not report them as missing on
  // top of the step's own reason. Bounded; IDs are unique.
  const abandoned = new Set<string>()
  // A creation's warning, held until the session exists (`created`) or the creation fails (`dropped`).
  const notices = new Map<string, string>()

  const bounded = (work: Promise<unknown>, limit = timeout) => {
    const timer = Promise.withResolvers<string>()
    const handle = setTimeout(() => timer.resolve(`did not finish within ${limit / 1000} s`), limit)
    return Promise.race([work.then(() => undefined, errorMessage), timer.promise]).finally(() => clearTimeout(handle))
  }

  // Every step given starts in this tick, before any of them is awaited, so each can capture state
  // synchronously; a step that throws synchronously counts as a failure, not as a crash.
  const invoke = <K extends SessionStepKind>(value: Inputs[K], entries: readonly Entry<K>[]) =>
    Promise.all(
      entries.map((entry) =>
        bounded(Promise.try(entry.step, value)).then((message) =>
          message === undefined ? undefined : { plugin: entry.plugin, message },
        ),
      ),
    ).then((results) => results.filter((result): result is SessionStepFailure => result !== undefined))

  // What a run must wait for before it knows every step: the startup plugins, or the replacement of
  // a plugin whose step is gone.
  // Once a startup wait has run out, later runs do not wait for startup again (every new session would
  // otherwise pay the full wait while it lasts); they go on at once and still say plugins are starting.
  let gaveUp = false
  const waiting = () => {
    const startup = input.loading()
    if (startup)
      return {
        // Having given up, a run does not wait, but still reports a startup that cannot be known.
        promise: gaveUp ? Promise.race([startup, Promise.reject(new Error("still starting"))]) : startup,
        plugin: "plugin startup",
        plugins: [] as string[],
      }
    if (departed.size === 0 || !input.settling) return undefined
    return { promise: input.settling(), plugin: "plugin reload", plugins: [...departed] }
  }

  // What a run learned: the present steps that refused, a wait that ran out (or failed) before every
  // step was known, and the participants that are failed now.
  type Outcome = {
    readonly failures: readonly SessionStepFailure[]
    readonly expired?: { readonly plugin: string; readonly plugins: readonly string[]; readonly message: string }
    readonly lost: readonly string[]
  }

  const run = <K extends SessionStepKind>(kind: K, value: Inputs[K]): Promise<Outcome> | undefined => {
    const map = steps[kind] as Map<symbol, Entry<K>>
    const wait = waiting()
    // The steps registered now start at once, so a wait for others never delays their capture.
    const present = new Set(map.keys())
    const ran = new Map([...map.values()].map((entry) => [entry.plugin, departures.get(entry.plugin) ?? 0]))
    const now = present.size === 0 ? undefined : invoke(value, [...map.values()])
    if (!wait) {
      const missing = lost(kind)
      if (!missing.length && !now) return undefined
      return (now ?? Promise.resolve([])).then((failures) => ({ failures, lost: missing }))
    }
    // Steps registered while waiting run once it is over. A wait that fails or runs out goes on
    // without the steps it waited for; the warning says so.
    const later = bounded(wait.promise, waitLimit).then((message): Promise<Outcome> | Outcome => {
      if (message !== undefined) {
        if (wait.plugin === "plugin startup") gaveUp = true
        return { failures: [], expired: { plugin: wait.plugin, plugins: wait.plugins, message }, lost: lost(kind) }
      }
      // The lifecycle has settled: a plugin still without a step was turned off or failed, not
      // replaced; a failed one is reported (`lost`).
      for (const plugin of departed) if (!registered(plugin)) departed.delete(plugin)
      // A replacement of a plugin whose step already ran for this creation does not run again: the
      // earlier generation has made this creation's handoff, and a second one could undo it.
      const replaced = (entry: Entry<K>) =>
        ran.has(entry.plugin) && (departures.get(entry.plugin) ?? 0) !== ran.get(entry.plugin)
      const fresh = [...map.entries()].flatMap(([key, entry]) => (present.has(key) || replaced(entry) ? [] : [entry]))
      return invoke(value, fresh).then((failures) => ({ failures, lost: lost(kind) }))
    })
    return Promise.all([now ?? [], later]).then(([first, second]) => ({
      ...second,
      failures: [...first, ...second.failures],
    }))
  }

  const warnings = (outcome: Outcome) => [
    ...(outcome.expired === undefined
      ? []
      : outcome.expired.plugin === "plugin startup"
        ? [outcome.expired.message === PLUGINS_UNAVAILABLE ? UNAVAILABLE_WARNING : STARTUP_WARNING]
        : [
            `${outcome.expired.plugins.join(", ") || "A plugin"} was still reloading; this session was created without its new-session step.`,
          ]),
    ...outcome.lost.map(
      (plugin) =>
        `${plugin} failed to load, so its new-session step didn't run; new sessions are created without it until it loads. Check /plugins.`,
    ),
  ]

  return {
    register<K extends SessionStepKind>(kind: K, plugin: string, step: SessionStep<K>) {
      const key = Symbol(plugin)
      ;(steps[kind] as Map<symbol, Entry<K>>).set(key, { plugin, step })
      departed.delete(plugin)
      if (kind === "beforeCreate") participants.add(plugin)
      return () => {
        if (!steps[kind].delete(key)) return
        departed.add(plugin)
        departures.set(plugin, (departures.get(plugin) ?? 0) + 1)
      }
    },
    /**
     * Rejects with SessionStepError when a present step failed or timed out; the creation is then
     * abandoned, and only the refusal is reported. A wait that ran out, a plugin list that could not
     * be read and a failed participant let the creation go on; their warning (input.warn) is shown
     * once the session exists (`created`).
     */
    beforeCreate(sessionID: string): Promise<void> | undefined {
      const pending = run("beforeCreate", { sessionID })
      // With no step to run, a retry under an abandoned launch ID is an ordinary session again.
      if (!pending) return void abandoned.delete(sessionID)
      return pending.then((outcome) => {
        if (outcome.failures.length) {
          abandoned.add(sessionID)
          if (abandoned.size > 64) abandoned.delete(abandoned.values().next().value as string)
          throw new SessionStepError(outcome.failures)
        }
        // A retry under the same launch ID that succeeds is an ordinary session again.
        abandoned.delete(sessionID)
        const shown = warnings(outcome)
        if (!shown.length) return
        notices.set(sessionID, shown.join("\n"))
        if (notices.size > 64) notices.delete(notices.keys().next().value as string)
      })
    },
    /** The session exists: show the warning its creation earned, if any. */
    created(sessionID: string) {
      const notice = notices.get(sessionID)
      if (notice === undefined) return
      notices.delete(sessionID)
      input.warn?.(notice)
    },
    /** The creation failed after its steps: its warning would describe a session that does not exist. */
    dropped(sessionID: string) {
      notices.delete(sessionID)
    },
    /** Whether a step abandoned this session's creation (its own toast gives the reason). */
    abandoned: (sessionID: string) => abandoned.has(sessionID),
    /** Never rejects: the fork exists already, so everything is only reported. */
    afterFork(sessionID: string, sourceID: string): Promise<readonly SessionStepFailure[]> | undefined {
      // Read after loading settles: a plugin that failed to load counts as a failed step, not as
      // an empty set of steps.
      const missing = () =>
        input.failed().map((plugin) => ({ plugin, message: "failed to load, so its step did not run" }))
      const pending = run("afterFork", { sessionID, sourceID })
      if (pending)
        return pending.then((outcome) => [
          ...(outcome.expired ? [{ plugin: outcome.expired.plugin, message: outcome.expired.message }] : []),
          ...missing(),
          ...outcome.failures,
        ])
      const now = missing()
      return now.length ? Promise.resolve(now) : undefined
    },
  }
}

export type SessionStepRunner = ReturnType<typeof createSessionSteps>

type PluginSource = {
  readonly loading: () => Promise<void> | undefined
  readonly failed: () => readonly string[]
  readonly settling: () => Promise<void>
  readonly warn?: (message: string) => void
}

/**
 * The TUI's runner, created by its data context (which owns session creation and sits above the
 * dialog layer, so the fork dialog reaches it too). The plugin provider, mounted below, attaches its
 * startup state while it is created, before any creation or fork can run; with none attached there
 * are no plugins, so nothing waits.
 */
export function createAttachableSessionSteps(options: { readonly timeoutMs?: number; readonly waitMs?: number } = {}) {
  let source: PluginSource | undefined
  const runner = createSessionSteps({
    ...options,
    loading: () => source?.loading(),
    failed: () => source?.failed() ?? [],
    settling: () => source?.settling() ?? Promise.resolve(),
    warn: (message) => source?.warn?.(message),
  })
  return {
    ...runner,
    attach(next: PluginSource) {
      source = next
      return () => {
        if (source === next) source = undefined
      }
    },
  }
}
