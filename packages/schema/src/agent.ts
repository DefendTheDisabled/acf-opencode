export * as Agent from "./agent.js"

import { Schema } from "effect"
import { ephemeral, inventory } from "./event.js"
import { optional } from "./schema.js"
import { Model } from "./model.js"
import { Permission } from "./permission.js"
import { Provider } from "./provider.js"
import { NonNegativeInt, PositiveInt, statics } from "./schema.js"

const Updated = ephemeral({ type: "agent.updated", schema: {} })

export const ID = Schema.String.pipe(Schema.brand("Agent.ID"), Schema.annotate({ identifier: "Agent.ID" }))
export type ID = typeof ID.Type

export const Name = Schema.String.pipe(Schema.brand("Agent.Name"))
export type Name = typeof Name.Type

export const Color = Schema.String.annotate({ identifier: "Agent.Color" })
export type Color = typeof Color.Type

/** ACF (CP-ocp-055): a target-owned model profile, selected by alias through the subagent tool's `model_profile`. */
export interface ModelProfile extends Schema.Schema.Type<typeof ModelProfile> {}
export const ModelProfile = Schema.Struct({
  alias: Schema.String,
  model: Model.Ref,
}).annotate({ identifier: "Agent.ModelProfile" })

/** One-hop declarations resolved in the same generation as the real catalog; no alias Agent.Info rows. */
export const Resolution = Schema.Union([
  Schema.Struct({ agent: ID, profile: Schema.String }),
  Schema.Struct({ reason: Schema.String }),
]).annotate({ identifier: "Agent.Resolution" })
export type Resolution = typeof Resolution.Type

export const ResolutionMap = Schema.Record(Schema.String, Resolution).annotate({ identifier: "Agent.ResolutionMap" })
export type ResolutionMap = typeof ResolutionMap.Type

/** Optional subagent-tool metadata fields describe launch selection, never a served-model claim. */
export const TaskSelection = Schema.Struct({ agent: ID, model: Model.Ref }).annotate({
  identifier: "Agent.TaskSelection",
})
export type TaskSelection = typeof TaskSelection.Type

/** CP-ocp-102: exact provider/model keys; effective-config validation checks key syntax without losing declarations. */
export const ModelPermissions = Schema.Record(Schema.String, Permission.Ruleset).annotate({
  identifier: "Agent.ModelPermissions",
})
export type ModelPermissions = typeof ModelPermissions.Type

export interface Info extends Schema.Schema.Type<typeof Info> {}
export const Info = Schema.Struct({
  id: ID,
  name: Name,
  model: Model.Ref.pipe(optional),
  request: Provider.Request,
  system: Schema.String.pipe(optional),
  /**
   * Added to the default prompt while the agent is selected, without replacing it like `system`. A string is
   * introduced as this agent's instructions, and core tells the model when they stop applying. `{ selected, unselected }`
   * sends both texts exactly as written: `selected` while the agent is selected, `unselected` once when the session
   * switches away.
   */
  instructions: Schema.Union([Schema.String, Schema.Struct({ selected: Schema.String, unselected: Schema.String })]).pipe(
    optional,
  ),
  description: Schema.String.pipe(optional),
  mode: Schema.Literals(["subagent", "primary", "all"]),
  hidden: Schema.Boolean,
  color: Color.pipe(optional),
  steps: PositiveInt.pipe(optional),
  permissions: Permission.Ruleset,
  /** ACF (CP-ocp-055): ordered profiles; the first is the default and sets `model`. */
  modelProfiles: Schema.Array(ModelProfile).pipe(optional),
  /** CP-ocp-102: kept separate from the complete native permission prefix until operation-model resolution. */
  modelPermissions: ModelPermissions.pipe(optional),
  /** CP-ocp-102: derived from the effective feature flag in this catalog generation; absent on the native off path. */
  roleProfiles: Schema.Literal(true).pipe(optional),
  /** Same-generation supersession/refusal snapshot; absent off and when no IDs declare a resolution. */
  agentResolution: ResolutionMap.pipe(optional),
  /** ACF (CP-ocp-055): fresh subagents this agent may start per turn when it runs as a subagent. */
  taskBudget: NonNegativeInt.pipe(optional),
  /** ACF (CP-ocp-103): Interlink tasks and messages this agent may send per turn; absent when unset. */
  interlinkPerTurn: PositiveInt.pipe(optional),
  /** ACF (CP-ocp-116): delegation cache keep-alive for this agent; absent follows cache_hold.enabled. */
  cacheHold: Schema.Boolean.pipe(optional),
})
  .annotate({ identifier: "Agent.Info" })
  .pipe(
    statics(() => ({
      default: (id: ID) =>
        ({
          id,
          name: Name.make(id),
          request: { settings: {}, headers: {}, body: {} },
          mode: "primary",
          hidden: false,
          permissions: [
            { action: "*", resource: "*", effect: "allow" },
            // A skill with a version, such as one from an MCP server, is approved per version.
            { action: "skill", resource: "*@sha256:*", effect: "ask" },
            { action: "read", resource: "*.env", effect: "ask" },
            { action: "read", resource: "*.env.*", effect: "ask" },
            { action: "read", resource: "*.env.example", effect: "allow" },
          ],
        }) satisfies Info,
    })),
  )

export const Event = {
  Updated,
  Definitions: inventory(Updated),
}
