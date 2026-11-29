import { expect, test } from "bun:test"
import { json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"
import { createAppFixture } from "./fixture/app"

// ACF CP-ocp-104 2.1: a launch that names a session (`--session`) and also asks to continue keeps its start-up message
// for the named session. When the `--continue` lookup finds nothing, that is not a launch that opens no session, so a
// Home opened while the named session is still loading must not send it to a new session.
// Run in its own process by launch-prompt.test.ts: Home's start-up binding is module state set once per process, and
// the Home case shows nothing only where it is unset.

const startup = "Named start-up text"

test.each(["stays", "opens a Home"] as const)(
  "a start-up message for a named session, with --continue finding nothing, when the user %s",
  async (visit) => {
    await using state = await tmpdir()
    const directory = process.cwd()
    const where = { directory, project: { id: "project", directory, canonical: directory } }
    const row = (id: string, title: string) => ({
      id,
      title,
      projectID: "project",
      location: { directory },
      agent: "build",
      model: { providerID: "provider", id: "model" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 1, updated: 2 },
    })
    const named = row("ses_named", "Named session")
    const sessions = new Map<string, ReturnType<typeof row>>([[named.id, named]])
    const looked = Promise.withResolvers<void>()
    const loading = Promise.withResolvers<void>()
    const loaded = Promise.withResolvers<void>()
    const sent: { session: string; text: string; client: string | null }[] = []
    await using app = await createAppFixture({
      state: state.path,
      args: { sessionID: named.id, continue: true, prompt: startup },
      config: { animations: false, tabs: { mode: "off" }, keybinds: { "session.new": "f6" } },
      fetch: async (url, request) => {
        if (url.pathname === "/api/location") return json(where)
        if (url.pathname === "/api/fs/list") return json({ location: where, data: [] })
        if (url.pathname === "/api/agent")
          return json({ location: where, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
        if (url.pathname === "/api/model")
          return json({ location: where, data: [{ id: "model", providerID: "provider", name: "Model", variants: [] }] })
        if (url.pathname === "/api/provider")
          return json({ location: where, data: [{ id: "provider", name: "Provider" }] })
        if (url.pathname === "/api/session" && request.method === "GET") {
          // `--continue` looks for the latest session in this folder and finds none.
          if (url.searchParams.get("limit") === "1" && url.searchParams.get("parentID") === "null") {
            looked.resolve()
            return json({ data: [], cursor: {} })
          }
          return json({ data: [named], cursor: {} })
        }
        if (url.pathname === "/api/session" && request.method === "POST") {
          const input = (await request.json()) as { id: string }
          const created = row(input.id, "New session")
          sessions.set(created.id, created)
          return json({ data: created })
        }
        const target = url.pathname.match(/^\/api\/session\/([^/]+)\/prompt$/)?.[1]
        if (target) {
          const body = (await request.json()) as { text: string }
          sent.push({ session: target, text: body.text, client: request.headers.get("x-acf-client") })
          return json({ data: {} })
        }
        if (url.pathname === `/api/session/${named.id}`) {
          // The named session's reload is held, so its start-up message waits for it.
          loading.resolve()
          await loaded.promise
          return json({ data: named })
        }
        if (url.pathname === `/api/session/${named.id}/message`)
          return json({
            data: [{ id: "msg_named", type: "user", text: "Named transcript", time: { created: 1 } }],
            cursor: {},
          })
        if (/^\/api\/session\/[^/]+\/(message|inbox|permission|form)$/.test(url.pathname))
          return json({ data: [], cursor: {} })
        if (/^\/api\/session\/[^/]+\/(agent|model)$/.test(url.pathname)) return new Response(null, { status: 204 })
        if (url.pathname === "/api/session/dummy") return json({ data: row("dummy", "Finding the session") })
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
    await looked.promise
    await loading.promise
    // Nothing on screen marks the empty answer's arrival; it is handled within a few event-loop turns.
    await Bun.sleep(300)

    if (visit === "opens a Home") {
      app.mockInput.pressKey("F6")
      await app.waitForFrame((frame) => frame.includes("Ask anything") && focused())
      await Bun.sleep(300)
      expect(sent).toEqual([])
      expect(app.captureCharFrame()).not.toContain(startup)
      loaded.resolve()
      await Bun.sleep(300)
      // The user left the named session before it could send; nothing sends the message for them.
      expect(sent).toEqual([])
      return
    }

    loaded.resolve()
    await app.waitForFrame((frame) => frame.includes("Named transcript"))
    await until(() => sent.length === 1, "the start-up message to the named session")
    await Bun.sleep(100)
    expect(sent).toEqual([{ session: named.id, text: startup, client: "command-line" }])
  },
)
