import { afterEach, expect, spyOn, test } from "bun:test"
import type { Config } from "../../../src/config"
import { createAppFixture } from "../../fixture/app"
import { json } from "../../fixture/tui-client"
import { tmpdir } from "../../fixture/fixture"

// ACF CP-ocp-070 F2: session.subagents "tree" — the session tree, the navigation header inside a subagent and no panel
// there — against upstream's panel mode on the same family.

const ids = {
  root: "ses_root0000AAAAAAAA",
  review: "ses_review00BBBBBBBB",
  draft: "ses_draft000CCCCCCCC",
  find: "ses_find0000DDDDDDDD",
}

function info(id: string, title: string, created: number, parentID?: string) {
  return {
    id,
    title,
    parentID,
    agent: parentID ? "general" : undefined,
    projectID: "proj_test",
    location: { directory: "/tmp/opencode" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created, updated: created },
  }
}

const family = [
  info(ids.root, "Root work", 1),
  info(ids.review, "Review caching plan", 10, ids.root),
  info(ids.draft, "Draft test plan", 20, ids.root),
  info(ids.find, "Find call sites", 30, ids.review),
]

async function open(sessionID: string, config: Config.Info) {
  const interrupted: string[] = []
  const state = await tmpdir()
  const app = await createAppFixture({
    width: 120,
    height: 30,
    state: state.path,
    config,
    args: { sessionID },
    fetch: (url, request) => {
      if (url.pathname === "/api/session") {
        const parent = url.searchParams.get("parentID")
        return json({
          data: family.filter((item) => (item.parentID ?? null) === (parent === "null" ? null : parent)),
          cursor: {},
        })
      }
      if (url.pathname === "/api/session/active") return json({ data: { [ids.draft]: { type: "running" } } })
      const interrupt = url.pathname.match(/^\/api\/session\/([^/]+)\/interrupt$/)?.[1]
      if (interrupt && request.method === "POST") {
        interrupted.push(interrupt)
        return new Response(null, { status: 204 })
      }
      const id = url.pathname.match(/^\/api\/session\/([^/]+)$/)?.[1]
      const found = family.find((item) => item.id === id)
      if (found) return json({ data: found })
      if (/^\/api\/session\/[^/]+\/message$/.test(url.pathname)) return json({ data: [], cursor: {} })
      if (/^\/api\/session\/[^/]+\/(inbox|permission)$/.test(url.pathname)) return json({ data: [] })
      return undefined
    },
  })
  const copy = spyOn(app.renderer, "copyToClipboardOSC52").mockReturnValue(true)
  disposers.push(async () => {
    copy.mockRestore()
    await app[Symbol.asyncDispose]()
    await state[Symbol.asyncDispose]()
  })
  await app.ready
  return { app, copy, interrupted }
}

const disposers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
})

const tree: Config.Info = {
  animations: false,
  session: { subagents: "tree" },
  keybinds: { "session.copy.id": "ctrl+y", "session.tree": "<leader>s", "opencode.status": "<leader>v" },
}

const header = (frame: string) => frame.split("\n").find((line) => line.includes(" › ")) ?? ""

test("tree mode: a subagent shows the path header and no panel; keys move, copy and open the tree", async () => {
  const { app, copy, interrupted } = await open(ids.find, tree)
  const first = await app.waitForFrame((frame) =>
    header(frame).includes("Root work › Review caching plan › Find call sites"),
  )
  expect(header(first)).toContain("Root work › Review caching plan › Find call sites")
  expect(header(first)).toContain("ses_…DDDDDDDD")
  expect(first).toContain("General  (1 of 1)")
  expect(first).not.toContain("Subagents")

  // The copy key copies the session on screen.
  app.mockInput.pressKey("y", { ctrl: true })
  await app.waitFor(() => copy.mock.calls.length === 1)
  expect(copy.mock.calls[0]?.[0]).toBe(ids.find)

  // Down opens the tree: whole family, current selected; the copy key copies the selected row.
  app.mockInput.pressArrow("down")
  const opened = await app.waitForFrame((frame) => frame.includes("Session Tree") && frame.includes("Draft test plan"))
  expect(opened).toContain("Root work")
  expect(opened).toContain("General: Review caching plan")
  app.mockInput.pressArrow("up")
  app.mockInput.pressKey("y", { ctrl: true })
  await app.waitFor(() => copy.mock.calls.length === 2)
  expect(copy.mock.calls[1]?.[0]).toBe(ids.review)
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Session Tree"))

  // Esc goes to the parent; → to its next sibling by creation time.
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => header(frame).includes("Review caching plan") && !frame.includes("Find call sites"))
  app.mockInput.pressArrow("right")
  await app.waitForFrame((frame) => header(frame).includes("Draft test plan"))

  // Ctrl+P works inside a subagent.
  app.mockInput.pressKey("p", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Commands"))
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Commands"))

  // In the tree, ←/→ belong to the dialog, not sibling navigation; Ctrl+D stops the selected running subagent.
  app.mockInput.pressArrow("down")
  await app.waitForFrame((frame) => frame.includes("Session Tree"))
  app.mockInput.pressArrow("right")
  await app.renderOnce()
  expect(app.captureCharFrame()).toContain("Session Tree")
  app.mockInput.pressKey("d", { ctrl: true })
  await app.waitFor(() => interrupted.length === 1)
  expect(interrupted).toEqual([ids.draft])

  // Clicking a row's short ID copies that session's full ID without opening it.
  const lines = app.captureCharFrame().split("\n")
  const row = lines.findIndex((line) => line.includes("ses_…BBBBBBBB"))
  expect(row).toBeGreaterThanOrEqual(0)
  await app.mockMouse.click(lines[row]!.indexOf("ses_…BBBBBBBB") + 4, row)
  await app.waitFor(() => copy.mock.calls.length === 3)
  expect(copy.mock.calls[2]?.[0]).toBe(ids.review)
  expect(header(app.captureCharFrame())).not.toContain("Review caching plan ses_")
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Session Tree"))

  // An opened Shell panel closes with Esc and stays in this subagent; the next Esc goes to the parent.
  app.mockInput.pressKey("p", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Commands"))
  await app.mockInput.typeText("Shell commands")
  await app.waitForFrame((frame) => /Shell commands\s+Session/.test(frame))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("No shell commands"))
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("No shell commands"))
  expect(header(app.captureCharFrame())).toContain("Draft test plan")
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Draft test plan ses_") && !header(frame).includes("Draft"))
})

test("tree mode: the root keeps its prompt; Down opens the tree only from an empty prompt, on the newest subagent", async () => {
  const { app } = await open(ids.root, tree)
  await app.waitForFrame((frame) => frame.includes("1 subagent"))
  expect(header(app.captureCharFrame())).toBe("")
  app.mockInput.pressArrow("down")
  await app.waitForFrame((frame) => frame.includes("Session Tree") && frame.includes("General: Find call sites"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => header(frame).includes("Root work › Draft test plan"))
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => header(frame) === "" && frame.includes("1 subagent"))
  await app.mockInput.typeText("draft")
  app.mockInput.pressArrow("down")
  await app.renderOnce()
  await Bun.sleep(200)
  await app.renderOnce()
  expect(app.captureCharFrame()).not.toContain("Session Tree")
})
test("panel mode (default): a subagent keeps upstream's forced panel and no header; Ctrl+P and the copy key work", async () => {
  const { app, copy } = await open(ids.find, {
    animations: false,
    keybinds: { "session.copy.id": "ctrl+y" },
  })
  const frame = await app.waitForFrame((frame) => frame.includes("Subagents"))
  expect(header(frame)).toBe("")
  app.mockInput.pressKey("y", { ctrl: true })
  await app.waitFor(() => copy.mock.calls.length === 1)
  expect(copy.mock.calls[0]?.[0]).toBe(ids.find)
  app.mockInput.pressKey("p", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Commands"))
})
