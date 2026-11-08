export * as ProfileAgent from "./agent.js"

import type { Agent } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import type { Permission } from "@opencode/schema/permission"
import { Wildcard } from "../../util/wildcard.js"
import { ProfileSystem } from "./system.js"

/** Supplied definitions only. Agent/config registration and call-site integration belong to late C-3. */
export type Definition = Agent.Info & {
  readonly modelPermissions?: Readonly<Record<string, Permission.Ruleset>>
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

/** Resolve the original definition once for an explicit operation model, without registry mutation or services. */
export function resolve(definition: Definition, model: Model.Ref, options?: ProfileSystem.Options) {
  const rendered = ProfileSystem.compile(definition.system, model, options)
  const rules = permissions(definition, model)
  return {
    agent:
      rendered.system === definition.system && rules === definition.permissions
        ? definition
        : { ...definition, system: rendered.system, permissions: rules },
    diagnostics: rendered.diagnostics,
  }
}
