export * as ConfigAgent from "./agent.js"

import { Effect, Option, Schema } from "effect"
import { Permission } from "../permission.js"
import { Agent } from "../agent.js"
import { NonNegativeInt, optional, PositiveInt } from "../schema.js"
import { ConfigModel } from "./model.js"
import { ConfigProvider } from "./provider.js"

export const Color = Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/u))

// ACF (CP-ocp-055): target-owned model profiles and the per-turn fresh-delegation budget.
export const ModelProfileAlias = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9._-]{0,31}$/u))
export const ModelProfile = Schema.Struct({ alias: ModelProfileAlias, model: ConfigModel.Selection })
// Alias uniqueness is enforced where profiles are applied (AcfDelegationConfig): a custom schema filter is not
// portable to the generated client contract.
export const ModelProfiles = Schema.NonEmptyArray(ModelProfile).annotate({
  description:
    "Ordered target-owned model profiles selected by exact alias; aliases must be unique. The first is the default and sets the agent's model; a scalar model is then ignored. The subagent tool uses model_profile. Where role features are on (the configuration declares a model-tagged prompt, model_permissions or a retirement), current identity matches provider and model ID, not variant. Repeated model keys are diagnosed without dropping the agent; their membership is unknown. A matching profile supplies the default effort when no explicit or saved effort wins. Existing child resume and variant governance is unchanged.",
})

export class Info extends Schema.Class<Info>("Config.Agent")({
  model: ConfigModel.Selection.pipe(optional),
  request: ConfigProvider.Request.pipe(optional),
  system: Schema.String.pipe(optional),
  description: Schema.String.pipe(optional),
  mode: Schema.Literals(["subagent", "primary", "all"]).pipe(optional),
  hidden: Schema.Boolean.pipe(optional),
  // An unsupported color, such as a V1 theme name, should not drop the whole agent.
  color: Color.pipe(
    Schema.catchDecoding(() => Effect.succeedNone),
    optional,
  ),
  steps: PositiveInt.pipe(optional),
  disabled: Schema.Boolean.pipe(optional),
  permissions: Permission.Ruleset.pipe(optional),
  model_permissions: Agent.ModelPermissions.pipe(optional).annotate({
    description:
      "Permission rules for exact configured providerID/modelID keys, without variant suffixes. Most rules remain per agent. Shared effective-agent resolution appends the actual operation model's rules after native plugin defaults and the agent's own rules, then native session rules; model rules never enter the user-global set. Final callable discovery and execution checks use the same model-resolved configured list. select stages callables with selected-model rules; a relevant different served model refreshes only that callable list. Skill/MCP guidance stays model-independent and may mention a tool the served model cannot call. Model-issued permission calls must forward their native tool source; its issuing model is validated before any ask, never inferred from later selection. Only a check whose action matches one of this agent's model rules (any model key/resource) requires executing-model context; without it the check refuses visibly. Otherwise use native evaluation. No programmatic model binding is supplied. Agents without model_permissions retain the native permission path with no extra issuing-row read. Entries do not make models selectable. Declaring them turns role features on for the whole configuration.",
  }),
  model_profiles: ModelProfiles.pipe(optional),
  task_budget: NonNegativeInt.pipe(optional).annotate({
    description:
      "Fresh subagents this agent may start per turn when it runs as a subagent. Unset means no cap; 0 disables nested delegation.",
  }),
  interlink_per_turn: PositiveInt.pipe(optional).annotate({
    description: "Interlink tasks and messages this agent may send per turn, overriding interlink.per_turn.",
  }),
  // ACF: CP-ocp-116. An invalid value turns holding off for this agent instead of dropping the agent.
  cache_hold: Schema.Boolean.pipe(
    Schema.catchDecoding(() => Effect.succeed(Option.some(false))),
    optional,
  ).annotate({
    description:
      "Delegation cache keep-alive for this agent: true or false, overriding cache_hold.enabled. Other values turn it off for this agent and log without rejecting config.",
  }),
}) {}

const text = Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed())

export const Superseded = Schema.Struct({
  superseded_by: text.annotate({
    description:
      "Replace this ID with the encoded role#profile-alias selection. This is not an agent definition and cannot contain definition fields. Declaring it turns role features on for the whole configuration. Stored models and effort are retained; the profile supplies only an absent model or a fresh agent-only default.",
  }),
}).annotate({ identifier: "Config.AgentSuperseded" })

export const Unavailable = Schema.Struct({
  unavailable: text.annotate({
    description: "Visible refusal for this retired ID; no runtime agent is created.",
  }),
}).annotate({ identifier: "Config.AgentUnavailable" })

export const Retirement = Schema.Union([Superseded, Unavailable])
export type Retirement = typeof Retirement.Type
export const Entry = Schema.Union([Superseded, Unavailable, Info]).annotate({ identifier: "Config.AgentEntry" })
export type Entry = typeof Entry.Type

export function retired(entry: Entry): entry is Retirement {
  return "superseded_by" in entry || "unavailable" in entry
}
