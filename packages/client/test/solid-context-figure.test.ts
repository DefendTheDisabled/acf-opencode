import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createData, type CreateDataInput } from "../src/solid"
import { OpenCode, type SessionInfo, type OpenCodeEvent } from "../src/promise"

test("fresh attach receives context figure on session.get and public updates need no HTTP", async () => {
  const info: SessionInfo = {
    id: "ses_meter",
    projectID: "project",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
    location: { directory: "/project" },
    acfContextFigure: { figure: 50, limit: 100, status: "active" },
  }
  const listeners = new Set<Parameters<CreateDataInput["event"]["listen"]>[0]>()
  const requests: string[] = []
  const api = OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init)
      requests.push(new URL(request.url).pathname)
      return Response.json({ data: info })
    },
  })
  const setup = createRoot((dispose) => ({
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
  }))
  try {
    await setup.data.session.sync(info.id)
    expect(setup.data.session.get(info.id)?.acfContextFigure).toEqual(info.acfContextFigure)
    const before = requests.length
    const event: OpenCodeEvent = {
      id: "evt_figure",
      type: "context.figure",
      created: 2,
      location: info.location,
      data: { sessionID: info.id, figure: 42, limit: 200, status: "failing" },
    }
    listeners.forEach((listener) => listener({ name: event.type, details: event }))
    expect(setup.data.session.get(info.id)?.acfContextFigure).toEqual({ figure: 42, limit: 200, status: "failing" })
    expect(requests.length).toBe(before)
    expect(setup.data.session.get("ses_other")).toBeUndefined()
  } finally {
    setup.dispose()
  }
})

test("a figure arriving during fresh attach survives an older session.get response", async () => {
  const info: SessionInfo = {
    id: "ses_attach",
    projectID: "project",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
    location: { directory: "/project" },
    acfContextFigure: { figure: 50, limit: 100, status: "active" },
  }
  const started = Promise.withResolvers<void>()
  const response = Promise.withResolvers<Response>()
  const listeners = new Set<Parameters<CreateDataInput["event"]["listen"]>[0]>()
  const api = OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: async () => {
      started.resolve()
      return response.promise
    },
  })
  const setup = createRoot((dispose) => ({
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
  }))
  try {
    const syncing = setup.data.session.sync(info.id)
    await started.promise
    const event: OpenCodeEvent = {
      id: "evt_during_attach",
      created: 2,
      type: "context.figure",
      data: { sessionID: info.id, figure: 42, limit: 100, status: "active" },
    }
    listeners.forEach((listener) => listener({ name: event.type, details: event }))
    response.resolve(Response.json({ data: info }))
    await syncing
    expect(setup.data.session.get(info.id)?.acfContextFigure?.figure).toBe(42)
  } finally {
    setup.dispose()
  }
})
