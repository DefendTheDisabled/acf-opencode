// ACF CP-ocp-104 §2.4: questions whose tool call is not loaded (review B-07), native Interlink's two asks, and the
// auto-accept exclusion of the exchange-limit question (review B-05).
import { describe, expect, test } from "bun:test"
import {
  DETAILS_NOT_LOADED,
  permissionAutoAnswered,
  permissionPresentation,
  type PermissionPresentationInput,
} from "../../src/util/permission"
import { permissionInfo } from "../../src/mini/permission.shared"
import type { MiniPermissionRequest } from "../../src/mini/types"
import { canonicalToolPart } from "../mini/fixture/tool-part"

const absent = (input: Omit<PermissionPresentationInput, "sourceAbsent">) =>
  permissionPresentation({ ...input, sourceAbsent: true })

describe("a question whose tool call is not loaded", () => {
  test("a subagent ask names the agent the request carries, never an assumed default", () => {
    // Today's root-view rendering of a child's ask whose part is not loaded showed "General Subagent".
    expect(absent({ action: "subagent", resources: ["worker"] })).toEqual({
      icon: "#",
      title: "Worker Subagent",
      lines: [],
      incomplete: DETAILS_NOT_LOADED,
    })
    expect(absent({ action: "task", resources: [] })).toMatchObject({
      title: "Subagent",
      incomplete: DETAILS_NOT_LOADED,
    })
    // Controls: a loaded call renders as today (native Core asks on the agent the call names, so the two agree), and a
    // loaded call that gave no agent keeps today's fallback.
    const loaded = permissionPresentation({
      action: "subagent",
      resources: ["explore"],
      input: { agent: "explore", description: "Find the seam" },
    })
    expect(loaded).toEqual({ icon: "#", title: "Explore Subagent", lines: ["◉ Find the seam"] })
    expect(permissionPresentation({ action: "subagent", resources: ["worker"] }).title).toBe("General Subagent")
  })

  // Row 4 (a6fee87a §6.1): with role profiles on, a call naming an old agent ID is asked about as its role. The title
  // names the agent the ask is for, the request's resource, not the literal ID the call typed.
  test("row 4: a superseded agent ID's subagent ask names its role", () => {
    const superseded = permissionPresentation({
      action: "subagent",
      resources: ["associate"],
      input: { agent: "associate-opus", description: "Review the diff" },
    })
    expect(superseded).toEqual({ icon: "#", title: "Associate Subagent", lines: ["◉ Review the diff"] })
    // Confusable negative: the same call with the old ID as its resource keeps the old ID.
    expect(
      permissionPresentation({
        action: "subagent",
        resources: ["associate-opus"],
        input: { agent: "associate-opus", description: "Review the diff" },
      }).title,
    ).toBe("Associate-Opus Subagent")
  })

  test("an lsp ask invents no operation; a shell ask lists what the request names", () => {
    expect(absent({ action: "lsp", resources: ["src/a.ts"] })).toMatchObject({
      title: "LSP",
      lines: ["- src/a.ts"],
      incomplete: DETAILS_NOT_LOADED,
    })
    expect(permissionPresentation({ action: "lsp", resources: [], input: { path: "src/a.ts" } }).title).toBe(
      "LSP request src/a.ts",
    )
    expect(absent({ action: "shell", resources: ["git status", "git push *"] })).toMatchObject({
      title: "Shell command",
      lines: ["- git status", "- git push *"],
      incomplete: DETAILS_NOT_LOADED,
    })
  })

  test("every resource is shown once, and a webfetch falls back to the URL the request names", () => {
    // read already titles its resource; the second is listed, not repeated.
    expect(absent({ action: "read", resources: ["a.txt", "b.txt"] })).toMatchObject({
      title: "Read a.txt",
      lines: ["Path: a.txt", "- b.txt"],
    })
    expect(absent({ action: "webfetch", resources: ["https://example.com/x"] })).toMatchObject({
      title: "WebFetch https://example.com/x",
      lines: ["URL: https://example.com/x"],
      incomplete: DETAILS_NOT_LOADED,
    })
  })

  // B4 audit B4-01: the request's own metadata is the only account of a call this client has not loaded.
  test("audit B4-01: an unloaded native grep keeps the request's scope metadata", () => {
    const value = absent({
      action: "grep",
      resources: ["needle"],
      metadata: { root: ".", path: "private-root", include: "*.case", literal: true },
    })
    expect(JSON.stringify(value)).toContain("private-root")
    expect(JSON.stringify(value)).toContain("*.case")
    // What native grep sends (core/src/tool/plugin/grep.ts): the reserved path row first, then the rest in order.
    expect(value).toEqual({
      icon: "✱",
      title: 'Grep "needle"',
      lines: ["Pattern: needle", "path: private-root", "root: .", "include: *.case", "literal: true"],
      incomplete: DETAILS_NOT_LOADED,
    })
  })

  test("every native branch with request metadata shows the keys its body does not", () => {
    // glob sends root, path and limit; an absent key (undefined before JSON) is never shown as a value.
    expect(
      absent({
        action: "glob",
        resources: ["**/*.ts"],
        metadata: { root: "src", path: "src", limit: 50, caseSensitive: undefined },
      }).lines,
    ).toEqual(["Pattern: **/*.ts", "path: src", "root: src", "limit: 50"])
    // webfetch sends its whole input; the URL it already shows is not repeated.
    expect(
      absent({
        action: "webfetch",
        resources: ["https://example.com/x"],
        metadata: { url: "https://example.com/x", format: "markdown", timeout: 30 },
      }).lines,
    ).toEqual(["URL: https://example.com/x", "format: markdown", "timeout: 30"])
    // websearch sends its whole input; its query is the title.
    expect(
      absent({ action: "websearch", resources: ["opencode"], metadata: { query: "opencode", numResults: 8 } }),
    ).toMatchObject({ title: 'Web Search "opencode"', lines: ["Query: opencode", "numResults: 8"] })
    // A request reason leads its rows, as in the plugin fallback.
    expect(absent({ action: "read", resources: ["a.txt"], metadata: { reason: "Check the config" } }).lines).toEqual([
      "Path: a.txt",
      "Check the config",
    ])
  })

  test("a loaded call renders as today: no request metadata rows and no notice", () => {
    const input = {
      action: "grep",
      resources: ["needle"],
      metadata: { root: ".", path: "private-root", include: "*.case", literal: true },
      input: { pattern: "needle", path: "private-root" },
    }
    expect(permissionPresentation(input)).toEqual({ icon: "✱", title: 'Grep "needle"', lines: ["Pattern: needle"] })
    expect(
      permissionPresentation({
        ...input,
        action: "webfetch",
        resources: ["https://e.x"],
        input: { url: "https://e.x" },
      }),
    ).toEqual({ icon: "%", title: "WebFetch https://e.x", lines: ["URL: https://e.x"] })
  })

  // B4 audit B4-02: coverage is by identity, not by the resource appearing somewhere in the text.
  test("audit B4-02: one resource is not consent for its substring", () => {
    const value = absent({ action: "read", resources: ["data.txt", "a.txt"] })
    expect(value.lines).toContain("- a.txt")
    expect(value.lines).toEqual(["Path: data.txt", "- a.txt"])
    // Case differs, so the identity differs: both are shown.
    expect(absent({ action: "read", resources: ["A.txt", "a.txt"] }).lines).toEqual(["Path: A.txt", "- a.txt"])
  })

  test("audit B4-02/L1: loaded and unloaded patches list every requested file; the preview stays the first diff", () => {
    const first = "--- first.txt\n+++ first.txt\n@@ -1 +1 @@\n-old\n+new\n"
    const second = "--- second.txt\n+++ second.txt\n@@ -1 +1 @@\n-before\n+after\n"
    // Model the patch request's resource list independently of the preview metadata.
    const input = {
      action: "edit",
      resources: ["first.txt", "second.txt"],
      metadata: {
        filepath: "first.txt, second.txt",
        diff: first + second,
        files: [{ file: "first.txt", patch: first }],
      },
    }
    const expected = {
      icon: "→",
      title: "Edit first.txt",
      lines: ["Also changes (diff not shown):", "- second.txt"],
      diff: first,
      file: "first.txt",
    }
    // The permission's resource list still shows the second file if there is no matching per-file diff metadata.
    expect(absent(input)).toEqual({ ...expected, incomplete: DETAILS_NOT_LOADED })
    expect(permissionPresentation({ ...input, input: { patchText: "*** Begin Patch\n*** End Patch" } })).toEqual(expected)
    // One file: nothing more to list, including when the raw tool input spells it differently.
    expect(absent({ action: "edit", resources: ["first.txt"], metadata: { files: [{ patch: first }] } }).lines).toEqual(
      [],
    )
    expect(
      permissionPresentation({ action: "edit", resources: ["first.txt"], input: { path: "dir/first.txt" } }).lines,
    ).toEqual([])
    expect(permissionPresentation({ ...input, metadata: { diff: first + second } }).lines).toEqual([
      "Also changes:",
      "- second.txt",
    ])
  })

  test("a body that never reads the call's input is unchanged and carries no notice", () => {
    for (const input of [
      { action: "external_directory", resources: ["C:/outside/*"] },
      { action: "doom_loop", resources: [] },
      { action: "mcp_query", resources: [], metadata: { reason: "Count rows" } },
      { action: "interlink", resources: ["principal"], metadata: { kind: "task", target: "principal:opus@p:ses_1" } },
    ])
      expect(absent(input)).toEqual(permissionPresentation(input))
  })

  test("the mini footer leads with the notice only when the request's call is not joined to it", () => {
    const request = (input: Partial<MiniPermissionRequest>): MiniPermissionRequest => ({
      id: "per_1",
      sessionID: "ses_1",
      action: "subagent",
      resources: ["explore"],
      metadata: {},
      save: [],
      ...input,
    })
    const source = { type: "tool" as const, messageID: "msg_1", id: "call_1" }
    expect(permissionInfo(request({ source })).lines).toEqual([DETAILS_NOT_LOADED])
    expect(permissionInfo(request({ source })).title).toBe("Explore Subagent")
    const tool = canonicalToolPart(
      "subagent",
      { status: "running", input: { agent: "explore" }, metadata: {} },
      "call_1",
    )
    expect(permissionInfo(request({ source, tool })).lines).toEqual([])
    expect(permissionInfo(request({ source, tool })).title).toBe("Explore Subagent")
    // No source named: nothing to load, no notice.
    expect(permissionInfo(request({})).lines).toEqual([])
  })
})

describe("native Interlink asks", () => {
  test("a contact ask shows the target the harness formatted, the kind and the rule resources", () => {
    expect(
      permissionPresentation({
        action: "interlink",
        resources: ["principal", "principal#opus"],
        metadata: { kind: "task", target: "principal:opus-5-5@opencode-pr:ses_target" },
      }),
    ).toEqual({
      icon: "⇄",
      title: "Contact principal:opus-5-5@opencode-pr:ses_target",
      lines: ["Sends: task", "- principal", "- principal#opus"],
    })
    // A request without the harness field still names what it is about.
    expect(permissionPresentation({ action: "interlink", resources: ["principal"] }).title).toBe("Contact principal")
  })

  test("the exchange-limit question shows the pair, the count since when, the last three first lines and the wait", () => {
    const since = new Date(2026, 10, 7, 21, 5).getTime()
    const presented = permissionPresentation({
      action: "interlink_reset",
      resources: ["principal"],
      metadata: {
        interlink_reset: {
          pair: ["ses_a", "ses_b"],
          count: 100,
          limit: 100,
          since,
          sender: "ses_a",
          recent: [
            { id: "1", kind: "message", from: "ses_a", at: since, first: "oldest, not shown" },
            { id: "2", kind: "message", from: "ses_b", at: since, first: "Second" },
            { id: "3", kind: "task", from: "ses_a", at: since, first: "Third" },
            { id: "4", kind: "message", from: "ses_b", at: since, first: "" },
          ],
        },
      },
    })
    expect(presented.title).toBe("Reset the Interlink exchange limit")
    expect(presented.lines[0]).toBe("Between ses_a and ses_b")
    expect(presented.lines[1]).toStartWith("100 of 100 exchanges since ")
    expect(presented.lines.slice(2)).toEqual([
      "← message: Second",
      "→ task: Third",
      "← message: (no text)",
      "The sender waits for your answer.",
    ])
  })

  test("harness fields are shown as consent text: control characters stay visible", () => {
    const presented = permissionPresentation({
      action: "interlink_reset",
      resources: [],
      metadata: {
        interlink_reset: {
          pair: ["ses_a", "ses_b"],
          sender: "ses_a",
          recent: [{ kind: "message", from: "ses_b", first: "look\u001b[2Jhere\u202e" }],
        },
      },
    })
    expect(presented.lines).toContain("← message: look\\x1b[2Jhere\\u202e")
    expect(permissionPresentation({ action: "interlink", resources: [], metadata: { target: "x\u0007y" } }).title).toBe(
      "Contact x\\x07y",
    )
  })

  test("only the exchange-limit question is withheld from auto-accept", () => {
    expect(permissionAutoAnswered("interlink_reset")).toBe(false)
    for (const action of ["interlink", "shell", "edit", "subagent", "external_directory", "mcp_query"])
      expect(permissionAutoAnswered(action)).toBe(true)
  })
})
