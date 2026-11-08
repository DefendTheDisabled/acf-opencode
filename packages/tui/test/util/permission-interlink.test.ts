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
    // Controls: a loaded call renders as today, and a loaded call that gave no agent keeps today's fallback.
    const loaded = permissionPresentation({
      action: "subagent",
      resources: ["worker"],
      input: { agent: "explore", description: "Find the seam" },
    })
    expect(loaded).toEqual({ icon: "#", title: "Explore Subagent", lines: ["◉ Find the seam"] })
    expect(permissionPresentation({ action: "subagent", resources: ["worker"] }).title).toBe("General Subagent")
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
      resources: ["worker"],
      metadata: {},
      save: [],
      ...input,
    })
    const source = { type: "tool" as const, messageID: "msg_1", id: "call_1" }
    expect(permissionInfo(request({ source })).lines).toEqual([DETAILS_NOT_LOADED])
    expect(permissionInfo(request({ source })).title).toBe("Worker Subagent")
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
