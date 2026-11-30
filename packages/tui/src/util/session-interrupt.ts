import type { KeyEvent } from "@opentui/core"
import type { SessionMessageInfo } from "@opencode/client"
import { createEffect, createSignal, onCleanup } from "solid-js"
import { canonicalToolName } from "./tool-display"

// Keep upstream's accidental-Esc guard; modified keys, leader chords and explicit command dispatches are deliberate.
export function needsInterruptConfirmation(event?: KeyEvent) {
  return (
    event?.name === "escape" &&
    !event.ctrl &&
    !event.meta &&
    !event.shift &&
    !event.super &&
    !event.hyper &&
    !event.option
  )
}

type Sessions = {
  list(): ReadonlyArray<{ readonly id: string; readonly parentID?: string | null }>
  status(sessionID: string): string
  readonly message: {
    list(sessionID: string): ReadonlyArray<SessionMessageInfo>
    current(sessionID: string): boolean
  }
}

type Step = "session" | "subagents" | "branch"

/**
 * ACF: CP-ocp-122. What the interrupt key does next for a session, from what the TUI sees:
 * - `session`: the session runs, and a subagent its own calls show outlasting its interrupt runs under it, so a press
 *   interrupts the session alone (the experimental session-only interrupt) and leaves that subagent running;
 * - `subagents`: the session is idle and a subagent still runs under it, so a press stops them (the branch stop);
 * - `branch`: anything else, so a press is the branch stop, as before.
 * Only positive evidence picks the first step. A child counts as outlasting when the session's latest call for it
 * returned while it ran on (receipt `started`, `released` or `joined-async`); one it waits on in a running call is
 * interrupted with it, as upstream's interrupt does, and only that child's own outlasting calls count below it. A child
 * without such a call counts as not outlasting, so the press stays the branch stop; so does every child of a session
 * whose transcript is not current (not read since the connection came up, so events may have been missed while it was
 * down). An idle session needs no transcript: anything still running under it outlasted. What the TUI sees is a hint,
 * not stop authority: subagent work it has not seen yet is caught by the branch stop. Read at the press: whether a
 * transcript is current is not tracked reactively.
 * An action preparing that press can request the unread transcripts that could change `branch` to `session`.
 */
export function interruptStep(sessions: Sessions, sessionID: string, unread?: Set<string>): Step {
  const children = sessions.list().reduce((map, session) => {
    if (!session.parentID) return map
    const list = map.get(session.parentID) ?? []
    list.push(session.id)
    return map.set(session.parentID, list)
  }, new Map<string, string[]>())
  // A session is visited once, whatever its records say about parents.
  const seen = new Set<string>([sessionID])
  const below = (id: string, visited: Set<string>) =>
    (children.get(id) ?? []).filter((child) => !visited.has(child) && Boolean(visited.add(child)))
  const running = (id: string, visited: Set<string>): boolean =>
    sessions.status(id) === "running" || below(id, visited).some((child) => running(child, visited))
  if (sessions.status(sessionID) !== "running") return running(sessionID, seen) ? "subagents" : "branch"
  // A busy session: follow its calls. A child it waits on is followed down its own calls; an outlasting child counts
  // while anything under it runs; any other child does not count.
  const outlasting = (id: string): boolean => {
    if (!sessions.message.current(id)) {
      if (unread) {
        const visited = new Set(seen)
        if (below(id, visited).some((child) => running(child, visited))) unread.add(id)
      }
      return false
    }
    const edges = calls(sessions.message.list(id))
    return below(id, seen).some((child) => {
      const edge = edges.get(child)
      if (edge === "outlasting") return running(child, seen)
      return edge === "waited" && outlasting(child)
    })
  }
  return outlasting(sessionID) ? "session" : "branch"
}

const interruptReadBudget = 2_000

/** ACF CP-ocp-122: read evidence on a deliberate press, not as a side effect of showing a tool card. */
export function usePreparedInterrupt(input: {
  sessions: Sessions & { readonly message: { sync(sessionID: string): Promise<void> } }
  selected: () => string | undefined
  connected: () => boolean
}) {
  const [checking, setChecking] = createSignal<{ sessionID: string; endWait: () => void }>()
  const current = (id: string) =>
    input.selected() === id && input.connected() && input.sessions.status(id) === "running"
  const discard = () => {
    const request = checking()
    if (!request) return
    setChecking(undefined)
    request.endWait()
  }
  createEffect(() => {
    const request = checking()
    if (request && !current(request.sessionID)) discard()
  })
  onCleanup(discard)

  return async (sessionID: string, send: (step: Step) => Promise<unknown>) => {
    if (checking() || input.selected() !== sessionID) return
    const unread = new Set<string>()
    let step = interruptStep(input.sessions, sessionID, unread)
    if (step !== "branch" || unread.size === 0 || !input.connected()) return send(step)

    // ACF: one budget for the whole press, including replacements and waits down the branch. Expiring it releases
    // this action, not the native transcript read, which may be shared with other viewers.
    const limit = Promise.withResolvers<"expired">()
    const request = { sessionID, endWait: () => limit.resolve("expired") }
    const timer = setTimeout(request.endWait, interruptReadBudget)
    setChecking(request)
    const valid = () => checking() === request && current(sessionID)
    const tried = new Set<string>()
    try {
      while (valid() && step === "branch") {
        const next = [...unread].find((id) => !tried.has(id))
        if (!next) break
        tried.add(next)
        const read = () =>
          Promise.race([
            Promise.resolve()
              .then(() => input.sessions.message.sync(next))
              .then(
                () => true,
                () => false,
              ),
            limit.promise,
          ])
        const first = await read()
        if (!valid()) return
        // An arriving tool event can invalidate the awaited read. Join its replacement once, not an endless series.
        const result = first === true && !input.sessions.message.current(next) ? await read() : first
        if (!valid()) return
        unread.clear()
        step = interruptStep(input.sessions, sessionID, result === "expired" ? undefined : unread)
        if (result === "expired") break
      }
      // A failed or still-stale read is not affirmative evidence: keep the normal branch fallback.
      if (valid()) await send(step)
    } finally {
      clearTimeout(timer)
      if (checking() === request) setChecking(undefined)
    }
  }
}

const outlasts = new Set(["started", "released", "joined-async"])

/**
 * The latest evidence, per child session, from a session's subagent calls in order: `waited` while a call runs on it,
 * `outlasting` once a call returned while it ran on. A synchronous join (`joined-sync`) and a call that ended with the
 * child change nothing.
 */
function calls(messages: ReadonlyArray<SessionMessageInfo>) {
  return messages.reduce((edges, message) => {
    if (message.type !== "assistant") return edges
    message.content.forEach((part) => {
      if (part.type !== "tool" || canonicalToolName(part.name) !== "subagent") return
      const metadata =
        part.state.status === "running" || part.state.status === "completed" ? part.state.metadata : undefined
      const child = metadata?.sessionID
      if (typeof child !== "string") return
      if (part.state.status === "running") return void edges.set(child, "waited")
      if (typeof metadata?.receipt === "string" && outlasts.has(metadata.receipt)) edges.set(child, "outlasting")
    })
    return edges
  }, new Map<string, "waited" | "outlasting">())
}
