import { expect, test } from "bun:test"
import { InputRenderable } from "@opentui/core"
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

for (const released of [false, true])
  test(`the session palette has no release or re-enroll command (legacy released=${released})`, async () => {
    const mutations: string[] = []
    const loaded = Promise.withResolvers<void>()
    await using setup = await createAppFixture({
      width: 112,
      height: 34,
      config: { animations: false, tabs: { enabled: false } },
      args: { sessionID: session.id },
      fetch: (url) => {
        if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
        if (url.pathname === `/api/session/${session.id}`) {
          loaded.resolve()
          return json({ data: session })
        }
        if (new RegExp(`^/api/session/${session.id}/(message|inbox|permission)$`).test(url.pathname))
          return json({ data: [], cursor: {} })
        // An old host's response is intentionally confusable with the obsolete command's enabling state.
        if (url.pathname.endsWith("/context/status"))
          return json({ data: { enrolled: true, released, owner: "icm", status: released ? "released" : "active" } })
        if (/\/context\/(release|reenroll)$/.test(url.pathname)) mutations.push(url.pathname)
        return undefined
      },
    })
    await setup.ready
    await loaded.promise
    setup.mockInput.pressKey("p", { ctrl: true })
    await setup.waitFor(() => setup.renderer.currentFocusedRenderable instanceof InputRenderable)
    await setup.mockInput.typeText("context management")
    await setup.waitForFrame((frame) => frame.includes("context management"))
    expect(setup.captureCharFrame()).not.toContain("Release context management")
    expect(setup.captureCharFrame()).not.toContain("Re-enroll context management")
    expect(mutations).toEqual([])
  })
