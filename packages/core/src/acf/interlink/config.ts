export * as InterlinkConfig from "./config.js"

import type { Entry } from "@opencode/schema/config"

// CP-ocp-103 2.1, 2.13: `interlink` (formerly `experimental.interlink`; ACF: CP-ocp-117) as one Location's configuration sets it. Upstream reads a global
// service's switch per session Location (Schedule's `experimental.schedules`, schedule.ts:215-225), and so does this:
// the home's global document is a layer of every Location's configuration, and a project's own document may override
// it for its sessions. A change applies when that Location's configuration reloads.

export interface Local {
  /** Whether Interlink is on for sessions in this Location. */
  readonly on: boolean
  readonly pairLimit?: number
  readonly perTurn?: number
  /** CP-ocp-104 2.2: label input that reached a session over HTTP. Read only where Interlink is on. */
  readonly marker: boolean
  /** CP-ocp-121 C26: User Tasks, off unless set; true only where Interlink is on. */
  readonly userTasks: boolean
}

/** Per-key layering: a later document's key wins, and an unrelated key never resets this one. */
export function read(entries: ReadonlyArray<Entry>): Local {
  const local: { on: boolean; pairLimit?: number; perTurn?: number; marker?: boolean; userTasks?: boolean } = {
    on: false,
  }
  for (const entry of entries) {
    if (entry.type !== "document") continue
    const block = entry.info.interlink
    if (block === undefined) continue
    if (block.enabled !== undefined) local.on = block.enabled
    if (block.pair_limit !== undefined) local.pairLimit = block.pair_limit
    if (block.per_turn !== undefined) local.perTurn = block.per_turn
    if (block.marker !== undefined) local.marker = block.marker
    if (block.user_tasks !== undefined) local.userTasks = block.user_tasks
  }
  // ACF: CP-ocp-117. An unset marker follows `enabled`: on wherever Interlink is on.
  return { ...local, marker: local.marker ?? local.on, userTasks: local.on && local.userTasks === true }
}
