/** @jsxImportSource @opentui/solid */
// ACF CP-ocp-104 2.4, mini footer (B4 audit B4-02): an edit the footer has not joined to its tool call is shown from
// the request alone. The footer draws its diff, so the notice and the request's other files are drawn above it; a
// loaded edit has no lines and draws exactly its diff.
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { RunPermissionBody } from "../../src/mini/footer.permission"
import { RUN_THEME_FALLBACK } from "../../src/mini/theme"
import type { MiniPermissionRequest } from "../../src/mini/types"
import { DETAILS_NOT_LOADED } from "../../src/util/permission"
import { canonicalToolPart } from "./fixture/tool-part"

const first = "--- first.txt\n+++ first.txt\n@@ -1 +1 @@\n-old\n+new\n"
const second = "--- second.txt\n+++ second.txt\n@@ -1 +1 @@\n-before\n+after\n"

function request(input: Partial<MiniPermissionRequest> = {}): MiniPermissionRequest {
  return {
    id: "per_patch",
    sessionID: "ses_patch",
    action: "edit",
    resources: ["first.txt", "second.txt"],
    save: ["*"],
    source: { type: "tool", messageID: "msg_patch", id: "call_patch" },
    metadata: {
      filepath: "first.txt, second.txt",
      diff: first + second,
      files: [
        { path: "first.txt", patch: first },
        { path: "second.txt", patch: second },
      ],
    },
    ...input,
  }
}

async function frame(input: MiniPermissionRequest) {
  const app = await testRender(
    () => (
      <RunPermissionBody
        request={input}
        theme={RUN_THEME_FALLBACK.footer}
        block={RUN_THEME_FALLBACK.block}
        onReply={() => undefined}
      />
    ),
    { width: 100, height: 24, kittyKeyboard: true },
  )
  await app.renderOnce()
  await Bun.sleep(0)
  await app.renderOnce()
  await app.renderOnce()
  const text = app.captureCharFrame()
  app.renderer.destroy()
  return text
}

test("an unloaded edit shows the notice and every file above its diff", async () => {
  const text = await frame(request())
  expect(text).toContain(DETAILS_NOT_LOADED)
  expect(text).toContain("Also changes (diff not shown):")
  expect(text).toContain("- second.txt")
  expect(text).toContain("new")
  expect(text.indexOf("- second.txt")).toBeLessThan(text.indexOf("new"))
})

test("a loaded edit draws its diff alone, as before", async () => {
  const tool = canonicalToolPart(
    "edit",
    { status: "running", input: { path: "first.txt" }, metadata: {} },
    "call_patch",
  )
  const text = await frame(request({ resources: ["first.txt"], metadata: { files: [{ patch: first }] }, tool }))
  expect(text).not.toContain(DETAILS_NOT_LOADED)
  expect(text).not.toContain("Also changes")
  expect(text).toContain("new")
})
