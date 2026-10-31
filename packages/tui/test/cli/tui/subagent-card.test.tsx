import { afterEach, expect, test } from "bun:test"
import type { Config } from "../../../src/config"
import { resetSubagentSummaries } from "../../../src/routes/session/subagent-history"
import { createAppFixture } from "../../fixture/app"
import { json } from "../../fixture/tui-client"
import { tmpdir } from "../../fixture/fixture"

// ACF CP-ocp-072: the subagent card's one-line status in tree mode (v1's Task card, acf-main 59a3033282).

const root = "ses_root0000AAAAAAAA"
const child = "ses_child000BBBBBBBB"
const model = { providerID: "provider", id: "model" }

function info(id: string, title: string, parentID?: string, idle?: number) {
  return {
    id,
    title,
    parentID,
    agent: parentID ? "general" : undefined,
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
        const all = [info(root, "Root work"), info(child, "Inspect the cache", root, input.idle)]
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
        return json({ data: info(child, "Inspect the cache", root, input.idle) })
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

const tree: Config.Info = { animations: false, session: { subagents: "tree" } }
const panel: Config.Info = { animations: false, session: { subagents: "panel" } }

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

// The card runs by its call either way. When the server also reports the subagent running, upstream's client reads that
// session's info once if it never saw it created (registering running sessions missed before connecting), in either
// mode. ACF's tree-mode loads always read the subagent's messages too, so no message read means none of them ran.
for (const running of [false, true]) {
  test(`panel mode keeps upstream's one-line card and makes no subagent request (server running: ${running})`, async () => {
    const { app, requests, infos } = await open({
      config: panel,
      rootMessages: [user("msg_root_u", 1), card("running")],
      childMessages: [user("msg_child_u", 3), assistant("msg_child_a", [tool("t1", "read", { path: "a" }, 4)], 4)],
      running,
    })
    const frame = await app.waitForFrame((frame) => frame.includes("Inspect the cache"))
    await Bun.sleep(200)
    expect(rows(app.captureCharFrame()).status).not.toContain("↳")
    expect(requests).toHaveLength(0)
    expect(infos.length).toBeLessThanOrEqual(running ? 1 : 0)
    expect(rows(frame).title).toContain("General Subagent")
  })
}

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
