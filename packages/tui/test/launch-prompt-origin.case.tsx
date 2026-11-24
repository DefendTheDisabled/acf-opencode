import { expect, spyOn, test } from "bun:test"
import * as Open from "@opencode/util/open"
import { json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"
import { createAppFixture } from "./fixture/app"

// ACF CP-ocp-104 2.1: what the terminal sends without anyone pressing Enter on it names its route honestly. The
// `--prompt` start-up message goes by itself once per launch, only from the draft it was put into and only while that
// draft is unchanged; a recalled message that Subscribe sends again names the command line if it came by it, and is
// otherwise unidentified. Run in its own process by launch-prompt.test.ts.

type Sent = { text: string; client: string | null }

const location = () => {
  const cwd = process.cwd()
  return { directory: cwd, project: { id: "project", directory: cwd, canonical: cwd } }
}

const until = async (check: () => boolean, what: string) => {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen`)
    await Bun.sleep(10)
  }
}

// Home's start-up binding is module state set once per process, so this is the process's only home start-up test.
test("the home start-up message goes once: a Home opened later sends the same text only on Enter, from the terminal", async () => {
  await using state = await tmpdir()
  const where = location()
  const startup = "LAUNCH SAMPLE"
  const sent: Sent[] = []
  const sessions = new Map<string, object>()
  await using app = await createAppFixture({
    state: state.path,
    args: { prompt: startup },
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
      if (url.pathname === "/api/session" && request.method === "POST") {
        const input = (await request.json()) as { id: string }
        const session = {
          ...input,
          title: "Fixture session",
          projectID: "project",
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 0, updated: 0 },
        }
        sessions.set(input.id, session)
        return json({ data: session })
      }
      if (url.pathname === "/api/session") return json({ data: [...sessions.values()], cursor: {} })
      if (/^\/api\/session\/[^/]+\/prompt$/.test(url.pathname)) {
        const body = (await request.json()) as { text: string }
        sent.push({ text: body.text, client: request.headers.get("x-acf-client") })
        return json({ data: {} })
      }
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      const session = sessions.get(url.pathname.split("/").at(-1) ?? "")
      if (session) return json({ data: session })
      return undefined
    },
  })
  // From the session view, a new Home, ready to send: its composer is shown and focused.
  const newHome = async () => {
    await app.waitForFrame((frame) => frame.includes("Build · Model Provider") && !frame.includes("Ask anything"))
    app.mockInput.pressKey("F6")
    await app.waitForFrame((frame) => frame.includes("Ask anything") && !!app.renderer.currentFocusedRenderable)
  }

  await app.ready
  await until(() => sent.length === 1, "the start-up message")
  expect(sent).toEqual([{ text: startup, client: "command-line" }])

  await newHome()
  await app.mockInput.typeText("Different composer text")
  await app.waitForFrame((frame) => frame.includes("Different composer text"))
  app.mockInput.pressEnter()
  await until(() => sent.length === 2, "the typed prompt")

  await newHome()
  await app.mockInput.typeText(startup)
  await app.waitForFrame((frame) => frame.includes(startup))
  // The draft now holds the start-up text on a ready Home: a start-up send would have left by now; only Enter sends it.
  await Bun.sleep(300)
  expect(sent).toHaveLength(2)
  app.mockInput.pressEnter()
  await until(() => sent.length === 3, "the retyped prompt")
  await Bun.sleep(100)
  expect(sent).toEqual([
    { text: startup, client: "command-line" },
    { text: "Different composer text", client: "tui" },
    { text: startup, client: "tui" },
  ])
})

const session = {
  id: "dummy",
  title: "Demo session",
  projectID: "project",
  agent: "build",
  model: { providerID: "provider", id: "model" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}

test.each([false, true])(
  "a session start-up message is sent by itself only while its draft is unchanged (changed and changed back: %p)",
  async (changed) => {
    await using state = await tmpdir()
    const where = location()
    const sent: Sent[] = []
    const catalog = Promise.withResolvers<void>()
    await using app = await createAppFixture({
      state: state.path,
      args: { sessionID: session.id, prompt: "STARTUP" },
      config: { animations: false, tabs: { mode: "off" } },
      fetch: async (url, request) => {
        if (url.pathname === "/api/location") return json(where)
        if (url.pathname === "/api/fs/list") return json({ location: where, data: [] })
        if (url.pathname === "/api/agent")
          return json({ location: where, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
        if (url.pathname === "/api/model") {
          // The start-up message cannot leave before the model catalog arrives: the test holds it.
          await catalog.promise
          return json({ location: where, data: [{ id: "model", providerID: "provider", name: "Model", variants: [] }] })
        }
        if (url.pathname === "/api/provider")
          return json({ location: where, data: [{ id: "provider", name: "Provider" }] })
        if (url.pathname === "/api/session")
          return json({ data: [{ ...session, location: { directory: where.directory } }], cursor: {} })
        if (/^\/api\/session\/[^/]+\/prompt$/.test(url.pathname)) {
          const body = (await request.json()) as { text: string }
          sent.push({ text: body.text, client: request.headers.get("x-acf-client") })
          return json({ data: {} })
        }
        if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
          return json({ data: [], cursor: {} })
        if (/^\/api\/session\/[^/]+$/.test(url.pathname))
          return json({ data: { ...session, location: { directory: where.directory } } })
        return undefined
      },
    })

    await app.ready
    await app.waitForFrame((frame) => frame.includes("STARTUP") && !!app.renderer.currentFocusedRenderable)
    if (changed) {
      await app.mockInput.typeText("X")
      await app.waitForFrame((frame) => frame.includes("STARTUPX"))
      app.mockInput.pressBackspace()
      await app.waitForFrame((frame) => frame.includes("STARTUP") && !frame.includes("STARTUPX"))
    }
    catalog.resolve()
    await app.waitForFrame((frame) => frame.includes("Build · Model Provider"))
    if (!changed) {
      await until(() => sent.length === 1, "the start-up message")
      expect(sent).toEqual([{ text: "STARTUP", client: "command-line" }])
      return
    }
    // Ready now, with the text back as it was: a start-up send would have left; only Enter sends the draft.
    await Bun.sleep(300)
    expect(sent).toEqual([])
    app.mockInput.pressEnter()
    await until(() => sent.length === 1, "the draft sent with Enter")
    expect(sent).toEqual([{ text: "STARTUP", client: "tui" }])
  },
)

// Subscribe on the free-limit offer sends the recalled message again by itself. Only a composer submission names the
// terminal: a message the command line sent goes again by that route, and any other, typed ones included, as an
// unidentified program's. What the person then sends from the composer names the terminal.
test.each([
  {
    first: "OpenCode's command line",
    origin: { kind: "unknown", channel: "command-line", at: 1 },
    client: "command-line",
  },
  { first: "typing in the terminal", origin: { kind: "user", channel: "tui", at: 1 }, client: "api" },
  { first: "a terminal command", origin: { kind: "user", channel: "tui", at: 1, via: "review" }, client: "api" },
  { first: "an unidentified program", origin: { kind: "unknown", channel: "api", at: 1 }, client: "api" },
  { first: "a route not recorded", origin: undefined, client: "api" },
])(
  "Subscribe's resend of a message that came by $first goes as $client; the composer's next send names the terminal",
  async (input) => {
    await using state = await tmpdir()
    using _open = spyOn(Open, "openUrl").mockResolvedValue(undefined as never)
    const where = location()
    const model = { id: "big-pickle", providerID: "opencode" }
    const freeModel = {
      id: "big-pickle",
      providerID: "opencode",
      name: "Big Pickle",
      status: "active",
      cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
      capabilities: { input: ["text"], output: ["text"], reasoning: false, toolCall: true, attachment: false },
      limit: { context: 200_000, output: 8_192 },
      variants: [],
      time: { released: 1 },
    }
    const goModel = { ...freeModel, id: "glm-5-go", providerID: "opencode-go", name: "GLM-5 Go", time: { released: 2 } }
    const limited = { ...session, id: "ses_free_limit", model, location: { directory: where.directory } }
    const resent: Sent[] = []
    await using app = await createAppFixture({
      width: 100,
      state: state.path,
      args: { sessionID: limited.id },
      config: { animations: false, tabs: { mode: "off" } },
      fetch: async (url, request) => {
        if (url.pathname === "/api/location") return json(where)
        if (url.pathname === "/api/fs/list") return json({ location: where, data: [] })
        if (url.pathname === "/api/session") return json({ data: [limited], cursor: {} })
        if (url.pathname === `/api/session/${limited.id}`) return json({ data: limited })
        if (url.pathname === "/api/agent")
          return json({ location: where, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
        if (url.pathname === "/api/provider")
          return json({
            location: where,
            data: [
              { id: "opencode", name: "OpenCode Zen" },
              { id: "opencode-go", integrationID: "opencode", name: "OpenCode Go" },
            ],
          })
        if (url.pathname === "/api/model") return json({ location: where, data: [goModel, freeModel] })
        if (url.pathname === "/api/integration")
          return json({
            location: where,
            data: [
              {
                id: "opencode",
                name: "OpenCode Console",
                methods: [{ id: "device", type: "oauth", label: "OpenCode Console account", form: [] }],
                connections: [{ type: "credential", method: "oauth", id: "cred_console", label: "Account" }],
              },
            ],
          })
        if (url.pathname === `/api/session/${limited.id}/model` && request.method === "POST")
          return new Response(null, { status: 204 })
        if (url.pathname === `/api/session/${limited.id}/prompt` && request.method === "POST") {
          const body = (await request.json()) as { text: string }
          resent.push({ text: body.text, client: request.headers.get("x-acf-client") })
          return json({ data: {} })
        }
        if (url.pathname === `/api/session/${limited.id}/message`)
          return json({
            // Newest first, as the service lists them.
            data: [
              { id: "msg_assistant", type: "assistant", agent: "build", model, content: [], time: { created: 2 } },
              {
                id: "msg_user",
                type: "user",
                text: "Recalled request",
                time: { created: 1 },
                ...(input.origin ? { metadata: { acf: { origin: input.origin } } } : {}),
              },
            ],
            cursor: {},
          })
        if (/^\/api\/session\/[^/]+\/(inbox|permission)$/.test(url.pathname)) return json({ data: [] })
        return undefined
      },
    })

    await app.ready
    await app.waitForFrame((frame) => frame.includes("Recalled request"))
    app.events.emit({
      id: "evt_free_limit",
      created: Date.now(),
      type: "session.step.failed",
      durable: { aggregateID: limited.id, seq: 1, version: 1 },
      data: {
        sessionID: limited.id,
        assistantMessageID: "msg_assistant",
        error: {
          type: "provider.free-limit",
          message: "Free usage limit reached.",
          status: 429,
          retryAfterMs: 3_600_000,
        },
      },
    })
    await app.waitForFrame((frame) => frame.includes("Free limit reached"))
    app.mockInput.pressEnter()
    await until(() => resent.length === 1, "the recalled message sent again")

    // The dialog has closed and the composer is empty and focused: a submission from it is the person's.
    await app.waitForFrame(
      (frame) =>
        !frame.includes("Free limit reached") &&
        !composerLines(frame).includes("Recalled request") &&
        !!app.renderer.currentFocusedRenderable,
    )
    await app.mockInput.typeText("Typed afterwards")
    app.mockInput.pressEnter()
    await until(() => resent.length === 2, "the composer's submission")
    expect(resent).toEqual([
      { text: "Recalled request", client: input.client },
      { text: "Typed afterwards", client: "tui" },
    ])
  },
)

/** The composer's lines in a frame: the bordered block that ends with the agent and model line. */
function composerLines(frame: string) {
  const lines = frame.split("\n")
  const end = lines.findIndex((line) => line.includes("Build · "))
  const block: string[] = []
  for (let index = end; index >= 0 && lines[index]!.includes("┃"); index--) block.unshift(lines[index]!)
  return block.join("\n")
}
