export * as AcfDelegationConfig from "./config.js"

import type { Agent } from "@opencode/schema/agent"
import type { Document } from "@opencode/schema/config"
import { ConfigAgent } from "@opencode/schema/config/agent"
import type { ConfigModel } from "@opencode/schema/config/model"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Effect, type Types } from "effect"

// ACF delegation governance (CP-ocp-055 D-9): agent configuration for model profiles and task budgets.

export const ref = (selection: ConfigModel.Selection): Model.Ref => ({
  id: Model.ID.make(selection.model),
  providerID: Provider.ID.make(selection.providerID),
  ...(selection.variant === undefined ? {} : { variant: Model.VariantID.make(selection.variant) }),
})

/**
 * Applies one source's declaration, in source order. A profile list replaces any earlier one and sets the agent's
 * model to its first profile; a repeated alias keeps its first occurrence. ConfigAgentPlugin then applies a scalar
 * `model` only to an agent without profiles.
 */
export function apply(agent: Types.DeepMutable<Agent.Info>, item: ConfigAgent.Info) {
  if (item.model_profiles !== undefined) {
    const profiles = item.model_profiles
      .filter((profile, index, all) => all.findIndex((other) => other.alias === profile.alias) === index)
      .map((profile) => ({ alias: profile.alias, model: ref(profile.model) }))
    agent.modelProfiles = profiles
    agent.model = { ...profiles[0].model }
  }
  if (item.task_budget !== undefined) agent.taskBudget = item.task_budget
  // CP-ocp-103 2.13: absent from Agent.Info when unset, as task_budget is (ISC 179).
  if (item.interlink_per_turn !== undefined) agent.interlinkPerTurn = item.interlink_per_turn
  // ACF: CP-ocp-116. Absent when unset, so the global cache_hold default applies.
  if (item.cache_hold !== undefined) agent.cacheHold = item.cache_hold
}

export type Conflict =
  | { readonly kind: "model"; readonly source?: string; readonly agent: string }
  | { readonly kind: "alias"; readonly source?: string; readonly agent: string; readonly alias: string }

/** Each scalar `model` ignored because the agent has profiles in any source (either order), and each repeated alias. */
export const conflicts = (documents: ReadonlyArray<Document>): Conflict[] => {
  const entries = documents.flatMap((document) =>
    Object.entries(document.info.agents ?? {}).flatMap(([agent, item]) =>
      ConfigAgent.retired(item) ? [] : [{ source: document.path, agent, item }],
    ),
  )
  const profiled = new Set(entries.flatMap((entry) => (entry.item.model_profiles ? [entry.agent] : [])))
  return entries.flatMap((entry): Conflict[] => [
    ...(entry.item.model !== undefined && profiled.has(entry.agent)
      ? [{ kind: "model" as const, source: entry.source, agent: entry.agent }]
      : []),
    ...(entry.item.model_profiles ?? [])
      .filter((profile, index, all) => all.findIndex((other) => other.alias === profile.alias) !== index)
      .map((profile) => ({ kind: "alias" as const, source: entry.source, agent: entry.agent, alias: profile.alias })),
  ])
}

/** Logs each conflict as a configuration diagnostic. The agent itself always loads. */
export const diagnose = (documents: ReadonlyArray<Document>) =>
  Effect.forEach(
    conflicts(documents),
    (conflict) =>
      Effect.logWarning("configuration normalization diagnostic", {
        source: conflict.source,
        path: `$.agents.${conflict.agent}.${conflict.kind === "model" ? "model" : "model_profiles"}`,
        kind: "conflict",
        action:
          conflict.kind === "model"
            ? "ignored model because model_profiles sets this agent's model"
            : `ignored repeated model profile alias "${conflict.alias}"`,
      }),
    { discard: true },
  )
