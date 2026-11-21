// ACF: an empty permission or form reply for a session the store holds nothing for writes nothing, so reading a large
// family's members adds no entry per member. Missing and empty read the same. (This package's tests run Solid's server
// build, which does not re-run computations; the TUI's family-writes test checks that readers are not notified.)
import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createData, type CreateDataInput } from "../src/solid"
import { OpenCode, type FormInfo, type PermissionRequest } from "../src/promise"

const request = (sessionID: string, id: string): PermissionRequest => ({
  id: id as PermissionRequest["id"],
  sessionID: sessionID as PermissionRequest["sessionID"],
  action: "shell",
  resources: ["git status"],
})

const form = (sessionID: string, id: string) =>
  ({
    id,
    sessionID,
    title: "Input requested",
    fields: [{ key: "answer", type: "string", title: "Answer" }],
  }) as FormInfo

function fixture(replies: Record<string, unknown[]>) {
  const api = OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: async (input, init) => {
      const value = input instanceof Request ? input : new Request(input, init)
      return Response.json({ data: replies[new URL(value.url).pathname] ?? [] })
    },
  })
  return createRoot((dispose) => ({
    data: createData({
      api: () => api,
      directory: "/project",
      event: { on: () => () => {}, listen: () => () => {} } satisfies CreateDataInput["event"],
    }),
    dispose,
  }))
}

test("empty replies for sessions with nothing recorded add no entry", async () => {
  const setup = fixture({})
  try {
    const ids = Array.from({ length: 50 }, (_, index) => `ses_member${index}`)
    await Promise.all(ids.flatMap((id) => [setup.data.session.permission.sync(id), setup.data.session.form.sync(id)]))
    // A written empty reply would read as []; nothing written reads as undefined, which every reader treats alike.
    expect(ids.map((id) => setup.data.session.permission.list(id))).toEqual(ids.map(() => undefined))
    expect(ids.map((id) => setup.data.session.form.list(id))).toEqual(ids.map(() => undefined))
    expect(setup.data.session.permission.sessions()).toEqual([])
    expect(setup.data.session.form.sessions()).toEqual([])
  } finally {
    setup.dispose()
  }
})

test("controls: a pending reply is recorded, and an empty reply still clears a recorded one", async () => {
  const replies: Record<string, unknown[]> = {
    "/api/session/ses_asking/permission": [request("ses_asking", "per_open")],
    "/api/session/ses_asking/form": [form("ses_asking", "frm_open")],
  }
  const setup = fixture(replies)
  try {
    await Promise.all([
      setup.data.session.permission.sync("ses_asking"),
      setup.data.session.form.sync("ses_asking"),
      setup.data.session.permission.sync("ses_quiet"),
      setup.data.session.form.sync("ses_quiet"),
    ])
    expect(setup.data.session.permission.list("ses_asking")?.map((item) => item.id)).toEqual(["per_open"])
    expect(setup.data.session.form.list("ses_asking")?.map((item) => item.id)).toEqual(["frm_open"])
    expect(setup.data.session.permission.sessions()).toEqual(["ses_asking"])
    expect(setup.data.session.form.sessions()).toEqual(["ses_asking"])

    // The requests were answered elsewhere: the next read is empty and must clear them.
    replies["/api/session/ses_asking/permission"] = []
    replies["/api/session/ses_asking/form"] = []
    setup.data.session.permission.invalidate("ses_asking")
    setup.data.session.form.invalidate("ses_asking")
    await Promise.all([setup.data.session.permission.sync("ses_asking"), setup.data.session.form.sync("ses_asking")])
    expect(setup.data.session.permission.list("ses_asking")).toEqual([])
    expect(setup.data.session.form.list("ses_asking")).toEqual([])
    expect(setup.data.session.permission.sessions()).toEqual([])
    expect(setup.data.session.form.sessions()).toEqual([])
  } finally {
    setup.dispose()
  }
})
