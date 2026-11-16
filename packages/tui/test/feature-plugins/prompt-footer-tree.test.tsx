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

// ACF CP-ocp-070 C16 / CP-ocp-101: with ACF's counts the running-subagent count is a spinner in v1's active-task colour
// (v1 `primary`, v2 `hue.interactive[200]`) that opens the Session Tree window, and the shell and terminal counts are
// their own click targets; without them the component keeps upstream's single target (the app always passes them).
async function render(tree: { shells: number; terminals: number; partners?: number } | undefined, running: boolean) {
  await using state = await tmpdir()
  const dispatched: string[] = []
  let primary: unknown
  let accent: unknown
  const Footer = () => {
    const theme = useTheme()
    primary = theme.hue.interactive[200]
    accent = theme.hue.accent[500]
    const context = {
      location: { directory: "/workspace" },
      theme,
      keymap: {
        shortcuts: (id: string) =>
          id === "session.child.first" ? ["↓"] : id === "command.palette.show" ? ["ctrl+p"] : [],
        dispatch: (id: string) => dispatched.push(id),
      },
      // Upstream's footer reads the session's goal through the goal plugin's RPC and refetches on reconnect; a real
      // Plugin.Context always carries both. No goal is set, so the footer shows only the counts.
      client: { rpc: () => ({ get: () => Promise.resolve(null), events: { on: () => () => {} } }) },
      data: {
        on: () => () => {},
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
  return { app, dispatched, primary, accent }
}

test("ACF counts: running sessions open the tree, shells and terminals open their views, in v1's active-task colour", async () => {
  const { app, dispatched, primary, accent } = await render({ shells: 1, terminals: 2 }, true)
  try {
    const frame = app.captureCharFrame()
    // The spinner (⋯ with animations off) and the count, both in v1's primary, not v2's dark accent purple.
    expect(frame).toContain("⋯ 1 session")
    expect(frame).toContain("1 shell")
    expect(frame).not.toContain("subagent")
    const span = app
      .captureSpans()
      .lines.flatMap((line) => line.spans)
      .find((item) => item.text.includes("1 session"))
    expect(primary).not.toEqual(accent)
    expect(span?.fg).toEqual(primary as NonNullable<typeof span>["fg"])
    expect(frame).toContain("1 session · 1 shell · 2 terminals")
    await app.mockMouse.click(frame.indexOf("1 session") + 1, 0)
    await app.mockMouse.click(frame.indexOf("1 shell") + 1, 0)
    await app.mockMouse.click(frame.indexOf("2 terminals") + 1, 0)
    expect(dispatched).toEqual(["session.tree", "session.shells", "terminal.select"])
  } finally {
    app.renderer.destroy()
  }
})

test("B5: an idle partner with open sent work counts and opens the same Sessions window", async () => {
  const { app, dispatched } = await render({ shells: 0, terminals: 0, partners: 2 }, false)
  try {
    const frame = app.captureCharFrame()
    expect(frame).toContain("⋯ 2 sessions")
    expect(frame).not.toContain("subagent")
    await app.mockMouse.click(frame.indexOf("2 sessions") + 1, 0)
    expect(dispatched).toEqual(["session.tree"])
  } finally {
    app.renderer.destroy()
  }
})

test("B5: no extra holders keeps the native running-family count", async () => {
  const { app } = await render({ shells: 0, terminals: 0, partners: 0 }, true)
  try {
    expect(app.captureCharFrame()).toContain("⋯ 1 session")
    expect(app.captureCharFrame()).not.toContain("2 sessions")
  } finally {
    app.renderer.destroy()
  }
})

test("without ACF's counts the component keeps upstream's one target and wording", async () => {
  const { app, dispatched } = await render(undefined, true)
  try {
    const frame = app.captureCharFrame()
    expect(frame).toContain("↓ 1 subagent")
    expect(frame).not.toContain("session")
    expect(frame).not.toContain("⋯")
    await app.mockMouse.click(frame.indexOf("1 shell") + 1, 0)
    expect(dispatched).toEqual(["session.child.first"])
  } finally {
    app.renderer.destroy()
  }
})

test("ACF counts: a session with only a terminal still shows the line, and its target opens Terminals", async () => {
  const { app, dispatched } = await render({ shells: 0, terminals: 1 }, false)
  try {
    const frame = app.captureCharFrame()
    expect(frame).toContain("1 terminal")
    expect(frame).not.toContain("session")
    expect(frame).not.toContain("shell")
    expect(frame).not.toContain(" · 1 terminal")
    await app.mockMouse.click(frame.indexOf("1 terminal") + 1, 0)
    expect(dispatched).toEqual(["terminal.select"])
  } finally {
    app.renderer.destroy()
  }
})
