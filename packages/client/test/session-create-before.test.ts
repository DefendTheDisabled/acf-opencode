import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createData, type CreateDataInput } from "../src/solid"
import { OpenCode, type SessionInfo } from "../src/promise"

const info = (id: string): SessionInfo => ({
  id,
  projectID: "project",
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
  location: { directory: "/project" },
})

function setup() {
  const created: string[] = []
  const api = OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init)
      if (!request.url.endsWith("/api/session")) throw new Error(`Unexpected request: ${request.url}`)
      const body = (await request.json()) as { id: string }
      created.push(body.id)
      return Response.json({ data: info(body.id) })
    },
  })
  const event: CreateDataInput["event"] = { on: () => () => {}, listen: () => () => {} }
  return {
    created,
    ...createRoot((dispose) => ({
      data: createData({ api: () => api, directory: "/project", event, connection: { status: () => "connected" } }),
      dispose,
    })),
  }
}

test("a before step runs synchronously with the new ID and the create request waits for it", async () => {
  const run = setup()
  try {
    const step = Promise.withResolvers<void>()
    const seen: string[] = []
    const created = run.data.session.create(
      { location: { directory: "/project" } },
      {
        before: (id) => {
          seen.push(id)
          return step.promise
        },
      },
    )
    // Called in this tick, before anything has been sent.
    expect(seen).toEqual([created.id])
    expect(run.data.session.get(created.id)).toBeDefined()
    await Bun.sleep(20)
    expect(run.created).toEqual([])
    expect(run.data.session.creating(created.id)).toBe(true)
    step.resolve()
    await created.request
    expect(run.created).toEqual([created.id])
    expect(run.data.session.creating(created.id)).toBe(false)
  } finally {
    run.dispose()
  }
})

test("a before step that rejects or throws abandons the creation through the rollback", async () => {
  const run = setup()
  try {
    for (const before of [
      () => Promise.reject(new Error("step refused")),
      () => {
        throw new Error("step refused")
      },
    ]) {
      const created = run.data.session.create({ id: "ses_abandoned", location: { directory: "/project" } }, { before })
      await expect(created.request).rejects.toThrow("step refused")
      expect(run.data.session.get(created.id)).toBeUndefined()
      expect(run.data.session.creating(created.id)).toBe(false)
    }
    expect(run.created).toEqual([])
  } finally {
    run.dispose()
  }
})
