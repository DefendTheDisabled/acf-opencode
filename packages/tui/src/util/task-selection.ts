import { taskSelection } from "@opencode/client/profile-selection"

/**
 * Row 4 (a6fee87a §6.3): a subagent call's launch selection in the compact identity form, `agent:model.id`, as the
 * Schema formatter writes it. Core adds the pair to the call's metadata only with role profiles on; old, partial or
 * malformed metadata gives undefined, and the caller keeps its native label. It names what the call chose, never the
 * model that served it.
 */
export function taskSelectionLabel(metadata: unknown) {
  const selection = taskSelection(metadata)
  return selection && `${selection.agent}:${selection.model.id}`
}
