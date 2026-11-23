import type { KeyEvent } from "@opentui/core"
import type { SessionMessageInfo } from "@opencode/client"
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
 */
export function interruptStep(sessions: Sessions, sessionID: string): "session" | "subagents" | "branch" {
  const children = sessions.list().reduce((map, session) => {
    if (!session.parentID) return map
    const list = map.get(session.parentID) ?? []
    list.push(session.id)
    return map.set(session.parentID, list)
  }, new Map<string, string[]>())
  // A session is visited once, whatever its records say about parents.
  const seen = new Set<string>([sessionID])
  const below = (id: string) => (children.get(id) ?? []).filter((child) => !seen.has(child) && Boolean(seen.add(child)))
  const running = (id: string): boolean =>
    sessions.status(id) === "running" || below(id).some((child) => running(child))
  if (sessions.status(sessionID) !== "running") return running(sessionID) ? "subagents" : "branch"
  // A busy session: follow its calls. A child it waits on is followed down its own calls; an outlasting child counts
  // while anything under it runs; any other child does not count.
  const outlasting = (id: string): boolean => {
    if (!sessions.message.current(id)) return false
    const edges = calls(sessions.message.list(id))
    return below(id).some((child) => {
      const edge = edges.get(child)
      if (edge === "outlasting") return running(child)
      return edge === "waited" && outlasting(child)
    })
  }
  return outlasting(sessionID) ? "session" : "branch"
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
