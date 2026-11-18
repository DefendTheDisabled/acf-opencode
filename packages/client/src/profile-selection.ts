import { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Project } from "@opencode/schema/project"
import { Provider } from "@opencode/schema/provider"
import { SessionID } from "@opencode/schema/session-id"
import { Option, Schema } from "effect"
import { roleProfiles, type SavedAgentEntry } from "./saved-agent.js"

export type ProfileModel = { readonly providerID: string; readonly id: string; readonly variant?: string }
export type ProfileAgent = SavedAgentEntry & {
  readonly modelProfiles?: readonly { readonly alias: string; readonly model: ProfileModel }[]
}

const task = Schema.decodeUnknownOption(Agent.TaskSelection)

/** New subagent metadata carries both fields only with role profiles on; absent/old metadata stays native. */
export function taskSelection(metadata: unknown) {
  return Option.getOrUndefined(task(metadata))
}

/** Compact launch selection; old, partial or malformed task metadata stays on the native path. */
export function taskSelectionLabel(metadata: unknown) {
  const selection = taskSelection(metadata)
  return selection && AcfAgentIdentity.compact(selection.agent, selection.model)
}

function reference(model: ProfileModel): Model.Ref {
  return {
    providerID: Provider.ID.make(model.providerID),
    id: Model.ID.make(model.id),
    ...(model.variant === undefined ? {} : { variant: Model.VariantID.make(model.variant) }),
  }
}

export class ProfileSelectionError extends Error {
  override readonly name = "ProfileSelectionError"
}

export function profileSelectionUnavailable(agent: string) {
  return new ProfileSelectionError(`Model selection loading or unavailable: ${agent}. Submit again when it is ready.`)
}

/** Choice defaults only. Durable/restored refs and literal native API refs must bypass this adapter. */
export function preferredModel(
  agent: ProfileAgent | undefined,
  model: ProfileModel,
  options: { readonly saved?: string; readonly fallback?: string; readonly variants?: readonly string[] } = {},
): ProfileModel {
  if (!agent || !roleProfiles([agent])) return model
  const selected = reference(model)
  const profiles = agent.modelProfiles?.map((entry) => ({ alias: entry.alias, model: reference(entry.model) }))
  const membership = AcfAgentIdentity.profile(profiles, selected)
  if (
    model.variant === undefined &&
    options.saved === undefined &&
    membership.state === "unknown" &&
    membership.reason === "ambiguous"
  )
    throw new ProfileSelectionError(
      `Ambiguous model profile: ${model.providerID}/${model.id}. Choose an explicit effort.`,
    )
  const preferred = AcfAgentIdentity.preferred(
    profiles,
    selected,
    options.saved === undefined ? undefined : Model.VariantID.make(options.saved),
  )
  const variant = preferred.variant ?? options.fallback
  if (variant !== undefined && variant !== "default") {
    if (options.variants === undefined)
      throw new ProfileSelectionError(`Model catalog loading or unavailable: ${model.providerID}/${model.id}`)
    if (!options.variants.includes(variant))
      throw new ProfileSelectionError(`Model ${model.providerID}/${model.id} does not support effort "${variant}".`)
  }
  return { ...model, ...(variant === undefined ? {} : { variant }) }
}

export function profileAnnotation(agent: ProfileAgent | undefined, model: ProfileModel) {
  if (!agent || !roleProfiles([agent])) return
  const membership = AcfAgentIdentity.profile(
    agent.modelProfiles?.map((entry) => ({ alias: entry.alias, model: reference(entry.model) })),
    reference(model),
  )
  if (membership.state === "known") {
    const profile = agent.modelProfiles?.find((entry) => entry.alias === membership.alias)
    return `${membership.alias} · ${profile?.model.variant ?? "default"}`
  }
  if (membership.state === "unknown" && membership.reason === "ambiguous") return "ambiguous profile"
}

/** Projection into the one Schema formatter; model IDs and session addresses are never abbreviated here. */
export function agentIdentityLabel(
  input: {
    readonly agent?: string
    readonly model?: ProfileModel
    readonly sessionID: string
    readonly projectID: string
    readonly projectLabel?: string
  },
  compact = false,
) {
  return AcfAgentIdentity.format(
    {
      sessionID: SessionID.make(input.sessionID),
      projectID: Project.ID.make(input.projectID),
      ...(input.projectLabel === undefined ? {} : { projectLabel: input.projectLabel }),
      ...(input.agent === undefined ? {} : { agentID: Agent.ID.make(input.agent) }),
      ...(input.model === undefined ? {} : { selectedModel: reference(input.model) }),
      profile: { state: "unknown", reason: "selection-unavailable" },
      served: { state: "unknown" },
      scope: "selection",
    },
    "selection",
    { compact },
  )
}

/** Read-only display of an existing native session; never substitutes another agent or the first profile. */
export function sessionAgentLabel(
  catalog: readonly (ProfileAgent & { readonly model?: ProfileModel })[] | undefined,
  session: { readonly id: string; readonly projectID: string; readonly agent?: string; readonly model?: ProfileModel },
  compact = false,
) {
  if (!roleProfiles(catalog)) return
  return agentIdentityLabel(
    {
      agent: session.agent,
      model: session.model ?? catalog?.find((agent) => (agent.id ?? agent.name) === session.agent)?.model,
      sessionID: session.id,
      projectID: session.projectID,
    },
    compact,
  )
}
