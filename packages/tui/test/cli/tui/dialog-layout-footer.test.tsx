/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { createSignal, Show } from "solid-js"
import { emptyThemeSource, tmpdir } from "../../fixture/fixture"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

// A dialog with a legacy footer must build that footer once. Reading the JSX prop builds it again, so a second,
// never-shown footer once came with every such dialog, each holding a renderer resize listener of its own; with
// a toast and the Connect screen open over a session that reached the renderer's listener budget of 15.
async function mountLayout(root: string, newDesigns: boolean) {
  const state = path.join(root, "state")
  await mkdir(state, { recursive: true })
  const config = createTuiResolvedConfig(newDesigns ? { experimental: { "new-designs": true } } : {})
  const [
    { ConfigProvider },
    { ThemeProvider },
    { Keymap },
    { DialogFooter, DialogHeader, DialogLayout, DialogProvider },
    { ToastProvider },
  ] = await Promise.all([
    import("../../../src/config"),
    import("../../../src/context/theme"),
    import("../../../src/context/keymap"),
    import("../../../src/ui/dialog"),
    import("../../../src/ui/toast"),
  ])
  const [open, setOpen] = createSignal(false)
  const built = { legacy: 0 }

  function LegacyFooter() {
    built.legacy++
    return <DialogFooter actions={{ secondary: [{ title: "legacy-open", key: "o" }] }} />
  }

  const app = await testRender(
    () => (
      <TestTuiContexts directory={root} paths={{ home: root, state, worktree: root }}>
        <ConfigProvider config={config}>
          <Keymap.Provider>
            <ThemeProvider mode="dark" source={emptyThemeSource}>
              <ToastProvider>
                <DialogProvider>
                  <box>
                    <text>base</text>
                    <Show when={open()}>
                      <DialogLayout
                        header={<DialogHeader title="Layout under test" />}
                        footer={{ actions: { primary: [{ title: "new-go", key: "enter" }] } }}
                        legacyFooter={<LegacyFooter />}
                      >
                        <text>body</text>
                      </DialogLayout>
                    </Show>
                  </box>
                </DialogProvider>
              </ToastProvider>
            </ThemeProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 80, height: 24 },
  )
  app.renderer.start()
  await app.waitForFrame((frame) => frame.includes("base"))
  const resize = () => (app.renderer as unknown as { listenerCount(event: string): number }).listenerCount("resize")
  return { app, built, resize, setOpen }
}

test("a legacy footer is built once and adds one resize listener", async () => {
  await using tmp = await tmpdir()
  const layout = await mountLayout(tmp.path, false)
  try {
    const before = layout.resize()
    layout.setOpen(true)
    await layout.app.waitForFrame((frame) => frame.includes("legacy-open"))
    expect(layout.built.legacy).toBe(1)
    expect(layout.resize()).toBe(before + 1)
    expect(layout.app.captureCharFrame()).not.toContain("new-go")
    layout.setOpen(false)
    await layout.app.waitForFrame((frame) => !frame.includes("legacy-open"))
    expect(layout.resize()).toBe(before)
  } finally {
    layout.app.renderer.destroy()
  }
})

test("under the new designs the legacy footer is never built", async () => {
  await using tmp = await tmpdir()
  const layout = await mountLayout(tmp.path, true)
  try {
    const before = layout.resize()
    layout.setOpen(true)
    await layout.app.waitForFrame((frame) => frame.includes("new-go"))
    expect(layout.built.legacy).toBe(0)
    expect(layout.resize()).toBe(before + 1)
    expect(layout.app.captureCharFrame()).not.toContain("legacy-open")
  } finally {
    layout.app.renderer.destroy()
  }
})
