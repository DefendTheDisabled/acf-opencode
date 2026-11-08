// ACF CP-ocp-104 §2.4 (review B-08): a permission snapshot read reconciles the asked and replied events that arrive
// while it is in flight, as the inbox read does (solid-inbox-race.test.ts).
import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createData, type CreateDataInput } from "../src/solid"
import { OpenCode, type OpenCodeEvent, type PermissionRequest } from "../src/promise"

const sessionID = "ses_asker"

const request = (id: string): PermissionRequest => ({
  id: id as PermissionRequest["id"],
  sessionID: sessionID as PermissionRequest["sessionID"],
  action: "shell",
  resources: ["git status"],
})

function fixture(fetch: (request: Request) => Promise<Response>) {
  const listeners = new Set<Parameters<CreateDataInput["event"]["listen"]>[0]>()
  const reads: string[] = []
  const api = OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: (input, init) => {
      const value = input instanceof Request ? input : new Request(input, init)
      reads.push(`${value.method} ${new URL(value.url).pathname}`)
      return fetch(value)
    },
  })
  return createRoot((dispose) => ({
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
    reads,
    dispose,
  }))
}

const asked = (value: PermissionRequest, seq: number): OpenCodeEvent =>
  ({
    id: `evt_asked_${value.id}`,
    type: "permission.asked",
    created: seq,
    durable: { aggregateID: sessionID, seq, version: 1 },
    data: value,
  }) as OpenCodeEvent

const replied = (id: string, seq: number): OpenCodeEvent =>
  ({
    id: `evt_replied_${id}`,
    type: "permission.replied",
    created: seq,
    durable: { aggregateID: sessionID, seq, version: 1 },
    data: { sessionID, requestID: id, reply: "once" },
  }) as OpenCodeEvent

const ids = (list: readonly PermissionRequest[] | undefined) => (list ?? []).map((item) => item.id)

test("a delayed permission snapshot cannot resurrect a request replied during the read", async () => {
  const response = Promise.withResolvers<Response>()
  const setup = fixture(() => response.promise)
  try {
    setup.emit(asked(request("per_one"), 1))
    const reading = setup.data.session.permission.sync(sessionID)
    setup.emit(replied("per_one", 2))
    expect(ids(setup.data.session.permission.list(sessionID))).toEqual([])
    // The server read before the reply, so its snapshot still holds the request.
    response.resolve(Response.json({ data: [request("per_one")] }))
    await reading
    expect(ids(setup.data.session.permission.list(sessionID))).toEqual([])
  } finally {
    response.resolve(Response.json({ data: [] }))
    setup.dispose()
  }
})

test("a permission snapshot keeps a request asked during the read, once", async () => {
  const response = Promise.withResolvers<Response>()
  const setup = fixture(() => response.promise)
  try {
    const reading = setup.data.session.permission.sync(sessionID)
    setup.emit(asked(request("per_two"), 1))
    // The server read before the ask: the snapshot lacks it.
    response.resolve(Response.json({ data: [request("per_old")] }))
    await reading
    expect(ids(setup.data.session.permission.list(sessionID))).toEqual(["per_old", "per_two"])
  } finally {
    response.resolve(Response.json({ data: [] }))
    setup.dispose()
  }
})

test("a request asked during the read and also in the snapshot appears once", async () => {
  const response = Promise.withResolvers<Response>()
  const setup = fixture(() => response.promise)
  try {
    const reading = setup.data.session.permission.sync(sessionID)
    setup.emit(asked(request("per_both"), 1))
    response.resolve(Response.json({ data: [request("per_both")] }))
    await reading
    expect(ids(setup.data.session.permission.list(sessionID))).toEqual(["per_both"])
  } finally {
    response.resolve(Response.json({ data: [] }))
    setup.dispose()
  }
})

test("this client's own reply during the read also leaves the snapshot", async () => {
  const listed = Promise.withResolvers<Response>()
  const setup = fixture((value) =>
    value.method === "GET" ? listed.promise : Promise.resolve(new Response(null, { status: 204 })),
  )
  try {
    setup.emit(asked(request("per_mine"), 1))
    const reading = setup.data.session.permission.sync(sessionID)
    await setup.data.session.permission.reply({ sessionID, requestID: "per_mine", decision: "once" } as never)
    listed.resolve(Response.json({ data: [request("per_mine")] }))
    await reading
    expect(ids(setup.data.session.permission.list(sessionID))).toEqual([])
  } finally {
    listed.resolve(Response.json({ data: [] }))
    setup.dispose()
  }
})

test("controls: events outside a read change the list directly, and the read leaves no record behind", async () => {
  const first = Promise.withResolvers<Response>()
  const second = Promise.withResolvers<Response>()
  let call = 0
  const setup = fixture(() => (call++ === 0 ? first.promise : second.promise))
  try {
    // A plain snapshot with no concurrent events is assigned as it came.
    const reading = setup.data.session.permission.sync(sessionID)
    first.resolve(Response.json({ data: [request("per_a"), request("per_b")] }))
    await reading
    expect(ids(setup.data.session.permission.list(sessionID))).toEqual(["per_a", "per_b"])
    // After the read, the native handlers alone apply.
    setup.emit(replied("per_a", 2))
    setup.emit(asked(request("per_c"), 3))
    expect(ids(setup.data.session.permission.list(sessionID))).toEqual(["per_b", "per_c"])
    // A later read is the server's state again: an event seen before it started is not replayed into it.
    setup.data.session.permission.invalidate(sessionID)
    const again = setup.data.session.permission.sync(sessionID)
    second.resolve(Response.json({ data: [request("per_b")] }))
    await again
    expect(ids(setup.data.session.permission.list(sessionID))).toEqual(["per_b"])
    expect(setup.reads.filter((item) => item.endsWith("/permission"))).toHaveLength(2)
  } finally {
    first.resolve(Response.json({ data: [] }))
    second.resolve(Response.json({ data: [] }))
    setup.dispose()
  }
})
