import { expect, spyOn, test } from "bun:test"
import { InputRenderable, TextareaRenderable, TextRenderable } from "@opentui/core"
import path from "node:path"
import type { Config } from "../src/config"
import { SESSION_SIDEBAR_WIDTH } from "../src/ui/layout"
import { createAppFixture } from "./fixture/app"
import { sidebarBackend, sidebarSessions } from "./fixture/plugin-sidebar-backend"
import type { FetchHandler } from "./fixture/tui-client"

// CP-ocp-099: a plugin page that opts in with `layout: "session"` renders inside the native session frame, beside the
// real sidebar, when it is opened from a session. Every other route keeps its full-screen screen.
// The real app runs against the fake plugin in fixture/plugin/sidebar: pages A, B and `field` (a focused input) opt in;
// `default` does not.
const plugin = path.join(import.meta.dir, "fixture", "plugin", "sidebar")
// Wider than this the native sidebar sits inline beside the content; otherwise it overlays it.
const INLINE_ABOVE = 120

test.each([150, 100])(
  "an opted-in page opened from a session shows the native sidebar and Ctrl+B toggles it both ways at %i columns",
  async (width) => {
    await using setup = await createSidebarFixture({ width })
    await ready(setup)
    const title = setup.sessions.root.title
    const inline = width > INLINE_ABOVE
    await press(setup, "F7", (frame) => frame.includes("PLUGIN PAGE A"))
    const page = node(setup, "cp099-page")
    expect(node(setup, "session-pane").findDescendantById("cp099-page") !== undefined).toBe(true)

    // Auto shows the sidebar only where it fits inline; narrower, the page starts without it.
    expect(sidebar(setup, title)).toBe(inline)
    expect(page.width).toBe(inline ? width - SESSION_SIDEBAR_WIDTH : width)

    setup.mockInput.pressKey("b", { ctrl: true })
    await setup.waitFor(() => sidebar(setup, title) === !inline)
    // Only an inline sidebar takes width from the page; the overlay covers it.
    expect(page.width).toBe(width)
    // ACF: the toggle is this window's; it never writes the shared TUI config (upstream saves it there).
    expect(setup.config().session?.sidebar).toBeUndefined()

    setup.mockInput.pressKey("b", { ctrl: true })
    await setup.waitFor(() => sidebar(setup, title) === inline)
    expect(page.width).toBe(inline ? width - SESSION_SIDEBAR_WIDTH : width)
    expect(setup.config().session?.sidebar).toBeUndefined()
    expect(await events(setup)).toEqual(["render:page-a"])
    expect(page.isDestroyed).toBe(false)
  },
)

// ACF: a toggle changes only the window it is made in. It holds while that window moves between sessions, each of
// which has its own frame, and never writes the shared TUI config, so other windows keep the Settings value.
test("the toggle is this window's: it holds across sessions and leaves the shared config alone", async () => {
  await using setup = await createSidebarFixture({ width: 150 })
  await ready(setup)
  const root = setup.sessions.root
  const other = setup.sessions.other
  // A framed page shows the sidebar with no session header beside it, so the title in the right columns is the sidebar.
  await press(setup, "F7", (frame) => frame.includes("PLUGIN PAGE A"))
  expect(sidebar(setup, root.title)).toBe(true)
  setup.mockInput.pressKey("b", { ctrl: true })
  await setup.waitFor(() => !sidebar(setup, root.title))

  // Another session gets a new frame; the window's choice holds there too.
  await press(setup, "F12", (frame) => frame.includes(other.message.text))
  await press(setup, "F7", (frame) => frame.includes("PLUGIN PAGE A"))
  await setup.flush()
  expect(sidebar(setup, other.title)).toBe(false)
  expect(setup.config().session?.sidebar).toBeUndefined()

  // Control: that session's sidebar does show once this window toggles it back on.
  setup.mockInput.pressKey("b", { ctrl: true })
  await setup.waitFor(() => sidebar(setup, other.title))
  expect(setup.config().session?.sidebar).toBeUndefined()
})

// ACF: the Sidebar setting stays every window's default. Changing it, in this window or another, replaces this
// window's earlier toggle.
test("a change to the Sidebar setting replaces this window's toggle", async () => {
  await using setup = await createSidebarFixture({ width: 150 })
  await ready(setup)
  const title = setup.sessions.root.title
  await press(setup, "F7", (frame) => frame.includes("PLUGIN PAGE A"))
  setup.mockInput.pressKey("b", { ctrl: true })
  await setup.waitFor(() => !sidebar(setup, title))

  // From its default, auto, the Settings row cycles the value to hide and then back to auto.
  await openSidebarSetting(setup)
  setup.mockInput.pressEnter()
  await setup.waitFor(() => setup.config().session?.sidebar === "hide")
  setup.mockInput.pressEnter()
  await setup.waitFor(() => setup.config().session?.sidebar === "auto")
  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => !frame.includes("Settings"))
  // The setting is auto, and this window's earlier hide no longer holds.
  await setup.waitFor(() => sidebar(setup, title))
})

// ACF: the same holds for a show. Hiding and then showing the sidebar here makes the frame force it open; the
// Settings value hide still replaces that, without leaving the frame. Control: the same change with no earlier show.
test.each([true, false])("the Sidebar setting hide replaces this window's show (earlier show: %p)", async (shown) => {
  await using setup = await createSidebarFixture({ width: 150 })
  await ready(setup)
  const title = setup.sessions.root.title
  await press(setup, "F7", (frame) => frame.includes("PLUGIN PAGE A"))
  const pane = node(setup, "session-pane")
  if (shown) {
    setup.mockInput.pressKey("b", { ctrl: true })
    await setup.waitFor(() => !sidebar(setup, title))
    setup.mockInput.pressKey("b", { ctrl: true })
    await setup.waitFor(() => sidebar(setup, title))
  }
  expect(sidebar(setup, title)).toBe(true)

  await openSidebarSetting(setup)
  setup.mockInput.pressEnter()
  await setup.waitFor(() => setup.config().session?.sidebar === "hide")
  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => !frame.includes("Settings"))
  await setup.waitFor(() => !sidebar(setup, title))
  expect(node(setup, "session-pane") === pane).toBe(true)
})

test("the page's own focused input and the native toggle key coexist", async () => {
  await using setup = await createSidebarFixture({ width: 150 })
  await ready(setup)
  await press(setup, "F2", (frame) => frame.includes("PLUGIN PAGE FIELD"))
  await setup.waitFor(() => setup.renderer.currentFocusedEditor?.id === "cp099-input")
  const input = field(setup)
  await setup.mockInput.typeText("zq7")
  await setup.waitFor(() => input.value === "zq7")

  setup.mockInput.pressKey("b", { ctrl: true })
  await setup.waitFor(() => !sidebar(setup, setup.sessions.root.title))
  await setup.flush()
  // Toggling must not rebuild the page: the same input keeps its focus and its text, and the page rendered once.
  expect(field(setup) === input).toBe(true)
  expect(setup.renderer.currentFocusedEditor?.id).toBe("cp099-input")
  expect(input.value).toBe("zq7")
  expect(await events(setup)).toEqual(["render:field"])
})

test.each([150, 100])(
  "a page opened from home is full screen with no sidebar, even after Ctrl+B, at %i columns",
  async (width) => {
    await using setup = await createSidebarFixture({ width })
    await ready(setup)
    await press(setup, "F6", () => !has(setup, "session-pane"))
    await press(setup, "F7", (frame) => frame.includes("PLUGIN PAGE A"))

    expect(has(setup, "session-pane")).toBe(false)
    expect(node(setup, "cp099-page").width).toBe(width)
    expect(sidebar(setup, setup.sessions.root.title)).toBe(false)
    setup.mockInput.pressKey("b", { ctrl: true })
    await setup.flush()
    expect(sidebar(setup, setup.sessions.root.title)).toBe(false)
    expect(node(setup, "cp099-page").width).toBe(width)
    expect(setup.config().session?.sidebar).toBeUndefined()
  },
)

test("hopping between pages keeps the origin and the frame; another session replaces the origin", async () => {
  await using setup = await createSidebarFixture({ width: 150 })
  await ready(setup)
  const root = setup.sessions.root
  const other = setup.sessions.other
  await press(setup, "F7", (frame) => frame.includes("PLUGIN PAGE A"))
  const pane = node(setup, "session-pane")

  await press(setup, "F8", (frame) => frame.includes("PLUGIN PAGE B"))
  expect(sidebar(setup, root.title)).toBe(true)
  expect(node(setup, "session-pane") === pane).toBe(true)
  expect(await events(setup)).toEqual(["render:page-a", "cleanup:page-a", "render:page-b"])

  // Leaving for another session and opening a page from there makes that session the origin.
  await press(setup, "F12", (frame) => frame.includes(other.message.text))
  await press(setup, "F7", (frame) => frame.includes("PLUGIN PAGE A"))
  expect(sidebar(setup, other.title)).toBe(true)
  expect(setup.captureCharFrame().includes(root.title)).toBe(false)

  // The page's own return route leads back to that origin.
  await press(setup, "F10", (frame) => frame.includes(other.message.text))
  expect(has(setup, other.message.id)).toBe(true)
})

test("a page opened from a child session has no sidebar, as a child session has none", async () => {
  await using setup = await createSidebarFixture({ width: 150 })
  await ready(setup)
  const child = setup.sessions.child
  await press(setup, "F11", (frame) => frame.includes(child.message.text))
  await press(setup, "F7", (frame) => frame.includes("PLUGIN PAGE A"))

  expect(has(setup, "session-pane")).toBe(true)
  expect(sidebar(setup, child.title)).toBe(false)
  expect(node(setup, "cp099-page").width).toBe(150)
  setup.mockInput.pressKey("b", { ctrl: true })
  await setup.flush()
  expect(sidebar(setup, child.title)).toBe(false)
  expect(node(setup, "cp099-page").width).toBe(150)
})

test.each([150, 100])("a page that does not opt in stays full screen from a session at %i columns", async (width) => {
  await using setup = await createSidebarFixture({ width })
  await ready(setup)
  await press(setup, "F9", (frame) => frame.includes("PLUGIN PAGE DEFAULT"))

  expect(has(setup, "session-pane")).toBe(false)
  expect(node(setup, "cp099-page").width).toBe(width)
  expect(sidebar(setup, setup.sessions.root.title)).toBe(false)
})

test("parameters, render input, route and terminal title are the same inside the frame", async () => {
  await using setup = await createSidebarFixture({ width: 150 })
  await ready(setup)
  const title = spyOn(setup.renderer, "setTerminalTitle")
  try {
    const returnRoute = { type: "session", sessionID: setup.sessions.root.id }
    await press(setup, "F8", (frame) => frame.includes("PLUGIN PAGE B"))
    expect(JSON.parse(text(setup, "cp099-shape"))).toEqual({
      input: ["data"],
      route: ["data", "id", "name", "title", "type"],
      data: { returnRoute },
    })
    expect(title.mock.calls.at(-1)?.[0]).toBe("OC | Sidebar B")

    await press(setup, "F7", (frame) => frame.includes("PLUGIN PAGE A"))
    expect(JSON.parse(text(setup, "cp099-shape")).route).toEqual(["data", "id", "name", "type"])
    expect(title.mock.calls.at(-1)?.[0]).toBe("OC | page-a")
  } finally {
    title.mockRestore()
  }
})

test("the frame mounts no transcript, prompt or transcript commands for a page", async () => {
  await using setup = await createSidebarFixture({ width: 150 })
  await ready(setup)
  const message = setup.sessions.root.message.id
  // Controls on the session itself, through the same palette query.
  expect(has(setup, message)).toBe(true)
  expect((await listed(setup, "jump to mess")).includes("Jump to message")).toBe(true)

  await press(setup, "F8", (frame) => frame.includes("PLUGIN PAGE B"))
  expect(has(setup, message)).toBe(false)
  expect(setup.captureCharFrame().includes("Build · Model Fixture")).toBe(false)
  expect(setup.renderer.currentFocusedEditor instanceof TextareaRenderable).toBe(false)
  expect((await listed(setup, "jump to mess")).includes("Jump to message")).toBe(false)
  // The palette itself works from the page and lists what the page can reach.
  expect((await listed(setup, "exit the")).includes("Exit the app")).toBe(true)
})

test("terminal commands stay available on a framed page and act on the origin session", async () => {
  const requests: string[] = []
  await using setup = await createSidebarFixture({
    width: 150,
    // The terminal pane itself is out of scope here: refusing the create is enough to see which session was asked.
    fetch: (url, request) => {
      if (!url.pathname.endsWith("/terminal")) return undefined
      requests.push(`${request.method} ${url.pathname}`)
      return request.method === "POST" ? new Response("refused", { status: 500 }) : undefined
    },
  })
  await ready(setup)
  await press(setup, "F8", (frame) => frame.includes("PLUGIN PAGE B"))
  expect((await search(setup, "new terminal")).includes("New terminal")).toBe(true)
  setup.mockInput.pressEnter()

  await setup.waitFor(() => requests.some((request) => request.startsWith("POST")))
  await setup.waitForFrame((frame) => frame.includes("Unable to load terminal"))
  const origin = `/api/experimental/session/${setup.sessions.root.id}/terminal`
  expect(requests.every((request) => request.endsWith(origin))).toBe(true)
})

test("a page renders once and cleans up once across toggles and leaving for home", async () => {
  await using setup = await createSidebarFixture({ width: 150 })
  await ready(setup)
  await press(setup, "F7", (frame) => frame.includes("PLUGIN PAGE A"))
  const page = node(setup, "cp099-page")
  const pane = node(setup, "session-pane")
  expect(await events(setup)).toEqual(["render:page-a"])

  setup.mockInput.pressKey("b", { ctrl: true })
  await setup.waitFor(() => !sidebar(setup, setup.sessions.root.title))
  setup.mockInput.pressKey("b", { ctrl: true })
  await setup.waitFor(() => sidebar(setup, setup.sessions.root.title))
  expect(node(setup, "session-pane") === pane).toBe(true)
  expect(await events(setup)).toEqual(["render:page-a"])

  // Home clears the origin in the same batch as the route, so the page is not rebuilt full screen on the way out.
  await press(setup, "F6", () => !has(setup, "session-pane"))
  expect(page.isDestroyed).toBe(true)
  expect(await events(setup)).toEqual(["render:page-a", "cleanup:page-a"])
})

test("unregistering a framed page falls back to the missing-page screen with no sidebar", async () => {
  await using setup = await createSidebarFixture({ width: 150 })
  await ready(setup)
  await press(setup, "F7", (frame) => frame.includes("PLUGIN PAGE A"))
  expect(sidebar(setup, setup.sessions.root.title)).toBe(true)

  await press(setup, "F3", (frame) => frame.includes("Unknown plugin route: fixture.sidebar/page-a"))
  expect(has(setup, "session-pane")).toBe(false)
  expect(sidebar(setup, setup.sessions.root.title)).toBe(false)
  expect(await events(setup)).toEqual(["render:page-a", "cleanup:page-a"])
})

test("a deleted origin keeps the page open full screen without navigating", async () => {
  await using setup = await createSidebarFixture({ width: 150 })
  await ready(setup)
  const root = setup.sessions.root
  await press(setup, "F7", (frame) => frame.includes("PLUGIN PAGE A"))

  setup.events.emit({
    id: "evt_cp099_deleted",
    created: 1,
    type: "session.deleted",
    durable: { aggregateID: root.id, seq: 1, version: 2 },
    data: { sessionID: root.id },
  })
  await setup.waitFor(() => !has(setup, "session-pane"))
  const frame = setup.captureCharFrame()
  expect(frame.includes("PLUGIN PAGE A")).toBe(true)
  expect(frame.includes(root.title)).toBe(false)
  // Only a session route announces its own deletion and goes home.
  expect(frame.includes("was deleted")).toBe(false)
})

test("at 100 columns Escape and Ctrl+C close the sidebar overlay before the page's own Escape", async () => {
  await using setup = await createSidebarFixture({ width: 100 })
  await ready(setup)
  const title = setup.sessions.root.title
  await press(setup, "F8", (frame) => frame.includes("PLUGIN PAGE B"))
  expect(text(setup, "cp099-escapes")).toBe("escapes 0")

  setup.mockInput.pressKey("b", { ctrl: true })
  await setup.waitFor(() => sidebar(setup, title))
  setup.mockInput.pressEscape()
  await setup.waitFor(() => !sidebar(setup, title))
  await setup.flush()
  expect(text(setup, "cp099-escapes")).toBe("escapes 0")
  setup.mockInput.pressEscape()
  await setup.waitFor(() => text(setup, "cp099-escapes") === "escapes 1")

  setup.mockInput.pressKey("b", { ctrl: true })
  await setup.waitFor(() => sidebar(setup, title))
  setup.mockInput.pressKey("c", { ctrl: true })
  await setup.waitFor(() => !sidebar(setup, title))
  await setup.flush()
  expect(text(setup, "cp099-escapes")).toBe("escapes 1")
  // Ctrl+C elsewhere exits the app; here it only closed the overlay.
  expect(setup.renderer.isDestroyed).toBe(false)
  expect(has(setup, "cp099-page")).toBe(true)
})

test("at 150 columns Escape reaches the page and leaves the inline sidebar", async () => {
  await using setup = await createSidebarFixture({ width: 150 })
  await ready(setup)
  await press(setup, "F8", (frame) => frame.includes("PLUGIN PAGE B"))
  expect(sidebar(setup, setup.sessions.root.title)).toBe(true)

  setup.mockInput.pressEscape()
  await setup.waitFor(() => text(setup, "cp099-escapes") === "escapes 1")
  expect(sidebar(setup, setup.sessions.root.title)).toBe(true)
})

test("native tabs stay hidden on a framed page, so the sidebar sees the full width", async () => {
  await using setup = await createSidebarFixture({
    width: 150,
    config: { tabs: { mode: "on", layout: "vertical" } },
  })
  await ready(setup)
  await setup.waitFor(() => node(setup, "session-pane").x > 0)
  // Beside the vertical tabs the session has too few columns for an inline sidebar.
  expect(sidebar(setup, setup.sessions.root.title)).toBe(false)

  await press(setup, "F7", (frame) => frame.includes("PLUGIN PAGE A"))
  expect(node(setup, "session-pane").x).toBe(0)
  expect(sidebar(setup, setup.sessions.root.title)).toBe(true)
  expect(node(setup, "cp099-page").width).toBe(150 - SESSION_SIDEBAR_WIDTH)
})

async function createSidebarFixture(input: { width: number; config?: Config.Info; fetch?: FetchHandler }) {
  // Prompt drafts outlive an app instance within a process, so each test needs its own session identities.
  const sessions = sidebarSessions(`_${crypto.randomUUID()}`)
  const backend = sidebarBackend(sessions)
  const setup = await createAppFixture({
    width: input.width,
    height: 36,
    args: { sessionID: sessions.root.id },
    config: {
      animations: false,
      tabs: { mode: "off" },
      keybinds: { "session.sidebar.toggle": "ctrl+b" },
      plugins: [
        {
          package: plugin,
          options: { root: sessions.root.id, other: sessions.other.id, child: sessions.child.id },
        },
      ],
      ...input.config,
    },
    fetch: async (url, request) => (await input.fetch?.(url, request)) ?? backend(url, request),
  })
  return { ...setup, sessions }
}

type Fixture = Awaited<ReturnType<typeof createSidebarFixture>>

async function ready(setup: Fixture) {
  await setup.ready
  await setup.waitForFrame(
    (frame) =>
      frame.includes(setup.sessions.root.message.text) &&
      frame.includes("Build · Model Fixture") &&
      frame.includes("SIDEBAR PROBE READY"),
    { maxPasses: 120 },
  )
  await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)
}

async function press(setup: Fixture, key: string, until: (frame: string) => boolean) {
  setup.mockInput.pressKey(key)
  await setup.waitForFrame(until, { maxPasses: 120 })
}

// Opens the command palette with a query and returns the frame showing its results. Typing the query in lower case
// keeps it apart from the capitalized titles it lists.
async function search(setup: Fixture, query: string) {
  setup.mockInput.pressKey("p", { ctrl: true })
  await setup.waitForFrame((frame) => frame.includes("Commands"))
  await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof InputRenderable)
  await setup.mockInput.typeText(query)
  await setup.waitForFrame((frame) => frame.includes(query))
  await setup.flush()
  return setup.captureCharFrame()
}

// Opens Settings on its Sidebar row through the palette, as a user would.
async function openSidebarSetting(setup: Fixture) {
  setup.mockInput.pressKey("p", { ctrl: true })
  await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof InputRenderable)
  await setup.mockInput.typeText("side panel")
  await setup.waitForFrame((frame) => /Sidebar\s+Settings · Session/.test(frame))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Settings") && /Sidebar\s+auto/.test(frame))
}

async function listed(setup: Fixture, query: string) {
  const frame = await search(setup, query)
  setup.mockInput.pressEscape()
  await setup.waitForFrame((next) => !next.includes("Commands"))
  return frame
}

// The native sidebar is the session title in the rightmost columns; a page has no header that could show it elsewhere.
function sidebar(setup: Fixture, title: string) {
  return setup
    .captureCharFrame()
    .split("\n")
    .some((line) => line.indexOf(title) >= setup.renderer.width - SESSION_SIDEBAR_WIDTH)
}

function node(setup: Fixture, id: string) {
  const result = setup.renderer.root.findDescendantById(id)
  if (!result) throw new Error(`Missing renderable: ${id}\n${setup.captureCharFrame()}`)
  return result
}

function has(setup: Fixture, id: string) {
  return setup.renderer.root.findDescendantById(id) !== undefined
}

function text(setup: Fixture, id: string) {
  const result = node(setup, id)
  if (!(result instanceof TextRenderable)) throw new Error(`Not a text renderable: ${id}`)
  return result.plainText
}

function field(setup: Fixture) {
  const result = node(setup, "cp099-input")
  if (!(result instanceof InputRenderable)) throw new Error("cp099-input is not an input")
  return result
}

// The fake plugin's page renders and cleanups so far, in order. A cleanup is logged a frame after its page leaves the
// tree, so read after the pending frames have run.
async function events(setup: Fixture) {
  await setup.flush()
  return text(setup, "cp099-events").split(",").filter(Boolean)
}
