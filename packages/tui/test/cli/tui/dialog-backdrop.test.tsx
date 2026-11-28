import { expect, test } from "bun:test"
import { InputRenderable, type Renderable } from "@opentui/core"
import { createAppFixture } from "../../fixture/app"
import { json } from "../../fixture/tui-client"

// CP-104 field item 4: use native mouse routing, not direct backdrop callbacks.
const root = "ses_backdropROOT0000"
const child = "ses_backdropCHILD000"
const info = (id: string, parentID?: string) => ({
  id,
  parentID,
  title: parentID ? "Backdrop child" : "Backdrop root",
  projectID: "proj_test",
  location: { directory: "/tmp/opencode" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 1 },
})
const descendants = (node: Renderable): Renderable[] =>
  node.getChildren().flatMap((value) => [value, ...descendants(value)])
type App = Awaited<ReturnType<typeof createAppFixture>>
function backdrop(app: App) {
  return descendants(app.renderer.root).find(
    (node) => node.zIndex === 3000 && node.width === app.renderer.width && node.height === app.renderer.height,
  )
}

function boot() {
  const stages: unknown[] = []
  const records = [info(root), info(child, root)]
  const app = createAppFixture({
    width: 120,
    height: 40,
    config: { animations: false, tabs: { enabled: false }, keybinds: { "session.tree": "f6" } },
    args: { sessionID: root },
    fetch: async (url, request) => {
      if (url.pathname === "/api/session") {
        const parent = url.searchParams.get("parentID")
        return json({
          data: records.filter((value) => (value.parentID ?? null) === (parent === "null" ? null : parent)),
          cursor: {},
        })
      }
      if (url.pathname === "/api/session/active") return json({ data: { [child]: { type: "running" } } })
      if (url.pathname === `/api/session/${root}/interrupt`) return json({ interrupted: false })
      if (url.pathname === `/api/experimental/session/${root}/wait`) return new Response(null, { status: 204 })
      if (url.pathname === `/api/session/${root}/revert/stage`) {
        stages.push(await request.json())
        return json(
          {
            _tag: "SnapshotRefusalError",
            reason: "imported_history_files",
            sessionID: root,
            message: "Choose files:false",
          },
          { status: 409 },
        )
      }
      const id = url.pathname.match(/^\/api\/session\/([^/]+)$/)?.[1]
      const found = records.find((value) => value.id === id)
      if (found) return json({ data: found })
      if (url.pathname === `/api/session/${root}/message`)
        return json({
          data: [{ id: "msg_backdrop", type: "user", text: "Earlier input", time: { created: 1 } }],
          cursor: {},
        })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission|form)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (/^\/api\/experimental\/session\/[^/]+\/terminal$/.test(url.pathname)) return json({ data: [] })
      if (url.pathname === "/api/shell")
        return json({
          location: { directory: "/tmp/opencode", project: { id: "proj_test", directory: "/tmp/opencode" } },
          data: [],
        })
      return undefined
    },
  })
  return { app, stages }
}

async function click(app: App, text: string) {
  const rows = app.captureCharFrame().split("\n")
  const y = rows.findIndex((value) => value.includes(text))
  expect(y).toBeGreaterThanOrEqual(0)
  await app.mockMouse.click(rows[y]!.indexOf(text) + 1, y)
}

async function outside(app: App) {
  const node = backdrop(app)
  expect(node).toBeDefined()
  expect(app.renderer.hitTest(2, 1)).toBe(node!.num)
  await app.mockMouse.click(2, 1)
  await app.renderOnce()
}

test("footer-opened Sessions dismisses on its first outside click; key-open stays native", async () => {
  const fixture = boot()
  await using app = await fixture.app
  await app.ready
  await app.waitForFrame((frame) => frame.includes("1 session") && frame.includes("Earlier input"))
  await click(app, "1 session")
  await app.waitForFrame(
    (frame) => frame.includes("Sessions   User Activity   Shell") && frame.includes("Backdrop child"),
  )
  expect(app.renderer.getSelection()).toBeDefined()
  expect(app.renderer.getSelection()!.getSelectedText()).toBe("")
  await outside(app)
  expect(backdrop(app)).toBeUndefined()
  app.mockInput.pressKey("F6")
  await app.waitForFrame((frame) => frame.includes("Sessions   User Activity   Shell"))
  await outside(app)
  expect(backdrop(app)).toBeUndefined()
  expect(fixture.stages).toEqual([])
})

test("a real drag selection keeps Sessions open for one outside click, then closes", async () => {
  await using app = await boot().app
  await app.ready
  await app.waitForFrame((frame) => frame.includes("1 session"))
  app.mockInput.pressKey("F6")
  const rows = (await app.waitForFrame((frame) => frame.includes("Sessions   User Activity   Shell"))).split("\n")
  const y = rows.findIndex((value) => value.includes("Sessions   User Activity   Shell"))
  const x = rows[y]!.indexOf("Sessions")
  await app.mockMouse.drag(x, y, x + 9, y)
  expect(app.renderer.getSelection()?.getSelectedText()).toContain("Sessions")
  expect(backdrop(app)).toBeDefined()
  await outside(app)
  expect(backdrop(app)).toBeDefined()
  expect(app.renderer.getSelection()?.getSelectedText() ?? "").toBe("")
  await outside(app)
  expect(backdrop(app)).toBeUndefined()
})

test("command palette closes with one outside click after an empty text selection", async () => {
  await using app = await boot().app
  await app.ready
  await app.waitForFrame((frame) => frame.includes("ctrl+p commands"))
  await click(app, "commands")
  expect(app.renderer.getSelection()?.getSelectedText()).toBe("")
  app.mockInput.pressKey("p", { ctrl: true })
  await app.waitForFrame(
    (frame) => frame.includes("Commands") && app.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  await outside(app)
  expect(backdrop(app)).toBeUndefined()
})

test("a native confirmation question dismisses without accepting it after an empty selection", async () => {
  const fixture = boot()
  await using app = await fixture.app
  await app.ready
  await app.waitForFrame((frame) => frame.includes("Earlier input"))
  app.mockInput.pressKey("p", { ctrl: true })
  await app.waitForFrame(() => app.renderer.currentFocusedRenderable instanceof InputRenderable)
  await app.mockInput.typeText("Undo previous message")
  await app.waitForFrame((frame) => frame.includes("Undo previous message"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Undo messages only; files will not be restored"))
  expect(fixture.stages).toEqual([{ messageID: "msg_backdrop" }])
  await click(app, "Undo messages only; files")
  expect(app.renderer.getSelection()?.getSelectedText()).toBe("")
  await outside(app)
  expect(backdrop(app)).toBeUndefined()
  expect(fixture.stages).toEqual([{ messageID: "msg_backdrop" }])
})
