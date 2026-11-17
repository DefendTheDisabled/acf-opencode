import { expect, test } from "bun:test"
import { type Renderable, TextRenderable } from "@opentui/core"
import { createAppFixture } from "../../fixture/app"
import { json } from "../../fixture/tui-client"
import { tmpdir } from "../../fixture/fixture"

// CP-104 field item 2: the budget limits child-list lookups, not the number of loaded/displayed rows.
const root = "ses_loadnoteROOT0000"
function info(id: string, parentID?: string) {
  return {
    id,
    parentID,
    title: id === root ? "Load note root" : `Lookup ${id}`,
    projectID: "proj_test",
    location: { directory: "/tmp/opencode" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
  }
}

const descendants = (node: Renderable): Renderable[] =>
  node.getChildren().flatMap((child) => [child, ...descendants(child)])

test.each([
  { limited: false, failed: false },
  { limited: false, failed: true },
  { limited: true, failed: false },
  { limited: true, failed: true },
])("window load facts: limited=$limited, failed=$failed", async (scenario) => {
  // At most 100 children in any response. With the large graph all 201 headers are known, but one lookup is queued.
  const children = Array.from({ length: scenario.limited ? 100 : 1 }, (_, index) => info(`ses_loadchild${index}`, root))
  const records = [
    info(root),
    ...children,
    ...(scenario.limited
      ? Array.from({ length: 100 }, (_, index) => info(`ses_loadgrand${index}`, children[0]!.id))
      : []),
  ]
  const failed = children.at(-1)!.id
  const looked = new Set<string>()
  await using state = await tmpdir()
  await using app = await createAppFixture({
    width: 60,
    height: 40,
    state: state.path,
    config: { animations: false, keybinds: { "session.tree": "f6" } },
    args: { sessionID: root },
    fetch: (url) => {
      if (url.pathname === "/api/session") {
        const parent = url.searchParams.get("parentID")
        if (parent && parent !== "null") looked.add(parent)
        return json({
          data: records.filter((value) => (value.parentID ?? null) === (parent === "null" ? null : parent)),
          cursor: {},
        })
      }
      if (url.pathname === "/api/session/active") return json({ data: {} })
      const id = url.pathname.match(/^\/api\/session\/([^/]+)$/)?.[1]
      if (id) {
        if (scenario.failed && id === failed) return json({ message: "fixture read failed" }, { status: 503 })
        const found = records.find((value) => value.id === id)
        if (found) return json({ data: found })
      }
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
  await app.ready
  await app.waitForFrame((frame) => frame.includes("Load note root") && frame.includes("ctrl+p commands"))
  app.mockInput.pressKey("F6")
  await app.waitFor(() => looked.size === (scenario.limited ? 200 : 2))
  const notes = () =>
    descendants(app.renderer.root).filter(
      (node): node is TextRenderable =>
        node instanceof TextRenderable &&
        (node.plainText.includes("Load limit reached") || node.plainText.includes("could not be loaded")),
    )
  const text = () =>
    notes()
      .map((node) => node.plainText)
      .join("\n")
  const ready = (frame: string) =>
    frame.includes("Sessions   Shell") &&
    !frame.includes("Loading the family…") &&
    text().includes("Load limit reached (200)") === scenario.limited &&
    text().includes("1 session could not be loaded") === scenario.failed
  const visible = (frame: string) =>
    notes()
      .map((node) =>
        frame
          .split("\n")
          .slice(node.y, node.y + node.height)
          .map((line) => line.slice(node.x, node.x + node.width))
          .join(""),
      )
      .join("")
      .replace(/\s/g, "")
  const check = (frame: string) => {
    // At 60 columns the native action footer wraps the note. Check its actual painted rectangle, not raw source text.
    expect(visible(frame).includes("Loadlimitreached(200)")).toBe(scenario.limited)
    expect(visible(frame).includes("1sessioncouldnotbeloaded")).toBe(scenario.failed)
  }
  const sessions = await app.waitForFrame(ready)
  check(sessions)
  expect(sessions).not.toContain("Stopped after")
  expect(sessions).not.toContain("some are not shown")
  if (scenario.failed && scenario.limited) {
    expect(text()).toContain("1 session could not be loaded\nLoad limit reached (200)")
  }
  app.mockInput.pressTab()
  const shell = await app.waitForFrame((frame) => ready(frame) && frame.includes("No running shell commands"))
  check(shell)
  app.mockInput.pressTab()
  const terminals = await app.waitForFrame((frame) => frame.includes("+ New terminal"))
  expect(terminals).not.toContain("Load limit reached")
  expect(terminals).not.toContain("could not be loaded")
})
