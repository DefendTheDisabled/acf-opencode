export * as ModelSelection from "./model-selection"

// CP-ocp-053 §3.5.4 (v1 CP-ocp-049 C-3): a deliberate model selection in the TUI. Choosing a different model already
// writes a durable `model-switched` row; re-choosing the model the session already has does not, yet that is how a user
// ends a sticky content-filter fallback. The TUI therefore records the selection as an intent and attaches it as
// `content_filter_selection` metadata to the next ordinary prompt of the same session, agent and model.

export const KEY = "content_filter_selection"

export interface Intent {
  readonly sessionID: string
  readonly agent: string
  readonly providerID: string
  readonly modelID: string
}

/** The metadata to attach to a prompt, when a pending intent matches its session, agent and model. */
export function metadataFor(
  intent: Intent | undefined,
  prompt: { readonly sessionID: string; readonly agent: string; readonly providerID: string; readonly modelID: string },
) {
  if (!intent) return undefined
  if (
    intent.sessionID !== prompt.sessionID ||
    intent.agent !== prompt.agent ||
    intent.providerID !== prompt.providerID ||
    intent.modelID !== prompt.modelID
  )
    return undefined
  return { [KEY]: { providerID: intent.providerID, modelID: intent.modelID } }
}

/** A pending intent survives only while its session and agent stay current. */
export function stillCurrent(intent: Intent, current: { readonly sessionID?: string; readonly agent?: string }) {
  return intent.sessionID === current.sessionID && intent.agent === current.agent
}
