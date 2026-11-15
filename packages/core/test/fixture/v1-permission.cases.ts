// Stored V1 `session.permission` values, the exact native translation expected, and native decisions checked
// with the actual Permission.evaluate(action, resource, agent, translated), or with the production
// Permission.scoped() that Permission.assert uses when `query` is set (no saved approval or plugin hook).
// `negatives` are confusable wrong translations that must decide differently.
//
// Scope: request strings here are AUTHORED counterparts. The separate actual-source calibration (CP-ocp-092
// evidence) runs V1's actual evaluate/scoped on the original rules against the `v1` request and `v1Agent`;
// agreement there is evaluator agreement under these authored strings, not proof that every native tool or
// configuration builds the string V1's tool built. Path vocabularies that are known to differ (edit, read,
// external_directory) are narrowed unless "*", with witnesses below; resource strings for shell commands and
// subagent names are copied as plausible but not independently confirmed. These tests read no V1 checkout.
import type { Permission } from "@opencode/schema/permission"
import type { PermissionV1 } from "@opencode/schema/permission-v1"
import type { V1Permission } from "../../src/database/v1-permission"

type Effect = "allow" | "deny" | "ask"
type Row = readonly [string, string, Effect]
type Request = { readonly permission: string; readonly pattern: string }

export interface Check {
  readonly action: string
  readonly resource: string
  readonly effect: Effect
  /** Counterpart V1 request; defaults to the same action and resource. */
  readonly v1?: Request
  /** Decide through Permission.scoped() (folder-query projection) rather than Permission.evaluate. */
  readonly query?: boolean
  /** Request metadata for scoped(), e.g. the path-pattern hints a shell glob carries. */
  readonly metadata?: Record<string, unknown>
}

export interface Negative {
  readonly label: string
  readonly permissions: Permission.Ruleset
  readonly action: string
  readonly resource: string
  /** The wrong translation's native decision; must differ from the faithful one. */
  readonly effect: Effect
  /** V1's decision, which the calibration rechecks on `v1` against the original rules. */
  readonly faithful: Effect
  readonly v1?: Request
  readonly query?: boolean
  readonly metadata?: Record<string, unknown>
}

/** Evaluator controls outside translation: the folder-query projection V1 and native scoped() both apply to
 * external_directory Allow rules. Native rules and the V1 originals are the same rule renamed. */
export interface ScopedControl {
  readonly name: string
  readonly agent: ReadonlyArray<Row>
  readonly rules: ReadonlyArray<Row>
  readonly action: string
  readonly resource: string
  readonly metadata?: Record<string, unknown>
  /** Production scoped() decision. */
  readonly scoped: Effect
  /** Plain evaluate() decision, which differs where the projection matters. */
  readonly plain: Effect
  /** V1's scoped decision where it is a documented evaluator difference; otherwise V1 equals `scoped`. */
  readonly v1Scoped?: Effect
}

export interface Case {
  readonly name: string
  readonly raw: unknown
  readonly expect:
    | {
        readonly type: "translated"
        readonly permissions: Permission.Ruleset | null
        readonly source: number
        readonly expanded: number
        readonly unverified: number
        readonly omitted?: number
        readonly narrowed?: ReadonlyArray<{
          readonly reason: V1Permission.Reason
          readonly operation: "dropped" | "widened"
        }>
      }
    | { readonly type: "refused"; readonly refusals: ReadonlyArray<V1Permission.Refusal> }
  readonly agent?: Permission.Ruleset
  readonly v1Agent?: PermissionV1.Ruleset
  readonly checks?: ReadonlyArray<Check>
  readonly negatives?: ReadonlyArray<Negative>
  /** Strings that must not appear anywhere in the result. */
  readonly secrets?: ReadonlyArray<string>
}

const windows = process.platform === "win32"
/** An absolute path beside the authored worktree W = <root>/repo. */
const absolute = (relative: string) => (windows ? "C:/w/" : "/w/") + relative
/** Path-pattern hints as a shell glob carries them (Permission.PATTERNS/PREFIXES; V1 PathScope). The query
 * starts after `<root>/other/`. */
const hinted = (resource: string) => ({
  "opencode.pathPatterns": [resource],
  "opencode.pathPrefixes": { [resource]: absolute("other/").length },
})
/** A hinted query whose bracket class contains a slash: V1 projects the class, native declines an Allow. */
const bracket = absolute("other/x[a/b]y")
const json = (rules: ReadonlyArray<Row>) =>
  JSON.stringify(rules.map(([permission, pattern, action]) => ({ permission, pattern, action })))
const native = (rules: ReadonlyArray<Row>): Permission.Ruleset =>
  rules.map(([action, resource, effect]) => ({ action, resource, effect }))
const v1 = (rules: ReadonlyArray<Row>): PermissionV1.Ruleset =>
  rules.map(([permission, pattern, action]) => ({ permission, pattern, action }))
const allowAll = { agent: native([["*", "*", "allow"]]), v1Agent: v1([["*", "*", "allow"]]) }
const askAll = { agent: native([["*", "*", "ask"]]), v1Agent: v1([["*", "*", "ask"]]) }
// Observed non-default public shapes (synthetic copies; no session identity). `discard` and `extract` are
// the public tool names of the retired Dynamic Context Pruning plugin, absent natively: kept literal and
// inert, not mapped to ICM's tools.
const dcpChild: ReadonlyArray<Row> = [
  ["todowrite", "*", "deny"],
  ["todoread", "*", "deny"],
  ["discard", "*", "deny"],
  ["extract", "*", "deny"],
]
const runRoot: ReadonlyArray<Row> = [
  ["question", "*", "deny"],
  ["plan_enter", "*", "deny"],
  ["plan_exit", "*", "deny"],
]
const cleared = (action: string, resource: string, effect: Effect, faithful: Effect): Negative => ({
  label: `policy cleared to NULL falls back to the agent (${action})`,
  permissions: [],
  action,
  resource,
  effect,
  faithful,
})
const empty = { type: "translated" as const, permissions: null, source: 0, expanded: 0, unverified: 0 }

export const cases: ReadonlyArray<Case> = [
  // Empty values keep their meaning; a missing value is not NULL.
  { name: "sql null stays null", raw: null, expect: empty },
  { name: "json null stays null", raw: "null", expect: empty },
  {
    name: "missing value is refused, not read as null",
    raw: undefined,
    expect: { type: "refused", refusals: [{ reason: "missing-value" }] },
  },
  {
    name: "empty array stays empty and falls through to the agent",
    raw: "[]",
    expect: { type: "translated", permissions: [], source: 0, expanded: 0, unverified: 0 },
    agent: native([["shell", "*", "ask"]]),
    v1Agent: v1([["bash", "*", "ask"]]),
    checks: [{ action: "shell", resource: "ls", effect: "ask", v1: { permission: "bash", pattern: "ls" } }],
  },
  {
    name: "already-decoded array input",
    raw: [{ permission: "todowrite", pattern: "*", action: "deny" }],
    expect: {
      type: "translated",
      permissions: native([["todowrite", "*", "deny"]]),
      source: 1,
      expanded: 0,
      unverified: 0,
    },
  },

  // Default child shapes.
  {
    name: "default child denies: task gains an adjacent subagent alias",
    raw: json([
      ["task", "*", "deny"],
      ["todowrite", "*", "deny"],
    ]),
    expect: {
      type: "translated",
      permissions: native([
        ["task", "*", "deny"],
        ["subagent", "*", "deny"],
        ["todowrite", "*", "deny"],
      ]),
      source: 2,
      expanded: 1,
      unverified: 0,
    },
    ...allowAll,
    checks: [
      { action: "subagent", resource: "general", effect: "deny", v1: { permission: "task", pattern: "general" } },
      { action: "todowrite", resource: "*", effect: "deny" },
      { action: "edit", resource: "src/a.ts", effect: "allow" },
    ],
    negatives: [
      {
        label: "task alias withdrawn",
        permissions: native([
          ["task", "*", "deny"],
          ["todowrite", "*", "deny"],
        ]),
        action: "subagent",
        resource: "general",
        effect: "allow",
        faithful: "deny",
      },
    ],
  },
  {
    name: "default child with todoread: todoread copied and inert",
    raw: json([
      ["task", "*", "deny"],
      ["todowrite", "*", "deny"],
      ["todoread", "*", "deny"],
    ]),
    expect: {
      type: "translated",
      permissions: native([
        ["task", "*", "deny"],
        ["subagent", "*", "deny"],
        ["todowrite", "*", "deny"],
        ["todoread", "*", "deny"],
      ]),
      source: 3,
      expanded: 1,
      unverified: 0,
    },
    ...allowAll,
    checks: [
      { action: "subagent", resource: "explore", effect: "deny", v1: { permission: "task", pattern: "explore" } },
      { action: "read", resource: "src/a.ts", effect: "allow" },
    ],
  },

  // Observed DCP-era child shape, in stored order.
  {
    name: "observed DCP-era child: four literal denies copied in order, discard and extract unverified",
    raw: json(dcpChild),
    expect: { type: "translated", permissions: native(dcpChild), source: 4, expanded: 0, unverified: 2 },
    ...allowAll,
    checks: [
      { action: "todowrite", resource: "*", effect: "deny" },
      { action: "todoread", resource: "*", effect: "deny" },
      { action: "discard", resource: "*", effect: "deny" },
      { action: "extract", resource: "*", effect: "deny" },
      { action: "subagent", resource: "general", effect: "allow", v1: { permission: "task", pattern: "general" } },
      { action: "edit", resource: "src/a.ts", effect: "allow" },
    ],
    negatives: [cleared("discard", "*", "allow", "deny"), cleared("todowrite", "*", "allow", "deny")],
  },
  {
    name: "observed DCP-era child under an ask agent",
    raw: json(dcpChild),
    expect: { type: "translated", permissions: native(dcpChild), source: 4, expanded: 0, unverified: 2 },
    ...askAll,
    checks: [
      { action: "extract", resource: "*", effect: "deny" },
      { action: "todowrite", resource: "*", effect: "deny" },
      { action: "read", resource: "src/a.ts", effect: "ask" },
    ],
    negatives: [cleared("extract", "*", "ask", "deny")],
  },

  // Observed non-interactive `opencode run` root shape.
  {
    name: "observed run root: question, plan_enter and plan_exit copied literally",
    raw: json(runRoot),
    expect: { type: "translated", permissions: native(runRoot), source: 3, expanded: 0, unverified: 0 },
    ...allowAll,
    checks: [
      { action: "question", resource: "*", effect: "deny" },
      { action: "plan_enter", resource: "*", effect: "deny" },
      { action: "plan_exit", resource: "*", effect: "deny" },
      { action: "edit", resource: "src/a.ts", effect: "allow" },
    ],
    negatives: [cleared("question", "*", "allow", "deny")],
  },
  {
    name: "observed run root under an ask agent",
    raw: json(runRoot),
    expect: { type: "translated", permissions: native(runRoot), source: 3, expanded: 0, unverified: 0 },
    ...askAll,
    checks: [
      { action: "question", resource: "*", effect: "deny" },
      { action: "shell", resource: "ls", effect: "ask", v1: { permission: "bash", pattern: "ls" } },
    ],
    negatives: [cleared("question", "*", "ask", "deny")],
  },

  // Ordering and fall-through on stable actions whose request string is the tool argument in both versions
  // (webfetch: the URL; glob: the pattern).
  {
    name: "ordered allow, ask and deny on webfetch keep last-match order",
    raw: json([
      ["webfetch", "*", "deny"],
      ["webfetch", "https://docs.example/*", "allow"],
      ["webfetch", "https://docs.example/private*", "ask"],
    ]),
    expect: {
      type: "translated",
      permissions: native([
        ["webfetch", "*", "deny"],
        ["webfetch", "https://docs.example/*", "allow"],
        ["webfetch", "https://docs.example/private*", "ask"],
      ]),
      source: 3,
      expanded: 0,
      unverified: 0,
    },
    agent: native([["webfetch", "*", "allow"]]),
    v1Agent: v1([["webfetch", "*", "allow"]]),
    checks: [
      { action: "webfetch", resource: "https://docs.example/a", effect: "allow" },
      { action: "webfetch", resource: "https://docs.example/private/x", effect: "ask" },
      { action: "webfetch", resource: "https://other.example/x", effect: "deny" },
    ],
    negatives: [
      {
        label: "order reversed",
        permissions: native([
          ["webfetch", "https://docs.example/private*", "ask"],
          ["webfetch", "https://docs.example/*", "allow"],
          ["webfetch", "*", "deny"],
        ]),
        action: "webfetch",
        resource: "https://docs.example/a",
        effect: "deny",
        faithful: "allow",
      },
    ],
  },
  {
    name: "unmatched requests fall through to the agent",
    raw: json([["webfetch", "https://bad.example/*", "deny"]]),
    expect: {
      type: "translated",
      permissions: native([["webfetch", "https://bad.example/*", "deny"]]),
      source: 1,
      expanded: 0,
      unverified: 0,
    },
    agent: native([["webfetch", "*", "ask"]]),
    v1Agent: v1([["webfetch", "*", "ask"]]),
    checks: [
      { action: "webfetch", resource: "https://ok.example/x", effect: "ask" },
      { action: "webfetch", resource: "https://bad.example/x", effect: "deny" },
    ],
  },
  {
    name: "home-style resource copied without expansion",
    raw: json([["glob", "~/notes/**", "deny"]]),
    expect: {
      type: "translated",
      permissions: native([["glob", "~/notes/**", "deny"]]),
      source: 1,
      expanded: 0,
      unverified: 0,
    },
    agent: native([["glob", "*", "ask"]]),
    v1Agent: v1([["glob", "*", "ask"]]),
    checks: [
      { action: "glob", resource: "~/notes/**", effect: "deny" },
      { action: "glob", resource: "C:/Users/x/notes/**", effect: "ask" },
    ],
  },

  // Path vocabularies. V1 file tools asked `edit` with paths relative to the git worktree root (V1
  // tool/edit.ts:104,147, write.ts:56, apply_patch.ts:208); native file tools ask with
  // FileAccess.resolve().resource, relative to the session directory or absolute outside it
  // (core/src/file-access.ts:104-125). The witnesses use a session in subdirectory `pkg` of worktree W and
  // an external file under `other`, beside W. Only "*" decides the same for every such spelling.
  {
    name: "edit star is faithful under both path vocabularies",
    raw: json([["edit", "*", "deny"]]),
    expect: { type: "translated", permissions: native([["edit", "*", "deny"]]), source: 1, expanded: 0, unverified: 0 },
    ...allowAll,
    checks: [
      { action: "edit", resource: "src/a.ts", effect: "deny", v1: { permission: "edit", pattern: "pkg/src/a.ts" } },
      { action: "edit", resource: "../README.md", effect: "deny", v1: { permission: "edit", pattern: "README.md" } },
      {
        action: "edit",
        resource: absolute("other/a.ts"),
        effect: "deny",
        v1: { permission: "edit", pattern: "../other/a.ts" },
      },
    ],
  },
  {
    name: "edit with a worktree-relative pattern is narrowed",
    raw: json([["edit", "pkg/src/*", "deny"]]),
    expect: {
      type: "translated",
      permissions: native([["edit", "*", "deny"]]),
      source: 1,
      expanded: 0,
      unverified: 0,
      narrowed: [{ reason: "edit-pattern", operation: "widened" }],
    },
    ...allowAll,
    negatives: [
      {
        label: "old literal copy weakens V1's denial in a subdirectory session",
        permissions: native([["edit", "pkg/src/*", "deny"]]),
        action: "edit",
        resource: "src/a.ts",
        effect: "allow",
        faithful: "deny",
        v1: { permission: "edit", pattern: "pkg/src/a.ts" },
      },
    ],
  },
  {
    name: "edit with an external relative pattern is narrowed",
    raw: json([["edit", "../other/*", "deny"]]),
    expect: {
      type: "translated",
      permissions: native([["edit", "*", "deny"]]),
      source: 1,
      expanded: 0,
      unverified: 0,
      narrowed: [{ reason: "edit-pattern", operation: "widened" }],
    },
    ...allowAll,
    negatives: [
      {
        label: "old literal copy weakens V1's denial for an external file",
        permissions: native([["edit", "../other/*", "deny"]]),
        action: "edit",
        resource: absolute("other/a.ts"),
        effect: "allow",
        faithful: "deny",
        v1: { permission: "edit", pattern: "../other/a.ts" },
      },
    ],
  },
  {
    name: "windows case: a stored Edit Allow pattern is dropped like edit",
    raw: json([["Edit", "src/*", "allow"]]),
    expect: windows
      ? {
          type: "translated",
          permissions: [],
          source: 1,
          expanded: 0,
          unverified: 0,
          narrowed: [{ reason: "edit-pattern", operation: "dropped" }],
        }
      : {
          type: "translated",
          permissions: native([["Edit", "src/*", "allow"]]),
          source: 1,
          expanded: 0,
          unverified: 1,
        },
  },
  // external_directory Allow rules pass through the folder-query projection in both versions' scoped()
  // (V1 permission/index.ts:221-231, native core/src/permission.ts:108-121). For the hinted bracket query
  // below V1 allows and native asks; that is shown on these evaluator surfaces only, and whether either
  // shell scanner emits such a query is unproved. Allow "*" is therefore dropped; deny and ask
  // are not projected and translate.
  {
    name: "external_directory allow star is dropped",
    raw: json([["external_directory", "*", "allow"]]),
    expect: {
      type: "translated",
      permissions: [],
      source: 1,
      expanded: 0,
      unverified: 0,
      narrowed: [{ reason: "external-directory-allow", operation: "dropped" }],
    },
    agent: native([["external_directory", "*", "ask"]]),
    v1Agent: v1([["external_directory", "*", "ask"]]),
    negatives: [
      {
        label: "a copied allow star asks where V1 allowed a hinted bracket query",
        permissions: native([["external_directory", "*", "allow"]]),
        action: "external_directory",
        resource: bracket,
        effect: "ask",
        faithful: "allow",
        v1: { permission: "external_directory", pattern: bracket },
        query: true,
        metadata: hinted(bracket),
      },
    ],
  },
  {
    name: "external_directory deny star translates and denies every query",
    raw: json([["external_directory", "*", "deny"]]),
    expect: {
      type: "translated",
      permissions: native([["external_directory", "*", "deny"]]),
      source: 1,
      expanded: 0,
      unverified: 0,
    },
    agent: native([["external_directory", "*", "allow"]]),
    v1Agent: v1([["external_directory", "*", "allow"]]),
    checks: [
      { action: "external_directory", resource: absolute("other/*"), effect: "deny", query: true },
      { action: "external_directory", resource: bracket, effect: "deny", query: true, metadata: hinted(bracket) },
    ],
    negatives: [cleared("external_directory", absolute("other/*"), "allow", "deny")],
  },
  {
    name: "external_directory ask star translates and asks for every query",
    raw: json([["external_directory", "*", "ask"]]),
    expect: {
      type: "translated",
      permissions: native([["external_directory", "*", "ask"]]),
      source: 1,
      expanded: 0,
      unverified: 0,
    },
    agent: native([["external_directory", "*", "allow"]]),
    v1Agent: v1([["external_directory", "*", "allow"]]),
    checks: [
      { action: "external_directory", resource: absolute("other/*"), effect: "ask", query: true },
      { action: "external_directory", resource: bracket, effect: "ask", query: true, metadata: hinted(bracket) },
    ],
    negatives: [cleared("external_directory", absolute("other/*"), "allow", "ask")],
  },
  {
    // V1 on Windows asked for the real directory (V1 tool/external-directory.ts:116-136 through
    // FSUtil.normalizePath/normalizePathPattern, fs-util.ts:211-228); native asks for the lexical one
    // (file-access.ts:104,122,129). Through a junction `link` -> `real` the spellings differ.
    name: "external_directory Allow with a directory pattern is dropped",
    raw: json([["external_directory", absolute("link/*"), "allow"]]),
    expect: {
      type: "translated",
      permissions: [],
      source: 1,
      expanded: 0,
      unverified: 0,
      narrowed: [{ reason: "external-directory-pattern", operation: "dropped" }],
    },
    agent: native([["external_directory", "*", "ask"]]),
    v1Agent: v1([["external_directory", "*", "ask"]]),
    negatives: [
      {
        label: "old literal copy allows the lexical junction path V1 asked about as its target",
        permissions: native([["external_directory", absolute("link/*"), "allow"]]),
        action: "external_directory",
        resource: absolute("link/*"),
        effect: "allow",
        faithful: "ask",
        v1: { permission: "external_directory", pattern: absolute("real/*") },
        query: true,
      },
    ],
  },

  // Renamed and split actions.
  {
    name: "bash with a pattern gains a shell alias at the same position",
    raw: json([["bash", "git *", "allow"]]),
    expect: {
      type: "translated",
      permissions: native([
        ["bash", "git *", "allow"],
        ["shell", "git *", "allow"],
      ]),
      source: 1,
      expanded: 1,
      unverified: 0,
    },
    agent: native([["shell", "*", "ask"]]),
    v1Agent: v1([["bash", "*", "ask"]]),
    checks: [
      { action: "shell", resource: "git status", effect: "allow", v1: { permission: "bash", pattern: "git status" } },
      { action: "shell", resource: "rm -rf x", effect: "ask", v1: { permission: "bash", pattern: "rm -rf x" } },
    ],
    negatives: [
      {
        label: "shell alias withdrawn",
        permissions: native([["bash", "git *", "allow"]]),
        action: "shell",
        resource: "git status",
        effect: "ask",
        faithful: "allow",
      },
    ],
  },
  {
    name: "windows case alias: a stored Task matched task in V1",
    raw: json([["Task", "*", "deny"]]),
    expect: windows
      ? {
          type: "translated",
          permissions: native([
            ["Task", "*", "deny"],
            ["subagent", "*", "deny"],
          ]),
          source: 1,
          expanded: 1,
          unverified: 0,
        }
      : { type: "translated", permissions: native([["Task", "*", "deny"]]), source: 1, expanded: 0, unverified: 1 },
    ...allowAll,
    checks: windows
      ? [{ action: "subagent", resource: "general", effect: "deny", v1: { permission: "task", pattern: "general" } }]
      : [],
  },
  {
    name: "windows case on a stable name stays a known literal",
    raw: json([["TodoWrite", "*", "deny"]]),
    expect: {
      type: "translated",
      permissions: native([["TodoWrite", "*", "deny"]]),
      source: 1,
      expanded: 0,
      unverified: windows ? 0 : 1,
    },
    ...allowAll,
    checks: windows ? [{ action: "todowrite", resource: "*", effect: "deny" }] : [],
  },
  {
    name: "read star fans out to the two MCP resource actions",
    raw: json([["read", "*", "deny"]]),
    expect: {
      type: "translated",
      permissions: native([
        ["read", "*", "deny"],
        ["opencode_list_mcp_resources", "*", "deny"],
        ["opencode_read_mcp_resource", "*", "deny"],
      ]),
      source: 1,
      expanded: 2,
      unverified: 0,
    },
    ...allowAll,
    checks: [
      { action: "read", resource: "src/a.ts", effect: "deny" },
      {
        action: "opencode_read_mcp_resource",
        resource: "sams:res://x",
        effect: "deny",
        v1: { permission: "read", pattern: "mcp:sams:res://x" },
      },
      {
        action: "opencode_list_mcp_resources",
        resource: "sams",
        effect: "deny",
        v1: { permission: "read", pattern: "mcp:sams:*" },
      },
    ],
    negatives: [
      {
        label: "MCP fan-out withdrawn",
        permissions: native([["read", "*", "deny"]]),
        action: "opencode_read_mcp_resource",
        resource: "sams:res://x",
        effect: "allow",
        faithful: "deny",
      },
    ],
  },

  // Inert V1 names stay inert.
  {
    name: "literal write stays write, not normalized to edit",
    raw: json([["write", "*", "deny"]]),
    expect: {
      type: "translated",
      permissions: native([["write", "*", "deny"]]),
      source: 1,
      expanded: 0,
      unverified: 0,
    },
    agent: native([["edit", "*", "allow"]]),
    v1Agent: v1([["edit", "*", "allow"]]),
    checks: [{ action: "edit", resource: "src/a.ts", effect: "allow" }],
    negatives: [
      {
        label: "config normalization write -> edit",
        permissions: native([["edit", "*", "deny"]]),
        action: "edit",
        resource: "src/a.ts",
        effect: "deny",
        faithful: "allow",
      },
    ],
  },

  // Literals outside the source-checked core names.
  {
    name: "MCP-style custom literal copied and counted unverified",
    raw: json([["sams_search", "*", "deny"]]),
    expect: {
      type: "translated",
      permissions: native([["sams_search", "*", "deny"]]),
      source: 1,
      expanded: 0,
      unverified: 1,
    },
    ...allowAll,
    checks: [{ action: "sams_search", resource: "*", effect: "deny" }],
  },
  {
    name: "opencode-prefixed custom literal is not reserved",
    raw: json([["opencode_custom_fixture", "*", "deny"]]),
    expect: {
      type: "translated",
      permissions: native([["opencode_custom_fixture", "*", "deny"]]),
      source: 1,
      expanded: 0,
      unverified: 1,
    },
    ...allowAll,
    checks: [{ action: "opencode_custom_fixture", resource: "*", effect: "deny" }],
  },
  {
    name: "unrecognized rule keys are counted, never projected",
    raw: '[{"permission":"todowrite","pattern":"*","action":"deny","secret_canary_k7":"CANARY-VALUE-91c2"}]',
    expect: {
      type: "translated",
      permissions: native([["todowrite", "*", "deny"]]),
      source: 1,
      expanded: 0,
      unverified: 0,
      omitted: 1,
    },
    secrets: ["secret_canary_k7", "CANARY-VALUE-91c2"],
  },

  // Fatal malformed inputs and content-free narrowing of valid unsupported rules.
  { name: "unparseable text", raw: "[{", expect: { type: "refused", refusals: [{ reason: "malformed-json" }] } },
  {
    name: "json object, not an array",
    raw: '{"permission":"task"}',
    expect: { type: "refused", refusals: [{ reason: "malformed-ruleset" }] },
  },
  { name: "non-string scalar", raw: 42, expect: { type: "refused", refusals: [{ reason: "malformed-ruleset" }] } },
  {
    name: "malformed elements are indexed without echoing them",
    raw: '[{"permission":"task","pattern":"*","action":"maybe"},{"permission":"todowrite","pattern":"*","action":"deny"},{"pattern":"*","action":"secret-canary-m3"}]',
    expect: {
      type: "refused",
      refusals: [
        { reason: "malformed-rule", index: 0 },
        { reason: "malformed-rule", index: 2 },
      ],
    },
    secrets: ["secret-canary-m3", "maybe"],
  },
  {
    name: "a malformed rule remains fatal beside a narrowable rule",
    raw: '[{"permission":"s*","pattern":"*","action":"deny"},{"pattern":"*"}]',
    expect: { type: "refused", refusals: [{ reason: "malformed-rule", index: 1 }] },
  },
  {
    name: "action globs are narrowed with all protected aliases",
    raw: json([
      ["*", "*", "deny"],
      ["s*", "*", "deny"],
      ["todo?rite", "*", "deny"],
    ]),
    expect: {
      type: "translated",
      permissions: native([
        ["*", "*", "deny"],
        ["shell", "*", "deny"],
        ["subagent", "*", "deny"],
        ["opencode_list_mcp_resources", "*", "deny"],
        ["opencode_read_mcp_resource", "*", "deny"],
        ["s*", "*", "deny"],
        ["todo?rite", "*", "deny"],
      ]),
      source: 3,
      expanded: 4,
      unverified: 0,
      narrowed: [0, 1, 2].map(() => ({ reason: "action-glob" as const, operation: "widened" as const })),
    },
  },
  {
    name: "one unsupported rule no longer refuses the whole value",
    raw: json([
      ["task", "*", "deny"],
      ["s*", "*", "deny"],
    ]),
    expect: {
      type: "translated",
      permissions: native([
        ["task", "*", "deny"],
        ["subagent", "*", "deny"],
        ["s*", "*", "deny"],
      ]),
      source: 2,
      expanded: 1,
      unverified: 0,
      narrowed: [{ reason: "action-glob", operation: "widened" }],
    },
  },
  {
    name: "read with a non-star pattern is narrowed",
    raw: json([["read", "src/*", "deny"]]),
    expect: {
      type: "translated",
      permissions: native([
        ["read", "*", "deny"],
        ["opencode_list_mcp_resources", "*", "deny"],
        ["opencode_read_mcp_resource", "*", "deny"],
      ]),
      source: 1,
      expanded: 2,
      unverified: 0,
      narrowed: [{ reason: "read-pattern", operation: "widened" }],
    },
  },
  {
    name: "skill with a non-star pattern is narrowed",
    raw: json([["skill", "pdf", "deny"]]),
    expect: {
      type: "translated",
      permissions: native([["skill", "*", "deny"]]),
      source: 1,
      expanded: 0,
      unverified: 0,
      narrowed: [{ reason: "skill-pattern", operation: "widened" }],
    },
  },
  {
    name: "renamed or gated native names are dropped as v1-inert",
    raw: json([
      ["shell", "*", "deny"],
      ["subagent", "*", "deny"],
      ["execute", "*", "deny"],
      ["opencode_list_mcp_resources", "*", "deny"],
      ["opencode_read_mcp_resource", "*", "deny"],
    ]),
    expect: {
      type: "translated",
      permissions: [],
      source: 5,
      expanded: 0,
      unverified: 0,
      narrowed: [0, 1, 2, 3, 4].map(() => ({ reason: "native-reserved" as const, operation: "dropped" as const })),
    },
    agent: native([["shell", "*", "allow"]]),
    negatives: [
      {
        // V1's shell tool asked `bash`, so a V1 `shell` rule named no request and the agent decided; a literal
        // copy would newly deny the native shell tool.
        label: "copying the inert V1 literal shell",
        permissions: native([["shell", "*", "deny"]]),
        action: "shell",
        resource: "ls",
        effect: "deny",
        faithful: "allow",
      },
    ],
  },
  ...(windows
    ? [
        {
          name: "windows case on a reserved name is dropped",
          raw: json([["Shell", "*", "deny"]]),
          expect: {
            type: "translated" as const,
            permissions: [],
            source: 1,
            expanded: 0,
            unverified: 0,
            narrowed: [{ reason: "native-reserved" as const, operation: "dropped" as const }],
          },
        },
      ]
    : []),
]

export const scopedControls: ReadonlyArray<ScopedControl> = [
  {
    name: "folder Allow covers a folder within it",
    agent: [["*", "*", "ask"]],
    rules: [["external_directory", absolute("other/*"), "allow"]],
    action: "external_directory",
    resource: absolute("other/sub/*"),
    scoped: "allow",
    plain: "allow",
  },
  {
    name: "folder Allow covers the folder itself",
    agent: [["*", "*", "ask"]],
    rules: [["external_directory", absolute("other/*"), "allow"]],
    action: "external_directory",
    resource: absolute("other/*"),
    scoped: "allow",
    plain: "allow",
  },
  {
    name: "a narrow ? Allow does not approve a folder query",
    agent: [["*", "*", "ask"]],
    rules: [["external_directory", absolute("other/?"), "allow"]],
    action: "external_directory",
    resource: absolute("other/*"),
    scoped: "ask",
    plain: "allow",
  },
  {
    name: "a ? Allow does not approve a hinted * query",
    agent: [["*", "*", "ask"]],
    rules: [["external_directory", absolute("other/a?c"), "allow"]],
    action: "external_directory",
    resource: absolute("other/a*c"),
    metadata: hinted(absolute("other/a*c")),
    scoped: "ask",
    plain: "allow",
  },
  {
    // Known evaluator difference, not translation: native leaves a bracket class containing / or \ unprojected
    // (core/src/util/wildcard.ts:8-9) and then declines the Allow; V1 projected any class (V1
    // permission/path-scope.ts:44). Native asks where V1 allowed; it is never more permissive.
    name: "a hinted query with a slash inside a bracket class",
    agent: [["*", "*", "ask"]],
    rules: [["external_directory", "*", "allow"]],
    action: "external_directory",
    resource: bracket,
    metadata: hinted(bracket),
    scoped: "ask",
    plain: "allow",
    v1Scoped: "allow",
  },
]
