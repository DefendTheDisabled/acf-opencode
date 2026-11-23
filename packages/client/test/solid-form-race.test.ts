// ACF CP-ocp-104 (asks-questions review M3): a session's form read reconciles the created, replied and cancelled
// events that arrive while it is in flight, as the permission read does (solid-permission-race.test.ts).
import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createData, type CreateDataInput } from "../src/solid"
import { OpenCode, type FormInfo, type OpenCodeEvent } from "../src/promise"

const sessionID = "ses_asker"

const form = (id: string): FormInfo =>
  ({
    id,
    sessionID,
    title: "Questions",
    fields: [{ key: "q0", type: "string", title: "Deploy target" }],
  }) as FormInfo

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

const created = (value: FormInfo, at: number): OpenCodeEvent =>
  ({
    id: `evt_created_${value.id}`,
    type: "form.created",
    created: at,
    location: { directory: "/project" },
    data: { form: value },
  }) as OpenCodeEvent

const settled = (type: "form.replied" | "form.cancelled", id: string, at: number): OpenCodeEvent =>
  ({
    id: `evt_${type}_${id}`,
    type,
    created: at,
    location: { directory: "/project" },
    data: type === "form.replied" ? { id, sessionID, answer: {} } : { id, sessionID },
  }) as OpenCodeEvent

const ids = (list: readonly FormInfo[] | undefined) => (list ?? []).map((item) => item.id)

test("a form created during the read survives an older empty snapshot, once", async () => {
  const response = Promise.withResolvers<Response>()
  const setup = fixture(() => response.promise)
  try {
    const reading = setup.data.session.form.sync(sessionID)
    setup.emit(created(form("frm_new"), 1))
    expect(ids(setup.data.session.form.list(sessionID))).toEqual(["frm_new"])
    // The server read before the form was created: its snapshot lacks it.
    response.resolve(Response.json({ data: [] }))
    await reading
    expect(ids(setup.data.session.form.list(sessionID))).toEqual(["frm_new"])
    expect(setup.data.session.form.sessions()).toEqual([sessionID])
  } finally {
    response.resolve(Response.json({ data: [] }))
    setup.dispose()
  }
})

for (const type of ["form.replied", "form.cancelled"] as const)
  test(`a form ${type === "form.replied" ? "replied" : "cancelled"} during the read leaves a snapshot that still holds it`, async () => {
    const response = Promise.withResolvers<Response>()
    const setup = fixture(() => response.promise)
    try {
      setup.emit(created(form("frm_one"), 1))
      const reading = setup.data.session.form.sync(sessionID)
      setup.emit(settled(type, "frm_one", 2))
      expect(ids(setup.data.session.form.list(sessionID))).toEqual([])
      // The server read before the form was settled.
      response.resolve(Response.json({ data: [form("frm_one"), form("frm_other")] }))
      await reading
      expect(ids(setup.data.session.form.list(sessionID))).toEqual(["frm_other"])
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
    setup.emit(created(form("frm_mine"), 1))
    const reading = setup.data.session.form.sync(sessionID)
    await setup.data.session.form.reply({ sessionID, formID: "frm_mine", answer: { q0: "staging" } })
    listed.resolve(Response.json({ data: [form("frm_mine")] }))
    await reading
    expect(ids(setup.data.session.form.list(sessionID))).toEqual([])
  } finally {
    listed.resolve(Response.json({ data: [] }))
    setup.dispose()
  }
})

test("controls: a fresh snapshot with no event during the read is the list, and a later read is the server's again", async () => {
  const first = Promise.withResolvers<Response>()
  const second = Promise.withResolvers<Response>()
  const call = { count: 0 }
  const setup = fixture((value) =>
    value.method !== "GET"
      ? Promise.resolve(new Response(null, { status: 204 }))
      : call.count++ === 0
        ? first.promise
        : second.promise,
  )
  try {
    // A form the client holds but the server no longer has, with nothing during the read: the snapshot clears it.
    setup.emit(created(form("frm_old"), 1))
    const reading = setup.data.session.form.sync(sessionID)
    first.resolve(Response.json({ data: [] }))
    await reading
    expect(ids(setup.data.session.form.list(sessionID))).toEqual([])
    // After the read, the native handlers alone apply.
    setup.emit(created(form("frm_c"), 2))
    expect(ids(setup.data.session.form.list(sessionID))).toEqual(["frm_c"])
    // A later read is the server's state again: an event seen before it started is not replayed into it.
    setup.data.session.form.invalidate(sessionID)
    const again = setup.data.session.form.sync(sessionID)
    second.resolve(Response.json({ data: [form("frm_d")] }))
    await again
    expect(ids(setup.data.session.form.list(sessionID))).toEqual(["frm_d"])
    expect(setup.reads.filter((item) => item === `GET /api/session/${sessionID}/form`)).toHaveLength(2)
  } finally {
    first.resolve(Response.json({ data: [] }))
    second.resolve(Response.json({ data: [] }))
    setup.dispose()
  }
})
