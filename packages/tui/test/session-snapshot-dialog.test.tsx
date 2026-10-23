import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

test.each([false, true])(
  "message-action undo changes the composer only after successful admission (%s)",
  async (success) => {
    const id = `ses_snapshot_dialog_${crypto.randomUUID()}`
    const session = {
      id,
      title: "Snapshot undo",
      projectID: "proj_test",
      location: { directory },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 0, updated: 0 },
    }
    const requested = Promise.withResolvers<void>()
    const response = Promise.withResolvers<Response>()
    const staged = { messageID: "msg_boundary", restoreFiles: [], files: [] }
    await using setup = await createAppFixture({
      width: 100,
      height: 30,
      config: { animations: false, tabs: { enabled: false } },
      args: { sessionID: id },
      fetch: (url) => {
        if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
        if (url.pathname === `/api/session/${id}`) return json({ data: session })
        if (url.pathname === `/api/session/${id}/inbox`) return json({ data: [] })
        if (url.pathname === `/api/session/${id}/message`)
          return json({
            data: [{ id: "msg_boundary", type: "user", text: "Earlier input", time: { created: 1 } }],
            cursor: {},
          })
        if (url.pathname === `/api/session/${id}/revert/stage`) {
          requested.resolve()
          return response.promise
        }
      },
    })
    await setup.ready
    try {
      await setup.waitForFrame((frame) => frame.includes("Earlier input"))
      await setup.mockInput.typeText("Keep this draft")
      await setup.waitForFrame(() => setup.renderer.currentFocusedEditor?.plainText === "Keep this draft")
      const editor = setup.renderer.currentFocusedEditor
      const click = async (text: string) => {
        const frame = await setup.waitForFrame((value) => value.includes(text))
        const lines = frame.split("\n")
        const row = lines.findIndex((line) => line.includes(text))
        await setup.mockMouse.click(lines[row]!.indexOf(text) + 2, row)
      }
      await click("Earlier input")
      await click("Revert")
      await requested.promise
      await setup.waitForVisualIdle({ quietFrames: 1 })
      expect(editor?.plainText).toBe("Keep this draft")
      response.resolve(
        success
          ? json({ data: staged })
          : json(
              {
                _tag: "SnapshotRefusalError",
                reason: "incomplete_coverage",
                sessionID: id,
                message:
                  "Undo refused: Snapshot coverage is incomplete or cannot be verified in the selected range. No files or messages were changed.",
              },
              { status: 409 },
            ),
      )
      if (success) await setup.waitForFrame(() => editor?.plainText === "Earlier input")
      if (!success) await setup.waitForFrame((frame) => frame.includes("Undo refused"))
      expect(editor?.plainText).toBe(success ? "Earlier input" : "Keep this draft")
    } finally {
      response.resolve(json({ data: staged }))
    }
  },
)
