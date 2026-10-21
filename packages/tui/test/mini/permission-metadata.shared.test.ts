// ACF CP-ocp-057 T-3: the `opencode run` footer prints the fallback's metadata lines, in normal and mono mode.
import { describe, expect, test } from "bun:test"
import { permissionInfo } from "../../src/mini/permission.shared"
import type { MiniPermissionRequest } from "../../src/mini/types"

function req(metadata: MiniPermissionRequest["metadata"]): MiniPermissionRequest {
  return {
    id: "perm-1",
    sessionID: "session-1",
    action: "acf_consent_fixture",
    resources: ["acf_consent_fixture:c1"],
    metadata,
    save: ["acf_consent_fixture:c1"],
  }
}

describe("run permission footer: request metadata", () => {
  test("normal mode prints reason, rows and notices as plain lines", () => {
    expect(
      permissionInfo(req({ reason: "Delete one row", operation: "DELETE", query: "DELETE FROM t" })),
    ).toMatchObject({
      icon: "⚙",
      title: "Call tool acf_consent_fixture",
      lines: ["Delete one row", "operation: DELETE", "query: DELETE FROM t"],
    })
  })

  test("mono mode leaves ordinary label: value lines unchanged", () => {
    const out = permissionInfo(req({ reason: "Delete one row", operation: "DELETE" }), undefined, true)
    expect(out.icon).toBe("*")
    expect(out.lines).toEqual(["Delete one row", "operation: DELETE"])
  })

  test("mono mode replaces a leading glyph it knows, as it does for every footer line", () => {
    const out = permissionInfo(req({ reason: "→ move the file", target: "a.txt" }), undefined, true)
    expect(out.lines).toEqual(["-> move the file", "target: a.txt"])
  })

  test("empty metadata keeps the Tool line in both modes", () => {
    expect(permissionInfo(req({})).lines).toEqual(["Tool: acf_consent_fixture"])
    expect(permissionInfo(req({}), undefined, true).lines).toEqual(["Tool: acf_consent_fixture"])
  })
})
