import { afterEach, expect, test } from "bun:test"
import type { Config } from "../../../src/config"
import { resetSubagentSummaries } from "../../../src/routes/session/subagent-history"
import { createAppFixture } from "../../fixture/app"
import { json } from "../../fixture/tui-client"
import { tmpdir } from "../../fixture/fixture"

// ACF CP-ocp-122: the interrupt key in two steps. While subagents that would outlast it run under the busy session, a
// press interrupts the session alone (the experimental session-only interrupt); while it is idle and they still run,
// the hint names them and a press stops them (the branch stop). Otherwise a press is the branch stop, as before.

const ids = {
  root: "ses_root0000AAAAAAAA",
  child: "ses_child000BBBBBBBB",
  grand: "ses_grand000CCCCCCCC",
}

function info(id: string, title: string, created: number, parentID?: string) {
  return {
    id,
    title,
    parentID,
    agent: parentID ? "general" : undefined,
    projectID: "proj_test",
    location: { directory: "/tmp/opencode" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created, updated: created },
  }
}

// One assistant step in `sessionID`'s transcript with one subagent call on `child`: still running (the session waits
// on it), or returned while the child ran on (receipt `started`: an asynchronous subagent).
function call(sessionID: string, child: string, state: "waiting" | "started") {
  return {
    id: `msg_${sessionID.slice(4, 9)}assistant00001`,
    sessionID,
    type: "assistant",
    agent: "build",
    model: { id: "model", providerID: "provider" },
    content: [
      {
        type: "tool",
        id: `call_${state}`,
        name: "subagent",
        state:
          state === "waiting"
            ? { status: "running", input: { description: "wait" }, metadata: { sessionID: child } }
            : {
                status: "completed",
                input: { description: "launch" },
                content: [{ type: "text", text: "started" }],
                metadata: { sessionID: child, status: "running", receipt: "started" },
              },
        time: { created: 2 },
      },
    ],
    time: { created: 2 },
  }
}

// By default each parent started its child asynchronously.
const started = {
  [ids.root]: [call(ids.root, ids.child, "started")],
  [ids.child]: [call(ids.child, ids.grand, "started")],
}

// ACF's keys: the interrupt on Ctrl+X K, which needs no confirming second press.
const config: Config.Info = { animations: false, keybinds: { "session.interrupt": "<leader>k" } }

async function open(
  sessionID: string,
  active: string[],
  options: {
    records?: ReturnType<typeof info>[]
    messages?: Record<string, readonly unknown[]>
    keys?: Config.Info
  } = {},
) {
  const stops: string[] = []
  const owns: string[] = []
  const records = options.records ?? [info(ids.root, "Root work", 1), info(ids.child, "Child work", 2, ids.root)]
  const state = await tmpdir()
  const app = await createAppFixture({
    width: 120,
    height: 30,
    state: state.path,
    config: options.keys ?? config,
    args: { sessionID },
    fetch: (url, request) => {
      if (url.pathname === "/api/session") {
        const parent = url.searchParams.get("parentID")
        return json({
          data: records.filter((item) => (item.parentID ?? null) === (parent === "null" ? null : parent)),
          cursor: {},
        })
      }
      if (url.pathname === "/api/session/active")
        return json({ data: Object.fromEntries(active.map((id) => [id, { type: "running" }])) })
      const stop = url.pathname.match(/^\/api\/session\/([^/]+)\/interrupt$/)?.[1]
      if (stop && request.method === "POST") {
        stops.push(stop)
        return json({ interrupted: true })
      }
      const own = url.pathname.match(/^\/api\/experimental\/session\/([^/]+)\/interrupt-own$/)?.[1]
      if (own && request.method === "POST") {
        owns.push(`${own}${url.searchParams.get("resume") === "true" ? " resume" : ""}`)
        return json({ interrupted: true })
      }
      const id = url.pathname.match(/^\/api\/session\/([^/]+)$/)?.[1]
      const found = records.find((item) => item.id === id)
      if (found) return json({ data: found })
      const transcript = url.pathname.match(/^\/api\/session\/([^/]+)\/message$/)?.[1]
      if (transcript) return json({ data: (options.messages ?? started)[transcript] ?? [], cursor: {} })
      if (/^\/api\/session\/[^/]+\/(inbox|permission)$/.test(url.pathname)) return json({ data: [] })
      return undefined
    },
  })
  disposers.push(async () => {
    await app[Symbol.asyncDispose]()
    await state[Symbol.asyncDispose]()
  })
  await app.ready
  let seq = 10
  const event = (type: string, sessionID: string, extra: Record<string, unknown> = {}) =>
    app.events.emit({
      id: `evt_${seq}`,
      created: seq,
      type,
      durable: { aggregateID: sessionID, seq: seq++, version: 1 },
      data: { sessionID, ...extra },
    } as never)
  return { app, stops, owns, event }
}

const disposers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
  // A finished subagent's card caches its summary by session ID for the life of the process, and other files reuse
  // these IDs.
  resetSubagentSummaries()
})

const press = (app: Awaited<ReturnType<typeof createAppFixture>>) => {
  app.mockInput.pressKey("x", { ctrl: true })
  app.mockInput.pressKey("k")
}
// The interrupt hint in the prompt footer, "" when none is shown.
const hint = (frame: string) => frame.match(/(?:ctrl\+x k|esc) (?:again to )?interrupt(?: subagents)?/)?.[0] ?? ""

test("the session alone first, then the subagents running under it; a finished child wakes it as usual", async () => {
  const { app, stops, owns, event } = await open(ids.root, [ids.root, ids.child])
  // Busy root, async child running: the hint is today's, and a press interrupts the root alone.
  await app.waitForFrame((frame) => hint(frame) === "ctrl+x k interrupt")
  press(app)
  await app.waitFor(() => owns.length === 1)
  expect(owns).toEqual([`${ids.root} resume`])
  expect(stops).toEqual([])

  // The root is idle; its child still runs: the hint names the subagents, and a press stops them (the branch stop).
  event("session.execution.interrupted", ids.root, { reason: "user" })
  await app.waitForFrame((frame) => hint(frame) === "ctrl+x k interrupt subagents")
  press(app)
  await app.waitFor(() => stops.length === 1)
  expect(stops).toEqual([ids.root])
  expect(owns).toHaveLength(1)

  // The child finishes and its result wakes the root (V2-17): the hint is the session's own again.
  event("session.execution.succeeded", ids.child)
  await app.waitForFrame((frame) => hint(frame) === "")
  event("session.execution.started", ids.root)
  await app.waitForFrame((frame) => hint(frame) === "ctrl+x k interrupt")
})

// The valid-but-different cases: the same key, as before, where nothing the TUI sees would outlast the interrupt.
test.each([
  ["no child", [ids.root], undefined],
  [
    "only a child it waits on in a running call",
    [ids.root, ids.child],
    { [ids.root]: [call(ids.root, ids.child, "waiting")] },
  ],
  // Positive evidence only: a running child without a call in the root's transcript (not loaded, or none) does not count.
  ["a child no call of the root shows", [ids.root, ids.child], {}],
] as const)(
  "with %s running under the busy session, a press is the branch stop, as before",
  async (_name, active, messages) => {
    const { app, stops, owns } = await open(ids.root, [...active], { messages })
    await app.waitForFrame((frame) => hint(frame) === "ctrl+x k interrupt")
    press(app)
    await app.waitFor(() => stops.length === 1)
    expect(stops).toEqual([ids.root])
    expect(owns).toEqual([])
  },
)

test("an idle session with nothing running under it shows no interrupt hint", async () => {
  const { app } = await open(ids.root, [])
  await app.waitForFrame((frame) => frame.includes("Root work"))
  await app.renderOnce()
  expect(hint(app.captureCharFrame())).toBe("")
})

test("upstream's Esc keeps its confirming second press, and names the subagents while it waits", async () => {
  const { app, stops, owns, event } = await open(ids.root, [ids.root, ids.child], {
    keys: { animations: false },
  })
  event("session.execution.interrupted", ids.root, { reason: "user" })
  await app.waitForFrame((frame) => hint(frame) === "esc interrupt subagents")
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => hint(frame) === "esc again to interrupt subagents")
  expect(stops).toEqual([])
  app.mockInput.pressEscape()
  await app.waitFor(() => stops.length === 1)
  expect(stops).toEqual([ids.root])
  expect(owns).toEqual([])
})

const family = [
  info(ids.root, "Root work", 1),
  info(ids.child, "Child work", 2, ids.root),
  info(ids.grand, "Grand work", 3, ids.child),
]

// The Sessions window's footer: its actions, from the selected row's interrupt on.
const action = (frame: string) =>
  frame
    .split("\n")
    .find((line) => line.includes("show all"))
    ?.trim() ?? ""

test("the Sessions window interrupts a running subagent alone, then the subagents still running under it", async () => {
  const { app, stops, owns, event } = await open(ids.root, [ids.child, ids.grand], {
    records: family,
    keys: { animations: false, keybinds: { "session.tree": "<leader>s" } },
  })
  await app.waitForFrame((frame) => frame.includes("Root work"))
  app.mockInput.pressKey("x", { ctrl: true })
  app.mockInput.pressKey("s")
  await app.waitForFrame((frame) => frame.includes("Sessions   User Activity   Shell") && frame.includes("Child work"))
  // The selection starts on the first running row under the root: the child.
  // The running child, with its own child running: the word is "interrupt", and it interrupts the child alone.
  await app.waitForFrame((frame) => action(frame).startsWith("interrupt ctrl+d"))
  app.mockInput.pressKey("d", { ctrl: true })
  await app.waitFor(() => owns.length === 1)
  expect(owns).toEqual([`${ids.child} resume`])
  expect(stops).toEqual([])
  // The child is idle, its child still runs: the action names the subagents and stops them.
  event("session.execution.interrupted", ids.child, { reason: "user" })
  await app.waitForFrame((frame) => action(frame).startsWith("interrupt subagents ctrl+d"))
  app.mockInput.pressKey("d", { ctrl: true })
  await app.waitFor(() => stops.length === 1)
  expect(stops).toEqual([ids.child])
  expect(owns).toHaveLength(1)
})

test("the subagent on screen is interrupted alone, then the palette names and stops the subagents under it", async () => {
  const { app, stops, owns, event } = await open(ids.child, [ids.child, ids.grand], { records: family })
  await app.waitForFrame((frame) => frame.includes("Child work"))
  press(app)
  await app.waitFor(() => owns.length === 1)
  expect(owns).toEqual([`${ids.child} resume`])
  expect(stops).toEqual([])
  event("session.execution.interrupted", ids.child, { reason: "user" })
  app.mockInput.pressKey("p", { ctrl: true })
  await app.waitFor(() => app.renderer.currentFocusedRenderable?.constructor.name === "InputRenderable")
  await app.mockInput.typeText("interrupt")
  await app.waitForFrame((frame) => frame.includes("Interrupt subagents"))
  app.mockInput.pressEnter()
  await app.waitFor(() => stops.length === 1)
  expect(stops).toEqual([ids.child])
  expect(owns).toHaveLength(1)
})
