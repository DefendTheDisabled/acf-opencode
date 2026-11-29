// CP-ocp-125 T12: the client's User Activity call. It passes the cursor and limit as the route's query, decodes each
// answer the route gives (a page, `reload`, `disabled`), and refuses an answer of another shape.
import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createData } from "../src/solid"
import { OpenCode } from "../src/promise"

const spent = {
  candidates: 3,
  revisits: 0,
  bodies: 1,
  tasks: 0,
  sessions: 1,
  forks: 0,
  boundaries: 0,
  calls: 0,
  links: 0,
}
const session = { title: "Work", projectID: "prj_ua", agent: "principal", archived: false }
const message = {
  kind: "message",
  messageID: "msg_ua_1",
  sessionID: "ses_ua",
  time: 10,
  text: "typed",
  files: [],
  skills: [],
  session,
}
const form = {
  kind: "form",
  taskID: "msg_ua_task",
  sessionID: "ses_ua",
  messageID: "msg_ua_call",
  callID: "call_1",
  time: 9,
  subject: "Pick a day",
  session,
}

function fixture(answer: (query: URLSearchParams) => unknown) {
  const queries: string[] = []
  const api = OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: async (url, init) => {
      const request = url instanceof Request ? url : new Request(url, init)
      const parsed = new URL(request.url)
      if (parsed.pathname === "/api/experimental/interlink/user-activity") {
        queries.push(parsed.search)
        return Response.json(answer(parsed.searchParams))
      }
      if (parsed.pathname === "/api/session/active") return Response.json({ data: {} })
      if (parsed.pathname === "/api/location") return Response.json({ directory: "/project" })
      if (parsed.pathname === "/api/project") return Response.json([])
      return Response.json({ location: { directory: "/project" }, data: [] })
    },
  })
  return createRoot((dispose) => ({
    dispose,
    data: createData({
      api: () => api,
      directory: "/project",
      event: { on: () => () => {}, listen: () => () => {} },
    }),
    queries,
  }))
}

test("T12: the call and its paging; each page decodes with both kinds of entry", async () => {
  const setup = fixture((query) =>
    query.get("cursor") === null
      ? { status: "page", entries: [message], cursor: "c1", through: 10, more: true, spent }
      : { status: "page", entries: [form], more: false, spent },
  )
  try {
    const first = await setup.data.session.userActivity.read()
    expect(first).toEqual({ status: "page", entries: [message], cursor: "c1", through: 10, more: true, spent })
    const next = await setup.data.session.userActivity.read({ cursor: "c1", limit: 10 })
    expect(next).toEqual({ status: "page", entries: [form], more: false, spent })
    expect(setup.queries).toEqual(["", "?cursor=c1&limit=10"])
  } finally {
    setup.dispose()
  }
})

test("T12: `reload` and `disabled` decode; an answer of another shape is refused", async () => {
  const answers: unknown[] = [{ status: "reload" }, { status: "disabled" }, { status: "page", entries: [] }]
  const setup = fixture(() => answers.shift())
  try {
    expect(await setup.data.session.userActivity.read()).toEqual({ status: "reload" })
    expect(await setup.data.session.userActivity.read()).toEqual({ status: "disabled" })
    await expect(setup.data.session.userActivity.read()).rejects.toThrow()
  } finally {
    setup.dispose()
  }
})
