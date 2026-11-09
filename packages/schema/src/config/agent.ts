export * as ConfigAgent from "./agent.js"

import { Effect, Schema } from "effect"
import { Permission } from "../permission.js"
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
    "Ordered model profiles a caller selects by alias through the subagent tool's model_profile; aliases must be unique. The first is the default and sets the agent's model; a scalar model is then ignored.",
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
  model_profiles: ModelProfiles.pipe(optional),
  task_budget: NonNegativeInt.pipe(optional).annotate({
    description:
      "Fresh subagents this agent may start per turn when it runs as a subagent. Unset means no cap; 0 disables nested delegation.",
  }),
  interlink_per_turn: PositiveInt.pipe(optional).annotate({
    description:
      "Interlink tasks and messages this agent may send per turn, overriding experimental.interlink.per_turn.",
  }),
}) {}
