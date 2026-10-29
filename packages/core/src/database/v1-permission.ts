export * as V1Permission from "./v1-permission.js"

// Translates one stored V1 `session.permission` value into native `session_v2.permission` rules that the
// native evaluator decides exactly as V1 decided the counterpart request (CP-ocp-092). V1 and native rules
// are the same three fields renamed (permission/pattern/action -> action/resource/effect) and compose the
// same way (agent rules, then session rules, last match wins, default ask), so rules are copied in order.
// Where native renamed or split an action, an alias follows its original at the same position: bash ->
// shell, task -> subagent, and read "*" -> the two MCP resource actions, because V1 governed MCP resources
// through `read`. Resources are copied byte for byte: no home expansion and no config-style write/patch ->
// edit normalization, since those names are inert as V1 permission names. A copied rule decides the same
// for the same action and resource string; that a native tool builds the string V1's tool built is shown
// only where noted below. Path resources changed vocabulary (V1 file tools: relative to the git worktree,
// external_directory: the resolved real path on Windows; native: relative to the session directory or
// lexically absolute), so path patterns other than "*" are refused, as are other forms whose native meaning
// is not established. A refusal carries a content-free reason and rule index and is never NULL.

import { Option, Schema } from "effect"
import { Permission } from "@opencode/schema/permission"
import { PermissionV1 } from "@opencode/schema/permission-v1"
import { Wildcard } from "../util/wildcard.js"

export const Reason = Schema.Literals([
  // The value is absent; that is not a SQL value, so a missing column is never read as NULL.
  "missing-value",
  // The stored text is not JSON.
  "malformed-json",
  // The JSON is neither null nor an array.
  "malformed-ruleset",
  // An element does not decode as a V1 rule.
  "malformed-rule",
  // The action contains `*` or `?`: a glob can newly match a renamed native action, and rules cannot
  // exclude a name, so only literal actions are translated.
  "action-glob",
  // Deferred, not impossible: V1 `read` matched worktree-relative paths and MCP resources spelled
  // `mcp:<server>:<uri>`; native reads use session-relative or absolute paths and separate MCP actions.
  "read-pattern",
  // V1 edit, write and apply_patch asked `edit` with paths relative to the git worktree root; native file
  // tools ask with paths relative to the session directory, or absolute outside it. Only "*" is faithful.
  "edit-pattern",
  // On Windows V1 asked for the resolved real directory (junctions, links and short names followed); native
  // asks for the lexical directory. Only "*" is faithful.
  "external-directory-pattern",
  // Deferred: an external_directory Allow is applied through the folder-query projection, and for a hinted
  // query whose bracket class contains / or \ V1 projected the class while native declines the Allow. The
  // difference is in the scoped evaluators; that either shell scanner produces such a query is unproved.
  "external-directory-allow",
  // V1 matched the skill name; native matches the skill id.
  "skill-pattern",
  // A literal naming a renamed or gated native action. Inert in V1, it would newly control the native
  // counterpart of a V1 capability.
  "native-reserved",
]).annotate({ identifier: "V1Permission.Reason" })
export type Reason = typeof Reason.Type

export interface Refusal extends Schema.Schema.Type<typeof Refusal> {}
export const Refusal = Schema.Struct({
  reason: Reason,
  /** Rule index in the stored array; absent when the whole value is unusable. */
  index: Schema.optional(Schema.Number),
}).annotate({ identifier: "V1Permission.Refusal" })

export interface Translated extends Schema.Schema.Type<typeof Translated> {}
export const Translated = Schema.Struct({
  type: Schema.Literal("translated"),
  /** Null exactly when the stored value was SQL NULL or JSON null. */
  permissions: Schema.NullOr(Permission.Ruleset),
  /** V1 rules read. */
  source: Schema.Number,
  /** Native rules written: source plus expanded. */
  emitted: Schema.Number,
  /** Alias rules added after their V1 rule. */
  expanded: Schema.Number,
  /** Copied literals outside the source-checked core names (MCP, plugin or custom tools). The rule decides
   * identically for the same action name; that the native tool still carries this name is not verified. */
  unverified: Schema.Number,
  /** Unrecognized keys on decoded rules, counted but never named or projected. V1's evaluator read only
   * permission, pattern and action. */
  omitted: Schema.Number,
}).annotate({ identifier: "V1Permission.Translated" })

export interface Refused extends Schema.Schema.Type<typeof Refused> {}
export const Refused = Schema.Struct({
  type: Schema.Literal("refused"),
  source: Schema.Number,
  refusals: Schema.Array(Refusal),
}).annotate({ identifier: "V1Permission.Refused" })

export const Result = Schema.Union([Translated, Refused]).annotate({ identifier: "V1Permission.Result" })
export type Result = typeof Result.Type

const MCP_ACTIONS = ["opencode_list_mcp_resources", "opencode_read_mcp_resource"] as const

/** Native actions that are the renamed or gated counterpart of a V1 capability: shell (bash), subagent
 * (task), the MCP resource actions (read) and execute (the code-mode gate over MCP tools). */
export const RESERVED = ["shell", "subagent", "execute", ...MCP_ACTIONS] as const

/** V1 names whose native action is the same live name. */
export const STABLE = [
  "edit",
  "read",
  "glob",
  "grep",
  "external_directory",
  "webfetch",
  "websearch",
  "question",
  "todowrite",
  "skill",
  "request_access",
] as const

/** V1 names no native request uses: inert as V1 permission names (write, apply_patch, patch and the V1 MCP
 * resource tools were looked up as edit or read; plan_enter, todoread and list had no tool; doom_loop
 * ignored session rules) or V1-only tools absent natively (plan_exit, lsp). */
export const INERT = [
  "write",
  "apply_patch",
  "patch",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
  "plan_enter",
  "plan_exit",
  "todoread",
  "doom_loop",
  "lsp",
  "list",
] as const

const FIELDS: ReadonlyArray<string> = Object.keys(PermissionV1.Rule.fields)
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
const decodeRule = Schema.decodeUnknownOption(PermissionV1.Rule)

export function translate(raw: unknown): Result {
  const value = parse(raw)
  if (value.type === "refused") return value
  if (value.rules === null)
    return { type: "translated", permissions: null, source: 0, emitted: 0, expanded: 0, unverified: 0, omitted: 0 }
  const groups = value.rules.map((item, index) => group(item, index))
  const refusals = groups.flatMap((item) => (item.type === "refused" ? [item.refusal] : []))
  if (refusals.length) return { type: "refused", source: value.rules.length, refusals }
  const accepted = groups.flatMap((item) => (item.type === "rules" ? [item] : []))
  const permissions = accepted.flatMap((item) => item.rules)
  return {
    type: "translated",
    permissions,
    source: value.rules.length,
    emitted: permissions.length,
    expanded: permissions.length - value.rules.length,
    unverified: accepted.filter((item) => item.unverified).length,
    omitted: accepted.reduce((total, item) => total + item.omitted, 0),
  }
}

type Parsed = { readonly type: "rules"; readonly rules: ReadonlyArray<unknown> | null } | Refused

function parse(raw: unknown): Parsed {
  if (raw === undefined) return { type: "refused", source: 0, refusals: [{ reason: "missing-value" }] }
  if (raw === null) return { type: "rules", rules: null }
  const json = typeof raw === "string" ? decodeJson(raw) : Option.some(raw)
  if (Option.isNone(json)) return { type: "refused", source: 0, refusals: [{ reason: "malformed-json" }] }
  if (json.value === null) return { type: "rules", rules: null }
  if (!Array.isArray(json.value)) return { type: "refused", source: 0, refusals: [{ reason: "malformed-ruleset" }] }
  return { type: "rules", rules: json.value }
}

type Group =
  | {
      readonly type: "rules"
      readonly rules: ReadonlyArray<Permission.Rule>
      readonly unverified: boolean
      readonly omitted: number
    }
  | { readonly type: "refused"; readonly refusal: Refusal }

function group(item: unknown, index: number): Group {
  const refuse = (reason: Reason): Group => ({ type: "refused", refusal: { reason, index } })
  const decoded = decodeRule(item)
  if (Option.isNone(decoded)) return refuse("malformed-rule")
  const rule = decoded.value
  const action = rule.permission
  if (/[*?]/.test(action)) return refuse("action-glob")
  if (RESERVED.some((name) => same(name, action))) return refuse("native-reserved")
  if (rule.pattern !== "*") {
    if (same("read", action)) return refuse("read-pattern")
    if (same("edit", action)) return refuse("edit-pattern")
    if (same("external_directory", action)) return refuse("external-directory-pattern")
    if (same("skill", action)) return refuse("skill-pattern")
  }
  if (rule.action === "allow" && same("external_directory", action)) return refuse("external-directory-allow")
  const native = (name: string): Permission.Rule => ({ action: name, resource: rule.pattern, effect: rule.action })
  const aliases = same("bash", action)
    ? ["shell"]
    : same("task", action)
      ? ["subagent"]
      : same("read", action)
        ? [...MCP_ACTIONS]
        : []
  return {
    type: "rules",
    rules: [native(action), ...aliases.map(native)],
    unverified: aliases.length === 0 && ![...STABLE, ...INERT].some((name) => same(name, action)),
    omitted: typeof item === "object" && item !== null ? Object.keys(item).filter((key) => !FIELDS.includes(key)).length : 0,
  }
}

// Literal comparison by the evaluator's own rules (backslash normalization, case-insensitive on Windows), so
// a stored `Task` is recognized exactly where V1 matched it.
function same(name: string, action: string) {
  return Wildcard.match(name, action)
}
