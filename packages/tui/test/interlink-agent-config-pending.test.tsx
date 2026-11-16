// ACF CP-ocp-104 2.3 (B3-01, B3 audit): a top-level session whose saved agent is a listed subagent-mode one keeps it
// while its own project's configuration has not loaded. Guessing "off" there let ordinary Enter send upstream's
// fallback (`{ agent: "build" }`) and silently retarget the session. Once the configuration is known, the on/off rule
// applies as before. Ported from the audit's Appendix A, with its held-config case changed to the fixed behaviour and
// one case added for configuration that arrives off.
import { expect, test } from "bun:test"
import { TextareaRenderable } from "@opentui/core"
import { directory, json } from "./fixture/tui-client"
import { createAppFixture } from "./fixture/app"

async function probe(input: { viewed: boolean; home: boolean; held?: boolean; arrive?: boolean }) {
  const foreign = `${directory}/audit-foreign`
  const config = Promise.withResolvers<Response>()
  const requested = Promise.withResolvers<void>()
  const prompted = Promise.withResolvers<void>()
  const changes: Array<{ type: string; body: unknown }> = []
  const entries = (on: boolean) => [{ type: "document", info: { experimental: { interlink: { enabled: on } } } }]
  const session = {
    id: "ses_foreign",
    projectID: "foreign",
    title: "Foreign session",
    agent: "general",
    model: { providerID: "demo", id: "first" },
    location: { directory: foreign },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const setup = await createAppFixture({
    config: { animations: false },
    args: { sessionID: session.id },
    fetch: async (url, request) => {
      const here = url.searchParams.get("location[directory]") ?? directory
      const location = {
        directory: here,
        project: { id: here === foreign ? "foreign" : "home", directory: here, canonical: here },
      }
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/config") {
        if (here !== foreign) return json(entries(input.home))
        requested.resolve()
        return input.held ? config.promise : json(entries(input.viewed))
      }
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
            { id: "first", providerID: "demo", name: "First model", variants: [], cost: [], time: { released: 0 } },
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
      changes.push({ type, body: await request.json() })
      if (type === "prompt") {
        prompted.resolve()
        return json({ data: {} })
      }
      return new Response(null, { status: 204 })
    },
  })
  try {
    await setup.ready
    await requested.promise
    // While the configuration is held the saved agent shows; settled, it follows the viewed project's switch.
    await setup.waitForFrame((frame) => frame.includes(input.held || input.viewed ? "General" : "Build"))
    if (input.arrive) {
      config.resolve(json(entries(input.viewed)))
      await setup.waitForFrame((frame) => frame.includes(input.viewed ? "General" : "Build"))
    }
    await setup.waitForFrame(() => setup.renderer.currentFocusedRenderable instanceof TextareaRenderable)
    const frame = setup.captureCharFrame()
    await setup.mockInput.typeText("ordinary Enter")
    setup.mockInput.pressEnter()
    await Promise.race([
      prompted.promise,
      Bun.sleep(3000).then(() => {
        throw new Error("no prompt admitted")
      }),
    ])
    return { frame, changes }
  } finally {
    config.resolve(json(entries(input.viewed)))
    await setup[Symbol.asyncDispose]()
  }
}

const switches = (changes: Array<{ type: string; body: unknown }>) =>
  changes.filter((change) => change.type === "agent")

test("viewed project on and home off: the saved agent is kept, with no switch", async () => {
  const result = await probe({ viewed: true, home: false })
  expect(result.frame).toContain("General")
  expect(switches(result.changes)).toEqual([])
})

test("viewed project off and home on: upstream's fallback, and Enter switches as upstream does", async () => {
  const result = await probe({ viewed: false, home: true })
  expect(result.frame).not.toContain("General")
  expect(switches(result.changes)).toEqual([{ type: "agent", body: { agent: "build" } }])
})

test("while the viewed project's configuration is held, the saved agent is kept and Enter sends no switch", async () => {
  const result = await probe({ viewed: true, home: false, held: true })
  expect(result.frame).toContain("General")
  expect(switches(result.changes)).toEqual([])
  expect(result.changes.some((change) => change.type === "prompt")).toBe(true)
})

test("configuration that arrives off after being held applies upstream's fallback from then on", async () => {
  const result = await probe({ viewed: false, home: true, held: true, arrive: true })
  expect(result.frame).not.toContain("General")
  expect(switches(result.changes)).toEqual([{ type: "agent", body: { agent: "build" } }])
})
