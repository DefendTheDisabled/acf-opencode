import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createData, type CreateDataInput } from "../src/solid"
import { OpenCode, type OpenCodeEvent } from "../src/promise"
import { interlinkSessions } from "../src/solid/interlink"

const root = "ses_b5_root"
const peer = "ses_b5_peer"
const view = (open: number) => ({
  root,
  counts: { [root]: { open } },
  tasks: Array.from({ length: open }, (_, index) => ({
    id: `msg_b5_${index}`,
    state: "open",
    admitted: "pending",
    holder: root,
    sender: peer,
    other: { sessionID: peer },
    created: 1,
    age: 2,
  })),
})
const receipt = (ids: string[]): OpenCodeEvent => ({
  id: "evt_b5_receipt",
  created: 1,
  durable: { aggregateID: root, seq: 1, version: 2 },
  type: "session.tool.success",
  data: {
    sessionID: root,
    assistantMessageID: "msg_unloaded",
    id: "call_unloaded",
    executed: true,
    content: [{ type: "text", text: "Accepted" }],
    metadata: { acf_interlink: { sessions: ids } },
  },
})

function fixture(read: () => Promise<Response>) {
  const listeners = new Set<Parameters<CreateDataInput["event"]["listen"]>[0]>()
  const requests: string[] = []
  const api = OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const path = new URL(request.url).pathname
      requests.push(path)
      if (path.startsWith("/api/experimental/interlink/")) return read()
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
    emit: (event: OpenCodeEvent) => listeners.forEach((listener) => listener({ name: event.type, details: event })),
    reads: () => requests.filter((path) => path.startsWith("/api/experimental/interlink/")),
  }))
}

test("B5 is opt-in: no watchers means no metadata read, even for receipts and reconnect", async () => {
  const setup = fixture(async () => Response.json(view(1)))
  try {
    setup.emit(receipt([root, peer]))
    setup.emit({ id: "evt_connected", type: "server.connected", data: {} } as OpenCodeEvent)
    expect(setup.reads()).toEqual([])
  } finally {
    setup.dispose()
  }
})

test("B5 window/footer share one read; a metadata-only receipt refreshes, last release stops reads and remount refreshes", async () => {
  const state = { open: 1 }
  const setup = fixture(async () => Response.json(view(state.open)))
  const release = setup.data.session.interlink.watch(root)
  const second = setup.data.session.interlink.watch(root)
  try {
    await Promise.all([setup.data.session.interlink.sync(root), setup.data.session.interlink.sync(root)])
    expect(setup.reads()).toHaveLength(1)
    expect(setup.data.session.interlink.get(root)?.counts[root]?.open).toBe(1)
    expect(setup.data.session.message.list(root)).toEqual([])
    release()
    state.open = 2
    setup.emit(receipt([peer]))
    await setup.data.session.interlink.sync(root)
    expect(setup.reads()).toHaveLength(2)
    expect(setup.data.session.interlink.get(root)?.counts[root]?.open).toBe(2)
    second()
    state.open = 3
    setup.emit(receipt([root]))
    expect(setup.reads()).toHaveLength(2)
    const again = setup.data.session.interlink.watch(root)
    await setup.data.session.interlink.sync(root)
    expect(setup.reads()).toHaveLength(3)
    expect(setup.data.session.interlink.get(root)?.counts[root]?.open).toBe(3)
    again()
  } finally {
    setup.dispose()
  }
})

test("B5 unrelated receipts do not read, and reconnect revalidates the watched view", async () => {
  const setup = fixture(async () => Response.json(view(1)))
  const release = setup.data.session.interlink.watch(root)
  try {
    await setup.data.session.interlink.sync(root)
    setup.emit(receipt(["ses_unrelated"]))
    expect(setup.reads()).toHaveLength(1)
    setup.emit({ id: "evt_connected", type: "server.connected", data: {} } as OpenCodeEvent)
    await setup.data.session.interlink.sync(root)
    expect(setup.reads()).toHaveLength(2)
  } finally {
    release()
    setup.dispose()
  }
})

test("CP124 cancellation retracts only the pending synthetic and refreshes the mounted Interlink view", async () => {
  const refreshing = Promise.withResolvers<void>()
  const state = { reads: 0 }
  const setup = fixture(async () => {
    if (++state.reads === 2) refreshing.resolve()
    return Response.json(view(1))
  })
  const release = setup.data.session.interlink.watch(root)
  try {
    await setup.data.session.interlink.sync(root)
    const enqueue = (
      id: string,
      seq: number,
      item: Extract<OpenCodeEvent, { type: "session.inbox.enqueued" }>["data"]["item"],
    ) =>
      setup.emit({
        id: `evt_${id}`,
        created: seq,
        type: "session.inbox.enqueued",
        durable: { aggregateID: root, seq, version: 1 },
        data: { sessionID: root, inboxID: id, item },
      })
    enqueue("msg_keep", 1, { type: "user", delivery: "queue", payload: { text: "unrelated input" } })
    enqueue("msg_withdraw", 2, {
      type: "synthetic",
      delivery: "steer",
      payload: { text: "notice", metadata: { stored_notice: { producer: "fixture", key: "withdraw", kind: "event" } } },
    })
    const pending = () => setup.data.session.pending.list(root).map((item) => item.id)
    const messages = () => setup.data.session.message.list(root).map((item) => item.id)
    expect(pending()).toEqual(["msg_keep", "msg_withdraw"])
    expect(messages()).toEqual(["msg_keep", "msg_withdraw"])
    expect(state.reads).toBe(1)
    setup.emit({
      id: "evt_cancelled_notice",
      created: 3,
      type: "session.inbox.cancelled",
      durable: { aggregateID: root, seq: 3, version: 1 },
      data: { sessionID: root, inboxID: "msg_withdraw" },
    })
    expect(pending()).toEqual(["msg_keep"])
    expect(messages()).toEqual(["msg_keep"])
    // The event must start the refresh; sync can only wait for that read, not cause it.
    await refreshing.promise
    await setup.data.session.interlink.sync(root)
    expect(state.reads).toBe(2)
    expect(setup.data.session.interlink.get(root)?.counts[root]?.open).toBe(1)
  } finally {
    release()
    setup.dispose()
  }
})

test("B5 rejects an in-flight obsolete snapshot and coalesces an event burst into the queued reload", async () => {
  const first = Promise.withResolvers<Response>()
  const second = Promise.withResolvers<Response>()
  const started = Promise.withResolvers<void>()
  const state = { reads: 0 }
  const setup = fixture(() => {
    if (state.reads++ === 0) return first.promise
    started.resolve()
    return second.promise
  })
  const release = setup.data.session.interlink.watch(root)
  try {
    const initial = setup.data.session.interlink.sync(root)
    setup.emit(receipt([root]))
    setup.emit(receipt([root]))
    const refreshed = setup.data.session.interlink.sync(root)
    first.resolve(Response.json(view(1)))
    await initial
    await started.promise
    expect(setup.data.session.interlink.get(root)).toBeUndefined()
    expect(state.reads).toBe(2)
    second.resolve(Response.json(view(2)))
    await refreshed
    expect(setup.data.session.interlink.get(root)?.counts[root]?.open).toBe(2)
  } finally {
    first.resolve(Response.json(view(0)))
    second.resolve(Response.json(view(0)))
    release()
    setup.dispose()
  }
})

test("B5 a normalized child read remains valid in its own requested cache key", async () => {
  const setup = fixture(async () => Response.json(view(1)))
  const release = setup.data.session.interlink.watch("ses_b5_child")
  try {
    await setup.data.session.interlink.sync("ses_b5_child")
    expect(setup.data.session.interlink.get("ses_b5_child")?.root).toBe(root)
    expect(setup.data.session.interlink.get("ses_b5_child")?.counts[root]?.open).toBe(1)
  } finally {
    release()
    setup.dispose()
  }
})

test("B5 a late normalized child read cannot overwrite a newer canonical-root snapshot", async () => {
  const old = Promise.withResolvers<Response>()
  const started = Promise.withResolvers<void>()
  const state = { reads: 0 }
  const setup = fixture(() => {
    if (state.reads++ === 0) {
      started.resolve()
      return old.promise
    }
    return Promise.resolve(Response.json(view(0)))
  })
  const child = setup.data.session.interlink.watch("ses_b5_child")
  const pending = setup.data.session.interlink.sync("ses_b5_child")
  await started.promise
  child()
  const release = setup.data.session.interlink.watch(root)
  try {
    setup.emit(receipt([root, peer]))
    await setup.data.session.interlink.sync(root)
    expect(setup.data.session.interlink.get(root)?.counts[root]?.open).toBe(0)
    expect(setup.data.session.interlink.get(root)?.tasks).toHaveLength(0)
    old.resolve(Response.json(view(1)))
    await pending
    expect(setup.data.session.interlink.get(root)?.counts[root]?.open).toBe(0)
    expect(setup.data.session.interlink.get(root)?.tasks).toHaveLength(0)
    expect(setup.data.session.interlink.get("ses_b5_child")?.counts[root]?.open).toBe(1)
    expect(state.reads).toBe(2)
  } finally {
    old.resolve(Response.json(view(0)))
    release()
    setup.dispose()
  }
})

test("B5 extracts only existing Interlink receipt/admission signals and the native closing/execution event families", () => {
  expect(interlinkSessions(receipt([root, peer]))).toEqual([root, peer])
  expect(
    interlinkSessions({ ...receipt([root]), data: { ...receipt([root]).data, metadata: {} } } as OpenCodeEvent),
  ).toEqual([])
  for (const type of [
    "session.inbox.cancelled",
    "session.inbox.delivered",
    "session.deleted",
    "session.revert.committed",
    "session.execution.started",
    "session.execution.succeeded",
    "session.execution.failed",
    "session.execution.interrupted",
  ])
    expect(interlinkSessions({ type, data: { sessionID: root } } as OpenCodeEvent)).toEqual([root])
  const admitted = (channel: string, kind = "system") =>
    ({
      type: "session.inbox.enqueued",
      data: {
        sessionID: root,
        item: { type: "synthetic", payload: { metadata: { acf: { origin: { kind, channel, at: 1 } } } } },
      },
    }) as OpenCodeEvent
  expect(interlinkSessions(admitted("interlink"))).toEqual([root])
  expect(interlinkSessions(admitted("tui", "user"))).toEqual([])
  expect(interlinkSessions(admitted("interlink-cli", "unknown"))).toEqual([])
})

// ACF: CP-ocp-113 (CP 2.16): a peer input also refreshes its holder's open work; only a decoded peer origin does.
test("CP-ocp-113 pair: a validated interlink-peer enqueue refreshes the holder; a look-alike channel does not", () => {
  const admitted = (channel: string) =>
    ({
      type: "session.inbox.enqueued",
      data: {
        sessionID: root,
        item: { type: "synthetic", payload: { metadata: { acf: { origin: { kind: "agent", channel, at: 1 } } } } },
      },
    }) as OpenCodeEvent
  expect(interlinkSessions(admitted("interlink-peer"))).toEqual([root])
  expect(interlinkSessions(admitted("interlink-peers"))).toEqual([])
})
