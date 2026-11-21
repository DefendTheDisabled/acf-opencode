import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { directory, json } from "./fixture/tui-client"

// ACF: a session tab closes only when the service answers, to a request made at that moment, that the session no
// longer exists. Every other failed
// reload (a busy or failing service, a refused permission, a failed child list) keeps the tab, and the saved layout
// on disk keeps it too. Before this, any failure closed the shown tab, the next tab then failed the same way, and one
// bad minute saved an empty layout.

type Failure = "missing" | "rejected" | "denied" | "children" | "archived" | "busy" | "uncached" | "stale"

const elsewhere = "/elsewhere/project"
const shown = session("ses_shown", "Shown session")
const other = session("ses_other", "Other session")
const location = { directory, project: { id: "project", directory, canonical: directory } }

function session(id: string, title: string) {
  return {
    id,
    title,
    projectID: "project",
    location: { directory },
    agent: "build",
    model: { providerID: "provider", id: "model" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
}

// A prompt given at launch is sent only once the shown session's view has synced, so its arrival shows the view was
// restored, not merely that the tab stayed.
async function launch(failure: Failure, prompt?: string) {
  const state = await tmpdir()
  const file = path.join(state.path, "test", "tui", "tabs.json")
  await mkdir(path.dirname(file), { recursive: true })
  await Bun.write(
    file,
    JSON.stringify({
      global: { tabs: [{ sessionID: shown.id }, { sessionID: other.id }], unread: {} },
      cwd: { [elsewhere]: { tabs: [{ sessionID: "ses_elsewhere" }], unread: {} } },
    }),
  )
  const reads = { shown: 0 }
  const prompts: unknown[] = []
  // "stale": reads of the shown session are answered not-found, as by an older connection's requests, until half a
  // second after the route's own reload began (its child list is the family read's other half); later reads find the
  // session. Keyed to the route's reload, so the route itself meets the stale answer, not only the speed label.
  const burst = { closes: Promise.withResolvers<void>(), started: false, closed: false }
  const app = await createAppFixture({
    state: state.path,
    config: { animations: false, tabs: { enabled: true, scope: "global" } },
    args: prompt === undefined ? { sessionID: shown.id } : { sessionID: shown.id, prompt },
    // With a launch prompt, the event stream is never dropped for idleness, so a view restored without a reconnect
    // is the route's own doing: otherwise the stream's reconnect after Bun's 10 s idle limit reloads it anyway.
    ...(prompt === undefined ? {} : { idleTimeout: 0 }),
    fetch: async (url, request) => {
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "provider", name: "Model", variants: [] }] })
      if (url.pathname === `/api/session/${shown.id}/prompt`) {
        prompts.push(await request.json())
        return json({ data: {} })
      }
      if (url.pathname === "/api/session") {
        const parent = url.searchParams.get("parentID")
        if (parent === shown.id && failure === "stale" && !burst.started) {
          burst.started = true
          void Bun.sleep(500).then(() => {
            burst.closed = true
            burst.closes.resolve()
          })
        }
        if (parent === shown.id && failure === "children")
          return json({ message: "child list unavailable" }, { status: 400 })
        return json({ data: parent ? [] : [shown, other], cursor: {} })
      }
      if (url.pathname === `/api/session/${other.id}`) return json({ data: other })
      if (url.pathname === `/api/session/${shown.id}`) {
        reads.shown++
        const early = failure === "stale" && !burst.closed
        if (early) await burst.closes.promise
        if (failure === "missing" || early)
          return json(
            { _tag: "SessionNotFoundError", sessionID: shown.id, message: `Session not found: ${shown.id}` },
            { status: 404 },
          )
        if (failure === "rejected") return json({ message: "request rejected" }, { status: 400 })
        if (failure === "denied") return json({ message: "session access denied" }, { status: 403 })
        if (failure === "busy") return json({ message: "temporarily unavailable" }, { status: 503 })
        if (failure === "archived") return json({ data: { ...shown, time: { ...shown.time, archived: 1 } } })
        // A read that succeeds without caching the session it was asked for.
        if (failure === "uncached") return json({ data: { ...shown, id: "ses_unrelated" } })
        return json({ data: shown })
      }
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission|form)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      return undefined
    },
  })
  await app.ready
  return {
    ...app,
    reads,
    prompts,
    async saved() {
      const value: {
        global: { tabs: { sessionID: string }[] }
        cwd: Record<string, { tabs: { sessionID: string }[] }>
      } = await Bun.file(file).json()
      return {
        global: value.global.tabs.map((tab) => tab.sessionID),
        elsewhere: value.cwd[elsewhere]?.tabs.map((tab) => tab.sessionID),
      }
    },
    async [Symbol.asyncDispose]() {
      await app[Symbol.asyncDispose]()
      await state[Symbol.asyncDispose]()
    },
  }
}

async function eventually(check: () => Promise<boolean>, label: string, ms = 10_000) {
  const deadline = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await Bun.sleep(10)
  }
}

// A kept tab is the absence of a write, so give a close that would follow the toast time to land before reading.
async function settled(setup: Awaited<ReturnType<typeof launch>>) {
  await Bun.sleep(300)
  return setup.saved()
}

test("a session the service reports missing closes its tab and leaves the other tabs saved", async () => {
  await using setup = await launch("missing")
  await eventually(async () => !(await setup.saved()).global.includes(shown.id), "the missing session's tab to close")
  const reads = setup.reads.shown
  expect(await settled(setup)).toEqual({ global: [other.id], elsewhere: ["ses_elsewhere"] })
  // A deletion is not retried.
  expect(setup.reads.shown).toBe(reads)
})

test.each([
  ["rejected", "Couldn't reload this session; its tab stays open"],
  ["denied", "Access to this session was denied; its tab stays open"],
  ["children", "Couldn't reload this session; its tab stays open"],
  ["uncached", "Couldn't load this session; its tab stays open"],
] satisfies [Failure, string][])(
  "after a reload that ends %s, the tab stays on screen and on disk",
  async (failure, notice) => {
    await using setup = await launch(failure)
    // Wait for whichever comes first, the kept-tab notice or a changed layout; then the saved layout decides.
    await eventually(
      async () => setup.captureCharFrame().includes(notice) || !(await setup.saved()).global.includes(shown.id),
      "the reload's outcome",
    )
    expect(await settled(setup)).toEqual({ global: [shown.id, other.id], elsewhere: ["ses_elsewhere"] })
    expect(setup.captureCharFrame()).toContain(notice)
  },
)

test("after an earlier connection's not-found answer, the tab stays and its view is restored", async () => {
  await using setup = await launch("stale", "RESUME_READY")
  // The current read finds the session; the view reloads and the launch prompt then goes out, with no navigation and
  // no reconnect.
  await eventually(async () => setup.prompts.length > 0, "the launch prompt, sent once the view is restored")
  expect(setup.prompts[0]).toMatchObject({ text: "RESUME_READY" })
  expect(await settled(setup)).toEqual({ global: [shown.id, other.id], elsewhere: ["ses_elsewhere"] })
})

test("an archived session keeps its tab", async () => {
  await using setup = await launch("archived")
  await eventually(async () => setup.reads.shown > 0, "the archived session's read")
  expect(await settled(setup)).toEqual({ global: [shown.id, other.id], elsewhere: ["ses_elsewhere"] })
  expect(setup.captureCharFrame()).not.toContain("tab stays open")
})

// Five attempts with their backoff take about 7.5 s; the 30 s file budget covers it and the cold app import.
test("a service that keeps failing a reload keeps the tab once its retries run out", async () => {
  await using setup = await launch("busy")
  // The toast follows the last attempt; poll the frame on the clock rather than spend frame passes on the backoff.
  await eventually(
    async () => setup.captureCharFrame().includes("Couldn't reload this session; its tab stays open"),
    "the kept-tab notice",
    // Its retries alone wait about 7.5 s; under a full parallel suite the rest can take seconds more.
    25_000,
  )
  expect(setup.reads.shown).toBeGreaterThanOrEqual(5)
  expect(await settled(setup)).toEqual({ global: [shown.id, other.id], elsewhere: ["ses_elsewhere"] })
})
