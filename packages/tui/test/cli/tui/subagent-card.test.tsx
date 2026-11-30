import { afterEach, expect, test } from "bun:test"
import type { Config } from "../../../src/config"
import { resetSubagentSummaries } from "../../../src/routes/session/subagent-history"
import { createAppFixture } from "../../fixture/app"
import { json } from "../../fixture/tui-client"
import { tmpdir } from "../../fixture/fixture"

// ACF CP-ocp-072: the subagent card's one-line status (v1's Task card, acf-main 59a3033282).

const root = "ses_root0000AAAAAAAA"
const child = "ses_child000BBBBBBBB"
const model = { providerID: "provider", id: "model" }

function info(id: string, title: string, parentID?: string, idle?: number, agent = parentID ? "general" : undefined) {
  return {
    id,
    title,
    parentID,
    agent,
    projectID: "proj_test",
    location: { directory: "/tmp/opencode" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1, ...(idle === undefined ? {} : { idle }) },
  }
}

function card(status: "running" | "completed", description = "Inspect the cache", background = false) {
  return {
    id: "msg_root_a",
    type: "assistant",
    agent: "build",
    model,
    content: [
      {
        type: "tool",
        id: "call_1",
        name: "subagent",
        time: { created: 2 },
        state:
          status === "running"
            ? {
                status,
                input: { description, subagent_type: "general", prompt: "Look", async: background },
                metadata: { sessionID: child },
              }
            : {
                status,
                input: { description, subagent_type: "general", prompt: "Look", async: background },
                content: [{ type: "text", text: "done" }],
                metadata: { sessionID: child, status: background ? "running" : "completed" },
              },
      },
    ],
    time: { created: 2 },
  }
}

function tool(id: string, name: string, input: Record<string, unknown>, created: number) {
  return {
    type: "tool",
    id,
    name,
    time: { created },
    state: { status: "completed", input, content: [{ type: "text", text: "ok" }] },
  }
}

function assistant(id: string, content: unknown[], created: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    type: "assistant",
    agent: "general",
    model,
    content,
    time: { created, completed: created + 500 },
    ...extra,
  }
}

const user = (id: string, created: number) => ({ id, type: "user", text: "Look", time: { created } })

async function open(input: {
  config: Config.Info
  rootMessages: unknown[]
  /** The child's messages, oldest first, as pages of the given size (a cursor follows each page but the last). */
  childMessages?: unknown[]
  page?: number
  running?: boolean
  idle?: number
  /** The agent the child's session info carries; "general" when absent. */
  childAgent?: string
  width?: number
}) {
  const requests: string[] = []
  const infos: string[] = []
  const state = await tmpdir()
  const page = input.page ?? 200
  const messages = input.childMessages ?? []
  const app = await createAppFixture({
    width: input.width ?? 100,
    height: 30,
    state: state.path,
    config: input.config,
    args: { sessionID: root },
    fetch: (url) => {
      if (url.pathname === "/api/session") {
        const parent = url.searchParams.get("parentID")
        const all = [info(root, "Root work"), info(child, "Inspect the cache", root, input.idle, input.childAgent)]
        return json({
          data: all.filter((item) => (item.parentID ?? null) === (parent === "null" ? null : parent)),
          cursor: {},
        })
      }
      if (url.pathname === "/api/session/active")
        return json({ data: input.running ? { [child]: { type: "running" } } : {} })
      if (url.pathname === `/api/session/${root}`) return json({ data: info(root, "Root work") })
      if (url.pathname === `/api/session/${child}`) {
        infos.push(url.pathname)
        return json({ data: info(child, "Inspect the cache", root, input.idle, input.childAgent) })
      }
      if (url.pathname === `/api/session/${root}/message`)
        return json({ data: [...input.rootMessages].reverse(), cursor: {} })
      if (url.pathname === `/api/session/${child}/message`) {
        requests.push(url.search)
        const cursor = url.searchParams.get("cursor")
        if (url.searchParams.get("order") === "desc") {
          // v2's own latest-page load (newest first).
          const limit = Number(url.searchParams.get("limit"))
          const slice = messages.slice(Math.max(0, messages.length - limit))
          return json({ data: [...slice].reverse(), cursor: messages.length > limit ? { next: "older" } : {} })
        }
        const start = cursor ? Number(cursor) : 0
        const end = Math.min(messages.length, start + page)
        return json({ data: messages.slice(start, end), cursor: end < messages.length ? { next: String(end) } : {} })
      }
      if (/^\/api\/session\/[^/]+\/(inbox|permission)$/.test(url.pathname)) return json({ data: [] })
      return undefined
    },
  })
  disposers.push(async () => {
    await app[Symbol.asyncDispose]()
    await state[Symbol.asyncDispose]()
  })
  await app.ready
  return { app, requests, infos }
}

const disposers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
  resetSubagentSummaries()
})

// ACF: these tests exercise individual cards, not the activity grouping now selected by default (#63207).
const tree: Config.Info = { animations: false, session: { verbosity: "medium" } }
// ACF CP-ocp-101: the setting is gone; a cli.json that still carries it reaches the TUI with the key in place.
const stale = { ...tree, session: { ...tree.session, subagents: "panel" } } as unknown as Config.Info

/** The card's title row and the row under it. */
function rows(frame: string, title = "Inspect the cache") {
  const lines = frame.split("\n")
  const at = lines.findIndex((line) => line.includes(title))
  return { title: lines[at] ?? "", status: lines[at + 1] ?? "", at }
}

test("a running subagent from before the window opened shows its latest tool, and later tool calls arrive live", async () => {
  const { app } = await open({
    config: tree,
    rootMessages: [user("msg_root_u", 1), card("running")],
    childMessages: [
      user("msg_child_u", 3),
      assistant("msg_child_a", [tool("t1", "read", { path: "src/a.ts" }, 4)], 4, { time: { created: 4 } }),
    ],
    running: true,
  })
  const first = await app.waitForFrame((frame) => rows(frame).status.includes("↳ Read"))
  expect(rows(first).status).toMatch(/↳ Read src[\\/]a\.ts/)

  // The running step predates the window; hydration loaded it, so its next tool call shows.
  app.events.emit({
    id: "evt_t2_started",
    created: 10,
    type: "session.tool.input.started",
    durable: { aggregateID: child, seq: 10, version: 1 },
    data: { sessionID: child, assistantMessageID: "msg_child_a", id: "t2", name: "grep" },
  } as never)
  app.events.emit({
    id: "evt_t2_called",
    created: 11,
    type: "session.tool.called",
    durable: { aggregateID: child, seq: 11, version: 1 },
    data: {
      sessionID: child,
      assistantMessageID: "msg_child_a",
      id: "t2",
      input: { pattern: "holdAnchor" },
      executed: true,
    },
  } as never)
  const next = await app.waitForFrame((frame) => rows(frame).status.includes("↳ Grep"))
  expect(rows(next).status).toContain("↳ Grep holdAnchor")
  expect(rows(next).at).toBe(rows(first).at)
})

test("before its first tool call a running subagent shows 0 toolcalls", async () => {
  const { app } = await open({
    config: tree,
    rootMessages: [user("msg_root_u", 1), card("running")],
    childMessages: [user("msg_child_u", 3)],
    running: true,
  })
  const frame = await app.waitForFrame((frame) => rows(frame).status.includes("↳ 0 toolcalls"))
  expect(rows(frame).status.trim()).toBe("↳ 0 toolcalls")
})

test("a retry of the subagent's model call shows on one line", async () => {
  const { app } = await open({
    config: tree,
    rootMessages: [user("msg_root_u", 1), card("running")],
    childMessages: [
      user("msg_child_u", 3),
      assistant("msg_child_a", [], 4, {
        time: { created: 4 },
        retry: {
          attempt: 2,
          at: 99_999_999_999,
          error: { type: "provider", message: "Rate limited\nby the provider" },
        },
      }),
    ],
    running: true,
  })
  const frame = await app.waitForFrame((frame) => rows(frame).status.includes("Retrying"))
  expect(rows(frame).status).toContain("↳ Retrying (attempt 2) · Rate limited by the provider")
})

test("a finished subagent's total comes from a paged server read", async () => {
  const messages = [
    user("msg_child_u", 1_000),
    assistant(
      "msg_child_1",
      [tool("t1", "read", { path: "a" }, 1_100), tool("t2", "read", { path: "b" }, 1_200)],
      1_100,
    ),
    assistant("msg_child_2", [tool("t3", "shell", { command: "ls" }, 2_000)], 2_000, {
      time: { created: 2_000, completed: 5_000 },
    }),
  ]
  const { app, requests } = await open({
    config: tree,
    rootMessages: [user("msg_root_u", 1), card("completed")],
    childMessages: messages,
    page: 2,
    idle: 5_000,
  })
  const frame = await app.waitForFrame((frame) => rows(frame).status.includes("toolcalls"))
  expect(rows(frame).status).toContain("↳ 3 toolcalls · 4.0s")
  // Two pages, the second by cursor alone.
  expect(requests.filter((query) => query.includes("order=asc"))).toHaveLength(1)
  expect(requests.filter((query) => query.includes("cursor=2"))).toHaveLength(1)
})

test("a long status stays one row, cut in the middle", async () => {
  const { app } = await open({
    config: tree,
    width: 60,
    rootMessages: [user("msg_root_u", 1), card("running")],
    childMessages: [
      user("msg_child_u", 3),
      assistant(
        "msg_child_a",
        [
          tool(
            "t1",
            "shell",
            { command: "bun test --timeout 30000 packages/tui/test/cli/tui/subagent-card.test.tsx" },
            4,
          ),
        ],
        4,
        { time: { created: 4 } },
      ),
    ],
    running: true,
  })
  const frame = await app.waitForFrame((frame) => rows(frame).status.includes("↳ Shell"))
  const { status, at } = rows(frame)
  expect(status).toContain("...")
  expect(status.trimEnd()).toMatch(/card\.test\.tsx$/)
  expect(frame.split("\n")[at + 2]?.includes("bun test")).toBe(false)
})

// Before CP-ocp-101 an old "panel" setting kept upstream's one-line card and no subagent reads; now it is ignored.
test("a stale session.subagents panel setting is ignored: the card keeps its live status line", async () => {
  const { app, requests } = await open({
    config: stale,
    rootMessages: [user("msg_root_u", 1), card("running")],
    childMessages: [user("msg_child_u", 3), assistant("msg_child_a", [tool("t1", "read", { path: "a" }, 4)], 4)],
    running: true,
  })
  const frame = await app.waitForFrame((frame) => rows(frame).status.includes("↳ Read"))
  expect(rows(frame).title).toContain("General Subagent")
  expect(requests.length).toBeGreaterThan(0)
})

for (const key of ["async", "background"] as const) {
  test(`a call that asked to run async (${key}) shows the Async badge before it returns`, async () => {
    const started = card("running")
    const input = (started.content[0]!.state as { input: Record<string, unknown> }).input
    delete input.async
    input[key] = true
    const { app } = await open({
      config: tree,
      rootMessages: [user("msg_root_u", 1), started],
      childMessages: [user("msg_child_u", 3)],
      running: true,
    })
    const frame = await app.waitForFrame((frame) => rows(frame).status.includes("↳ 0 toolcalls"))
    expect(rows(frame).title).toContain("Async")
  })
}

test("a tool call still streaming its input is activity, not 0 toolcalls", async () => {
  const { app } = await open({
    config: tree,
    rootMessages: [user("msg_root_u", 1), card("running")],
    childMessages: [
      user("msg_child_u", 3),
      assistant(
        "msg_child_a",
        [{ type: "tool", id: "t1", name: "read", time: { created: 4 }, state: { status: "streaming", input: "" } }],
        4,
        { time: { created: 4 } },
      ),
    ],
    running: true,
  })
  const frame = await app.waitForFrame((frame) => rows(frame).status.includes("↳ Read"))
  expect(rows(frame).status.trim()).toBe("↳ Read")
})

test("after a failed tool call the subagent carrying on is not shown as 0 toolcalls", async () => {
  const failed = {
    type: "tool",
    id: "t1",
    name: "read",
    time: { created: 4 },
    state: { status: "error", input: { path: "missing.ts" }, error: { type: "tool", message: "not found" } },
  }
  const { app } = await open({
    config: tree,
    rootMessages: [user("msg_root_u", 1), card("running")],
    childMessages: [
      user("msg_child_u", 3),
      assistant("msg_child_a", [failed], 4),
      assistant("msg_child_b", [], 5_000, { time: { created: 5_000 } }),
    ],
    running: true,
  })
  const frame = await app.waitForFrame((frame) => rows(frame).status.includes("↳ Read"))
  expect(rows(frame).status).toContain("↳ Read missing.ts")
})

test("a failed call keeps no status line when its subagent later runs for another call", async () => {
  const errored = card("running")
  errored.content[0]!.state = {
    status: "error",
    input: { description: "Inspect the cache", subagent_type: "general", prompt: "Look" },
    error: { type: "tool", message: "aborted" },
    metadata: { sessionID: child },
  } as never
  const { app, requests } = await open({
    config: tree,
    rootMessages: [user("msg_root_u", 1), errored],
    childMessages: [user("msg_child_u", 3), assistant("msg_child_a", [tool("t1", "read", { path: "a" }, 4)], 4)],
    running: true,
  })
  await app.waitForFrame((frame) => frame.includes("Inspect the cache"))
  await Bun.sleep(300)
  expect(rows(app.captureCharFrame()).status).not.toContain("↳")
  expect(requests).toHaveLength(0)
})

test("a finished card follows a newer finish of its subagent, every linked card alike", async () => {
  const messages: unknown[] = [
    user("msg_child_u", 1_000),
    assistant("msg_child_1", [tool("t1", "read", { path: "a" }, 1_100)], 1_100, {
      time: { created: 1_100, completed: 2_000 },
    }),
  ]
  const continued = card("completed")
  continued.id = "msg_root_b"
  continued.content[0]!.id = "call_2"
  ;(continued.content[0]!.state as { input: Record<string, unknown> }).input.sessionID = child
  const setup = {
    config: tree,
    rootMessages: [user("msg_root_u", 1), card("completed"), continued],
    childMessages: messages,
    idle: 2_000,
  }
  const { app } = await open(setup)
  await app.waitForFrame((frame) => frame.split("\n").filter((line) => line.includes("↳ 1 toolcall ")).length === 2)

  // The subagent resumed and finished again within one event batch: no card saw it running.
  messages.push(
    user("msg_child_u2", 3_000),
    assistant(
      "msg_child_2",
      [tool("t2", "grep", { pattern: "x" }, 3_100), tool("t3", "read", { path: "b" }, 3_200)],
      3_100,
      {
        time: { created: 3_100, completed: 7_000 },
      },
    ),
  )
  setup.idle = 7_000
  app.events.emit({
    id: "evt_child_again",
    created: 30,
    type: "session.execution.succeeded",
    durable: { aggregateID: child, seq: 30, version: 1 },
    data: { sessionID: child },
  } as never)
  const frame = await app.waitForFrame(
    (frame) => frame.split("\n").filter((line) => line.includes("↳ 3 toolcalls")).length === 2,
  )
  expect(frame).not.toContain("↳ 1 toolcall ")
})

for (const animations of [false, true]) {
  test(`a sync call's title wraps the same running and finished (animations ${animations ? "on" : "off"})`, async () => {
    const description = "Inspect the cache layer and the paging code for anchoring"
    const title = "Inspect the cache layer"
    const lines = (frame: string) => {
      const all = frame.split("\n")
      const at = all.findIndex((line) => line.includes(title))
      const end = all.findIndex((line, index) => index > at && line.includes("↳"))
      return all.slice(at, end).map((line) => line.slice(7).trimEnd())
    }
    const config = { ...tree, animations }
    const childMessages = [
      user("msg_child_u", 3),
      assistant("msg_child_a", [tool("t1", "read", { path: "a" }, 4)], 4, { time: { created: 4 } }),
    ]
    const running = await open({
      config,
      width: 60,
      rootMessages: [user("msg_root_u", 1), card("running", description)],
      childMessages,
      running: true,
    })
    const before = lines(await running.app.waitForFrame((frame) => frame.includes("↳ Read")))
    const finished = await open({
      config,
      width: 60,
      rootMessages: [user("msg_root_u", 1), card("completed", description)],
      childMessages,
      idle: 5_000,
    })
    const after = lines(await finished.app.waitForFrame((frame) => frame.includes("toolcall")))
    expect(before.length).toBeGreaterThan(1)
    expect(before.join(" ")).not.toContain("Async")
    expect(after).toEqual(before)
  })
}

for (const animations of [false, true]) {
  test(`the title wraps the same running and finished (animations ${animations ? "on" : "off"}, async badge)`, async () => {
    const description = "Inspect the cache layer and the paging code for anchoring"
    const { app } = await open({
      config: { ...tree, animations },
      width: 60,
      // An async call: its tool part completes at once and the subagent runs on.
      rootMessages: [user("msg_root_u", 1), card("completed", description, true)],
      childMessages: [
        user("msg_child_u", 3),
        assistant("msg_child_a", [tool("t1", "read", { path: "a" }, 4)], 4, { time: { created: 4 } }),
      ],
      running: true,
    })
    const title = "Inspect the cache layer"
    const running = await app.waitForFrame((frame) => frame.includes("↳ Read"))
    const lines = (frame: string) => {
      const all = frame.split("\n")
      const at = all.findIndex((line) => line.includes(title))
      const end = all.findIndex((line, index) => index > at && line.includes("↳"))
      // The title's rows from its text column: columns 5-6 are the gutter, holding the spinner or the check mark.
      return all.slice(at, end).map((line) => line.slice(7).trimEnd())
    }
    const before = lines(running)
    expect(before.length).toBeGreaterThan(1)
    expect(before.join(" ")).toContain("Async")

    app.events.emit({
      id: "evt_child_done",
      created: 20,
      type: "session.execution.succeeded",
      durable: { aggregateID: child, seq: 20, version: 1 },
      data: { sessionID: child },
    } as never)
    const finished = await app.waitForFrame((frame) => !frame.includes("↳ Read") && frame.includes("↳ "))
    expect(lines(finished)).toEqual(before)
  })
}

test("a subagent created while the window is open needs no message request: the store already follows it", async () => {
  const started = card("running")
  // The call is running but has not yet published its subagent.
  ;(started.content[0]!.state as { metadata: Record<string, unknown> }).metadata = {}
  const { app, requests } = await open({ config: tree, rootMessages: [user("msg_root_u", 1), started], running: true })
  await app.waitForFrame((frame) => frame.includes("Inspect the cache"))
  app.events.emit({
    id: "evt_child_created",
    created: 5,
    type: "session.created",
    durable: { aggregateID: child, seq: 1, version: 1 },
    data: { sessionID: child },
  } as never)
  app.events.emit({
    id: "evt_call_progress",
    created: 6,
    type: "session.tool.progress",
    durable: { aggregateID: root, seq: 6, version: 1 },
    data: { sessionID: root, assistantMessageID: "msg_root_a", id: "call_1", metadata: { sessionID: child } },
  } as never)
  const frame = await app.waitForFrame((frame) => rows(frame).status.includes("↳ 0 toolcalls"))
  expect(rows(frame).status.trim()).toBe("↳ 0 toolcalls")
  expect(requests).toHaveLength(0)
})

// A resumed subagent's row reads as a new call's does, "<Agent> Subagent — <description>"; only the ↳ icon marks it.
// The agent is the call's `agent`, else its `subagent_type`, else (a call that left both out) the resumed session's
// own once its info is loaded, else General.

/** A finished call to `child` as the transcript stores it. `input` is all it carries besides a description and a
 * prompt; a `sessionID` in it makes the call a continuation. */
function resumed(description: string, input: Record<string, unknown>, id = "a") {
  const message = card("completed", description)
  message.id = `msg_root_${id}`
  message.content[0]!.id = `call_${id}`
  ;(message.content[0]!.state as { input: Record<string, unknown> }).input = { description, prompt: "Look", ...input }
  return message
}

const childWork = [user("msg_child_u", 3), assistant("msg_child_a", [tool("t1", "read", { path: "a" }, 4)], 4)]

for (const key of ["agent", "subagent_type"] as const) {
  test(`a continuation reads like a new call: its agent, then Subagent (${key})`, async () => {
    const description = "Resume, agent named"
    const { app } = await open({
      config: tree,
      rootMessages: [
        user("msg_root_u", 1),
        // The child's own agent is "general": the call's name wins over it.
        resumed(description, { [key]: "explore", sessionID: child, async: true, model: "provider/model#high" }),
      ],
      childMessages: childWork,
      idle: 5_000,
    })
    const frame = await app.waitForFrame((frame) => rows(frame, description).status.includes("↳ 1 toolcall"))
    // The ↳ icon, the model suffix and the Async badge stay as they were; nothing else marks a continuation.
    expect(rows(frame, description).title).toContain("↳ Explore Subagent — Resume, agent named · provider/model (high)")
    expect(rows(frame, description).title).toContain("Async")
    expect(rows(frame, description).title).not.toContain("Continue")
  })
}

test("a continuation that leaves its agent out takes the resumed session's, unless the call failed", async () => {
  const failed = resumed("Resume, call failed", { sessionID: child }, "b")
  failed.content[0]!.state = {
    status: "error",
    input: { description: "Resume, call failed", prompt: "Look", sessionID: child },
    error: { type: "tool", message: "aborted" },
  } as never
  const { app } = await open({
    config: tree,
    rootMessages: [user("msg_root_u", 1), resumed("Resume, agent left out", { sessionID: child }), failed],
    childMessages: childWork,
    // Not "general": that is also what a row with no agent at all shows.
    childAgent: "explore",
    idle: 5_000,
  })
  const frame = await app.waitForFrame((frame) => rows(frame, "Resume, agent left out").status.includes("↳ 1 toolcall"))
  expect(rows(frame, "Resume, agent left out").title).toContain("↳ Explore Subagent — Resume, agent left out")
  // That card shows the child's info is loaded. A failed call may name an unrelated session, so it borrows nothing.
  expect(rows(frame, "Resume, call failed").title).toContain("General Subagent — Resume, call failed")
  expect(rows(frame, "Resume, call failed").title).not.toContain("Explore")
})

test("a new call keeps its title: its agent, else General, never its session's", async () => {
  const { app } = await open({
    config: tree,
    rootMessages: [
      user("msg_root_u", 1),
      resumed("New call, agent named", { agent: "explore" }),
      resumed("New call, no agent", {}, "b"),
    ],
    childMessages: childWork,
    // Only a continuation falls back to its session's agent.
    childAgent: "review",
    idle: 5_000,
  })
  const frame = await app.waitForFrame((frame) => rows(frame, "New call, no agent").status.includes("↳ 1 toolcall"))
  expect(rows(frame, "New call, agent named").title).toContain("✓ Explore Subagent — New call, agent named")
  expect(rows(frame, "New call, no agent").title).toContain("✓ General Subagent — New call, no agent")
})
