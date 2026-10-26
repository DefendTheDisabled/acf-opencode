import { afterEach, expect, test } from "bun:test"
import { InputRenderable } from "@opentui/core"
import { createAppFixture } from "../../fixture/app"
import { json } from "../../fixture/tui-client"
import { Locale } from "../../../src/util/locale"

afterEach(() => Locale.setClock(undefined))

test("CP-ocp-077 Clock settings row: palette search, locale default, persisted mutation and live chat timestamps", async () => {
  const at = new Date(2026, 9, 25, 15, 2, 7).getTime()
  const session = {
    id: "ses_clock",
    title: "Clock fixture",
    projectID: "proj_test",
    location: { directory: "/tmp/opencode" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: at, updated: at },
  }
  await using app = await createAppFixture({
    width: 120,
    height: 30,
    config: { animations: false, session: { timestamps: "show" } },
    args: { sessionID: session.id },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`)
        return json({
          data: [{ id: "msg_clock", type: "user", text: "Clock message", time: { created: at } }],
          cursor: {},
        })
      if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
      return undefined
    },
  })
  await app.ready
  const original = new Date(at).toLocaleTimeString(undefined, { timeStyle: "short" })
  await app.waitForFrame((frame) => frame.includes("Clock message") && frame.includes(`${original} ·`))
  const initial = Locale.localeClock()
  for (const [index, query] of ["clock", "24"].entries()) {
    app.mockInput.pressKey("p", { ctrl: true })
    await app.waitFor(() => app.renderer.currentFocusedEditor instanceof InputRenderable)
    await app.mockInput.typeText(query)
    await app.waitForFrame((frame) => /Clock\s+Settings · Appearance/.test(frame))
    app.mockInput.pressEnter()
    const current = index === 0 ? initial : initial === "12h" ? "24h" : "12h"
    const row = await app.waitForFrame(
      (frame) =>
        frame.includes("Settings") && new RegExp(`Clock\\s+${current === "24h" ? "24" : "12"}-hour`).test(frame),
    )
    expect(row).toContain("Clock")
    app.mockInput.pressEnter()
    const next = current === "12h" ? "24h" : "12h"
    await app.waitFor(() => app.config().clock === next)
    expect(Locale.clock()).toBe(next)
    app.mockInput.pressEscape()
    const expected = new Date(at).toLocaleTimeString(undefined, {
      timeStyle: "short",
      hourCycle: next === "24h" ? "h23" : "h12",
    })
    await app.waitForFrame((frame) => !frame.includes("Settings") && frame.includes(`${expected} ·`))
  }
  // createAppFixture's host persists config mutations in memory; the native file writer is checked in cli/config.test.
  expect(app.config().clock).toBe(initial)
})
