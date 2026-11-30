import { expect, test } from "bun:test"
import type { Config } from "../src/config"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

// A tool without a renderer of its own shows `<name> [key=value, ...]` on one row, which a click opens to its inputs.
// A long top-level string input (execute-management's continuity text) must not wrap that row across the screen.
const words = Array.from({ length: 60 }, (_, index) => `w${String(index + 1).padStart(2, "0")}`)
const continuity = words.join(" ")
const long = { continuity, refreshInstructions: true }

async function open(width: number, name: string, input: Record<string, unknown>, config: Config.Info = {}) {
  const session = {
    id: "ses_tool_summary",
    title: "Tool summary",
    projectID: "proj_test",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const messages = [
    { type: "user", id: "user-0", text: "Before the tool", time: { created: 0 } },
    {
      type: "assistant",
      id: "answer-0",
      agent: "build",
      model: { providerID: "fixture", id: "fixture" },
      finish: "stop",
      time: { created: 1, completed: 2 },
      content: [
        {
          type: "tool",
          id: "call-0",
          name,
          time: { created: 1, completed: 2 },
          state: { status: "completed", input, content: [{ type: "text", text: "done" }], metadata: {} },
        },
      ],
    },
    { type: "user", id: "user-1", text: "After the tool", time: { created: 3 } },
  ]
  const app = await createAppFixture({
    width,
    height: 30,
    args: { sessionID: session.id },
    config: {
      animations: false,
      tabs: { mode: "off" },
      ...config,
      // ACF: measure the tool's own collapsed row, not the default outer activity group (#63207).
      session: { verbosity: "medium", ...config.session },
    },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`)
        return json({ data: messages.toReversed(), cursor: {} })
      if (/^\/api\/session\/[^/]+\/(inbox|permission)$/.test(url.pathname)) return json({ data: [] })
    },
  })
  await app.ready
  await app.waitForFrame((frame) => frame.includes("After the tool"))
  await app.waitForVisualIdle()
  return app
}

const lines = (app: Awaited<ReturnType<typeof open>>) => app.captureCharFrame().split("\n")
// The rows that show any of the long text: its words are w01 to w60.
const textRows = (rows: string[]) => rows.filter((row) => /w\d\d/.test(row))

test.each([100, 44])(
  "a collapsed tool with a long top-level string input is one row ending in an ellipsis, and a click shows it whole (width %s)",
  async (width) => {
    await using app = await open(width, "execute-management", long)
    const collapsed = lines(app)
    const row = collapsed.findIndex((line) => line.includes("execute-management"))
    expect(row).toBeGreaterThanOrEqual(0)
    expect(collapsed[row]!.trimEnd().endsWith("…")).toBe(true)
    // The text is on that row alone: nothing wrapped under it.
    expect(textRows(collapsed)).toHaveLength(1)

    await app.mockMouse.click(collapsed[row]!.indexOf("execute-management") + 1, row)
    const expanded = await app.waitForFrame((frame) => frame.includes("w60"))
    // Opened, every word of the input is shown, and the summary row above them stays one row.
    for (const word of words) expect(expanded).toContain(word)
    expect(expanded).toContain("continuity:")
    expect(expanded.split("\n").filter((line) => line.includes("execute-management"))).toHaveLength(1)

    // The opened rows can scroll the view, so find the summary row again. A second click in the same cell would be a
    // double click, which selects a word instead of toggling the row.
    const opened = expanded.split("\n")
    const header = opened.findIndex((line) => line.includes("execute-management"))
    await app.mockMouse.click(opened[header]!.indexOf("execute-management") + 6, header)
    await app.waitForFrame((frame) => !frame.includes("w60"))
  },
)

test("with the scrollbar shown, the collapsed summary is still one row", async () => {
  await using app = await open(60, "execute-management", long, { session: { scrollbar: true } })
  const collapsed = lines(app)
  expect(collapsed.find((line) => line.includes("execute-management"))).toContain("…")
  expect(textRows(collapsed)).toHaveLength(1)
})

test("a short-input tool's summary is unchanged", async () => {
  await using app = await open(100, "demo_get_weather", { city: "Tokyo", units: "celsius" })
  const row = lines(app).find((line) => line.includes("demo_get_weather")) ?? ""
  expect(row).toContain("demo_get_weather [city=Tokyo, units=celsius]")
  expect(row).not.toContain("…")
})
