/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { MouseButton } from "@opentui/core"
import { expect, test } from "bun:test"
import { ConfigProvider } from "../../src/config"
import { EMPTY_SESSION_TAB_STATUS, SessionTabs, type SessionTabsController } from "../../src/component/session-tabs"
import { ThemeProvider } from "../../src/context/theme"
import { DialogProvider } from "../../src/ui/dialog"
import { Keymap } from "../../src/context/keymap"
import { ToastProvider } from "../../src/ui/toast"
import { emptyThemeSource } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

// ACF CP-ocp-070 C17: on the tab being viewed, "Copy session ID" copies the session on screen (a subagent when one is
// open) and "Copy root session ID" copies the tab's own; on any other tab the menu is upstream's.
async function menu(viewed: string | undefined, tab: number) {
  const copied: string[] = []
  const controller = {
    tabs: () => [
      { sessionID: "ses_root_a", title: "First" },
      { sessionID: "ses_root_b", title: "Second" },
    ],
    current: () => "ses_root_a",
    viewed: () => viewed,
    select() {},
    close() {},
    move() {},
    status: () => EMPTY_SESSION_TAB_STATUS,
  } satisfies SessionTabsController
  const app = await testRender(
    () => (
      <TestTuiContexts clipboard={{ write: async (text) => void copied.push(text), read: async () => undefined }}>
        <ConfigProvider config={createTuiResolvedConfig({ tabs: { mode: "on" } })}>
          <Keymap.Provider>
            <ThemeProvider mode="dark" source={emptyThemeSource}>
              <ToastProvider>
                <DialogProvider>
                  <SessionTabs controller={controller} animations={false} />
                </DialogProvider>
              </ToastProvider>
            </ThemeProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 60, height: 12 },
  )
  app.renderer.start()
  await app.waitForFrame((frame) => frame.includes("Second"))
  const top = app.captureCharFrame().split("\n")[0]!
  await app.mockMouse.click(top.indexOf(tab === 0 ? "First" : "Second") + 1, 0, MouseButton.RIGHT)
  await app.waitForFrame((frame) => frame.includes("Rename"))
  return { app, copied }
}

async function choose(app: Awaited<ReturnType<typeof menu>>["app"], title: string) {
  const lines = app.captureCharFrame().split("\n")
  const row = lines.findIndex((line) => line.trimEnd().endsWith(title) || line.includes(`${title} `))
  expect(row).toBeGreaterThan(0)
  await app.mockMouse.click(lines[row]!.indexOf(title) + 1, row)
}

test("a subagent on screen: Copy session ID copies it, Copy root session ID copies the tab's root", async () => {
  const first = await menu("ses_child_x", 0)
  try {
    expect(first.app.captureCharFrame()).toContain("Copy root session ID")
    await choose(first.app, "Copy session ID")
    await first.app.waitFor(() => first.copied.length === 1)
    expect(first.copied).toEqual(["ses_child_x"])
  } finally {
    first.app.renderer.destroy()
  }
  const second = await menu("ses_child_x", 0)
  try {
    await choose(second.app, "Copy root session ID")
    await second.app.waitFor(() => second.copied.length === 1)
    expect(second.copied).toEqual(["ses_root_a"])
  } finally {
    second.app.renderer.destroy()
  }
})

test("the root on screen, or another tab: one Copy session ID for the tab", async () => {
  const root = await menu("ses_root_a", 0)
  try {
    expect(root.app.captureCharFrame()).not.toContain("Copy root session ID")
    await choose(root.app, "Copy session ID")
    await root.app.waitFor(() => root.copied.length === 1)
    expect(root.copied).toEqual(["ses_root_a"])
  } finally {
    root.app.renderer.destroy()
  }
  const other = await menu("ses_child_x", 1)
  try {
    expect(other.app.captureCharFrame()).not.toContain("Copy root session ID")
    await choose(other.app, "Copy session ID")
    await other.app.waitFor(() => other.copied.length === 1)
    expect(other.copied).toEqual(["ses_root_b"])
  } finally {
    other.app.renderer.destroy()
  }
})
