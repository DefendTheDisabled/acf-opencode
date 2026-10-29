import { expect, test } from "bun:test"
import { createTestRenderer } from "@opentui/core/testing"
import { Effect, FileSystem } from "effect"
import { Global } from "@opencode/util/global"
import { createEventStream, createFetch, directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"

// CP-ocp-093: a described synthetic notice is one line that opens to its full text.
const description =
  "ISC notice · NEED from partner-opus@opencode-pr · stm-search-coord#12883 · Core request for the TUI"
const body = [
  "  ISC: NEED [13041] from principal-opus@inter-coordination on state-model/stm-search-coord.",
  "Read it with:",
  "  isc read --job state-model/stm-search-coord --seq 13041-13041",
  "",
  "Then answer on the job, or dismiss it if it is not yours.",
  "Last line of the notice text.",
]

async function start(width: number, settings: Record<string, any>) {
  const state = await tmpdir()
  const setup = await createTestRenderer({ width, height: 30, kittyKeyboard: true })
  await setup.renderer.setupTerminal()
  setup.renderer.start()
  const session = {
    id: "ses_notice",
    title: "Notices",
    projectID: "project",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const messages = [
    { id: "user-0", type: "user", text: "Before the notices", time: { created: 0 } },
    {
      id: "notice-0",
      type: "synthetic",
      text: body.join("\n"),
      description,
      metadata: { source: "isc" },
      time: { created: 1 },
    },
    { id: "notice-1", type: "synthetic", text: "Plain notice", description: "Plain notice", time: { created: 2 } },
    { id: "user-1", type: "user", text: "After the notices", time: { created: 3 } },
  ]
  const calls = createFetch((url) => {
    if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
    if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
    if (url.pathname === `/api/session/${session.id}/message`) return json({ data: messages.toReversed(), cursor: {} })
    if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
    if (url.pathname === `/api/session/${session.id}/permission`) return json({ data: [] })
    return undefined
  }, createEventStream())
  const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: (request) => calls.fetch(request) })
  const { run } = await import("../src/app")
  const task = Effect.runPromise(
    run({
      app: { name: "test", version: "test", channel: "test" },
      server: { endpoint: { url: server.url.toString() } },
      config: {
        get: async () => settings,
        update: async (change: (draft: any) => void) => {
          change(settings)
          return settings
        },
      },
      packages: { prepare: async () => ({ directory: "" }) },
      args: { sessionID: session.id },
      terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: () => {} }),
      log: () => {},
    }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
  )
  return {
    setup,
    lines: () => setup.captureCharFrame().split("\n"),
    // offset: column within the text; a second click within a column of the first on the same row is a double click,
    // which selects a word (opentui), so tests move it.
    click: async (text: string, offset = 1) => {
      const lines = setup.captureCharFrame().split("\n")
      const y = lines.findIndex((line) => line.includes(text))
      expect(y).toBeGreaterThanOrEqual(0)
      await setup.mockMouse.click(lines[y].indexOf(text) + offset, y)
      await setup.waitForVisualIdle()
    },
    stop: async () => {
      setup.renderer.destroy()
      await task
      await server.stop()
      await state[Symbol.asyncDispose]()
    },
  }
}

test("a described notice opens to its full text on click and closes again", async () => {
  const app = await start(60, { animations: false, tabs: { mode: "off" } })
  try {
    await app.setup.waitForFrame((frame) => frame.includes("After the notices"))
    await app.setup.waitForVisualIdle()
    // Collapsed: one row, cut at the width, no text.
    const row = app.lines().find((line) => line.includes("+ ISC notice"))
    expect(row?.trimEnd().endsWith("…")).toBe(true)
    const collapsed = app.setup.captureCharFrame()
    expect(collapsed).not.toContain("for the TUI")
    expect(collapsed).not.toContain("Last line of the notice text.")
    const rows = app.lines()
    const at = rows.findIndex((line) => line.includes("+ ISC notice"))
    expect(rows[at + 1]?.trim()).toBe("")
    // A notice whose text is its description has nothing more to show.
    expect(app.lines().find((line) => line.includes("Plain notice"))).not.toContain("+ ")

    // Selecting text on the row does not open it.
    const from = rows[at].indexOf("ISC notice") + 5
    await app.setup.mockMouse.drag(from, at, from + 10, at)
    await app.setup.waitForVisualIdle()
    expect(app.setup.captureCharFrame()).not.toContain("Last line of the notice text.")
    await app.click("+ ISC notice")
    const open = app.setup.captureCharFrame()
    expect(open).toContain("- ISC notice")
    expect(open).toContain("for the TUI")
    for (const line of body.filter(Boolean)) expect(open).toContain(line.slice(0, 20))
    expect(open).toContain("Last line of the notice text.")
    // The text is shown as written: indented lines, the first included, keep their indent.
    const shown = app.lines()
    const header = shown.find((line) => line.includes("- ISC notice"))!
    const first = shown.find((line) => line.includes("ISC: NEED [13041]"))!
    const indented = shown.find((line) => line.includes("isc read --job"))!
    expect(first.indexOf("ISC: NEED")).toBe(header.indexOf("- ISC notice") + 2)
    expect(indented.indexOf("isc read")).toBe(header.indexOf("- ISC notice") + 2)

    await app.click("- ISC notice", 6)
    const closed = app.setup.captureCharFrame()
    expect(closed).toContain("+ ISC notice")
    expect(closed).not.toContain("Last line of the notice text.")
  } finally {
    await app.stop()
  }
})

test("with the scrollbar shown, a collapsed notice still takes one row", async () => {
  const app = await start(60, { animations: false, tabs: { mode: "off" }, session: { scrollbar: true } })
  try {
    await app.setup.waitForFrame((frame) => frame.includes("After the notices"))
    await app.setup.waitForVisualIdle()
    const rows = app.lines()
    const at = rows.findIndex((line) => line.includes("+ ISC notice"))
    expect(rows[at]).toContain("…")
    // The last columns hold the scrollbar track.
    expect(rows[at + 1]?.slice(0, 56).trim()).toBe("")
  } finally {
    await app.stop()
  }
})

test("session.notices show opens every notice, and its key toggles the setting", async () => {
  const settings: Record<string, any> = {
    animations: false,
    tabs: { mode: "off" },
    session: { notices: "show" },
    keybinds: { "session.toggle.notices": "f8" },
  }
  const app = await start(100, settings)
  try {
    await app.setup.waitForFrame((frame) => frame.includes("Last line of the notice text."))
    await app.setup.waitForVisualIdle()
    expect(app.setup.captureCharFrame()).not.toContain("- ISC notice")
    // Shown by setting: a click does not close it.
    await app.click("ISC notice")
    expect(app.setup.captureCharFrame()).toContain("Last line of the notice text.")

    app.setup.mockInput.pressKey("F8")
    await app.setup.waitForFrame((frame) => frame.includes("+ ISC notice"))
    expect(settings.session.notices).toBe("hide")
    expect(app.setup.captureCharFrame()).not.toContain("Last line of the notice text.")

    app.setup.mockInput.pressKey("F8")
    await app.setup.waitForFrame((frame) => frame.includes("Last line of the notice text."))
    expect(settings.session.notices).toBe("show")
  } finally {
    await app.stop()
  }
})
