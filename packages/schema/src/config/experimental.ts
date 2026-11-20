export * as ConfigExperimental from "./experimental.js"

import { Schema } from "effect"
import { NonNegativeInt, PositiveInt, optional } from "../schema.js"
import { ConfigModel } from "./model.js"
import { ConfigPolicy } from "./policy.js"

/** ACF content-filter recovery (CP-ocp-053; v1 CP-ocp-045/047/049). Descriptions are CP-049 C-7's. */
export const ContentFilterFallback = Schema.Struct({
  models: Schema.Record(Schema.String, Schema.String).annotate({
    description:
      "Selected model to fallback model, both as provider/model. OpenCode retries blocks, then switches to the fallback. A root session returns once; after that it switches at min(repeat, 3) counted blocks and stays on the fallback until an explicit model selection. A subagent stays after its first switch until a profile selection. Built and tested for Anthropic models.",
  }),
  retry_only: Schema.Array(Schema.String).pipe(optional).annotate({
    description:
      "Models, as provider/model, retried as a paired model is but with no fallback: the turn ends at the block that would switch a paired model, and its error says so. A model also in `models` keeps its pair.",
  }),
  repeat: PositiveInt.pipe(optional).annotate({
    description:
      "Initial counted blocks of the selected model before fallback, or before ending a `retry_only` turn. Default 4, that is three retries; 1 switches or ends at the first block. After a root session's first fallback, its return budget is min(repeat, 3) until an explicit model selection.",
  }),
  window_seconds: PositiveInt.pipe(optional).annotate({
    description: "Seconds a block still counts after the selected model has since got a response through. Default 600.",
  }),
}).annotate({ identifier: "ConfigExperimental.ContentFilterFallback" })
export type ContentFilterFallback = typeof ContentFilterFallback.Type

/** ACF native Interlink (CP-ocp-103 2.13). Only `enabled: true` turns it on; the block alone enables nothing. */
export const Interlink = Schema.Struct({
  enabled: Schema.Boolean.pipe(optional).annotate({
    description:
      "Turn on native Interlink for sessions under this configuration (the managed service only): sessions with the interlink permission can task and message other top-level sessions where it is also on. Only true enables it; the block alone or its other keys do not. A change applies when the project's configuration reloads. Defaults to false.",
  }),
  pair_limit: PositiveInt.pipe(optional).annotate({
    description:
      "Tasks and messages two sessions may exchange, in either direction, before the next one asks the user to reset the count. User input in either session resets it. Default 100.",
  }),
  per_turn: PositiveInt.pipe(optional).annotate({
    description:
      "Tasks and messages one session may send in one turn; later sends in that turn are refused. A per-agent interlink_per_turn overrides it. Default 64.",
  }),
  marker: Schema.Boolean.pipe(optional).annotate({
    description:
      "Where Interlink is on, label input that reached a session over HTTP before the model reads it: the terminal's input with the configured username, a script's with its claimed sender, any other program's as unidentified. The input itself is unchanged. Defaults to false.",
  }),
}).annotate({ identifier: "ConfigExperimental.Interlink" })
export type Interlink = typeof Interlink.Type

export class Info extends Schema.Class<Info>("ConfigExperimental.Info")({
  acf_role_profiles: Schema.Boolean.pipe(optional).annotate({
    description:
      "Enable model-tagged role prompts, executing-model permission resolution, profile effort defaults, model-aware display and preservation of an existing session's saved agent in clients. Defaults to false. Reserved model sections or model_permissions require it; incompatible configuration refuses visibly. Profile identity matches provider/model, not effort. Existing subagent model_profiles governance is unchanged.",
  }),
  // Unknown absorbs undefined in the decoded type and makes SDK generation require this optional key.
  // Json still admits every config-file value; the policy owner validates its shape.
  cache_hold: Schema.Json.pipe(optional).annotate({
    description:
      "Delegation cache keep-alive: while an agent waits on a subagent, re-send its last eligible request on routes with explicit cache breakpoints so the provider's prompt cache stays warm. Each hold is a real request and may miss. { enabled, interval_seconds, max_holds, providers }. enabled is the default for every agent (agents.<name>.cache_hold overrides it); defaults off, 3000 seconds and 3 holds per wait; max_holds 1–8. Once enabled, Anthropic's API qualifies; providers.<id>.enabled turns other providers on (or anthropic off) and providers.<id>.interval_seconds overrides the interval. Caches without explicit breakpoints, such as automatic prefix caches, are not held yet; support is planned. Invalid values disable the affected part and log without rejecting config.",
  }),
  fast_models: Schema.Array(Schema.String).pipe(optional).annotate({
    description:
      "OpenAI model IDs that ask for priority when their root conversation is Fast. Defaults to gpt-6.1-sol and gpt-6-astra. An empty list disables Fast requests.",
  }),
  portable_shell_scanner: Schema.Boolean.pipe(optional).annotate({
    description: "Deprecated: the built-in shell permission scanner is now always enabled.",
  }),
  todo: Schema.Boolean.pipe(optional).annotate({
    description: "Enable the experimental todowrite tool. Defaults to false.",
  }),
  background_compaction: Schema.Boolean.pipe(optional).annotate({
    description:
      "Enable experimental background compaction: summarize the conversation in the background as it nears the compaction threshold, so automatic compaction does not wait for the summary. Background summaries that are never used still cost tokens. Defaults to false.",
  }),
  media_blob: Schema.Boolean.pipe(optional).annotate({
    description:
      "Store new session media once in a deduplicated blob table instead of inline in every message row. Defaults to false.",
  }),
  image_generate: Schema.Union([
    Schema.Boolean,
    Schema.Struct({
      model: ConfigModel.Selection.pipe(optional).annotate({
        description:
          "Default model for the experimental_image_generate tool when the agent doesn't choose one, as providerID/modelID. Falls back to automatic selection when it isn't available.",
      }),
    }),
  ])
    .pipe(optional)
    .annotate({
      description:
        "Settings for the experimental_image_generate tool, which is offered while a connected provider has an image model.",
    }),
  schedules: Schema.Boolean.pipe(optional).annotate({
    description: "Enable experimental scheduled tasks that wake a session with a prompt. Defaults to false.",
  }),
  artifacts: Schema.Boolean.pipe(optional).annotate({
    description: "Enable experimental artifacts backed by pluggable providers. Defaults to false.",
  }),
  subagent_depth: NonNegativeInt.pipe(optional).annotate({
    description: "Maximum subagent nesting depth. Defaults to 1.",
  }),
  interlink: Interlink.pipe(optional).annotate({
    description:
      "Native Interlink between top-level sessions: { enabled, pair_limit, per_turn, marker }. Off unless enabled is true.",
  }),
  subagent_attached_return: Schema.Boolean.pipe(optional).annotate({
    description:
      "A subagent does not report back while background subagents it launched still owe it a result: its run stays open until they arrive. Stop also stops the stopped session's subagents, and their late results are kept as quiet notices. Defaults to false.",
  }),
  location_idle_timeout: Schema.Union([Schema.DurationFromString, Schema.Literal(false)])
    .pipe(optional)
    .annotate({
      description:
        'How long a location can go without session activity before its services are unloaded. Running sessions and background jobs keep a location loaded. Set to false to never unload (default: "60 minutes")',
    }),
  content_filter_fallback: ContentFilterFallback.pipe(optional).annotate({
    description:
      "Retry a response blocked by the provider's content filter, then continue on a paired fallback model. Off unless configured.",
  }),
  permission_timeout: PositiveInt.pipe(optional).annotate({
    description:
      "Minutes a permission request waits for an answer before it is declined as unanswered. The agent continues and may re-raise it with request_access, which waits without a limit. Unset: requests wait until answered.",
  }),
  continue_loop_on_deny: Schema.Boolean.pipe(optional).annotate({
    description:
      "Continue the agent loop when a permission request or question is rejected or dismissed. Defaults to false.",
  }),
  work_dir: Schema.String.pipe(optional).annotate({
    description:
      "Absolute path of the agent work folder: the default place for agents' working files. OpenCode creates it and names it to agents; it does not age-clean it or back it up. OPENCODE_WORK_DIR overrides it. A relative path, or one inside or containing the OS temp folder, is ignored with a warning.",
  }),
  policies: ConfigPolicy.Info.pipe(Schema.Array, optional).annotate({
    description: "Deprecated: use top-level policies. Ordered policies controlling access to configured resources",
  }),
}) {}
