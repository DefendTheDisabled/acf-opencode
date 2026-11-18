export * as ProfileAgent from "./agent.js"

import { Agent } from "@opencode/schema/agent"
import { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import { ConfigAgent } from "@opencode/schema/config/agent"
import type { Model } from "@opencode/schema/model"
import type { Permission } from "@opencode/schema/permission"
import { Wildcard } from "../../util/wildcard.js"
import { ProfileSystem } from "./system.js"

export type Definition = Agent.Info

/** Evidence that a recognized feature declaration did not survive its source decoder. Not an agent definition. */
export interface Loss {
  readonly agent: string
  readonly field: "system" | "model_permissions"
  readonly source?: string
  readonly reason: string
  readonly mode?: Agent.Info["mode"]
  readonly hidden?: boolean
}

/** Captured with the normalized definitions in the existing Location Agent State, never read from another epoch. */
export interface Scope {
  readonly enabled: boolean
  readonly lost?: readonly Loss[]
  /** Parsed declarations also matter off, when native definitions deliberately ignore the new field. */
  readonly declarations?: readonly Loss[]
  readonly sources?: ReadonlyMap<string, { readonly system?: string; readonly modelPermissions?: string }>
  readonly models?: ReadonlySet<string>
  readonly resolutions?: Readonly<Record<string, ConfigAgent.Retirement>>
}

export class ConfigurationError extends Error {
  override readonly name = "ProfileAgent.ConfigurationError"
  constructor(
    readonly agent: string,
    readonly field: Loss["field"],
    detail: string,
    readonly source?: string,
  ) {
    super(`Role/model profile configuration refused for ${agent} (${source ?? field}): ${detail}`)
  }
}

/** A total configuration check: callers retain the ID and refuse operations, never throw from a State transform. */
export function refusal(definition: Definition, scope?: Scope): ConfigurationError | undefined {
  const loss = scope?.lost?.find((item) => item.agent === definition.id)
  if (loss) return new ConfigurationError(loss.agent, loss.field, loss.reason, loss.source)
  const tagged = ProfileSystem.tagged(definition.system)
  const rules = definition.modelPermissions !== undefined
  const source = scope?.sources?.get(definition.id)
  if (!scope?.enabled && (tagged || rules))
    return new ConfigurationError(
      definition.id,
      rules ? "model_permissions" : "system",
      "this declaration requires experimental.acf_role_profiles: true",
      rules ? source?.modelPermissions : source?.system,
    )
  const key = Object.keys(definition.modelPermissions ?? {}).find((item) => !ProfileSystem.modelKey(item))
  if (key !== undefined)
    return new ConfigurationError(
      definition.id,
      "model_permissions",
      `invalid model key ${JSON.stringify(key)}; use exact provider/model without an alias, variant or wildcard`,
      source?.modelPermissions,
    )
  if (!tagged) return
  try {
    ProfileSystem.compile(definition.system, undefined, { source: source?.system, models: scope?.models })
  } catch (error) {
    if (!(error instanceof ProfileSystem.CompileError)) throw error
    return new ConfigurationError(definition.id, "system", error.message, source?.system)
  }
}

/** Compile the one current-generation map. A broken entry refuses that ID, never the entire generation. */
export function resolutions(agents: ReadonlyMap<Agent.ID, Definition>, scope?: Scope): Agent.ResolutionMap | undefined {
  const declarations = scope?.resolutions
  if (!declarations || !Object.keys(declarations).length) return
  return Object.fromEntries(
    Object.entries(declarations).map(([id, entry]): [string, Agent.Resolution] => {
      const refuse = (detail: string): [string, Agent.Resolution] => [
        id,
        { reason: `Cannot resolve agent ${id}: ${detail}` },
      ]
      if (!scope?.enabled) return refuse("this declaration requires experimental.acf_role_profiles: true.")
      if ("unavailable" in entry) return [id, { reason: entry.unavailable }]
      const parts = entry.superseded_by.split("#")
      if (parts.length !== 2 || !parts[0] || !parts[1])
        return refuse("superseded_by must be an encoded role#profile-alias.")
      // URI decoding is the only throwing operation; malformed input is an ordinary per-ID refusal.
      const parsed = (() => {
        try {
          const agent = Agent.ID.make(decodeURIComponent(parts[0]))
          const profile = ConfigAgent.ModelProfileAlias.make(decodeURIComponent(parts[1]))
          return AcfAgentIdentity.resource(agent, profile) === entry.superseded_by ? { agent, profile } : undefined
        } catch {
          return undefined
        }
      })()
      if (!parsed) return refuse("superseded_by must use exact encoded role#profile-alias segments.")
      // A later raw Agent.Editor transform can repopulate a retired slot after config removed its definition.
      if (Object.hasOwn(declarations, parsed.agent)) return refuse("supersession chains and cycles are not supported.")
      const target = agents.get(parsed.agent)
      if (!target) return refuse(`target agent ${parsed.agent} is not available.`)
      const profiles = target.modelProfiles?.filter((profile) => profile.alias === parsed.profile) ?? []
      if (profiles.length !== 1) return refuse(`profile ${parsed.profile} is missing or ambiguous on ${parsed.agent}.`)
      return [id, parsed]
    }),
  )
}

/** Only derived catalog state is published; a plugin-written field is never authority for either snapshot. */
export function publish(definition: Definition, enabled: boolean, resolutions?: Agent.ResolutionMap): Definition {
  if (
    enabled &&
    definition.roleProfiles === true &&
    (resolutions ? definition.agentResolution === resolutions : !Object.hasOwn(definition, "agentResolution"))
  )
    return definition
  if (!enabled && !Object.hasOwn(definition, "roleProfiles") && !Object.hasOwn(definition, "agentResolution"))
    return definition
  const result = { ...definition }
  delete result.roleProfiles
  delete result.agentResolution
  if (enabled) {
    result.roleProfiles = true
    if (resolutions) result.agentResolution = resolutions
  }
  return result
}

/** Native role (including global/S12 defaults/agent rules), then this model's FULL rules, then session rules. */
export function permissions(
  definition: Pick<Definition, "permissions" | "modelPermissions">,
  model: Model.Ref,
  session?: Permission.Ruleset,
): Permission.Ruleset {
  const contribution = definition.modelPermissions?.[`${model.providerID}/${model.id}`]
  if (!contribution?.length && !session?.length) return definition.permissions
  return [...definition.permissions, ...(contribution ?? []), ...(session ?? [])]
}

/** Resource-independent relevance per requested action, across any model key of THIS agent only. */
export function needsModelRules(definition: Pick<Definition, "modelPermissions">, action: string) {
  return Object.values(definition.modelPermissions ?? {}).some((rules) =>
    rules.some((rule) => Wildcard.match(action, rule.action)),
  )
}

/** A different provider/model needs new callables only when one of the two model-local contributions is nonempty. */
export function refresh(
  definition: Pick<Definition, "modelPermissions">,
  selected: Model.Ref | undefined,
  served: Model.Ref,
) {
  if (selected?.providerID === served.providerID && selected.id === served.id) return false
  return (
    (selected !== undefined &&
      (definition.modelPermissions?.[`${selected.providerID}/${selected.id}`]?.length ?? 0) > 0) ||
    (definition.modelPermissions?.[`${served.providerID}/${served.id}`]?.length ?? 0) > 0
  )
}

/** Resolve the original definition once for an explicit operation model, without registry mutation or services. */
export function resolve(
  definition: Definition,
  model: Model.Ref | undefined,
  options?: ProfileSystem.Options & { readonly permissionsOnly?: boolean },
) {
  if (options?.permissionsOnly) {
    const rules = model ? permissions(definition, model) : definition.permissions
    return {
      agent: rules === definition.permissions ? definition : { ...definition, permissions: rules },
      diagnostics: [],
    }
  }
  const rendered = ProfileSystem.compile(definition.system, model, options)
  const rules = model ? permissions(definition, model) : definition.permissions
  return {
    agent:
      rendered.system === definition.system && rules === definition.permissions
        ? definition
        : { ...definition, system: rendered.system, permissions: rules },
    diagnostics: rendered.diagnostics,
  }
}
