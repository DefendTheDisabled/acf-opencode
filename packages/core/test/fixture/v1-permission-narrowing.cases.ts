// Synthetic rules and counterpart requests shared with the actual-V1-source calibration, no corpus data.
export type Row = readonly [string, string, "allow" | "ask" | "deny"]
const effects = ["allow", "ask", "deny"] as const
export const policies: ReadonlyArray<ReadonlyArray<Row>> = [
  ...["ta*", "ba*", "re*", "*", "s*", "edit*", "external_*", "skill*"].flatMap((action) =>
    effects.flatMap((effect) => ["private/*", "*"].map((pattern): Row[] => [[action, pattern, effect]])),
  ),
  ...["read", "edit", "external_directory", "skill"].flatMap((action) =>
    effects.map((effect): Row[] => [[action, "private/*", effect]]),
  ),
  ...effects.flatMap((effect): Row[][] => [
    [["read", "pkg/src/*", effect]],
    [["read", "mcp:fixture:*", effect]],
    [["edit", "../other/*", effect]],
    [["external_directory", "C:/fixture/real/*", effect]],
    [["skill", "pdf", effect]],
  ]),
  ...["shell", "subagent", "execute", "opencode_list_mcp_resources", "opencode_read_mcp_resource"].flatMap((action) =>
    effects.map((effect): Row[] => [[action, "*", effect]]),
  ),
  [["external_directory", "*", "allow"]],
  [
    ["read", "*", "deny"],
    ["read", "private/*", "ask"],
  ],
  [
    ["read", "private/*", "ask"],
    ["read", "*", "allow"],
  ],
  [
    ["task", "*", "deny"],
    ["ta*", "*", "ask"],
  ],
  [
    ["ta*", "*", "ask"],
    ["task", "*", "allow"],
  ],
  [
    ["webfetch", "*", "deny"],
    ["webfetch", "https://example.test/*", "allow"],
  ],
]
export const requests = [
  ...[
    ["read", "read"],
    ["read", "opencode_list_mcp_resources"],
    ["read", "opencode_read_mcp_resource"],
    ["bash", "shell"],
    ["task", "subagent"],
    ["edit", "edit"],
    ["external_directory", "external_directory"],
    ["skill", "skill"],
    ["webfetch", "webfetch"],
    ["todowrite", "todowrite"],
    ["task_helper", "task_helper"],
  ].flatMap(([before, after]) =>
    ["public.txt", "private/a.txt", "*", "https://example.test/a"].map((resource) => ({
      before,
      after,
      oldresource: resource,
      resource,
    })),
  ),
  { before: "read", after: "read", oldresource: "pkg/src/a.ts", resource: "src/a.ts" },
  { before: "edit", after: "edit", oldresource: "../other/a.ts", resource: "C:/fixture/other/a.ts" },
  {
    before: "external_directory",
    after: "external_directory",
    oldresource: "C:/fixture/real/*",
    resource: "C:/fixture/link/*",
  },
  { before: "skill", after: "skill", oldresource: "pdf", resource: "fixture/pdf" },
  {
    before: "read",
    after: "opencode_read_mcp_resource",
    oldresource: "mcp:fixture:res://x",
    resource: "fixture:res://x",
  },
]
