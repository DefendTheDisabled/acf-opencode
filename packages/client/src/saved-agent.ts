/** CP-ocp-102/104: catalog facts only; this module never selects, fetches, or remembers an agent. */
export type SavedAgentEntry = {
  readonly id?: string
  /** Legacy client projections use name for the native Agent.ID. */
  readonly name?: string
  readonly mode?: string
  readonly hidden?: boolean
  readonly roleProfiles?: true
  readonly modelProfiles?: readonly { readonly alias: string; readonly model: SavedAgentModel }[]
  readonly agentResolution?: Readonly<
    Record<string, { readonly agent: string; readonly profile: string } | { readonly reason: string }>
  >
}

export type SavedAgentModel = { readonly providerID: string; readonly id: string; readonly variant?: string }

export type SavedAgentResult<A> =
  | { readonly state: "native" }
  | {
      readonly state: "ready"
      readonly id: string
      readonly agent: A
      readonly requested?: string
      readonly profile?: { readonly alias: string; readonly model: SavedAgentModel }
    }
  | { readonly state: "blocked"; readonly id: string; readonly reason: string; readonly message?: string }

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
    // The host publishes this same snapshot on every real row in one generation. Never merge catalogs or maps.
    const map = input.catalog.find((agent) => agent.agentResolution !== undefined)?.agentResolution
    const pointer = map && Object.hasOwn(map, selected) ? map[selected] : undefined
    if (pointer && "reason" in pointer)
      return { state: "blocked", id: selected, reason: pointer.reason, message: pointer.reason }
    if (pointer) {
      const targets = input.catalog.filter((agent) => (agent.id ?? agent.name) === pointer.agent)
      const profiles = targets[0]?.modelProfiles?.filter((profile) => profile.alias === pointer.profile)
      // One hop and one alias, just as the producer validates. No inferred alias, chain or first-profile fallback.
      if (
        pointer.agent === selected ||
        (map && Object.hasOwn(map, pointer.agent)) ||
        targets.length !== 1 ||
        profiles?.length !== 1
      )
        return { state: "blocked", id: selected, reason: "agent-resolution-unavailable" }
      return { state: "ready", id: pointer.agent, agent: targets[0]!, requested: selected, profile: profiles[0]! }
    }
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
  if (result.message !== undefined) return result.message
  if (result.reason === "agent-not-found") return `Agent not found: ${result.id}`
  if (result.reason === "agent-resolution-unavailable") return `Agent resolution unavailable: ${result.id}`
  return result.reason
}

/** Equality is scoped to this known catalog. Unknown/OFF catalogs retain exact native identity. */
export function sameSavedAgent(catalog: readonly SavedAgentEntry[] | undefined, left?: string, right?: string) {
  if (left === right) return true
  if (!left || !right || !roleProfiles(catalog)) return false
  const saved = resolveSavedAgent({ catalog, session: { agent: left }, interlink: false })
  const current = resolveSavedAgent({ catalog, session: { agent: right }, interlink: false })
  return saved.state === "ready" && current.state === "ready" && saved.id === current.id
}

/**
 * Project a client selection without making the projection into picker intent. Only genuine drafts set modelChoice.
 * Skip commits of supersession itself. Independent native missing-effort fill is not supersession or picker intent.
 * This has no availability, preference, persistence or fetching policy: callers retain their existing native checks.
 */
export function savedAgentCommit(input: {
  readonly catalog: readonly SavedAgentEntry[] | undefined
  readonly session?: { readonly agent?: string; readonly model?: SavedAgentModel }
  readonly agent?: string
  readonly model?: SavedAgentModel
  readonly modelChoice?: boolean
  /** Transient candidate from the caller's existing native saved-preference fill, never a profile/default. */
  readonly nativeFill?: SavedAgentModel
}) {
  const saved = resolveSavedAgent({ catalog: input.catalog, session: input.session, interlink: false })
  const selected = resolveSavedAgent({ catalog: input.catalog, session: { agent: input.agent }, interlink: false })
  const agent = selected.state === "ready" ? selected.id : input.agent
  const sameAgent = sameSavedAgent(input.catalog, input.session?.agent, agent)
  const implicit = saved.state === "ready" && saved.requested !== undefined && sameAgent
  const current = input.session?.model
  // Match native switchModel's no-op rule without rewriting the durable effort representation.
  // A different agent draft still needs its model choice after that agent's native preparation.
  const satisfied =
    sameAgent &&
    current !== undefined &&
    input.model !== undefined &&
    current.providerID === input.model.providerID &&
    current.id === input.model.id &&
    (current.variant ?? "default") === (input.model.variant ?? "default")
  const modelChoice = input.modelChoice === true && !satisfied
  const profile = selected.state === "ready" ? selected.profile : undefined
  const inherited =
    !input.session?.agent || sameAgent
      ? (input.session?.model ?? profile?.model ?? (saved.state === "ready" ? saved.profile?.model : undefined))
      : undefined
  const fill =
    !input.modelChoice &&
    sameAgent &&
    input.session?.model &&
    input.session.model.variant === undefined &&
    input.nativeFill?.variant !== undefined &&
    input.nativeFill.providerID === input.session.model.providerID &&
    input.nativeFill.id === input.session.model.id
      ? input.nativeFill
      : undefined
  const model = modelChoice ? input.model : (fill ?? inherited ?? input.model)
  return {
    agent,
    model,
    modelChoice,
    sameAgent,
    implicit,
    commit: {
      agent: input.agent !== undefined && !sameAgent,
      model: !implicit || modelChoice || fill !== undefined,
    },
  }
}
