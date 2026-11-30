import { expect, spyOn, test } from "bun:test"
import path from "node:path"
import * as Open from "@opencode/util/open"
import { planReveal, platform } from "../src/ui/reveal"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { fakeFiles, fixturePath } from "./fixture/fake-files"
import { waitForHighlightedFrame } from "./fixture/frame"
import { directory, json } from "./fixture/tui-client"

// The whole route: transcript text and Markdown links in a running app reach the file manager, and nothing else does.
test("clicking a path or a local link in an assistant message shows it in the file manager", async () => {
  await using state = await tmpdir()
  // Paths this test controls, so what is drawn does not depend on the temp folder. A folder name starts with "_" on
  // purpose: outside code formatting, a table cell reads "\_" as an escape.
  const folder = fixturePath("app", "_out dir")
  const file = path.join(folder, "report final.md")
  const log = path.join(folder, "run.log")
  const sheet = path.join(folder, "table.csv")
  using _files = fakeFiles({ files: [file, log, sheet], folders: [folder] })
  const session = {
    id: "ses_paths",
    title: "Paths fixture",
    projectID: "project",
    location: { directory },
    agent: "build",
    model: { providerID: "fixture", id: "model" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 2 },
  }
  const href = process.platform === "win32" ? `file:///${file.replaceAll("\\", "/")}` : `file://${file}`
  const text = [
    `Wrote \`${file}\` for you.`,
    "",
    `Read [the notes](<${href}>) or [the guide](https://example.com/guide).`,
    "",
    "| Data | Where |",
    "| --- | --- |",
    `| sheet | \`${sheet}\` |`,
  ].join("\n")
  const spawn = Bun.spawn
  const reveals: string[][] = []
  const expected = planReveal(file, platform())!.cmd
  const expectedLog = planReveal(log, platform())!.cmd
  const expectedSheet = planReveal(sheet, platform())!.cmd
  // Every file-manager launch is recorded and faked, whatever its arguments, so a regression cannot open a window here.
  const launcher = /(?:^|[\\/])(?:explorer\.exe|powershell\.exe|dbus-send|xdg-open|open)$/i
  using _spawn = spyOn(Bun, "spawn").mockImplementation(((cmd: string[], options?: object) => {
    if (!Array.isArray(cmd) || !launcher.test(String(cmd[0]))) return spawn(cmd as never, options as never)
    reveals.push(cmd)
    return { exited: Promise.resolve(0) } as never
  }) as never)
  using openSpy = spyOn(Open, "openUrl").mockResolvedValue(undefined as never)
  using openPathSpy = spyOn(Open, "openPath").mockResolvedValue(undefined as never)
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    state: state.path,
    // ACF: this walk clicks the thought header and then its body; show the header outside the activity group (#63207).
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide", verbosity: "medium" } },
    args: { sessionID: session.id },
    fetch: (url) => {
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`)
        return json({
          data: [
            {
              id: "msg_paths",
              type: "assistant",
              agent: session.agent,
              model: session.model,
              time: { created: 2, completed: 3 },
              content: [
                {
                  type: "reasoning",
                  text: `**Checked the run**\n\nThe log is at ${log} now.`,
                  time: { created: 2, completed: 3 },
                },
                { type: "text", text },
              ],
            },
          ],
          cursor: {},
        })
      if (
        url.pathname === `/api/session/${session.id}/inbox` ||
        url.pathname === `/api/session/${session.id}/permission`
      )
        return json({ data: [] })
      return undefined
    },
  })
  await waitForHighlightedFrame(
    setup,
    (frame) => frame.includes("for you") && frame.includes("the guide") && frame.includes("table.csv"),
  )
  const find = (needle: string) => {
    const rows = setup.captureCharFrame().split("\n")
    const y = rows.findIndex((row) => row.includes(needle))
    if (y < 0) throw new Error(`not on screen: ${needle}\n${rows.join("\n")}`)
    return [rows[y]!.indexOf(needle), y] as const
  }
  const click = async (needle: string) => {
    const [x, y] = find(needle)
    await setup.mockMouse.click(x + 1, y)
    await Bun.sleep(50)
  }

  await click("final.md")
  await setup.waitFor(() => reveals.length === 1)
  await click("the notes")
  await setup.waitFor(() => reveals.length === 2)
  // A press on other text and a release on the link, with no motion between them, is not a click on the link.
  const [rx, ry] = find("Read")
  const [lx] = find("the notes")
  await setup.mockMouse.emitMouseEvent("down", rx, ry)
  await setup.mockMouse.emitMouseEvent("up", lx + 1, ry)
  await Bun.sleep(100)
  expect(reveals).toHaveLength(2)
  await click("the guide")
  await setup.waitFor(() => openSpy.mock.calls.length === 1)
  await click("Wrote")
  await Bun.sleep(100)
  // A path in a Markdown table cell, and a word in the same table.
  await click("table.csv")
  await setup.waitFor(() => reveals.length === 3)
  await click("sheet")
  await Bun.sleep(100)
  // Reasoning: open the collapsed thought, then click the path in its body.
  await click("Checked the run")
  await waitForHighlightedFrame(setup, (frame) => frame.includes("run.log"))
  await click("run.log")
  await setup.waitFor(() => reveals.length === 4)

  expect(reveals).toEqual([expected, expected, expectedSheet, expectedLog])
  expect(openSpy.mock.calls).toEqual([["https://example.com/guide"]])
  expect(openPathSpy).not.toHaveBeenCalled()
})
