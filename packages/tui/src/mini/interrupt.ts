import type { FooterSubagentTab } from "./types"

export type MiniInterruptStep = "session" | "subagents" | "branch"

/**
 * ACF: CP-ocp-122. What Mini's interrupt key does next, from its subagent tabs (the subagents under the session it
 * shows):
 * - `session`: the session runs and one of its own subagents runs that its latest call shows outlasting the
 *   interrupt (that call returned while the subagent ran on: sent async, released, or joined asynchronously), so a
 *   press interrupts the session alone (the experimental session-only interrupt) and leaves its subagents running;
 * - `subagents`: the session is idle and subagents still run under it, so a press stops them (the branch stop);
 * - `branch`: anything else, so a press is the branch stop, as before.
 * A subagent the session waits on in a running call is interrupted with it, as upstream's interrupt does, so it does not
 * count. Mini sees the calls of the session's own subagents only, so while the session runs, subagents deeper down do
 * not count and a press is the branch stop, as before; once the session is idle, every running subagent counts.
 */
export function miniInterruptStep(running: boolean, tabs: ReadonlyArray<FooterSubagentTab>): MiniInterruptStep {
  const live = tabs.filter((tab) => tab.status === "running")
  if (!running) return live.length > 0 ? "subagents" : "branch"
  return live.some((tab) => tab.call === "outlasting") ? "session" : "branch"
}
