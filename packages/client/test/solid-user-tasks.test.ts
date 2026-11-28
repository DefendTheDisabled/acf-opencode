import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createData, type CreateDataInput, UserTaskAnswerRefused } from "../src/solid"
import { OpenCode, type OpenCodeEvent } from "../src/promise"
import { userTaskListed, userTaskRefresh } from "../src/solid/interlink"

// CP-ocp-121 C16 and test 16's client cases: the User Task list is read only while watched, refreshes on the events
// that can change it and never paints a read an event has made stale. CP-ocp-123 T32: an answer's request and rollback.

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

function fixture(input: { list: () => Promise<Response>; answer?: () => Promise<Response> }) {
  const listeners = new Set<Parameters<CreateDataInput["event"]["listen"]>[0]>()
  const requests: string[] = []
  const bodies: string[] = []
  const api = OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: async (url, init) => {
      const request = url instanceof Request ? url : new Request(url, init)
      const path = new URL(request.url).pathname
      requests.push(request.method + " " + path)
      if (path === "/api/experimental/interlink/user-tasks") return input.list()
      if (path.startsWith("/api/experimental/interlink/user-tasks/")) {
        bodies.push(await request.text())
        return input.answer ? input.answer() : Response.json({ answered: true })
      }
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
    bodies,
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
    expect(setup.data.session.userTasks.get()).toEqual({ enabled: false, tasks: [], recent: [] })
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
    expect(setup.data.session.userTasks.get()).toEqual({ enabled: false, tasks: [], recent: [] })
    second.resolve(Response.json(list()))
    await setup.data.session.userTasks.sync()
    expect(setup.data.session.userTasks.get()).toEqual({ enabled: true, tasks: [], recent: [] })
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
    expect(setup.data.session.userTasks.get()).toEqual({ enabled: true, tasks: [], recent: [] })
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

// CP-ocp-123 T32: an answer is a prompt sent to its task's answer route under the same fresh ID and optimistic row.
test("T32: an answer goes to its task's answer route under a fresh ID, with an optimistic row", async () => {
  const held = Promise.withResolvers<Response>()
  const setup = fixture({ list: async () => Response.json(list()), answer: () => held.promise })
  try {
    const answering = setup.data.session.prompt({ sessionID: sessionA, text: "yes", answer: "msg_ut_1" })
    await settle()
    await settle()
    expect(setup.requests).toEqual(["POST /api/experimental/interlink/user-tasks/msg_ut_1/answer"])
    const body = JSON.parse(setup.bodies[0]!) as Record<string, unknown>
    expect(body).toMatchObject({ text: "yes" })
    expect(String(body.id)).toStartWith("msg_")
    expect("resume" in body || "sessionID" in body || "taskID" in body).toBe(false)
    expect(setup.data.session.input.has(sessionA, String(body.id))).toBe(true)
    held.resolve(Response.json({ answered: true }))
    expect(await answering).toEqual({ answered: true })
  } finally {
    setup.dispose()
  }
})

test("T32: a refused answer rejects with its reason, and its optimistic row is rolled back", async () => {
  const setup = fixture({
    list: async () => Response.json(list()),
    answer: async () => Response.json({ answered: false, reason: "answered" }),
  })
  try {
    const failed = await setup.data.session.prompt({ sessionID: sessionA, text: "yes", answer: "msg_ut_1" }).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failed).toBeInstanceOf(UserTaskAnswerRefused)
    expect((failed as UserTaskAnswerRefused).reason).toBe("answered")
    const body = JSON.parse(setup.bodies[0]!) as { id: string }
    expect(setup.data.session.input.has(sessionA, body.id)).toBe(false)
    expect(setup.requests.some((line) => line.endsWith("/prompt"))).toBe(false)
  } finally {
    setup.dispose()
  }
})

// CP-ocp-125 T3: a session that holds only recent tasks is listed too, so its changes still refresh the list.
const ended = (id: string, sessionID: string) => ({ task: task(id, sessionID), ended: "cancelled", at: 2 })

test("T3: a session holding only recent tasks refreshes the list on a rename, delete or committed undo", async () => {
  const state = { recent: [ended("msg_ut_done", sessionA)] }
  const setup = fixture({ list: async () => Response.json({ enabled: true, tasks: [], recent: state.recent }) })
  const release = setup.data.session.userTasks.watch()
  try {
    await setup.data.session.userTasks.sync()
    expect(setup.data.session.userTasks.get().recent.map((item) => item.task.id)).toEqual(["msg_ut_done"])
    const step = async (value: OpenCodeEvent, reads: number) => {
      setup.emit(value)
      await settle()
      await setup.data.session.userTasks.sync()
      expect(setup.reads()).toHaveLength(reads)
    }
    await step(event("session.renamed", "ses_ut_unlisted"), 1)
    await step(event("session.renamed", sessionA), 2)
    await step(event("session.deleted", sessionA), 3)
    await step(event("session.revert.committed", sessionA), 4)
  } finally {
    release()
    setup.dispose()
  }
})

test("T3: the revision fence still drops a read a newer event overtook, with recent tasks listed", async () => {
  const first = Promise.withResolvers<Response>()
  const state = { reads: 0 }
  const setup = fixture({
    list: () =>
      state.reads++ === 0 ? first.promise : Promise.resolve(Response.json({ enabled: true, tasks: [], recent: [] })),
  })
  const release = setup.data.session.userTasks.watch()
  try {
    const reading = setup.data.session.userTasks.sync()
    await settle()
    setup.emit(event("session.revert.committed", sessionA))
    first.resolve(Response.json({ enabled: true, tasks: [], recent: [ended("msg_ut_done", sessionA)] }))
    await reading
    await settle()
    await setup.data.session.userTasks.sync()
    expect(setup.reads()).toHaveLength(2)
    expect(setup.data.session.userTasks.get()).toEqual({ enabled: true, tasks: [], recent: [] })
  } finally {
    release()
    setup.dispose()
  }
})

test("T3: listed by an open task or a recent one, never by neither", () => {
  const value = { enabled: true, tasks: [task("msg_ut_1", sessionA)], recent: [ended("msg_ut_2", sessionB)] }
  expect(userTaskListed(value as never, sessionA)).toBe(true)
  expect(userTaskListed(value as never, sessionB)).toBe(true)
  expect(userTaskListed(value as never, "ses_ut_unlisted")).toBe(false)
})

test("T12: a list from an older server, without `recent`, reads as none", async () => {
  const setup = fixture({ list: async () => Response.json(list(task("msg_ut_1", sessionA))) })
  const release = setup.data.session.userTasks.watch()
  try {
    await setup.data.session.userTasks.sync()
    expect(setup.data.session.userTasks.get().recent).toEqual([])
    expect(setup.data.session.userTasks.get().tasks.map((item) => item.id)).toEqual(["msg_ut_1"])
  } finally {
    release()
    setup.dispose()
  }
})

test("S4: a failed read is recorded, with whether a list was read before; a later read clears it", async () => {
  const state = { fail: true }
  const setup = fixture({
    list: async () => (state.fail ? Response.json({ message: "unavailable" }, { status: 500 }) : Response.json(list())),
  })
  const release = setup.data.session.userTasks.watch()
  try {
    expect(setup.data.session.userTasks.status()).toEqual({ read: false, failed: false })
    await setup.data.session.userTasks.sync().catch(() => undefined)
    expect(setup.data.session.userTasks.status()).toEqual({ read: false, failed: true })
    state.fail = false
    setup.data.session.userTasks.invalidate()
    await setup.data.session.userTasks.sync()
    expect(setup.data.session.userTasks.status()).toEqual({ read: true, failed: false })
    state.fail = true
    setup.data.session.userTasks.invalidate()
    await setup.data.session.userTasks.sync().catch(() => undefined)
    expect(setup.data.session.userTasks.status()).toEqual({ read: true, failed: true })
  } finally {
    release()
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
