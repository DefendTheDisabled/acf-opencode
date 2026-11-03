import { expect, test } from "bun:test"
import { MouseButton, TextareaRenderable, TextRenderable } from "@opentui/core"
import { mkdirSync } from "node:fs"
import path from "node:path"
import { SESSION_SIDEBAR_WIDTH } from "../src/ui/layout"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import type { TabsControl } from "./fixture/plugin/tabs/tui"
import { sidebarBackend, sidebarSessions } from "./fixture/plugin-sidebar-backend"

// CP-ocp-100: a plugin page opened with ui.tabs.openRoute gets its own native tab, beside the session tabs and never
// saved; ui.tabs.scopes reads the saved layouts. The real app runs against the fake plugin in fixture/plugin/tabs,
// which opens jobs A and B in tabs on F7 and F8, moves the job on screen to its plan on F9, navigates in place on F6,
// unregisters its route on F10 and prints what it reads. Tab selection and close are the host's own commands, bound to
// F1-F3 and Ctrl+W below.
const plugin = path.join(import.meta.dir, "fixture", "plugin", "tabs")

type Layout = "horizontal" | "vertical"

test.each(["horizontal", "vertical"] as const)(
  "openRoute opens a titled native tab for the invoking plugin, beside the session tabs, with %s tabs",
  async (layout) => {
    await using setup = await createTabsFixture({ layout })
    await ready(setup)
    const root = setup.sessions.root
    expect(tabs(setup)).not.toContain("Job A")

    await press(setup, "F7", (frame) => frame.includes("PAGE A"))
    // The destination named no plugin: the public API gave it the invoking plugin's ID.
    expect(JSON.parse(text(setup, "cp100-route"))).toEqual({
      type: "plugin",
      id: "fixture.tabs",
      name: "job",
      title: "Job A",
      data: { job: "A", archive: false, returnRoute: { type: "session", sessionID: root.id } },
    })
    expect(tabs(setup)).toContain("Job A")
    // Session tabs first, plugin tabs after.
    expect(tabs(setup).indexOf(root.title)).toBeLessThan(tabs(setup).indexOf("Job A"))

    await press(setup, "F8", (frame) => frame.includes("PAGE B"))
    expect(tabs(setup)).toContain("Job A")
    expect(tabs(setup)).toContain("Job B")
    expect(tabs(setup).indexOf("Job A")).toBeLessThan(tabs(setup).indexOf("Job B"))

    // What the page reads: the saved layouts of other scopes, and the session tabs only.
    expect(text(setup, "cp100-scopes")).toBe("global=ses_saved_global foreign=ses_saved_foreign")
    expect(text(setup, "cp100-sessions")).toBe(`sessions=${root.id} active=none root=${root.id}`)

    // Plugin tabs are memory-only: the saved layout holds the root session and nothing of them.
    const saved = await Bun.file(setup.file).json()
    expect(saved.cwd[setup.cwd].tabs.map((tab: { sessionID: string }) => tab.sessionID)).toEqual([root.id])
    expect(JSON.stringify(saved)).not.toMatch(/plugin:|fixture\.tabs|Job [AB]/)
  },
)

test("tab keys switch between session and plugin tabs, a job moves to its plan in place, and close picks a neighbour", async () => {
  await using setup = await createTabsFixture({ indicators: "numbers" })
  await ready(setup)
  const root = setup.sessions.root
  await press(setup, "F7", (frame) => frame.includes("PAGE A"))
  await press(setup, "F8", (frame) => frame.includes("PAGE B"))
  // Sessions first, then plugin tabs in the order they were opened, numbered across both.
  expect(tabs(setup)).toContain(`1 ${root.title}`)
  expect(tabs(setup)).toContain("2 Job A")
  expect(tabs(setup)).toContain("3 Job B")

  await press(setup, "F2", (frame) => frame.includes("PAGE A"))
  expect(JSON.parse(text(setup, "cp100-route"))).toMatchObject({ title: "Job A", data: { job: "A" } })
  await press(setup, "F3", (frame) => frame.includes("PAGE B"))
  await press(setup, "F1", (frame) => frame.includes(root.message.text))
  // Away from every plugin page, the tabs keep their routes.
  expect(tabs(setup)).toContain("2 Job A")
  expect(tabs(setup)).toContain("3 Job B")

  // The job on screen follows its plugin's in-place navigation: tab, title and page change together.
  await press(setup, "F2", (frame) => frame.includes("PAGE A"))
  await press(setup, "F9", (frame) => frame.includes("PAGE A PLAN"))
  expect(tabs(setup)).toContain("2 Plan A")
  expect(tabs(setup)).not.toContain("Job A")
  expect(tabs(setup)).toContain("3 Job B")
  // ... and keeps that route while another tab is shown, and when it is shown again.
  const other = await press(setup, "F3", (frame) => frame.includes("PAGE B"))
  expect(other).not.toContain("PAGE A PLAN")
  expect(JSON.parse(text(setup, "cp100-route"))).toMatchObject({ title: "Job B", data: { job: "B" } })
  await press(setup, "F2", (frame) => frame.includes("PAGE A PLAN"))
  expect(JSON.parse(text(setup, "cp100-route"))).toMatchObject({ title: "Plan A", data: { job: "A", view: "plan" } })

  // Close the tab on screen: its neighbour takes over, then the session once no plugin tab is left.
  await press(setup, "w", (frame) => frame.includes("PAGE B"), { ctrl: true })
  expect(tabs(setup)).not.toContain("Plan A")
  expect(tabs(setup)).toContain("2 Job B")
  const last = await press(setup, "w", (frame) => frame.includes(root.message.text), { ctrl: true })
  expect(tabs(setup)).not.toContain("Job B")
  expect(tabs(setup)).toContain(root.title)
  expect(last).not.toContain("PAGE")
})

test("an ordinary plugin page keeps hiding the strip and never rewrites a tab", async () => {
  await using setup = await createTabsFixture({})
  await ready(setup)
  const root = setup.sessions.root

  // From the session, in place: no tab opens and the strip stays hidden, as before.
  await press(setup, "F6", (frame) => frame.includes("PAGE C"))
  expect(tabs(setup)).not.toContain(root.title)
  expect(JSON.parse(text(setup, "cp100-route"))).toMatchObject({ title: "Ordinary C", data: { job: "C" } })
  await press(setup, "F1", (frame) => frame.includes(root.message.text))

  await press(setup, "F7", (frame) => frame.includes("PAGE A"))
  await press(setup, "F8", (frame) => frame.includes("PAGE B"))
  await press(setup, "F1", (frame) => frame.includes(root.message.text))
  // The same plugin navigating in place after the tabs were left does not turn into a tab, nor rewrite one.
  const ordinary = await press(setup, "F6", (frame) => frame.includes("PAGE C"))
  expect(tabs(setup)).not.toContain("Job A")
  expect(ordinary).not.toContain("Job B")
  await press(setup, "F2", (frame) => frame.includes("PAGE A"))
  expect(JSON.parse(text(setup, "cp100-route"))).toMatchObject({ title: "Job A", data: { job: "A" } })
  expect(tabs(setup)).toContain("Job A")
  expect(tabs(setup)).toContain("Job B")
  expect(tabs(setup)).not.toContain("Ordinary C")
})

test.each(["horizontal", "vertical"] as const)(
  "dragging reorders plugin tabs among themselves and never across the session tabs, with %s tabs",
  async (layout) => {
    await using setup = await createTabsFixture({ layout })
    await ready(setup)
    const root = setup.sessions.root
    await press(setup, "F7", (frame) => frame.includes("PAGE A"))
    await press(setup, "F8", (frame) => frame.includes("PAGE B"))
    const order = () => [root.title, "Job A", "Job B"].sort((a, b) => tabs(setup).indexOf(a) - tabs(setup).indexOf(b))
    const drag = async (from: string, to: string) => {
      const start = locate(setup, from)
      const end = locate(setup, to)
      await setup.mockMouse.drag(start.x, start.y, end.x, end.y)
      await setup.flush()
    }
    expect(order()).toEqual([root.title, "Job A", "Job B"])

    // Control: among the plugin tabs a drag reorders, so the drags below do reach the strip's handlers.
    await drag("Job B", "Job A")
    expect(order()).toEqual([root.title, "Job B", "Job A"])
    // Onto the session tab, a plugin tab stops at the edge of its group; and a session tab stays before them.
    await drag("Job B", root.title)
    expect(order()).toEqual([root.title, "Job B", "Job A"])
    await drag(root.title, "Job A")
    expect(order()).toEqual([root.title, "Job B", "Job A"])
  },
)

test("a plugin tab's menu offers Close but neither Rename nor Copy session ID, which a session tab's keeps", async () => {
  await using setup = await createTabsFixture({})
  await ready(setup)
  const root = setup.sessions.root
  await press(setup, "F7", (frame) => frame.includes("PAGE A"))

  const open = async (title: string) => {
    await setup.mockMouse.click(tabs(setup).indexOf(title) + 1, 0, MouseButton.RIGHT)
    return setup.waitForFrame((frame) => frame.includes("Close"), { maxPasses: 120 })
  }
  const dismiss = async () => {
    setup.mockInput.pressEscape()
    await setup.waitForFrame((frame) => !frame.includes("Close"), { maxPasses: 120 })
  }

  const pluginMenu = await open("Job A")
  expect(pluginMenu).not.toContain("Rename")
  expect(pluginMenu).not.toContain("Copy session ID")
  await dismiss()
  // The same reading finds both entries on a session tab.
  const sessionMenu = await open(root.title)
  expect(sessionMenu).toContain("Rename")
  expect(sessionMenu).toContain("Copy session ID")
  await dismiss()

  // Close from the plugin tab's menu closes it; the neighbouring session tab takes over.
  await open("Job A")
  const lines = setup.captureCharFrame().split("\n")
  const row = lines.findIndex((line, index) => index > 0 && line.includes("Close"))
  await setup.mockMouse.click(lines[row]!.indexOf("Close") + 1, row)
  await setup.waitForFrame((frame) => frame.includes(root.message.text), { maxPasses: 120 })
  expect(tabs(setup)).not.toContain("Job A")
})

test("unregistering the route leaves a closable tab on the unknown-route screen", async () => {
  await using setup = await createTabsFixture({})
  await ready(setup)
  const root = setup.sessions.root
  await press(setup, "F7", (frame) => frame.includes("PAGE A"))

  const frame = await press(setup, "F10", (frame) => frame.includes("Unknown plugin route: fixture.tabs/job"))
  expect(frame).not.toContain("PAGE A")
  expect(tabs(setup)).toContain("Job A")

  await press(setup, "w", (frame) => frame.includes(root.message.text), { ctrl: true })
  expect(tabs(setup)).not.toContain("Job A")
})

test("openRoute opens nothing and navigates nowhere while tabs are off", async () => {
  await using setup = await createTabsFixture({ tabs: "off" })
  await ready(setup)
  const root = setup.sessions.root
  const context = setup.control.context!
  expect(context.ui.tabs.enabled()).toBe(false)
  expect(context.ui.tabs.openRoute({ type: "plugin", name: "job", title: "Job Z", data: { job: "Z" } })).toBe(false)

  // The same key reaches the plugin and does nothing; a key that navigates in place shows the layer is live.
  setup.mockInput.pressKey("F7")
  await setup.flush()
  expect(setup.captureCharFrame()).not.toContain("PAGE")
  expect(setup.captureCharFrame()).toContain(root.message.text)
  await press(setup, "F6", (frame) => frame.includes("PAGE C"))
})

test("the public tab methods stay session-only while a plugin tab is shown", async () => {
  await using setup = await createTabsFixture({})
  await ready(setup)
  const root = setup.sessions.root
  const api = setup.control.context!.ui.tabs
  await press(setup, "F7", (frame) => frame.includes("PAGE A"))

  expect(api.list().map((tab) => [tab.sessionID, tab.active])).toEqual([[root.id, false]])
  // No session tab is the active one, so Close without an ID matches nothing and the plugin tab stays.
  expect(api.close()).toBe(false)
  await setup.flush()
  expect(setup.captureCharFrame()).toContain("PAGE A")
  expect(tabs(setup)).toContain("Job A")
  // Control: a session tab closes by its ID, and the plugin tab on screen is left alone.
  expect(api.close(root.id)).toBe(true)
  await setup.waitFor(() => !tabs(setup).includes(root.title))
  expect(tabs(setup)).toContain("Job A")
  expect(api.list()).toEqual([])
})

type Fixture = Awaited<ReturnType<typeof createTabsFixture>>

async function createTabsFixture(input: { layout?: Layout; tabs?: "on" | "off"; indicators?: "numbers" }) {
  const layout = input.layout ?? "horizontal"
  // Prompt drafts outlive an app instance within a process, so each test needs its own session identities.
  const sessions = sidebarSessions(`_${crypto.randomUUID()}`)
  const backend = sidebarBackend(sessions)
  const state = await tmpdir()
  const foreign = path.join(state.path, "foreign")
  // Saved layouts of two other scopes, read before the app starts: the global strip and a directory's of its own.
  const file = path.join(state.path, "test", "tui", "tabs.json")
  mkdirSync(path.dirname(file), { recursive: true })
  await Bun.write(
    file,
    JSON.stringify({
      global: { tabs: [{ sessionID: "ses_saved_global" }], unread: {} },
      cwd: { [foreign]: { tabs: [{ sessionID: "ses_saved_foreign" }], unread: {} } },
    }),
  )
  const control: TabsControl = {}
  const globals = globalThis as { __cp100?: TabsControl }
  globals.__cp100 = control
  const setup = await createAppFixture({
    width: 150,
    height: 36,
    state: state.path,
    args: { sessionID: sessions.root.id },
    config: {
      animations: false,
      tabs: { mode: input.tabs ?? "on", layout, ...(input.indicators ? { indicators: input.indicators } : {}) },
      keybinds: {
        "session.tab.select.1": "f1",
        "session.tab.select.2": "f2",
        "session.tab.select.3": "f3",
        "session.tab.close": "ctrl+w",
      },
      plugins: [{ package: plugin, options: { root: sessions.root.id, foreignDirectory: foreign } }],
    },
    fetch: backend,
  })
  return {
    ...setup,
    sessions,
    layout,
    tabsOn: (input.tabs ?? "on") === "on",
    control,
    file,
    cwd: process.cwd(),
    async [Symbol.asyncDispose]() {
      try {
        await setup[Symbol.asyncDispose]()
      } finally {
        delete globals.__cp100
        await state[Symbol.asyncDispose]()
      }
    },
  }
}

async function ready(setup: Fixture) {
  await setup.ready
  await setup.waitForFrame(
    (frame) =>
      frame.includes(setup.sessions.root.message.text) &&
      frame.includes("Build · Model Fixture") &&
      frame.includes("CP100 READY"),
    { maxPasses: 120 },
  )
  await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)
  // The root session joins the strip once its admission is saved.
  if (setup.tabsOn)
    await setup.waitForFrame((frame) => strip(setup.layout, frame).includes(setup.sessions.root.title), {
      maxPasses: 120,
    })
}

async function press(setup: Fixture, key: string, until: (frame: string) => boolean, modifiers?: { ctrl?: boolean }) {
  setup.mockInput.pressKey(key, modifiers)
  return setup.waitForFrame(until, { maxPasses: 120 })
}

// Where the tabs are drawn: the top row, or the columns of the rail beside the page.
function strip(layout: Layout, frame: string) {
  const lines = frame.split("\n")
  if (layout === "vertical") return lines.map((line) => line.slice(0, SESSION_SIDEBAR_WIDTH)).join("\n")
  return lines[0] ?? ""
}

function tabs(setup: Fixture) {
  return strip(setup.layout, setup.captureCharFrame())
}

// A point inside the tab whose title is drawn there.
function locate(setup: Fixture, title: string) {
  const lines = setup.captureCharFrame().split("\n")
  const y =
    setup.layout === "vertical" ? lines.findIndex((line) => line.slice(0, SESSION_SIDEBAR_WIDTH).includes(title)) : 0
  return { x: lines[y]!.indexOf(title) + 1, y }
}

function text(setup: Fixture, id: string) {
  const result = setup.renderer.root.findDescendantById(id)
  if (!(result instanceof TextRenderable))
    throw new Error(`Missing text renderable: ${id}\n${setup.captureCharFrame()}`)
  return result.plainText
}
