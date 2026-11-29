import { expect, test } from "bun:test"
import { type Renderable, TextRenderable } from "@opentui/core"
import { createAppFixture } from "../../fixture/app"
import { json } from "../../fixture/tui-client"
import { tmpdir } from "../../fixture/fixture"

// CP-104 field item 2: the budget limits child-list lookups, not the number of loaded/displayed rows. ACF: leaves do
// not use the 200 limit, so a family is reported cut off only when 200 sessions with subagents were expanded and more
// sessions wait.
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

async function wait(fn: () => boolean, timeout = 10_000) {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeout) throw new Error("timed out waiting for the family load")
    await Bun.sleep(10)
  }
}

test.each([
  { shape: "small", limited: false, failed: false },
  { shape: "small", limited: false, failed: true },
  // 201 sessions, two with subagents: more than 200 lookups, which reported it before, but the whole family loads.
  { shape: "complete", limited: false, failed: false },
  // 404 sessions, 203 with subagents: the limit stops the load after 200 of them, so the subagent of a grandchild is
  // never loaded or shown.
  { shape: "cut", limited: true, failed: false },
  { shape: "cut", limited: true, failed: true },
])("window load facts: $shape family, limited=$limited, failed=$failed", async (scenario) => {
  const children = Array.from(
    { length: scenario.shape === "small" ? 1 : scenario.shape === "complete" ? 100 : 201 },
    (_, index) => info(`ses_loadchild${index}`, root),
  )
  const grandchildren =
    scenario.shape === "complete"
      ? Array.from({ length: 100 }, (_, index) => info(`ses_loadgrand${index}`, children[0]!.id))
      : scenario.shape === "cut"
        ? children.map((item, index) => info(`ses_loadgrand${index}`, item.id))
        : []
  const hidden = scenario.shape === "cut" ? [info("ses_loadhidden", grandchildren[0]!.id)] : []
  const records = [info(root), ...children, ...grandchildren, ...hidden]
  const failed = children[scenario.shape === "small" ? 0 : 1]!.id
  const expanded = new Set<string>()
  // The route reads the root's list; the window reads the rest, at most 200 at once and stopping at the limit.
  const lookups = { small: 2, complete: 201, cut: scenario.failed ? 401 : 201 }[scenario.shape]!
  const gets: string[] = []
  await using state = await tmpdir()
  await using app = await createAppFixture({
    width: 60,
    height: 40,
    state: state.path,
    config: { animations: false, keybinds: { "session.tree": "f6" } },
    args: { sessionID: root },
    fetch: (url) => {
      if (url.pathname === "/api/session") {
        // Pages of `limit`, as the server sends them; the cursor names the parent and the offset.
        const cursor = url.searchParams.get("cursor")?.split("@")
        const parent = cursor ? cursor[0]! : url.searchParams.get("parentID")
        const offset = cursor ? Number(cursor[1]) : 0
        const limit = Number(url.searchParams.get("limit") ?? 50)
        if (!cursor && parent && parent !== "null") expanded.add(parent)
        if (scenario.failed && parent === failed) return json({ message: "fixture read failed" }, { status: 503 })
        const rows = records.filter((value) => (value.parentID ?? null) === (parent === "null" ? null : parent))
        return json({
          data: rows.slice(offset, offset + limit),
          cursor: offset + limit < rows.length ? { next: `${parent}@${offset + limit}` } : {},
        })
      }
      if (url.pathname === "/api/session/active") return json({ data: {} })
      const id = url.pathname.match(/^\/api\/session\/([^/]+)$/)?.[1]
      if (id) {
        gets.push(id)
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
  // The note's own text, not the frame: at 60 columns it wraps, so the frame never holds "Loading the family…" whole.
  const loading = () =>
    descendants(app.renderer.root).some(
      (node) => node instanceof TextRenderable && node.plainText.includes("Loading the family"),
    )
  const ready = (frame: string) =>
    frame.includes("Sessions   User Activity   Shell") &&
    !loading() &&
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
  // The window's own lookups have gone out (the route's read covers the root) and its load has finished.
  await wait(() => expanded.size >= lookups && !loading())
  const sessions = await app.waitForFrame(ready)
  check(sessions)
  // One child-list lookup per member read (the route's covers the root); a cut family's grandchildren wait.
  expect(expanded.size).toBe(lookups)
  if (scenario.limited) {
    // The note names the sessions the load did not check, and the subagent below them is not shown.
    const unchecked = scenario.failed ? 2 : 201
    expect(text()).toContain(`Load limit reached (200): ${unchecked} sessions not checked for subagents`)
    if (!scenario.failed) {
      expect(expanded.has("ses_loadgrand0")).toBe(false)
      expect(sessions).not.toContain("ses_loadhidden")
    }
  }
  // Members' info comes in their parents' lists; the window reads no member's session again.
  expect(gets.filter((id) => id !== root)).toEqual([])
  expect(sessions).not.toContain("Stopped after")
  expect(sessions).not.toContain("some are not shown")
  if (scenario.failed && scenario.limited) {
    expect(text()).toContain("1 session could not be loaded\nLoad limit reached (200)")
  }
  // CP-ocp-125: User Activity is second; it is off here, and the family's load note is the tree's and Shell's.
  app.mockInput.pressTab()
  const activity = await app.waitForFrame((frame) => frame.includes("User Activity is off"))
  expect(activity).not.toContain("Load limit reached")
  app.mockInput.pressTab()
  const shell = await app.waitForFrame((frame) => ready(frame) && frame.includes("No running shell commands"))
  check(shell)
  app.mockInput.pressTab()
  const terminals = await app.waitForFrame((frame) => frame.includes("+ New terminal"))
  expect(terminals).not.toContain("Load limit reached")
  expect(terminals).not.toContain("could not be loaded")
})
