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
  readonly timeoutMs?: number
}) {
  const timeout = input.timeoutMs ?? SESSION_STEP_TIMEOUT_MS
  const steps = {
    beforeCreate: new Map<symbol, { readonly plugin: string; readonly step: SessionStep<"beforeCreate"> }>(),
    afterFork: new Map<symbol, { readonly plugin: string; readonly step: SessionStep<"afterFork"> }>(),
  }
  // Sessions whose creation a step abandoned, so the session view does not report them as missing on
  // top of the step's own reason. Bounded; IDs are unique.
  const abandoned = new Set<string>()
  const entries = <K extends SessionStepKind>(kind: K) =>
    [...steps[kind].values()] as { readonly plugin: string; readonly step: SessionStep<K> }[]

  const bounded = (work: Promise<unknown>) => {
    const timer = Promise.withResolvers<string>()
    const handle = setTimeout(() => timer.resolve(`did not finish within ${timeout / 1000} s`), timeout)
    return Promise.race([work.then(() => undefined, errorMessage), timer.promise]).finally(() => clearTimeout(handle))
  }

  // Every step starts in this tick, before any of them is awaited, so each can capture state
  // synchronously; a step that throws synchronously counts as a failure, not as a crash.
  const invoke = <K extends SessionStepKind>(kind: K, value: Inputs[K]) =>
    Promise.all(
      entries(kind).map((entry) =>
        bounded(Promise.try(entry.step, value)).then((message) =>
          message === undefined ? undefined : { plugin: entry.plugin, message },
        ),
      ),
    ).then((results) => results.filter((result): result is SessionStepFailure => result !== undefined))

  const run = <K extends SessionStepKind>(kind: K, value: Inputs[K]) => {
    const loading = input.loading()
    if (!loading) return steps[kind].size === 0 ? undefined : invoke(kind, value)
    return bounded(loading).then(() => invoke(kind, value))
  }

  return {
    register<K extends SessionStepKind>(kind: K, plugin: string, step: SessionStep<K>) {
      const key = Symbol(plugin)
      ;(steps[kind] as Map<symbol, { readonly plugin: string; readonly step: SessionStep<K> }>).set(key, {
        plugin,
        step,
      })
      return () => {
        steps[kind].delete(key)
      }
    },
    /** Rejects with SessionStepError when a step failed or timed out; the creation is then abandoned. */
    beforeCreate(sessionID: string): Promise<void> | undefined {
      return run("beforeCreate", { sessionID })?.then((failures) => {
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
}

/**
 * The TUI's runner, created by its data context (which owns session creation and sits above the
 * dialog layer, so the fork dialog reaches it too). The plugin provider, mounted below, attaches its
 * startup state; until then steps wait for it.
 */
export function createAttachableSessionSteps() {
  const attached = Promise.withResolvers<void>()
  let source: PluginSource | undefined
  const runner = createSessionSteps({
    loading: () => (source ? source.loading() : attached.promise.then(() => source?.loading())),
    failed: () => source?.failed() ?? [],
  })
  return {
    ...runner,
    attach(next: PluginSource) {
      source = next
      attached.resolve()
      return () => {
        if (source === next) source = undefined
      }
    },
  }
}
