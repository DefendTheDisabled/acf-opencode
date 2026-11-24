import { expect, test } from "bun:test"
import { json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"
import { createAppFixture } from "./fixture/app"

// ACF CP-ocp-104 2.1: a start-up message still unsent when the user moves on (the model was not ready yet) is sent by
// itself only from the draft it was put into. In another session, or a later Home that restores the saved draft, the
// same text waits for Enter and names the terminal. Run in its own process by launch-prompt.test.ts: this Home must be
// the process's first, to be given the message.
test("a start-up message left unsent is never sent by itself from another draft", async () => {
  await using state = await tmpdir()
  const cwd = process.cwd()
  const where = { directory: cwd, project: { id: "project", directory: cwd, canonical: cwd } }
  const startup = "STARTUP MESSAGE"
  const sent: { session: string; text: string; client: string | null }[] = []
  const catalog = Promise.withResolvers<void>()
  const make = (id: string, title: string) => ({
    id,
    title,
    projectID: "project",
    location: { directory: cwd },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  })
  const sessions = new Map<string, object>([["ses_other", make("ses_other", "Other session")]])
  await using app = await createAppFixture({
    state: state.path,
    args: { prompt: startup },
    config: { animations: false, tabs: { mode: "off" }, keybinds: { "session.list": "f5", "session.new": "f6" } },
    fetch: async (url, request) => {
      if (url.pathname === "/api/location") return json(where)
      if (url.pathname === "/api/fs/list") return json({ location: where, data: [] })
      if (url.pathname === "/api/agent")
        return json({ location: where, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/model") {
        // Nothing can be sent before the model catalog arrives: the test holds it while the user moves on.
        await catalog.promise
        return json({ location: where, data: [{ id: "model", providerID: "provider", name: "Model", variants: [] }] })
      }
      if (url.pathname === "/api/provider")
        return json({ location: where, data: [{ id: "provider", name: "Provider" }] })
      if (url.pathname === "/api/session" && request.method === "POST") {
        const input = (await request.json()) as { id: string }
        const session = make(input.id, "New session")
        sessions.set(input.id, session)
        return json({ data: session })
      }
      if (url.pathname === "/api/session") return json({ data: [...sessions.values()], cursor: {} })
      const prompt = url.pathname.match(/^\/api\/session\/([^/]+)\/prompt$/)?.[1]
      if (prompt) {
        const body = (await request.json()) as { text: string }
        sent.push({ session: prompt, text: body.text, client: request.headers.get("x-acf-client") })
        return json({ data: {} })
      }
      if (url.pathname === "/api/session/ses_other/message")
        return json({
          data: [{ id: "msg_earlier", type: "user", text: "Earlier work", time: { created: 1 } }],
          cursor: {},
        })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (/^\/api\/session\/[^/]+\/(agent|model)$/.test(url.pathname)) return new Response(null, { status: 204 })
      const session = sessions.get(url.pathname.split("/").at(-1) ?? "")
      if (session) return json({ data: session })
      return undefined
    },
  })
  const focused = () => !!app.renderer.currentFocusedRenderable
  const until = async (check: () => boolean, what: string) => {
    const deadline = Date.now() + 5_000
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`${what} did not happen`)
      await Bun.sleep(10)
    }
  }

  await app.ready
  // Home was given the start-up message; the model is not ready, so it waits.
  await app.waitForFrame((frame) => frame.includes(startup) && focused())

  // Before it can leave, the user opens another session and types the same text there.
  app.mockInput.pressKey("F5")
  await app.waitForFrame((frame) => frame.includes("Other session"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Earlier work") && !frame.includes(startup) && focused())
  await app.mockInput.typeText(startup)
  await app.waitForFrame((frame) => frame.includes(startup))
  catalog.resolve()
  await app.waitForFrame((frame) => frame.includes("Build · Model Provider"))
  // Ready, with the start-up text in a draft it was not put into: a start-up send would have left by now.
  await Bun.sleep(300)
  expect(sent).toEqual([])
  app.mockInput.pressEnter()
  await until(() => sent.length === 1, "the text sent with Enter")

  // A later Home with the start-up text in its draft (kept from before, or typed if Home did not keep it) waits for
  // Enter too. This does not test that Home restores the draft.
  app.mockInput.pressKey("F6")
  await app.waitForFrame((frame) => !frame.includes("Earlier work") && focused())
  if (!app.captureCharFrame().includes(startup)) await app.mockInput.typeText(startup)
  await app.waitForFrame((frame) => frame.includes(startup))
  await Bun.sleep(300)
  expect(sent).toHaveLength(1)
  app.mockInput.pressEnter()
  await until(() => sent.length === 2, "the Home draft sent with Enter")
  await Bun.sleep(100)
  expect(sent.map((item) => ({ text: item.text, client: item.client }))).toEqual([
    { text: startup, client: "tui" },
    { text: startup, client: "tui" },
  ])
  expect(sent[0]?.session).toBe("ses_other")
})
