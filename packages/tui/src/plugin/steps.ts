import type { SessionSteps } from "@opencode/plugin/tui/context"
import { errorMessage } from "../util/error"

// Plugin steps around the TUI's own session creation and forking (Context.session). With no step
// registered and the startup plugins loaded, both runs return undefined and the TUI proceeds as if
// this module did not exist.

export const SESSION_STEP_TIMEOUT_MS = 5_000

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
  // that settles when they have. Startup forks run before then.
  readonly loading: () => Promise<void> | undefined
  // Plugins whose load failed: their steps cannot have been registered.
  readonly failed: () => readonly string[]
  // Settles when the plugin lifecycle has no work left. Consulted only while a plugin that had
  // registered a step is gone (a reload replacing it), so its replacement's step is not skipped.
  readonly settling?: () => Promise<void>
  readonly timeoutMs?: number
}) {
  const timeout = input.timeoutMs ?? SESSION_STEP_TIMEOUT_MS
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
  // Plugins that registered a creation step during this TUI's life. If one of them is failed and has
  // no step now, its step cannot run: that is a failure, not "no step" (a plugin turned off is not
  // failed and holds nothing back).
  const participants = new Set<string>()
  const registered = (plugin: string) =>
    [...steps.beforeCreate.values(), ...steps.afterFork.values()].some((entry) => entry.plugin === plugin)
  const lost = (kind: SessionStepKind): SessionStepFailure[] =>
    kind !== "beforeCreate"
      ? []
      : input
          .failed()
          .filter(
            (plugin) =>
              participants.has(plugin) && ![...steps.beforeCreate.values()].some((entry) => entry.plugin === plugin),
          )
          .map((plugin) => ({ plugin, message: "failed to load, so its step did not run" }))
  // Sessions whose creation a step abandoned, so the session view does not report them as missing on
  // top of the step's own reason. Bounded; IDs are unique.
  const abandoned = new Set<string>()

  const bounded = (work: Promise<unknown>) => {
    const timer = Promise.withResolvers<string>()
    const handle = setTimeout(() => timer.resolve(`did not finish within ${timeout / 1000} s`), timeout)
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
  const waiting = () => {
    const startup = input.loading()
    if (startup) return { promise: startup, plugin: "plugin startup" }
    if (departed.size === 0 || !input.settling) return undefined
    return { promise: input.settling(), plugin: "plugin reload" }
  }

  const run = <K extends SessionStepKind>(kind: K, value: Inputs[K]) => {
    const map = steps[kind] as Map<symbol, Entry<K>>
    const wait = waiting()
    // The steps registered now start at once, so a wait for others never delays their capture.
    const present = new Set(map.keys())
    const ran = new Map([...map.values()].map((entry) => [entry.plugin, departures.get(entry.plugin) ?? 0]))
    const now = present.size === 0 ? undefined : invoke(value, [...map.values()])
    if (!wait) {
      const failed = lost(kind)
      if (!failed.length) return now
      return (now ?? Promise.resolve([])).then((results) => [...failed, ...results])
    }
    // Steps registered while waiting run once it is over. A wait that fails or runs out is itself a
    // failure: which steps would have run is unknown, so the creation must not proceed as if none did.
    const later = bounded(wait.promise).then((message) => {
      if (message !== undefined) return [{ plugin: wait.plugin, message }]
      // The lifecycle has settled: a plugin still without a step was turned off or failed, not
      // replaced; a failed one is reported (`lost`).
      for (const plugin of departed) if (!registered(plugin)) departed.delete(plugin)
      // A replacement of a plugin whose step already ran for this creation does not run again: the
      // earlier generation has made this creation's handoff, and a second one could undo it.
      const replaced = (entry: Entry<K>) =>
        ran.has(entry.plugin) && (departures.get(entry.plugin) ?? 0) !== ran.get(entry.plugin)
      const fresh = [...map.entries()].flatMap(([key, entry]) => (present.has(key) || replaced(entry) ? [] : [entry]))
      return invoke(value, fresh).then((results) => [...lost(kind), ...results])
    })
    return Promise.all([now ?? [], later]).then(([first, second]) => [...first, ...second])
  }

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
    /** Rejects with SessionStepError when a step failed or timed out; the creation is then abandoned. */
    beforeCreate(sessionID: string): Promise<void> | undefined {
      const pending = run("beforeCreate", { sessionID })
      // With no step to run, a retry under an abandoned launch ID is an ordinary session again.
      if (!pending) return void abandoned.delete(sessionID)
      return pending.then((failures) => {
        // A retry under the same launch ID that succeeds is an ordinary session again.
        if (!failures.length) return void abandoned.delete(sessionID)
        abandoned.add(sessionID)
        if (abandoned.size > 64) abandoned.delete(abandoned.values().next().value as string)
        throw new SessionStepError(failures)
      })
    },
    /** Whether a step abandoned this session's creation (its own toast gives the reason). */
    abandoned: (sessionID: string) => abandoned.has(sessionID),
    /** Never rejects: the fork exists already, so failures are only reported. */
    afterFork(sessionID: string, sourceID: string): Promise<readonly SessionStepFailure[]> | undefined {
      // Read after loading settles: a plugin that failed to load counts as a failed step, not as
      // an empty set of steps.
      const missing = () =>
        input.failed().map((plugin) => ({ plugin, message: "failed to load, so its step did not run" }))
      const pending = run("afterFork", { sessionID, sourceID })
      if (pending) return pending.then((failures) => [...missing(), ...failures])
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
}

/**
 * The TUI's runner, created by its data context (which owns session creation and sits above the
 * dialog layer, so the fork dialog reaches it too). The plugin provider, mounted below, attaches its
 * startup state while it is created, before any creation or fork can run; with none attached there
 * are no plugins, so nothing waits.
 */
export function createAttachableSessionSteps() {
  let source: PluginSource | undefined
  const runner = createSessionSteps({
    loading: () => source?.loading(),
    failed: () => source?.failed() ?? [],
    settling: () => source?.settling() ?? Promise.resolve(),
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
