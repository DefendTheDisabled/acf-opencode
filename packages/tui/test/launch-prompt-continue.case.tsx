import { expect, test } from "bun:test"
import { json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"
import { createAppFixture } from "./fixture/app"

// ACF CP-ocp-104 2.1: a `--continue` launch's start-up message belongs to the session it resumes. While that session is
// still being found, neither another session opened meanwhile nor a new Home may send or spend it; it goes to the
// resumed session, by itself, naming the command line. With no session to resume, the next Home sends it, as before.
// Run in its own process by launch-prompt.test.ts: Home's start-up binding is module state set once per process, and
// the Home cases (one that must not bind the message, then one that must) need it unset.

const startup = "Continue start-up text"

test.each(["untouched", "another session", "a Home", "no session to resume"] as const)(
  "a --continue start-up message, with %s while the session is being found",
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
    const previous = row("ses_previous", "Resume target")
    const other = row("ses_other", "Other session")
    const sessions = new Map<string, ReturnType<typeof row>>([
      [other.id, other],
      [previous.id, previous],
    ])
    const lookup = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const sent: { session: string; text: string; client: string | null }[] = []
    await using app = await createAppFixture({
      state: state.path,
      args: { continue: true, prompt: startup },
      config: { animations: false, tabs: { mode: "off" }, keybinds: { "session.list": "f5", "session.new": "f6" } },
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
          // `--continue` looks for the latest session; the test holds the answer.
          if (url.searchParams.get("limit") === "1" && url.searchParams.get("parentID") === "null") {
            lookup.resolve()
            await release.promise
            return json({ data: visit === "no session to resume" ? [] : [previous], cursor: {} })
          }
          return json({ data: [other], cursor: {} })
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
        if (url.pathname === `/api/session/${other.id}/message`)
          return json({
            data: [{ id: "msg_other", type: "user", text: "Other transcript", time: { created: 1 } }],
            cursor: {},
          })
        if (url.pathname === `/api/session/${previous.id}/message`)
          return json({
            data: [{ id: "msg_previous", type: "user", text: "Resumed transcript", time: { created: 1 } }],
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
    await lookup.promise
    await app.waitForFrame((frame) => frame.includes("Build · Model Provider") && focused())

    if (visit === "another session" || visit === "a Home") {
      // Another session, opened and shown with its empty composer while the lookup is held.
      app.mockInput.pressKey("F5")
      await app.waitForFrame((frame) => frame.includes("Other session"))
      app.mockInput.pressEnter()
      await app.waitForFrame((frame) => frame.includes("Other transcript") && focused())
    }
    if (visit === "a Home") {
      // A new Home, ready to send, while the lookup is still held: the message is not its to send.
      app.mockInput.pressKey("F6")
      await app.waitForFrame((frame) => frame.includes("Ask anything") && focused())
      await Bun.sleep(300)
      expect(sent).toEqual([])
    }

    release.resolve()
    if (visit === "no session to resume") {
      // Nothing on screen marks the empty answer's arrival; it is handled within a few event-loop turns. Then the next
      // Home opened is given the message and sends it.
      await Bun.sleep(300)
      app.mockInput.pressKey("F6")
      await until(() => sent.length === 1, "the start-up message from Home")
      expect(sent.map((item) => ({ text: item.text, client: item.client }))).toEqual([
        { text: startup, client: "command-line" },
      ])
      expect(sessions.get(sent[0]!.session)?.title).toBe("New session")
      return
    }

    await app.waitForFrame((frame) => frame.includes("Resumed transcript"))
    await until(() => sent.length === 1, "the start-up message to the resumed session")
    await Bun.sleep(100)
    expect(sent).toEqual([{ session: previous.id, text: startup, client: "command-line" }])
  },
)
