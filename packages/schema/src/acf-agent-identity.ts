export * as AcfAgentIdentity from "./acf-agent-identity.js"

import { Schema } from "effect"
import { Agent } from "./agent.js"
import { Model } from "./model.js"
import { Project } from "./project.js"
import { optional } from "./schema.js"
import { SessionID } from "./session-id.js"
import { SessionMessage } from "./session-message.js"

export const Profile = Schema.Union([
  Schema.Struct({ state: Schema.Literal("none") }),
  Schema.Struct({ state: Schema.Literal("known"), alias: Schema.String }),
  Schema.Struct({
    state: Schema.Literal("unknown"),
    reason: Schema.Literals(["catalog-unavailable", "selection-unavailable", "unlisted", "ambiguous"]),
  }),
]).annotate({ identifier: "AcfAgentIdentity.Profile" })
export type Profile = typeof Profile.Type

export const Served = Schema.Union([
  Schema.Struct({ state: Schema.Literal("unknown") }),
  Schema.Struct({
    state: Schema.Literal("known"),
    model: Model.Ref,
    assistantMessageID: SessionMessage.ID.pipe(optional),
  }),
]).annotate({ identifier: "AcfAgentIdentity.Served" })
export type Served = typeof Served.Type

/** Read-only facts, not selection intent, delegation custody, or an authorization lease. */
export interface Info extends Schema.Schema.Type<typeof Info> {}
export const Info = Schema.Struct({
  sessionID: SessionID,
  projectID: Project.ID,
  projectLabel: Schema.String.pipe(optional),
  agentID: Agent.ID.pipe(optional),
  agentLabel: Agent.Name.pipe(optional),
  parentID: SessionID.pipe(optional),
  /** Absent means unknown. An issuing-call snapshot never substitutes a later selection here. */
  selectedModel: Model.Ref.pipe(optional),
  profile: Profile,
  served: Served,
  scope: Schema.Literals(["selection", "attempt"]),
}).annotate({ identifier: "AcfAgentIdentity.Info" })

/** The list is an already-loaded, CP-055-normalized declaration, not a cold catalog. */
export function profile(profiles: readonly Agent.ModelProfile[] | undefined, selected?: Model.Ref): Profile {
  if (!profiles?.length) return { state: "none" }
  if (!selected) return { state: "unknown", reason: "selection-unavailable" }
  const matches = profiles.filter(
    (item) => item.model.providerID === selected.providerID && item.model.id === selected.id,
  )
  if (matches.length === 0) return { state: "unknown", reason: "unlisted" }
  if (matches.length !== 1) return { state: "unknown", reason: "ambiguous" }
  return { state: "known", alias: matches[0].alias }
}

/** Diagnostics only: callers keep the agent and all unaffected model keys. */
export function collisions(profiles: readonly Agent.ModelProfile[] | undefined) {
  const groups = new Map<string, { readonly key: string; readonly aliases: string[] }>()
  for (const item of profiles ?? []) {
    const key = JSON.stringify([item.model.providerID, item.model.id])
    const group = groups.get(key)
    if (group) {
      group.aliases.push(item.alias)
      continue
    }
    groups.set(key, { key: `${item.model.providerID}/${item.model.id}`, aliases: [item.alias] })
  }
  return [...groups.values()].filter((group) => group.aliases.length > 1)
}

/**
 * Choice adapters filling an omitted effort only. Explicit/saved effort wins; native API and durable references
 * must not be passed here for rewriting. Ambiguous membership supplies no implicit profile variant.
 */
export function preferred(
  profiles: readonly Agent.ModelProfile[] | undefined,
  model: Model.Ref,
  saved?: Model.VariantID,
): Model.Ref {
  if (model.variant !== undefined) return model
  if (saved !== undefined) return { ...model, variant: saved }
  const membership = profile(profiles, model)
  if (membership.state !== "known") return model
  const variant = profiles?.find((item) => item.alias === membership.alias)?.model.variant
  return variant === undefined ? model : { ...model, variant }
}

/** The compact form needs only the natural label/model fields, not a fabricated session address. */
export function compact(agent: string, model?: Model.Ref, options?: { readonly provider?: boolean }) {
  return model ? `${agent}:${options?.provider ? `${model.providerID}/` : ""}${model.id}` : agent
}

/** Model IDs remain verbatim; aliases and variants are details, never model-label abbreviations. */
export function format(
  identity: Info,
  view: Info["scope"],
  options?: { readonly compact?: boolean; readonly provider?: boolean },
): string | undefined {
  const agent = identity.agentLabel ?? identity.agentID
  if (agent === undefined) return
  const model =
    view === "selection"
      ? identity.selectedModel
      : identity.served.state === "known"
        ? identity.served.model
        : undefined
  const label = compact(agent, model, options)
  if (options?.compact) return label
  return `${label}@${identity.projectLabel ?? identity.projectID}:${identity.sessionID}`
}

/** Encode literal segments, never configured wildcard rules. Encoding # before insertion prevents qualifier collisions. */
export function resource(agentID: Agent.ID, alias?: string) {
  const encode = (value: string) =>
    encodeURIComponent(value).replace(
      /[!'()*]/g,
      (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
    )
  return `${encode(agentID)}${alias === undefined ? "" : `#${encode(alias)}`}`
}
