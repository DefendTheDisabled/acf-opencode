import { expect, test } from "bun:test"
import { TextareaRenderable } from "@opentui/core"
import { directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"
import { createAppFixture } from "./fixture/app"

// ACF CP-ocp-104 §2.3 (B3; audit M-3, CP-103 proof 29): a top-level session running `general`, a subagent-mode agent
// Interlink may start a session with, shows `general` and keeps it on the first Enter where Interlink is on. With it
// off, upstream's fallback still switches it to the first listed agent.

async function enter(interlink: boolean) {
  await using state = await tmpdir()
  const mutations: { type: string; body: unknown }[] = []
  const prompted = Promise.withResolvers<void>()
  const location = { directory, project: { id: "project", directory, canonical: directory } }
  const session = {
    id: `ses_${crypto.randomUUID()}`,
    projectID: "project",
    title: "Interlink-started session",
    agent: "general",
    model: { providerID: "demo", id: "first" },
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  await using setup = await createAppFixture({
    state: state.path,
    config: { animations: false },
    args: { sessionID: session.id },
    fetch: async (url, request) => {
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/config")
        return json(interlink ? [{ type: "document", info: { experimental: { interlink: { enabled: true } } } }] : [])
      if (url.pathname === "/api/agent")
        return json({
          location,
          data: [
            { id: "build", mode: "primary", hidden: false, permissions: [] },
            { id: "general", mode: "subagent", hidden: false, permissions: [] },
          ],
        })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [
            { id: "first", providerID: "demo", name: "first model", variants: [], cost: [], time: { released: 0 } },
          ],
        })
      // B5's normal prompt footer reads the enabled family's metadata; this fixture has no open work.
      if (url.pathname === `/api/experimental/interlink/session/${session.id}`)
        return json({ root: session.id, counts: {}, tasks: [] })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      const type = url.pathname.match(/^\/api\/session\/[^/]+\/(agent|model|prompt)$/)?.[1]
      if (!type || request.method !== "POST") return
      mutations.push({ type, body: await request.json() })
      if (type === "prompt") {
        prompted.resolve()
        return json({ data: {} })
      }
      return new Response(null, { status: 204 })
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes(interlink ? "General" : "Build"))
  await setup.waitForFrame(() => setup.renderer.currentFocusedRenderable instanceof TextareaRenderable)
  const frame = setup.captureCharFrame()
  await setup.mockInput.typeText("hello")
  setup.mockInput.pressEnter()
  await prompted.promise
  return { frame, mutations }
}

test("with Interlink on, the session shows its agent and the first Enter sends no agent switch", async () => {
  const result = await enter(true)
  expect(result.frame).toContain("General")
  expect(result.mutations.filter((item) => item.type === "agent")).toEqual([])
  expect(result.mutations.some((item) => item.type === "prompt")).toBe(true)
})

test("with Interlink off, upstream's fallback shows and switches to the first listed agent", async () => {
  const result = await enter(false)
  expect(result.frame).not.toContain("General")
  expect(result.mutations.filter((item) => item.type === "agent")).toEqual([
    { type: "agent", body: { agent: "build" } },
  ])
})
