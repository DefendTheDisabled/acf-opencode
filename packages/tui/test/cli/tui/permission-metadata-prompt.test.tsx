/** @jsxImportSource @opentui/solid */
// ACF CP-ocp-057 T-4: the full TUI permission prompt renders a plugin request's metadata in v1 CP-004's
// layout (reason, muted labels with bright values, notices), escapes hostile text, keeps the empty case,
// and still replies `once` on Enter. Mount pattern from input-scope.test.tsx.
import type { PermissionRequest } from "@opencode/client"
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { onMount } from "solid-js"
import { ConfigProvider } from "../../../src/config"
import { ClientProvider } from "../../../src/context/client"
import { DataProvider, useData } from "../../../src/context/data"
import { Keymap } from "../../../src/context/keymap"
import { InteractivityProvider } from "../../../src/context/interactivity"
import { LocationProvider } from "../../../src/context/location"
import { ThemeProvider } from "../../../src/context/theme"
import { PermissionPrompt } from "../../../src/routes/session/permission"
import { ToastProvider } from "../../../src/ui/toast"
import { emptyThemeSource, tmpdir } from "../../fixture/fixture"
import { createApi, createEventStream, createFetch, json } from "../../fixture/tui-client"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

async function mountPrompt(root: string, request: PermissionRequest, width = 100) {
  const replies: unknown[] = []
  const ready = Promise.withResolvers<void>()
  const transport = createFetch((url, input) => {
    if (url.pathname === "/api/session/ses_consent")
      return json({
        data: {
          id: "ses_consent",
          title: "Consent session",
          projectID: "proj_test",
          location: { directory: root },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 0, updated: 0 },
        },
      })
    if (url.pathname.endsWith("/reply"))
      return input.json().then((body) => {
        replies.push(body)
        return new Response(null, { status: 204 })
      })
  }, createEventStream())

  function Pane() {
    const data = useData()
    onMount(() => void data.session.sync("ses_consent").then(ready.resolve, ready.reject))
    return (
      <InteractivityProvider enabled={true}>
        <PermissionPrompt request={request} />
      </InteractivityProvider>
    )
  }

  const app = await testRender(
    () => (
      <TestTuiContexts directory={root} paths={{ home: root, state: root, worktree: root }}>
        <ConfigProvider config={createTuiResolvedConfig({ animations: false })}>
          <Keymap.Provider>
            <ClientProvider api={createApi(transport.fetch)}>
              <DataProvider directory={root}>
                <LocationProvider>
                  <ThemeProvider mode="dark" source={emptyThemeSource}>
                    <ToastProvider>
                      <Pane />
                    </ToastProvider>
                  </ThemeProvider>
                </LocationProvider>
              </DataProvider>
            </ClientProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width, height: 30, kittyKeyboard: true },
  )
  app.renderer.start()
  await ready.promise
  await app.renderOnce()
  return { app, replies }
}

function request(metadata: PermissionRequest["metadata"]): PermissionRequest {
  return {
    id: "per_consent",
    sessionID: "ses_consent",
    action: "acf_consent_fixture",
    resources: ["acf_consent_fixture:c1"],
    save: ["acf_consent_fixture:c1"],
    ...(metadata ? { metadata } : {}),
  }
}

// Rows of the frame that hold the prompt's body, trimmed of the left border and padding.
function bodyLines(frame: string) {
  return frame.split("\n").map((line) => line.replace(/^[\s│┃▌]+/, "").trimEnd())
}

function span(app: Awaited<ReturnType<typeof mountPrompt>>["app"], text: string) {
  return app
    .captureSpans()
    .lines.flatMap((line) => line.spans)
    .find((item) => item.text.trim() === text)
}

test("SAMS-shaped metadata: reason, then label: value rows in slot order, labels muted", async () => {
  await using tmp = await tmpdir()
  const prompt = await mountPrompt(
    tmp.path,
    request({
      query: "DELETE FROM state_entries WHERE id = ?",
      reason: "Remove the duplicate entry 1742",
      params: "[1742]",
      target_table: "state_entries",
      operation: "DELETE",
      expected_rows: "1",
    }),
    // Ordering/emphasis gets enough room; the following 100-column cases exercise scrolling.
    120,
  )
  try {
    await prompt.app.waitForFrame((frame) => frame.includes("Remove the duplicate entry 1742"))
    const lines = bodyLines(prompt.app.captureCharFrame())
    const start = lines.indexOf("Remove the duplicate entry 1742")
    expect(start).toBeGreaterThan(-1)
    // gap={1} between the reason and the rows block.
    expect(lines.slice(start + 2, start + 7)).toEqual([
      "operation: DELETE",
      "target_table: state_entries",
      "expected_rows: 1",
      "query: DELETE FROM state_entries WHERE id = ?",
      "params: [1742]",
    ])
    expect(prompt.app.captureCharFrame()).toContain("Call tool acf_consent_fixture")
    // v1's emphasis: the label is its own muted span, the value a separate brighter span.
    const label = span(prompt.app, "operation:")
    const value = span(prompt.app, "DELETE")
    expect(label).toBeDefined()
    expect(value).toBeDefined()
    expect(label?.fg.toInts()).not.toEqual(value?.fg.toInts())
  } finally {
    prompt.app.renderer.destroy()
  }
})

test("a SAMS-sized request scrolls in the collapsed prompt without overwriting rows", async () => {
  await using tmp = await tmpdir()
  // reason + eight rows + two extras: taller than the collapsed prompt (maxHeight 15).
  const rows = [
    "operation: DELETE",
    "target_table: state_entries",
    "expected_rows: 1",
    "query: DELETE FROM state_entries WHERE id = ? AND project_id = ?",
    'params: [1742,"opencode-pr"]',
    'write_tables: ["state_entries"]',
    'affected_entry_ids: ["opencode-pr:1742"]',
    "case: C1",
    "call: call_consent",
  ]
  const prompt = await mountPrompt(
    tmp.path,
    request({
      reason: "Remove the duplicate entry left by the failed merge",
      operation: "DELETE",
      target_table: "state_entries",
      expected_rows: "1",
      query: "DELETE FROM state_entries WHERE id = ? AND project_id = ?",
      params: '[1742,"opencode-pr"]',
      write_tables: '["state_entries"]',
      affected_entry_ids: '["opencode-pr:1742"]',
      case: "C1",
      call: "call_consent",
    }),
    100,
  )
  try {
    await prompt.app.waitForFrame((frame) => frame.includes("Remove the duplicate entry left by the failed merge"))
    // Strip the scrollbar column; every visible body line must be one whole row, in order from the first.
    const collapsed = bodyLines(prompt.app.captureCharFrame()).map((line) => line.replace(/\s*[█▀▄▐▌]+$/, ""))
    const start = collapsed.indexOf("Remove the duplicate entry left by the failed merge")
    const visible = collapsed.slice(start + 2).filter((line) => line.includes(": "))
    expect(visible.length).toBeGreaterThanOrEqual(4)
    expect(visible.length).toBeLessThan(rows.length)
    expect(visible).toEqual(rows.slice(0, visible.length))
    // Fullscreen (ctrl+f) is checked in the harness walk: it positions the prompt upward from the bottom of a
    // full session screen, which this standalone mount does not have.
  } finally {
    prompt.app.renderer.destroy()
  }
})

test("the mouse wheel scrolls a long request's body to its last notice", async () => {
  await using tmp = await tmpdir()
  const metadata: Record<string, string> = {
    reason: "Many fields",
    operation: "UPDATE",
    target: "notes",
    expected_rows: "3",
    query: "UPDATE notes SET archived = 1",
  }
  for (let i = 1; i <= 45; i += 1) metadata[`field${String(i).padStart(2, "0")}`] = `value ${i}`
  const prompt = await mountPrompt(tmp.path, request(metadata), 100)
  try {
    await prompt.app.waitForFrame((frame) => frame.includes("Many fields"))
    expect(prompt.app.captureCharFrame()).not.toContain("+5 more fields")
    const lines = prompt.app.captureCharFrame().split("\n")
    const row = lines.findIndex((line) => line.includes("operation: UPDATE"))
    for (let i = 0; i < 20; i += 1) await prompt.app.mockMouse.scroll(20, row, "down")
    await prompt.app.waitForFrame((frame) => frame.includes("+5 more fields"))
    // Scrolled, not collapsed onto itself: the last extra and the notice are whole lines.
    const after = bodyLines(prompt.app.captureCharFrame()).map((line) => line.replace(/\s*[█▀▄▐▌]+$/, ""))
    expect(after).toContain("field40: value 40")
    expect(after).toContain("+5 more fields")
  } finally {
    prompt.app.renderer.destroy()
  }
})

test("an ESC byte inside a value is shown escaped, never emitted", async () => {
  await using tmp = await tmpdir()
  const prompt = await mountPrompt(tmp.path, request({ reason: "hostile", query: "SELECT 1\x1b[2J" }))
  try {
    await prompt.app.waitForFrame((frame) => frame.includes("hostile"))
    const frame = prompt.app.captureCharFrame()
    expect(frame).toContain("query: SELECT 1\\x1b[2J")
    expect(frame).not.toContain("\x1b")
  } finally {
    prompt.app.renderer.destroy()
  }
})

test("missing reason shows the muted notice", async () => {
  await using tmp = await tmpdir()
  const prompt = await mountPrompt(tmp.path, request({ operation: "DELETE" }))
  try {
    await prompt.app.waitForFrame((frame) => frame.includes("(no reason provided)"))
    expect(bodyLines(prompt.app.captureCharFrame())).toContain("operation: DELETE")
  } finally {
    prompt.app.renderer.destroy()
  }
})

test("empty metadata keeps the Tool line, and Enter still replies once", async () => {
  await using tmp = await tmpdir()
  const prompt = await mountPrompt(tmp.path, request({}))
  try {
    await prompt.app.waitForFrame((frame) => frame.includes("Tool: acf_consent_fixture"))
    expect(prompt.app.captureCharFrame()).not.toContain("(no reason provided)")
    prompt.app.mockInput.pressEnter()
    await prompt.app.waitFor(() => prompt.replies.length === 1)
    expect(prompt.replies).toEqual([{ decision: "once" }])
  } finally {
    prompt.app.renderer.destroy()
  }
})
