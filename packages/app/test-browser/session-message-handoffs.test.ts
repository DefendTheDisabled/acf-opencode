import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
import { OpenCode, type SessionInboxInfo, type SessionMessageInfo } from "@opencode/client/promise"
import { createData } from "@opencode/client/solid"
import { createRoot, createSignal } from "solid-js"
import type { ServerConnectionStatus } from "@/runtime/server/client"
import { createSessionMessageHandoffs } from "@/session/handoff"
import { HANDOFF_ECHO_TIMEOUT_MS, HANDOFF_SEND_TIMEOUT_MS, type SessionMessageHandoff } from "@/session/handoff-machine"

// The sync's loaders settle over a few microtasks.
const settle = () =>
  Array.from({ length: 10 }).reduce<Promise<void>>((previous) => previous.then(() => undefined), Promise.resolve())

const handoff = (id: string): SessionMessageHandoff => ({
  message: { id, type: "user", text: id, time: { created: 1 } },
  selection: { agent: "build", model: { id: "model", providerID: "provider" } },
})

type FixtureEvent = { data: { sessionID: string } & ({ inboxID: string } | { revert: { messageID: string } }) }

const staged = (messageID: string): FixtureEvent => ({ data: { sessionID: "ses_1", revert: { messageID } } })

function setup(api?: ReturnType<typeof OpenCode.make>) {
  const calls: string[] = []
  const listeners = new Map<string, (event: FixtureEvent) => void>()
  const [status, setStatus] = createSignal<ServerConnectionStatus>("connected")
  const record = (name: string) => (id: string) => void calls.push(`${name}:${id}`)
  const load = (name: string) => async (id: string) => void calls.push(`${name}:${id}`)

  const sdk = {
    connection: { status, attempt: () => 0, error: () => undefined },
    event: {
      // SAFETY: the driver subscribes by type and reads only the fields its events carry.
      on: ((type: string, handler: (event: FixtureEvent) => void) => {
        listeners.set(type, handler)

        return () => listeners.delete(type)
      }) as never,
      listen: () => () => undefined,
      location: () => {
        throw new Error("unused")
      },
    },
  }

  const stub = {
    session: {
      invalidate: record("invalidate"),
      sync: load("sync"),
      pending: { invalidate: record("pending.invalidate"), sync: load("pending.sync") },
      message: { invalidate: record("message.invalidate"), sync: load("message.sync") },
    },
  }

  const owned = createRoot((dispose) => {
    const data = api
      ? createData({ api: () => api, directory: "/project", event: { on: () => () => {}, listen: () => () => {} } })
      : undefined

    // SAFETY: the timeout-only fixtures supply just the driver's sync methods; the revert cases use real Data.
    return { handoffs: createSessionMessageHandoffs({ sdk, data: data ?? (stub as never) }), data, dispose }
  })

  return { ...owned, calls, listeners, setStatus }
}

function transcript(rows: SessionMessageInfo[]) {
  let stored = rows
  let pending: SessionInboxInfo[] = []

  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL((input instanceof Request ? input : new Request(input, init)).url).pathname

    if (path === "/api/session/ses_1/message") return Response.json({ data: stored.toReversed(), cursor: {} })

    if (path === "/api/session/ses_1/inbox") return Response.json({ data: pending })

    if (path === "/api/session/ses_1")
      return Response.json({
        data: {
          id: "ses_1",
          projectID: "project",
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 0, updated: 0 },
          location: { directory: "/project" },
        },
      })

    throw new Error(`Unexpected request: ${path}`)
  }

  const api = OpenCode.make({ baseUrl: "http://opencode.local", fetch: Object.assign(fetcher, { preconnect() {} }) })

  return {
    api,
    history: (rows: SessionMessageInfo[]) => (stored = rows),
    inbox: (rows: SessionInboxInfo[]) => (pending = rows),
  }
}

describe("createSessionMessageHandoffs", () => {
  beforeEach(() => jest.useFakeTimers())

  afterEach(() => {
    jest.clearAllTimers()
    jest.useRealTimers()
  })

  test("a missed echo reloads the session, then the timeline stops showing the prompt", async () => {
    const owner = setup()
    const session = owner.handoffs.forSession("ses_1")

    session.set(handoff("msg_1"))
    session.settle("msg_1")
    expect(owner.handoffs.get("ses_1")?.message.id).toBe("msg_1")

    jest.advanceTimersByTime(HANDOFF_ECHO_TIMEOUT_MS)
    expect(owner.calls).toEqual([
      "invalidate:ses_1",
      "pending.invalidate:ses_1",
      "message.invalidate:ses_1",
      "sync:ses_1",
      "pending.sync:ses_1",
      "message.sync:ses_1",
    ])
    await settle()
    expect(owner.handoffs.get("ses_1")).toBeUndefined()
    owner.dispose()
  })

  test("a reconnect syncs a prompt whose echo the dropped stream may have lost", async () => {
    const owner = setup()
    const session = owner.handoffs.forSession("ses_1")

    session.set(handoff("msg_1"))
    owner.setStatus("reconnecting")
    session.settle("msg_1")
    expect(owner.calls).toEqual([])

    owner.setStatus("connected")
    expect(owner.calls).toContain("message.sync:ses_1")
    await settle()
    expect(owner.handoffs.get("ses_1")).toBeUndefined()
    owner.dispose()
  })

  test("the echo ends the handoff, and disposal stops listening and syncs nothing later", () => {
    const owner = setup()

    owner.handoffs.forSession("ses_1").set(handoff("msg_1"))
    owner.listeners.get("session.inbox.enqueued")?.({ data: { sessionID: "ses_1", inboxID: "msg_1" } })
    expect(owner.handoffs.get("ses_1")).toBeUndefined()

    owner.handoffs.forSession("ses_2").set(handoff("msg_2"))
    owner.dispose()
    jest.advanceTimersByTime(HANDOFF_SEND_TIMEOUT_MS)

    expect(owner.listeners.size).toBe(0)
    expect(owner.calls).toEqual([])
    expect(owner.handoffs.get("ses_2")).toBeUndefined()
  })

  test.each([
    { name: "ordinary before", id: "msg_a", hidden: false, imported: false },
    { name: "ordinary after", id: "msg_z", hidden: true, imported: false },
    { name: "imported before", id: "msg_z", hidden: false, imported: true },
    { name: "imported after", id: "msg_a", hidden: true, imported: true },
  ])("a staged Undo classifies the $name prompt by stored position", async ({ id, hidden, imported }) => {
    const target = handoff(id)
    const prompt = { ...target.message }

    if (imported) prompt.metadata = { acf: { importedV1: true } }

    const boundary = { type: "agent-switched", id: "msg_m", agent: "build", time: { created: 2 } } as const
    const fixture = transcript(hidden ? [boundary, prompt] : [prompt, boundary])
    const owner = setup(fixture.api)

    try {
      await owner.data!.session.message.sync("ses_1")
      owner.handoffs.forSession("ses_1").set(target)
      owner.listeners.get("session.revert.staged")!(staged(boundary.id))

      expect(owner.handoffs.get("ses_1")).toEqual(hidden ? undefined : target)
    } finally {
      owner.dispose()
    }
  })

  test("a staged Undo does not settle an unplaced prompt; its own admission echo does", async () => {
    const boundary = handoff("msg_a").message
    const target = handoff("msg_z")
    const owner = setup(transcript([boundary]).api)

    try {
      await owner.data!.session.message.sync("ses_1")
      owner.handoffs.forSession("ses_1").hold(target)
      owner.listeners.get("session.revert.staged")!(staged(boundary.id))
      expect(owner.handoffs.held("ses_1", target.message.id)).toBe(true)

      owner.listeners.get("session.inbox.enqueued")!({ data: { sessionID: "ses_1", inboxID: target.message.id } })
      expect(owner.handoffs.get("ses_1")).toBeUndefined()
    } finally {
      owner.dispose()
    }
  })

  test("a projected inbox row establishes no position until the stored transcript confirms it", async () => {
    const boundary = handoff("msg_a").message
    const target = handoff("msg_z")
    const fixture = transcript([boundary])
    const owner = setup(fixture.api)

    try {
      const session = owner.data!.session

      await session.message.sync("ses_1")
      fixture.inbox([
        {
          id: target.message.id,
          sessionID: "ses_1",
          type: "user",
          time: { created: 2 },
          delivery: "steer",
          payload: { text: target.message.text },
        },
      ])
      await session.pending.sync("ses_1")
      owner.handoffs.forSession("ses_1").set(target)
      const stage = () => owner.listeners.get("session.revert.staged")!(staged(boundary.id))

      expect(session.input.has("ses_1", target.message.id)).toBe(true)
      stage()
      expect(owner.handoffs.get("ses_1")).toEqual(target)

      // The inbox lost the row before history confirmed its position. Its old preview is still in the cache.
      fixture.inbox([])
      session.pending.invalidate("ses_1")
      await session.pending.sync("ses_1")
      expect(session.input.has("ses_1", target.message.id)).toBe(false)
      expect(session.message.get("ses_1", target.message.id)).toBeDefined()
      stage()
      expect(owner.handoffs.get("ses_1")).toEqual(target)

      fixture.history([boundary, target.message])
      session.message.invalidate("ses_1")
      await session.message.sync("ses_1")
      stage()
      expect(owner.handoffs.get("ses_1")).toBeUndefined()
    } finally {
      owner.dispose()
    }
  })
})
