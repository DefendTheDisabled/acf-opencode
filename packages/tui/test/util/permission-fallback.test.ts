// ACF CP-ocp-057 T-2: the shared presentation function's fallback (plugin and MCP tools) shows the
// request's own metadata in v1 CP-004's layout, and is unchanged when there is none.
import { describe, expect, test } from "bun:test"
import { permissionPresentation } from "../../src/util/permission"

// The keys and value types SAMS's maintenance gate sends (state-model/sams/src/plugin/tools.ts: every
// value a string; params, write_tables and affected_entry_ids already JSON text).
const sams = {
  reason: "Remove the duplicate entry left by the failed merge",
  operation: "DELETE",
  target_table: "state_entries",
  expected_rows: "1",
  query: "DELETE FROM state_entries WHERE id = ?",
  params: "[1742]",
  write_tables: '["state_entries"]',
  affected_entry_ids: '["opencode-pr:1742"]',
}

describe("permission fallback (plugin and MCP tools)", () => {
  test("SAMS-shaped metadata: reason, safety slots in order, then extras in insertion order", () => {
    // Inserted out of slot order on purpose: the formatter orders the safety slots.
    const out = permissionPresentation({
      action: "sams_sql:maintenance",
      resources: ["sams_sql:maintenance:ses_x"],
      metadata: {
        params: sams.params,
        query: sams.query,
        reason: sams.reason,
        expected_rows: sams.expected_rows,
        write_tables: sams.write_tables,
        target_table: sams.target_table,
        affected_entry_ids: sams.affected_entry_ids,
        operation: sams.operation,
      },
    })
    expect(out.icon).toBe("⚙")
    expect(out.title).toBe("Call tool sams_sql:maintenance")
    expect(out.lines).toEqual([
      "Remove the duplicate entry left by the failed merge",
      "operation: DELETE",
      "target_table: state_entries",
      "expected_rows: 1",
      "query: DELETE FROM state_entries WHERE id = ?",
      "params: [1742]",
      'write_tables: ["state_entries"]',
      'affected_entry_ids: ["opencode-pr:1742"]',
    ])
    expect(out.metadata?.reason).toBe(sams.reason)
    expect(out.metadata?.rows.map((row) => row.label)).toEqual([
      "operation",
      "target_table",
      "expected_rows",
      "query",
      "params",
      "write_tables",
      "affected_entry_ids",
    ])
  })

  test("empty or absent metadata keeps today's whole object, with no metadata field", () => {
    const expected = { icon: "⚙", title: "Call tool compress", lines: ["Tool: compress"] }
    expect(permissionPresentation({ action: "compress", resources: ["*"], metadata: {} })).toStrictEqual(expected)
    expect(permissionPresentation({ action: "compress", resources: ["*"] })).toStrictEqual(expected)
  })

  test("only the request's own metadata is consent text, not the running tool's progress metadata", () => {
    expect(
      permissionPresentation({
        action: "acf_consent_fixture",
        resources: [],
        metadata: {},
        toolMetadata: { reason: "progress text", query: "SELECT 1" },
      }),
    ).toStrictEqual({ icon: "⚙", title: "Call tool acf_consent_fixture", lines: ["Tool: acf_consent_fixture"] })
  })

  test("MCP shape { input }: missing-reason notice, then the input as one JSON row", () => {
    const out = permissionPresentation({ action: "docs_search", resources: [], metadata: { input: { query: "x" } } })
    expect(out.lines).toEqual(["(no reason provided)", 'input: {"query":"x"}'])
    expect(out.metadata?.reasonMissing).toBe(true)
  })

  test("hostile values arrive escaped in the plain-text lines the mini footer prints", () => {
    const out = permissionPresentation({
      action: "acf_consent_fixture",
      resources: [],
      metadata: { reason: "ok", query: "SELECT 1\x1b[2J; -- \u202edrop" },
    })
    expect(out.lines).toEqual(["ok", "query: SELECT 1\\x1b[2J; -- \\u202edrop"])
  })

  test("notices follow the rows", () => {
    const metadata: Record<string, unknown> = { reason: "many" }
    for (let i = 0; i < 45; i += 1) metadata[`k${i}`] = i
    const out = permissionPresentation({ action: "acf_consent_fixture", resources: [], metadata })
    expect(out.lines[0]).toBe("many")
    expect(out.lines.at(-1)).toBe("+5 more fields")
    expect(out.lines).toHaveLength(1 + 40 + 1)
  })

  test("built-in screens are untouched by request metadata", () => {
    expect(
      permissionPresentation({
        action: "webfetch",
        resources: [],
        metadata: { url: "https://example.com", reason: "x" },
      }),
    ).toStrictEqual({ icon: "%", title: "WebFetch https://example.com", lines: ["URL: https://example.com"] })
  })
})
