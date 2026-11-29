import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createData, type CreateDataInput } from "../src/solid"
import { OpenCode, type OpenCodeEvent } from "../src/promise"
import { userTaskRefresh } from "../src/solid/interlink"

// CP-ocp-121 C16 and test 16's client cases: the User Task list is read only while watched, refreshes on the events
// that can change it, never paints a read an event has made stale, and posts a follow on the session's admission
// chain so a reply typed after the click is prepared after the follow settles.

const sessionA = "ses_ut_a"
const sessionB = "ses_ut_b"
const task = (id: string, sessionID: string) => ({
  id,
  sessionID,
  projectID: "prj_ut",
  title: "Session " + sessionID,
  messageID: "msg_ut_pointer_" + id,
  subject: "Choose a filing date",
  created: 1,
})
const list = (...tasks: ReturnType<typeof task>[]) => ({ enabled: true, tasks })
const event = (type: string, sessionID?: string) =>
  ({ id: "evt_" + type, type, data: sessionID === undefined ? {} : { sessionID } }) as unknown as OpenCodeEvent
const admission = (sessionID: string) => ({
  data: {
    id: "msg_ut_reply",
    sessionID,
    type: "user",
    data: { text: "yes" },
    delivery: "steer",
    time: { created: 1 },
  },
})

function fixture(input: { list: () => Promise<Response>; follow?: () => Promise<Response> }) {
  const listeners = new Set<Parameters<CreateDataInput["event"]["listen"]>[0]>()
  const requests: string[] = []
  const api = OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: async (url, init) => {
      const request = url instanceof Request ? url : new Request(url, init)
      const path = new URL(request.url).pathname
      requests.push(request.method + " " + path)
      if (path === "/api/experimental/interlink/user-tasks") return input.list()
      if (path.startsWith("/api/experimental/interlink/user-tasks/"))
        return input.follow ? input.follow() : Response.json({ followed: true })
      if (path.endsWith("/prompt")) return Response.json(admission(sessionA))
      if (path === "/api/session/active") return Response.json({ data: {} })
      if (path === "/api/location") return Response.json({ directory: "/project" })
      if (path === "/api/project") return Response.json([])
      return Response.json({ location: { directory: "/project" }, data: [] })
    },
  })
  return createRoot((dispose) => ({
    dispose,
    data: createData({
      api: () => api,
      directory: "/project",
      event: {
        on: () => () => {},
        listen(handler) {
          listeners.add(handler)
          return () => listeners.delete(handler)
        },
      },
    }),
    emit: (value: OpenCodeEvent) => listeners.forEach((listener) => listener({ name: value.type, details: value })),
    reads: () => requests.filter((line) => line === "GET /api/experimental/interlink/user-tasks"),
    requests,
  }))
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

test("the list is opt-in: with no watcher, no event or reconnect reads it", async () => {
  const setup = fixture({ list: async () => Response.json(list(task("msg_ut_1", sessionA))) })
  try {
    setup.emit(event("interlink.user_tasks.changed", sessionA))
    setup.emit(event("server.connected"))
    setup.emit(event("session.archived", sessionA))
    await settle()
    expect(setup.reads()).toEqual([])
    expect(setup.data.session.userTasks.get()).toEqual({ enabled: false, tasks: [] })
  } finally {
    setup.dispose()
  }
})

test("a watched list refreshes on a change, a reconnect, any archive or unarchive, and a listed session's rename", async () => {
  const state = { tasks: [task("msg_ut_1", sessionA)] }
  const setup = fixture({ list: async () => Response.json(list(...state.tasks)) })
  const release = setup.data.session.userTasks.watch()
  try {
    await setup.data.session.userTasks.sync()
    expect(setup.reads()).toHaveLength(1)
    expect(setup.data.session.userTasks.get().tasks.map((item) => item.id)).toEqual(["msg_ut_1"])
    const step = async (value: OpenCodeEvent, reads: number) => {
      setup.emit(value)
      await settle()
      await setup.data.session.userTasks.sync()
      expect(setup.reads()).toHaveLength(reads)
    }
    state.tasks = [task("msg_ut_2", sessionB), task("msg_ut_1", sessionA)]
    await step(event("interlink.user_tasks.changed", sessionB), 2)
    expect(setup.data.session.userTasks.get().tasks.map((item) => item.id)).toEqual(["msg_ut_2", "msg_ut_1"])
    await step(event("server.connected"), 3)
    // An archive or unarchive of a session the list does not hold still refreshes: it may hide or reveal tasks.
    await step(event("session.archived", "ses_ut_unlisted"), 4)
    await step(event("session.unarchived", "ses_ut_unlisted"), 5)
    // Once the list is settled, a rename, move, delete or committed undo refreshes only for a listed session.
    await step(event("session.renamed", "ses_ut_unlisted"), 5)
    await step(event("session.deleted", "ses_ut_unlisted"), 5)
    await step(event("session.renamed", sessionA), 6)
    await step(event("session.moved", sessionB), 7)
    await step(event("session.revert.committed", sessionA), 8)
    // Unrelated events never read.
    await step(event("session.execution.started", sessionA), 8)
  } finally {
    release()
    setup.dispose()
  }
})

test("a stale first read is discarded: an undo of an unlisted session while the read is in flight forces a fresh read (M20)", async () => {
  const first = Promise.withResolvers<Response>()
  const second = Promise.withResolvers<Response>()
  const state = { reads: 0 }
  const setup = fixture({ list: () => (state.reads++ === 0 ? first.promise : second.promise) })
  const release = setup.data.session.userTasks.watch()
  try {
    const reading = setup.data.session.userTasks.sync()
    await settle()
    expect(setup.reads()).toHaveLength(1)
    // The first read captured task A. Before it resolves, an undo removes A's message: the event names a session the
    // store does not hold yet, but the read is in flight, so it is invalidated and a fresh read follows it.
    setup.emit(event("session.revert.committed", sessionA))
    first.resolve(Response.json(list(task("msg_ut_1", sessionA))))
    await reading
    await settle()
    // The stale snapshot is never painted, not even until the fresh read resolves.
    expect(setup.reads()).toHaveLength(2)
    expect(setup.data.session.userTasks.get()).toEqual({ enabled: false, tasks: [] })
    second.resolve(Response.json(list()))
    await setup.data.session.userTasks.sync()
    expect(setup.data.session.userTasks.get()).toEqual({ enabled: true, tasks: [] })
  } finally {
    release()
    setup.dispose()
  }
})

test("a read that resolved before the task was written is corrected by the changed event", async () => {
  const state = { tasks: [] as ReturnType<typeof task>[] }
  const setup = fixture({ list: async () => Response.json(list(...state.tasks)) })
  const release = setup.data.session.userTasks.watch()
  try {
    await setup.data.session.userTasks.sync()
    expect(setup.data.session.userTasks.get()).toEqual({ enabled: true, tasks: [] })
    state.tasks = [task("msg_ut_1", sessionA)]
    setup.emit(event("interlink.user_tasks.changed", sessionA))
    await settle()
    await setup.data.session.userTasks.sync()
    expect(setup.data.session.userTasks.get().tasks.map((item) => item.id)).toEqual(["msg_ut_1"])
  } finally {
    release()
    setup.dispose()
  }
})

test("a follow is posted on the session's admission chain: a reply sent at once is requested only after it settles", async () => {
  const held = Promise.withResolvers<Response>()
  const setup = fixture({ list: async () => Response.json(list()), follow: () => held.promise })
  try {
    const following = setup.data.session.userTasks.follow(sessionA, "msg_ut_1")
    const replying = setup.data.session.prompt({ sessionID: sessionA, text: "yes" })
    await settle()
    await settle()
    expect(setup.requests).toContain("POST /api/experimental/interlink/user-tasks/msg_ut_1/follow")
    expect(setup.requests.some((line) => line.endsWith("/prompt"))).toBe(false)
    held.resolve(Response.json({ followed: false, reason: "not-open" }))
    expect(await following).toEqual({ followed: false, reason: "not-open" })
    await replying.catch(() => undefined)
    const order = setup.requests.filter((line) => line.includes("/follow") || line.endsWith("/prompt"))
    expect(order).toEqual([
      "POST /api/experimental/interlink/user-tasks/msg_ut_1/follow",
      "POST /api/session/ses_ut_a/prompt",
    ])
  } finally {
    setup.dispose()
  }
})

test("a failed follow request rejects, and the session's next reply is not blocked by it", async () => {
  const setup = fixture({
    list: async () => Response.json(list()),
    follow: async () => {
      throw new TypeError("connection reset")
    },
  })
  try {
    const following = setup.data.session.userTasks.follow(sessionA, "msg_ut_1")
    const replying = setup.data.session.prompt({ sessionID: sessionA, text: "yes" })
    expect(
      await following.then(
        () => "settled",
        () => "rejected",
      ),
    ).toBe("rejected")
    await replying.catch(() => undefined)
    expect(setup.requests.some((line) => line.endsWith("/prompt"))).toBe(true)
  } finally {
    setup.dispose()
  }
})

test("the refresh rule: listed and unsettled conditions", () => {
  const listed = (sessionID: string) => sessionID === sessionA
  expect(userTaskRefresh(event("session.renamed", sessionB), listed, false)).toBe(false)
  expect(userTaskRefresh(event("session.renamed", sessionB), listed, true)).toBe(true)
  expect(userTaskRefresh(event("session.renamed", sessionA), listed, false)).toBe(true)
  expect(userTaskRefresh(event("session.unarchived", sessionB), listed, false)).toBe(true)
  expect(userTaskRefresh(event("session.execution.failed", sessionA), listed, true)).toBe(false)
})
