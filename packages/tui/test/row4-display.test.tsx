import { beforeEach, expect, test } from "bun:test"
import { homeDraftKey, takeDraft } from "../src/component/prompt/draft-stash"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { json } from "./fixture/tui-client"

// Row 4 stage 3a (a6fee87a §6): concise identity displays with role profiles on; without them every surface is native.
// Model-free: the catalog and the transcript are injected over HTTP, as Core would publish them.

beforeEach(() => {
  // Each fixture is a fresh window, but test files share the native module's in-memory home slot.
  takeDraft(homeDraftKey({ directory: process.cwd() }))
})

const located = (directory: string) => ({ directory, project: { id: "project", directory, canonical: directory } })

function race<T>(promise: Promise<T>, what: string) {
  return Promise.race([
    promise,
    Bun.sleep(5_000).then(() => {
      throw new Error(`${what} did not happen`)
    }),
  ])
}

// Defect at 12ad: with role profiles on, the composer of a session that does not exist yet built its identity from an
// empty session ID, which the Session ID schema refuses, so home never drew a composer and nothing could be sent.
for (const profiles of [true, false]) {
  test.each([120, 60])(
    `a brand-new session's composer renders natively and its first send works (profiles ${profiles}, %i columns)`,
    async (width) => {
      await using state = await tmpdir()
      const cwd = process.cwd()
      const location = located(cwd)
      const created = Promise.withResolvers<unknown>()
      const submitted = Promise.withResolvers<unknown>()
      let session: unknown
      await using setup = await createAppFixture({
        width,
        state: state.path,
        config: { animations: false, tabs: { mode: "off" } },
        fetch: async (url, request) => {
          if (url.pathname === "/api/location") return json(location)
          if (url.pathname === "/api/fs/list") return json({ location, data: [] })
          if (url.pathname === "/api/agent")
            return json({
              location,
              data: [
                {
                  id: "build",
                  mode: "primary",
                  hidden: false,
                  permissions: [],
                  ...(profiles ? { roleProfiles: true } : {}),
                },
              ],
            })
          if (url.pathname === "/api/model")
            return json({
              location,
              data: [{ id: "first", providerID: "demo", name: "First", variants: [], cost: [], time: { released: 0 } }],
            })
          if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
          if (url.pathname === "/api/session" && request.method === "POST") {
            const input: unknown = await request.json()
            if (typeof input !== "object" || input === null) throw new Error("Expected a session input")
            created.resolve(input)
            session = {
              ...input,
              projectID: "project",
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              time: { created: 0, updated: 0 },
            }
            return json({ data: session })
          }
          if (/^\/api\/session\/[^/]+\/prompt$/.test(url.pathname)) {
            submitted.resolve(await request.json())
            return json({ data: {} })
          }
          if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
            return json({ data: [], cursor: {} })
          if (session && /^\/api\/session\/[^/]+$/.test(url.pathname)) return json({ data: session })
          return undefined
        },
      })
      await setup.ready
      // The native cells: the agent, then the model, which reads its short ID with role profiles on.
      const composer = await setup.waitForFrame((frame) => frame.includes(profiles ? "Build · first" : "Build · First"))
      expect(composer).not.toContain("build:first")
      expect(composer).not.toContain("@project")
      await setup.mockInput.typeText("FIRST_SEND")
      await setup.waitForFrame((frame) => frame.includes("FIRST_SEND"))
      setup.mockInput.pressEnter()
      expect(await race(submitted.promise, "the first send")).toMatchObject({ text: "FIRST_SEND" })
      expect(await created.promise).toMatchObject({ location: { directory: cwd } })
    },
  )
}

const root = "ses_root0000AAAAAAAA"
const cachedChild = "ses_cached00CCCCCCCC"
const opus = { providerID: "anthropic", id: "opus-5-5", variant: "xhigh" }

function info(id: string, title: string, directory: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    title,
    projectID: "project",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1, idle: 5_000 },
    ...extra,
  }
}

/** A finished subagent call naming the superseded `associate-opus`, carrying the given extra metadata. */
function call(id: string, description: string, sessionID: string, metadata: Record<string, unknown>) {
  return {
    type: "tool",
    id,
    name: "subagent",
    time: { created: 2 },
    state: {
      status: "completed",
      input: { description, agent: "associate-opus", prompt: "Look" },
      content: [{ type: "text", text: "done" }],
      metadata: { sessionID, status: "completed", ...metadata },
    },
  }
}

async function transcript(input: { profiles: boolean; width?: number }) {
  const state = await tmpdir()
  const cwd = process.cwd()
  const location = located(cwd)
  const messages = [
    { id: "msg_root_u", type: "user", text: "Look", time: { created: 1 } },
    {
      id: "msg_root_a",
      type: "assistant",
      agent: "build",
      // The turn's own model; the composer's is `first`, so the footer's model is told apart from it.
      model: { providerID: "demo", id: "second" },
      content: [
        call("call_full", "Full metadata", "ses_child100DDDDDDDD", { agent: "associate", model: opus }),
        call("call_partial", "Partial metadata", "ses_child200EEEEEEEE", { agent: "associate" }),
        call("call_bad", "Malformed metadata", "ses_child300FFFFFFFF", {
          agent: "associate",
          model: { providerID: 1, id: "opus-5-5" },
        }),
        call("call_none", "No metadata", "ses_child400GGGGGGGG", {}),
        call("call_cached", "Cached child", cachedChild, { agent: "associate", model: opus }),
      ],
      time: { created: 2, completed: 4_002 },
      // A finished turn: only a terminal finish draws the footer.
      finish: "stop",
    },
  ]
  const app = await createAppFixture({
    width: input.width ?? 120,
    height: 30,
    state: state.path,
    config: { animations: false, tabs: { mode: "off" } },
    args: { sessionID: root },
    fetch: (url) => {
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/agent")
        return json({
          location,
          data: ["build", "associate"].map((id) => ({
            id,
            mode: id === "build" ? "primary" : "subagent",
            hidden: false,
            permissions: [],
            ...(input.profiles ? { roleProfiles: true } : {}),
          })),
        })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [
            { id: "first", providerID: "demo", name: "First", variants: [], cost: [], time: { released: 0 } },
            { id: "second", providerID: "demo", name: "Second Model", variants: [], cost: [], time: { released: 0 } },
          ],
        })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/session") {
        // Only the cached child is in the store; the others are calls whose child this client has not loaded.
        const parent = url.searchParams.get("parentID")
        if (parent === root)
          return json({
            data: [info(cachedChild, "Cached child", cwd, { parentID: root, agent: "associate" })],
            cursor: {},
          })
        return json({
          data: [info(root, "Root work", cwd, { agent: "build", model: { providerID: "demo", id: "first" } })],
          cursor: {},
        })
      }
      if (url.pathname === "/api/session/active") return json({ data: {} })
      if (url.pathname === `/api/session/${root}`)
        return json({
          data: info(root, "Root work", cwd, { agent: "build", model: { providerID: "demo", id: "first" } }),
        })
      if (url.pathname === `/api/session/${cachedChild}`)
        return json({ data: info(cachedChild, "Cached child", cwd, { parentID: root, agent: "associate" }) })
      if (url.pathname === `/api/session/${root}/message`) return json({ data: [...messages].reverse(), cursor: {} })
      if (/^\/api\/session\/ses_child/.test(url.pathname))
        return json({ name: "NotFound", message: "Session not found" }, { status: 404 })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      return undefined
    },
  })
  await app.ready
  return {
    app,
    async [Symbol.asyncDispose]() {
      await app[Symbol.asyncDispose]()
      await state[Symbol.asyncDispose]()
    },
  }
}

const line = (frame: string, text: string) => frame.split("\n").find((row) => row.includes(text)) ?? ""

test("Task cards: the cached child names itself; otherwise a complete launch selection reads `agent:model`", async () => {
  await using fixture = await transcript({ profiles: true })
  const frame = await fixture.app.waitForFrame(
    (frame) => frame.includes("Cached child") && frame.includes("No metadata") && frame.includes("· second"),
  )
  expect(line(frame, "Full metadata")).toContain("associate:opus-5-5 Subagent — Full metadata")
  // Old, partial or malformed metadata keeps the native title: the call's own agent, titlecased.
  expect(line(frame, "Partial metadata")).toContain("Associate-Opus Subagent — Partial metadata")
  expect(line(frame, "Malformed metadata")).toContain("Associate-Opus Subagent — Malformed metadata")
  expect(line(frame, "No metadata")).toContain("Associate-Opus Subagent — No metadata")
  // The cached child wins even with no model of its own: its current selection, not the call's launch facts.
  expect(line(frame, "Cached child")).toContain("associate Subagent — Cached child")
  expect(line(frame, "Cached child")).not.toContain("opus-5-5")
})

test("without role profiles: launch metadata still names an unloaded call; a cached child stays native", async () => {
  await using fixture = await transcript({ profiles: false })
  const frame = await fixture.app.waitForFrame(
    (frame) => frame.includes("Cached child") && frame.includes("No metadata") && frame.includes("Second Model"),
  )
  // Core writes the pair only with profiles on, so this is history from a time they were on: still what it chose.
  expect(line(frame, "Full metadata")).toContain("associate:opus-5-5 Subagent — Full metadata")
  expect(line(frame, "No metadata")).toContain("Associate-Opus Subagent — No metadata")
  expect(line(frame, "Cached child")).toContain("Associate-Opus Subagent — Cached child")
})

test("the turn-end footer names the turn's short model ID with role profiles on, its catalog name without", async () => {
  for (const profiles of [true, false]) {
    await using fixture = await transcript({ profiles })
    const want = profiles ? "Build · second · 4.0s" : "Build · Second Model · 4.0s"
    const frame = await fixture.app.waitForFrame((frame) => frame.includes(want))
    expect(frame).toContain(want)
    expect(frame).not.toContain(profiles ? "Second Model" : "· second ·")
  }
})
