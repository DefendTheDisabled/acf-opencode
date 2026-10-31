import { expect, test } from "bun:test"
import { InputRenderable } from "@opentui/core"
import { Schema } from "effect"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

const session = {
  id: "ses_context_commands",
  title: "Context commands",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}
const mode = Schema.decodeUnknownSync(Schema.Struct({ mode: Schema.Literals(["preview", "confirm"]) }))

for (const width of [112, 44])
  test(`context palette previews before confirmation, cancel is inert, and reenroll is released-only at width ${width}`, async () => {
    const current = { enrolled: true, released: false }
    const calls: string[] = []
    const confirmed = Promise.withResolvers<void>()
    const reenrolled = Promise.withResolvers<void>()
    const status = Promise.withResolvers<void>()
    await using setup = await createAppFixture({
      width,
      height: 34,
      config: { animations: false, tabs: { enabled: false } },
      args: { sessionID: session.id },
      fetch: async (url, request) => {
        if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
        if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
        if (new RegExp(`^/api/session/${session.id}/(message|inbox|permission)$`).test(url.pathname))
          return json({ data: [], cursor: {} })
        if (url.pathname === `/api/experimental/session/${session.id}/context/status`) {
          status.resolve()
          return json({ data: { ...current, owner: "icm", status: current.released ? "released" : "active" } })
        }
        if (url.pathname === `/api/experimental/session/${session.id}/context/release`) {
          const input: unknown = await request.json()
          const value = mode(input).mode
          calls.push(value)
          if (value === "preview")
            return json({
              data: {
                mode: value,
                tokens: 12000,
                limit: 8000,
                warning: "Releasing a long session may make it too large to send while automatic compaction is off.",
              },
            })
          current.released = true
          confirmed.resolve()
          return json({ data: { mode: value, released: true } })
        }
        if (url.pathname === `/api/experimental/session/${session.id}/context/reenroll`) {
          calls.push("reenroll")
          current.released = false
          current.enrolled = false
          reenrolled.resolve()
          return json({ data: { ok: true } })
        }
        return undefined
      },
    })
    await setup.ready
    await status.promise
    const choose = async (title: string) => {
      setup.mockInput.pressKey("p", { ctrl: true })
      await setup.waitFor(() => setup.renderer.currentFocusedRenderable instanceof InputRenderable)
      await setup.mockInput.typeText(title)
      await setup.waitForFrame((frame) => frame.includes(title.slice(0, 20)))
      setup.mockInput.pressEnter()
    }
    await choose("Release context management")
    await setup.waitForFrame((frame) => frame.includes("12,000") && frame.includes("8,000"))
    expect(setup.captureCharFrame()).toContain("too large to send")
    expect(calls).toEqual(["preview"])
    setup.mockInput.pressEscape()
    await choose("Release context management")
    await setup.waitForFrame((frame) => frame.includes("12,000"))
    expect(calls).toEqual(["preview", "preview"])
    setup.mockInput.pressEnter()
    await confirmed.promise
    await choose("Re-enroll context management")
    expect(setup.captureCharFrame()).not.toContain("Release context management")
    await reenrolled.promise
    expect(calls).toEqual(["preview", "preview", "confirm", "reenroll"])
  })

test("never-enrolled sessions offer neither context command and do no raw preview", async () => {
  const previews: string[] = []
  const status = Promise.withResolvers<void>()
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    config: { animations: false, tabs: { enabled: false } },
    args: { sessionID: session.id },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (new RegExp(`^/api/session/${session.id}/(message|inbox|permission)$`).test(url.pathname))
        return json({ data: [], cursor: {} })
      if (url.pathname === `/api/experimental/session/${session.id}/context/status`) {
        status.resolve()
        return json({ data: { enrolled: false, released: false, status: "absent" } })
      }
      if (url.pathname.endsWith("/context/release")) previews.push(url.pathname)
      return undefined
    },
  })
  await setup.ready
  await status.promise
  setup.mockInput.pressKey("p", { ctrl: true })
  await setup.waitFor(() => setup.renderer.currentFocusedRenderable instanceof InputRenderable)
  await setup.mockInput.typeText("context management")
  await setup.waitForFrame((frame) => frame.includes("context management"))
  expect(setup.captureCharFrame()).not.toContain("Release context management")
  expect(setup.captureCharFrame()).not.toContain("Re-enroll context management")
  expect(previews).toEqual([])
})
