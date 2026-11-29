export * as ConfigAcf from "./acf.js"

// ACF: CP-ocp-117. Core ACF settings, at the top level of the configuration (`config.ts` spreads `fields` into its
// Info). Settings that had `experimental.*` names still accept those names as deprecated aliases (core `config/normalize.ts`).

import { Schema } from "effect"
import { NonNegativeInt, PositiveInt, optional } from "../schema.js"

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
}).annotate({ identifier: "Config.ContentFilterFallback" })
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
      "Where Interlink is on, label each prompt a session admits over HTTP, commands that forward their origin included, before the model reads it: what is submitted from the composer of the terminal or Mini, with the configured username; what OpenCode's command line sends by itself (opencode run, or a start-up message given as an argument or piped in), as from the command line, sender not identified; an Interlink script's, with the sender it claims if it gives one; anything else, such as another program's, or a message resent after Subscribe that did not come by the command line, as unidentified. The input itself is unchanged. Defaults to the value of enabled, so it is on wherever Interlink is on; set false to turn it off.",
  }),
  // ACF: CP-ocp-121 C26.
  user_tasks: Schema.Boolean.pipe(optional).annotate({
    description:
      "Where Interlink is on, let agents whose interlink permission covers @user send the user a User Task, a request to come review one of their messages. It adds the user field to the interlink tool. A change applies when the project's configuration reloads. Defaults to false.",
  }),
}).annotate({ identifier: "Config.Interlink" })
export type Interlink = typeof Interlink.Type

export const fields = {
  interlink: Interlink.pipe(optional).annotate({
    description:
      "Native Interlink between top-level sessions: { enabled, pair_limit, per_turn, marker, user_tasks }. Off unless enabled is true.",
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
  content_filter_fallback: ContentFilterFallback.pipe(optional).annotate({
    description:
      "Retry a response blocked by the provider's content filter, then continue on a paired fallback model. Off unless configured.",
  }),
  mcp_boot_wait_ms: NonNegativeInt.pipe(optional).annotate({
    description:
      "Milliseconds from a project's first MCP connection attempts that a request in a session with recorded model usage may wait for them. Read at project startup. Default 15000. Values at or below 2000 leave only the normal two-second grace. Does not change server connection timeouts.",
  }),
  // Unknown absorbs undefined in the decoded type and makes SDK generation require this optional key.
  // Json still admits every config-file value; the policy owner validates its shape.
  cache_hold: Schema.Json.pipe(optional).annotate({
    description:
      "Delegation cache keep-alive: while an agent waits on a subagent, re-send its last eligible request on routes with explicit cache breakpoints so the provider's prompt cache stays warm. Each hold is a real request and may miss. { enabled, interval_seconds, max_holds, providers }. enabled is the default for every agent (agents.<name>.cache_hold overrides it); defaults off, 3000 seconds and 3 holds per wait; max_holds 1–8. Once enabled, Anthropic's API qualifies; providers.<id>.enabled turns other providers on (or anthropic off) and providers.<id>.interval_seconds overrides the interval. Caches without explicit breakpoints, such as automatic prefix caches, are not held yet; support is planned. Invalid values disable the affected part and log without rejecting config.",
  }),
}
