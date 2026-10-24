/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import type { Context } from "@opencode/plugin/tui/context"
import { ConfigProvider } from "../../src/config"
import { ThemeProvider, useTheme } from "../../src/context/theme"
import { PromptFooter } from "../../src/feature-plugins/prompt/footer"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"
import { TestTuiContexts } from "../fixture/tui-environment"
import { directory } from "../fixture/tui-client"
import { tmpdir } from "../fixture/fixture"

// ACF CP-ocp-070 C16: in tree mode the running-subagent count is a spinner in the accent colour that opens the session
// tree, and the shell count is its own click target; panel mode keeps upstream's single target.
async function render(tree: boolean, running: boolean) {
  await using state = await tmpdir()
  const dispatched: string[] = []
  let accent: unknown
  const Footer = () => {
    const theme = useTheme()
    accent = theme.hue.accent[500]
    const context = {
      location: { directory: "/workspace" },
      theme,
      keymap: {
        shortcuts: (id: string) =>
          id === "session.child.first" ? ["↓"] : id === "command.palette.show" ? ["ctrl+p"] : [],
        dispatch: (id: string) => dispatched.push(id),
      },
      data: {
        session: {
          family: () => ["session", "child"],
          status: (id: string) => (id === "child" && running ? "running" : "idle"),
          get: () => ({ id: "session", location: { directory: "/workspace" } }),
          cost: () => 0,
          message: { list: () => [] },
        },
        shell: { list: () => [{ metadata: { sessionID: "session" } }] },
        location: { model: { list: () => [] } },
      },
    } as unknown as Context
    return <PromptFooter context={context} sessionID="session" mode="normal" showDetails={true} tree={tree} />
  }
  const app = await testRender(
    () => (
      <TestTuiContexts directory={directory} paths={{ state: state.path }}>
        <ConfigProvider config={createTuiResolvedConfig({ animations: false })}>
          <ThemeProvider mode="dark" source={{ discover: async () => ({}) }}>
            <box width="100%" flexDirection="row" justifyContent="space-between" gap={2}>
              <Footer />
            </box>
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 80, height: 1 },
  )
  await app.renderOnce()
  return { app, dispatched, accent }
}

test("tree mode: subagent count opens the tree, shell count opens the shells, accent colour", async () => {
  const { app, dispatched, accent } = await render(true, true)
  try {
    const frame = app.captureCharFrame()
    // The spinner (⋯ with animations off) and the count, both in the accent colour.
    expect(frame).toContain("⋯ 1 subagent")
    expect(frame).toContain("1 shell")
    expect(frame).not.toContain("↓ 1 subagent")
    const span = app
      .captureSpans()
      .lines.flatMap((line) => line.spans)
      .find((item) => item.text.includes("1 subagent"))
    expect(span?.fg).toEqual(accent as NonNullable<typeof span>["fg"])
    await app.mockMouse.click(frame.indexOf("1 subagent") + 1, 0)
    await app.mockMouse.click(frame.indexOf("1 shell") + 1, 0)
    expect(dispatched).toEqual(["session.tree", "session.shells"])
  } finally {
    app.renderer.destroy()
  }
})

test("panel mode: one target, upstream wording", async () => {
  const { app, dispatched } = await render(false, true)
  try {
    const frame = app.captureCharFrame()
    expect(frame).toContain("↓ 1 subagent")
    expect(frame).not.toContain("⋯")
    await app.mockMouse.click(frame.indexOf("1 shell") + 1, 0)
    expect(dispatched).toEqual(["session.child.first"])
  } finally {
    app.renderer.destroy()
  }
})
