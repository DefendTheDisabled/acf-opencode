/** CP-ocp-102/104: catalog facts only; this module never selects, fetches, or remembers an agent. */
export type SavedAgentEntry = {
  readonly id?: string
  /** Legacy client projections use name for the native Agent.ID. */
  readonly name?: string
  readonly mode?: string
  readonly hidden?: boolean
  readonly roleProfiles?: true
}

export type SavedAgentResult<A> =
  | { readonly state: "native" }
  | { readonly state: "ready"; readonly id: string; readonly agent: A }
  | { readonly state: "blocked"; readonly id: string; readonly reason: "agent-not-found" }

/** The host emits the true-only field consistently on every member of one catalog generation. */
export function roleProfiles(catalog: readonly SavedAgentEntry[] | undefined) {
  return catalog?.some((agent) => agent.roleProfiles === true) === true
}

export function resolveSavedAgent<A extends SavedAgentEntry>(input: {
  readonly catalog: readonly A[] | undefined
  readonly session?: { readonly agent?: string; readonly parentID?: string }
  readonly choice?: string
  readonly launchDefault?: string
  readonly interlink?: boolean
}): SavedAgentResult<A> {
  const id = input.session?.agent
  // An unsettled catalog proves neither the feature nor a missing agent. Keep the native path; its caller owns
  // submission readiness. In particular Mini already sends the exact saved ID without resolving a catalog entry.
  if (!id || input.catalog === undefined) return { state: "native" }
  if (roleProfiles(input.catalog)) {
    const selected = input.choice ?? id
    const agent = input.catalog.find((agent) => (agent.id ?? agent.name) === selected)
    return agent
      ? { state: "ready", id: selected, agent }
      : { state: "blocked", id: selected, reason: "agent-not-found" }
  }
  if (input.choice !== undefined) return { state: "native" }
  const agent = input.catalog.find((agent) => (agent.id ?? agent.name) === id)
  // CP-104's composed row-3 exception, including its unknown-CONFIG Enter behavior, is independent of CP-102.
  if (input.launchDefault !== undefined || input.session?.parentID !== undefined || input.interlink === false)
    return { state: "native" }
  return agent && !agent.hidden ? { state: "ready", id, agent } : { state: "native" }
}

export function savedAgentMessage(result: Extract<SavedAgentResult<unknown>, { state: "blocked" }>) {
  return `Agent not found: ${result.id}`
}
