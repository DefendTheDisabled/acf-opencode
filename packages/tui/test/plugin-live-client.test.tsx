import { expect, test } from "bun:test"
import path from "node:path"
import { createAppFixture } from "./fixture/app"

// ACF: a TUI plugin's `ctx.client` is the window's current client. A managed reconnect replaces that client, with a
// new address and credentials (context/client.tsx); a plugin that reads `ctx.client` when it calls uses the new one. A
// client a plugin kept from setup stays the old one: the documented limit.
const plugin = path.join(import.meta.dir, "fixture", "plugin", "live-client")
const basic = (password: string) => "Basic " + Buffer.from(`opencode:${password}`).toString("base64")

test("after a managed reconnect ctx.client is the new client, and a client kept from setup is not", async () => {
  const seen = new Map<string, string | null>()
  const streams: (string | null)[] = []
  await using app = await createAppFixture({
    config: { animations: false, plugins: [{ package: plugin }] },
    reconnect: { first: "first", next: "second" },
    fetch: (url, request) => {
      if (url.pathname === "/api/event") streams.push(request.headers.get("authorization"))
      if (url.pathname !== "/api/session/ses_live" && url.pathname !== "/api/session/ses_held") return undefined
      seen.set(url.pathname, request.headers.get("authorization"))
      return Response.json({ name: "NotFoundError", data: { message: "not found" } }, { status: 404 })
    },
  })
  await app.ready
  await app.waitForFrame((frame) => frame.includes("LIVE CLIENT PROBE READY"), { maxPasses: 200 })
  expect(streams.at(-1)).toBe(basic("first"))

  // Ending the event stream makes the window ask its managed service for an endpoint again, which has new credentials.
  app.events.disconnect()
  await app.waitFor(() => streams.at(-1) === basic("second"))

  app.mockInput.pressKey("F2")
  app.mockInput.pressKey("F3")
  await app.waitFor(() => seen.size === 2)
  expect(seen.get("/api/session/ses_live")).toBe(basic("second"))
  expect(seen.get("/api/session/ses_held")).toBe(basic("first"))
})
