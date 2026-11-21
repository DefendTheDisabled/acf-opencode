import { expect, test } from "bun:test"
import type { OpenCodeEvent } from "@opencode/client"
import { createAppFixture } from "../fixture/app"
import { directory, json } from "../fixture/tui-client"

// ACF: the goal under the prompt comes from the goal plugin's RPC. A managed reconnect can move the window to another
// service with other credentials; the goal is then fetched, and its changes followed, through the window's new client.
// Here the old credentials get nothing once the window reconnects, as for a service that moved.
const basic = (password: string) => "Basic " + Buffer.from(`opencode:${password}`).toString("base64")
const location = { directory, project: { id: "project", directory, canonical: directory } }
const session = {
  id: "ses_shown",
  title: "Shown session",
  projectID: "project",
  location: { directory },
  agent: "build",
  model: { providerID: "provider", id: "model" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}
const goal = {
  id: "goal",
  objective: "Make the test suite pass",
  status: "paused",
  reason: "Stopped by the user",
  rounds: 3,
  maxRounds: 50,
  boot: "boot",
  updatedAt: 0,
}

test("after a managed reconnect the goal is fetched and followed through the new client", async () => {
  const moved = { value: false }
  const fetched: (string | null)[] = []
  await using app = await createAppFixture({
    config: { animations: false },
    args: { sessionID: session.id },
    reconnect: { first: "first", next: "second" },
    fetch: (url, request) => {
      const auth = request.headers.get("authorization")
      if (moved.value && auth === basic("first")) return json({ message: "unauthorized" }, { status: 401 })
      if (url.pathname === "/api/rpc/opencode.goal/get") {
        fetched.push(auth)
        // Only the service the window moved to has a goal for this session.
        return json({ output: auth === basic("second") ? goal : null })
      }
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "provider", name: "Model", variants: [] }] })
      if (url.pathname === "/api/session") return json({ data: url.searchParams.get("parentID") ? [] : [session] })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission|form)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      return undefined
    },
  })
  await app.ready
  await app.waitFor(() => fetched.length > 0)
  expect(fetched.at(-1)).toBe(basic("first"))
  expect(app.captureCharFrame()).not.toContain("goal paused")

  // Ending the event stream makes the window ask its managed service for an endpoint again, which has new credentials.
  moved.value = true
  app.events.disconnect()
  await app.waitForFrame((frame) => frame.includes("goal paused"), { maxPasses: 400 })
  expect(fetched.at(-1)).toBe(basic("second"))

  // A change published by the service the window moved to reaches the footer.
  const met = {
    id: "evt_goal_met",
    type: "rpc.opencode.goal.changed",
    data: { sessionID: session.id, goal: { ...goal, status: "complete" } },
  }
  // SAFETY: an RPC event the fixture's event union does not list; the client matches it by type alone.
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
  app.events.emit(met as unknown as OpenCodeEvent)
  await app.waitForFrame((frame) => frame.includes("goal met"), { maxPasses: 400 })
})
