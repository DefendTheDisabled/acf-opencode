import { expect, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { createData } from "@opencode/client/solid"
import { interruptStep } from "../../src/util/session-interrupt"

// ACF CP-ocp-122 (re-review M2): the real data store across a reconnect. P waits on C, which runs G. C's transcript
// was read before the stream went down; after it comes back only P's is read again. What C did while the stream was
// down is not in its held transcript, so its calls count for nothing until it is read again.

const ids = { parent: "ses_parent0000000store", child: "ses_child00000000store", grand: "ses_grand00000000store" }
const location = { directory: "/project", project: { id: "proj_store", directory: "/project", canonical: "/project" } }
const info = (id: string, parentID?: string) => ({ id, parentID, location, time: { created: 1, updated: 1 } })
const call = (child: string, id: string, state: "waiting" | "started", created: number) => ({
  id,
  type: "tool",
  name: "subagent",
  state:
    state === "waiting"
      ? { status: "running", input: { sessionID: child }, metadata: { sessionID: child, status: "running" } }
      : {
          status: "completed",
          input: { sessionID: child },
          content: [{ type: "text", text: "started" }],
          metadata: { sessionID: child, status: "running", receipt: "started" },
        },
  time: { created, ran: created, completed: state === "started" ? created + 1 : undefined },
})
const assistant = (sessionID: string, id: string, content: unknown[]) => ({
  id,
  sessionID,
  type: "assistant",
  agent: "build",
  model: { providerID: "fake", id: "fixture" },
  content,
  time: { created: 1 },
})

test.each([
  ["C now waits on G (it started G again in the foreground)", "waiting", "branch"],
  ["C still runs G in the background", "started", "session"],
] as const)("after a reconnect, an unread child transcript is no evidence: %s", async (_name, now, fresh) => {
  const nodes = [info(ids.parent), info(ids.child, ids.parent), info(ids.grand, ids.child)]
  const before = assistant(ids.child, "msg_before", [call(ids.grand, "async_g", "started", 1)])
  const after = now === "waiting" ? [assistant(ids.child, "msg_after", [call(ids.grand, "wait_g", "waiting", 20)])] : []
  const parent = assistant(ids.parent, "msg_parent", [call(ids.child, "wait_c", "waiting", 19)])
  const listeners = new Set<(event: unknown) => void>()
  const reads: string[] = []
  const errors: unknown[] = []
  const state = { reconnected: false }
  const api = {
    session: {
      get: async (input: { sessionID: string }) => nodes.find((node) => node.id === input.sessionID),
      active: async () => Object.fromEntries(nodes.map((node) => [node.id, { type: "running" }])),
    },
    message: {
      list: async (input: { sessionID: string }) => {
        reads.push(input.sessionID)
        if (input.sessionID === ids.parent) return { data: [parent], cursor: {} }
        return { data: state.reconnected ? [...after, before] : [before], cursor: {} }
      },
    },
    location: { get: async () => location },
    vcs: { get: async () => ({ location, data: {} }) },
    project: { list: async () => [] },
  }
  const setup = createRoot((dispose) => {
    const [status, setStatus] = createSignal("connected")
    const data = createData({
      api: () => api,
      directory: "/project",
      connection: { status },
      onError: (error: unknown) => errors.push(error),
      event: {
        on: () => () => {},
        listen: (listener: (event: unknown) => void) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      },
    } as never)
    return { data, setStatus, dispose }
  })
  try {
    nodes.forEach((node) => setup.data.session.remember(node as never))
    await setup.data.session.message.sync(ids.child)
    await setup.data.session.message.sync(ids.parent)
    expect(setup.data.session.message.current(ids.child)).toBe(true)
    setup.setStatus("reconnecting")
    await Promise.resolve()
    expect(setup.data.session.message.current(ids.child)).toBe(false)
    state.reconnected = true
    setup.setStatus("connected")
    listeners.forEach((listener) => listener({ details: { type: "server.connected", data: {} } }))
    await setup.data.session.message.sync(ids.parent)
    expect(setup.data.session.status(ids.grand)).toBe("running")
    expect(setup.data.session.message.current(ids.parent)).toBe(true)
    expect(setup.data.session.message.current(ids.child)).toBe(false)
    // C's held transcript still shows its old background call on G, but it is not current.
    expect(interruptStep(setup.data.session, ids.parent)).toBe("branch")
    await setup.data.session.message.sync(ids.child)
    expect(setup.data.session.message.current(ids.child)).toBe(true)
    expect(interruptStep(setup.data.session, ids.parent)).toBe(fresh)
    expect(reads).toEqual([ids.child, ids.parent, ids.parent, ids.child])
    expect(errors).toEqual([])
  } finally {
    setup.dispose()
  }
})

// ACF CP-ocp-122 (scoped look M2): P ran C in the background before, and that run ended; P now waits on C in the
// foreground. A read of P's transcript is out when the live progress naming C arrives for the same row. The read's
// older copy of that row lacks it, so on its own it would leave the old background receipt as the latest evidence.
test.each([
  ["the read's copy is older than the progress", "during", false],
  ["the read's copy already has the progress", "during", true],
  ["control: the progress arrives after the read", "after", false],
  ["control: another tool's progress during the read", "other", false],
] as const)("a subagent call's progress against a transcript read: %s", async (_name, when, includes) => {
  const parent = ids.parent
  const child = ids.child
  const old = assistant(parent, "msg_old", [
    {
      ...call(child, "old_async", "started", 1),
      state: {
        ...call(child, "old_async", "started", 1).state,
        metadata: { sessionID: child, status: "completed", receipt: "started" },
      },
    },
  ])
  const foreground = (progress: boolean) =>
    assistant(parent, "msg_current", [
      progress
        ? call(child, "new_wait", "waiting", 10)
        : {
            ...call(child, "new_wait", "waiting", 10),
            state: { status: "running", input: { sessionID: child }, metadata: {} },
          },
    ])
  const listeners = new Set<(event: unknown) => void>()
  const reads: string[] = []
  const held = Promise.withResolvers<void>()
  const response = Promise.withResolvers<unknown>()
  const state = { phase: "before" as "before" | "held" | "after" }
  const api = {
    session: { get: async () => info(parent) },
    message: {
      list: () => {
        reads.push(state.phase)
        if (state.phase === "before") return Promise.resolve({ data: [foreground(false), old], cursor: {} })
        if (state.phase === "held") {
          state.phase = "after"
          held.resolve()
          return response.promise
        }
        return Promise.resolve({ data: [foreground(true), old], cursor: {} })
      },
    },
  }
  const setup = createRoot((dispose) => {
    const [status, setStatus] = createSignal("connected")
    const data = createData({
      api: () => api,
      directory: "/project",
      connection: { status },
      event: {
        on: () => () => {},
        listen: (listener: (event: unknown) => void) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      },
    } as never)
    return { data, setStatus, dispose }
  })
  const progress = (metadata: Record<string, unknown>) =>
    listeners.forEach((listener) =>
      listener({
        details: {
          type: "session.tool.progress",
          data: {
            sessionID: parent,
            assistantMessageID: "msg_current",
            id: "new_wait",
            metadata,
          },
        },
      }),
    )
  const waited = () =>
    (
      setup.data.session.message.get(parent, "msg_current") as {
        content: { state: { metadata?: { sessionID?: string } } }[]
      }
    )?.content[0]?.state.metadata?.sessionID
  try {
    setup.data.session.remember(info(parent) as never)
    setup.data.session.remember(info(child, parent) as never)
    setup.data.session.setStatus(parent, "running")
    setup.data.session.setStatus(child, "running")
    await setup.data.session.message.sync(parent)
    setup.setStatus("reconnecting")
    await Promise.resolve()
    setup.setStatus("connected")
    state.phase = "held"
    const read = setup.data.session.message.sync(parent)
    await held.promise
    if (when === "during") progress({ sessionID: child, status: "running" })
    // Progress of a call that names no subagent leaves the read alone.
    if (when === "other") progress({ status: "running" })
    response.resolve({ data: [foreground(includes), old], cursor: {} })
    await read
    if (when === "after") progress({ sessionID: child, status: "running" })
    if (when === "other") {
      expect(setup.data.session.message.current(parent)).toBe(true)
      expect(waited()).toBeUndefined()
      expect(reads).toEqual(["before", "held"])
      return
    }
    // Whatever the read brought, the key takes the branch stop until a read has seen the call.
    expect(interruptStep(setup.data.session, parent)).toBe("branch")
    const deadline = Date.now() + 2000
    while (!setup.data.session.message.current(parent) && Date.now() < deadline) await Bun.sleep(5)
    expect(setup.data.session.message.current(parent)).toBe(true)
    expect(waited()).toBe(child)
    expect(interruptStep(setup.data.session, parent)).toBe("branch")
    // A read again behind the one the progress overlapped; none when it came after.
    expect(reads).toEqual(when === "during" ? ["before", "held", "after"] : ["before", "held"])
  } finally {
    setup.dispose()
  }
})
