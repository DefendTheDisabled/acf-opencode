/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { createSignal, Show, type JSX } from "solid-js"
import { ConfigProvider, resolve, useConfig, type Info } from "../../../src/config"
import { Keymap } from "../../../src/context/keymap"
import { ThemeProvider, useThemes } from "../../../src/context/theme"
import { DialogFooter, DialogHeader, DialogLayout, DialogProvider } from "../../../src/ui/dialog"
import { ToastProvider } from "../../../src/ui/toast"
import { emptyThemeSource, tmpdir } from "../../fixture/fixture"
import { TestTuiContexts } from "../../fixture/tui-environment"

// A dialog with a legacy footer must build that footer once. Reading the JSX prop builds it again, so a second,
// never-shown footer once came with every such dialog, each holding a renderer resize listener of its own; with
// a toast and the Connect screen open over a session that reached the renderer's listener budget of 15.
// The fix must keep the old choice of layout: a supplied legacy footer that currently renders nothing (the update
// dialog while installing) still selects the legacy layout, not the new-designs footer.
async function mountLayout(root: string, input: { classic?: boolean; legacy: () => JSX.Element }) {
  const state = path.join(root, "state")
  await mkdir(state, { recursive: true })
  // ACF: exercise both target configurations: both choices explicit in classic, neither in stock.
  const settings: Info = input.classic
    ? { theme: { name: "opencode-classic" }, experimental: { "new-designs": false } }
    : {}
  const [open, setOpen] = createSignal(false)
  const holder: { config?: ReturnType<typeof useConfig>; themes?: ReturnType<typeof useThemes> } = {}

  function Probe() {
    holder.config = useConfig()
    holder.themes = useThemes()
    return null
  }

  const app = await testRender(
    () => (
      <TestTuiContexts directory={root} paths={{ home: root, state, worktree: root }}>
        <ConfigProvider
          config={resolve(settings, { terminalSuspend: process.platform !== "win32", environment: {} })}
          service={{
            get: async () => settings,
            update: async (update) => {
              update(settings)
              return settings
            },
          }}
        >
          <Keymap.Provider>
            <ThemeProvider mode="dark" source={emptyThemeSource}>
              <ToastProvider>
                <DialogProvider>
                  <Probe />
                  <box>
                    <text>base</text>
                    <Show when={open()}>
                      <DialogLayout
                        header={<DialogHeader title="Layout under test" />}
                        footer={{ actions: { primary: [{ title: "new-go", key: "enter" }] } }}
                        legacyFooter={input.legacy()}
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
  const designs = async (enabled: boolean) => {
    await holder.config?.update((draft) => {
      draft.experimental = { "new-designs": enabled }
    })
  }
  return { app, designs, resize, setOpen, palette: () => holder.themes?.selected }
}

function counted() {
  const built = { legacy: 0 }
  function LegacyFooter() {
    built.legacy++
    return <DialogFooter actions={{ secondary: [{ title: "legacy-open", key: "o" }] }} />
  }
  return { built, LegacyFooter }
}

test("a legacy footer is built once and adds one resize listener", async () => {
  await using tmp = await tmpdir()
  const footer = counted()
  const layout = await mountLayout(tmp.path, { classic: true, legacy: () => <footer.LegacyFooter /> })
  try {
    expect(layout.palette()).toBe("opencode-classic")
    const before = layout.resize()
    layout.setOpen(true)
    await layout.app.waitForFrame((frame) => frame.includes("legacy-open"))
    expect(footer.built.legacy).toBe(1)
    expect(layout.resize()).toBe(before + 1)
    expect(layout.app.captureCharFrame()).not.toContain("new-go")
    layout.setOpen(false)
    await layout.app.waitForFrame((frame) => !frame.includes("legacy-open"))
    expect(layout.resize()).toBe(before)
  } finally {
    layout.app.renderer.destroy()
  }
})

test("under the default new designs the legacy footer is never built", async () => {
  await using tmp = await tmpdir()
  const footer = counted()
  const layout = await mountLayout(tmp.path, { legacy: () => <footer.LegacyFooter /> })
  try {
    expect(layout.palette()).toBe("opencode")
    const before = layout.resize()
    layout.setOpen(true)
    await layout.app.waitForFrame((frame) => frame.includes("new-go"))
    expect(footer.built.legacy).toBe(0)
    expect(layout.resize()).toBe(before + 1)
    expect(layout.app.captureCharFrame()).not.toContain("legacy-open")
  } finally {
    layout.app.renderer.destroy()
  }
})

test("a supplied legacy footer that renders nothing keeps the legacy layout", async () => {
  await using tmp = await tmpdir()
  const footer = counted()
  const [visible, setVisible] = createSignal(false)
  function Conditional() {
    return (
      <Show when={visible()}>
        <footer.LegacyFooter />
      </Show>
    )
  }
  const layout = await mountLayout(tmp.path, { classic: true, legacy: () => <Conditional /> })
  try {
    const before = layout.resize()
    layout.setOpen(true)
    await layout.app.waitForFrame((frame) => frame.includes("body"))
    expect(layout.app.captureCharFrame()).not.toContain("new-go")
    expect(layout.resize()).toBe(before)
    setVisible(true)
    await layout.app.waitForFrame((frame) => frame.includes("legacy-open"))
    expect(layout.resize()).toBe(before + 1)
    setVisible(false)
    await layout.app.waitForFrame((frame) => !frame.includes("legacy-open"))
    expect(layout.app.captureCharFrame()).not.toContain("new-go")
    expect(layout.resize()).toBe(before)
    expect(footer.built.legacy).toBe(1)
  } finally {
    layout.app.renderer.destroy()
  }
})

test("switching designs while a dialog is open builds only the footer it shows", async () => {
  await using tmp = await tmpdir()
  const footer = counted()
  const layout = await mountLayout(tmp.path, { classic: true, legacy: () => <footer.LegacyFooter /> })
  try {
    const before = layout.resize()
    layout.setOpen(true)
    await layout.app.waitForFrame((frame) => frame.includes("legacy-open"))
    await layout.designs(true)
    await layout.app.waitForFrame((frame) => frame.includes("new-go") && !frame.includes("legacy-open"))
    expect(layout.palette()).toBe("opencode-classic")
    expect(footer.built.legacy).toBe(1)
    expect(layout.resize()).toBe(before + 1)
    await layout.designs(false)
    await layout.app.waitForFrame((frame) => frame.includes("legacy-open") && !frame.includes("new-go"))
    expect(footer.built.legacy).toBe(2)
    expect(layout.resize()).toBe(before + 1)
  } finally {
    layout.app.renderer.destroy()
  }
})
