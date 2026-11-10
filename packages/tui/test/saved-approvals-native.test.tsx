import { InputRenderable } from "@opentui/core"
import { expect, test } from "bun:test"
import path from "node:path"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { approval, flat, saved } from "./fixture/saved-approvals"
import { directory, json } from "./fixture/tui-client"

// The real TUI application and native renderer, with the generated client talking to a loopback synthetic API.
// The provider catalog and pending request are fixtures; no model/account or Core database is acquired.
test.each([120, 80])("native confirm frame and palette Saved approvals at %i x 40", async (width) => {
  await using state = await tmpdir()
  const location = { directory, project: { id: "proj_viewed", directory, canonical: directory } }
  const session = {
    id: approval.sessionID,
    projectID: "proj_viewed",
    title: "Saved approval review — synthetic provider",
    agent: "build",
    model: { providerID: "fake", id: "test-model" },
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const replies: unknown[] = []
  const projects: (string | null)[] = []
  await using app = await createAppFixture({
    width,
    height: 40,
    state: state.path,
    args: { sessionID: session.id },
    config: { animations: false },
    fetch: async (url, request) => {
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "fake", name: "Fake provider" }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [
            { id: "test-model", providerID: "fake", name: "Test model", variants: [], cost: [], time: { released: 0 } },
          ],
        })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`) return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${session.id}/permission`) return json({ data: [approval] })
      if (url.pathname === "/api/permission/request") return json({ location, data: [approval] })
      if (url.pathname.endsWith("/reply")) {
        replies.push(await request.json())
        return new Response(null, { status: 204 })
      }
      if (url.pathname === "/api/permission/saved") {
        projects.push(url.searchParams.get("projectID"))
        return json({ data: saved })
      }
    },
  })
  await app.ready
  await app.waitForFrame((frame) => frame.includes("Permission required"))
  app.mockInput.pressArrow("right")
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("until you remove it."))
  const confirm = app.captureCharFrame()
  expect(flat(confirm)).toContain("Confirm Cancel")
  for (const scope of approval.save!) expect(flat(confirm)).toContain(scope)
  expect(replies).toEqual([])
  if (process.env.OPENCODE_CP107_FRAMES)
    await Bun.write(path.join(process.env.OPENCODE_CP107_FRAMES, `confirm-${width}x40.txt`), confirm)

  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => frame.includes("Permission required") && !frame.includes("until you remove it."))
  app.mockInput.pressKey("p", { ctrl: true })
  await app.waitFor(() => app.renderer.currentFocusedRenderable instanceof InputRenderable)
  await app.mockInput.typeText("Saved approvals")
  await app.waitForFrame((frame) => frame.includes("Saved approvals"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Saved:") && frame.includes(`Resource: ${saved[0].resource}`))
  expect(projects).toEqual(["proj_viewed"])
  const list = app.captureCharFrame()
  expect(flat(list)).toContain("Saved approvals")
  expect(flat(list)).toContain(saved[0].resource)
  expect(flat(list)).toContain("ctrl+d")
  if (process.env.OPENCODE_CP107_FRAMES)
    await Bun.write(path.join(process.env.OPENCODE_CP107_FRAMES, `saved-approvals-${width}x40.txt`), list)
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Saved approvals"))
  expect(flat(app.captureCharFrame())).toContain("Allow once Always allow Reject")
  expect(app.captureCharFrame()).not.toContain("Reject permission")
  expect(replies).toEqual([])
})
