import { expect, test } from "bun:test"
import { createComputed, createRoot } from "solid-js"
import { OpenCode } from "@opencode/client/promise"
import { createData } from "@opencode/client/solid"

test("publishes an initial message page, its index, and its cursor together", async () => {
  const observed: { ids: string[]; more: boolean; text: string | undefined }[] = []

  const api = OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: async () =>
      Response.json({
        data: [{ id: "msg_page", type: "user", text: "History", time: { created: 1 } }],
        cursor: { next: "older" },
      }),
  })

  const setup = createRoot((dispose) => {
    const data = createData({
      api: () => api,
      directory: "/project",
      event: { on: () => () => {}, listen: () => () => {} },
    })

    createComputed(() => {
      const message = data.session.message.get("ses_page", "msg_page")
      observed.push({
        ids: data.session.message.list("ses_page").map((message) => message.id),
        more: data.session.message.more("ses_page"),
        text: message?.type === "user" ? message.text : undefined,
      })
    })

    return { data, dispose }
  })

  try {
    await setup.data.session.message.sync("ses_page")
    expect(observed).toEqual([
      { ids: [], more: false, text: undefined },
      { ids: ["msg_page"], more: true, text: "History" },
    ])
  } finally {
    setup.dispose()
  }
})

test("publishes the pages read back to a saved revert's message together", async () => {
  const observed: { ids: string[]; more: boolean }[] = []
  const message = (id: string) => ({ id, type: "user", text: id, time: { created: 1 } })

  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL((input instanceof Request ? input : new Request(input, init)).url)

    if (url.pathname === "/api/session/ses_page")
      return Response.json({
        data: {
          id: "ses_page",
          projectID: "project",
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          outcome: "succeeded",
          time: { created: 0, updated: 0, idle: 2, viewed: 0 },
          location: { directory: "/project" },
          revert: { messageID: "msg_old" },
        },
      })

    // The saved revert's message is on the second page.
    return url.searchParams.has("cursor")
      ? Response.json({ data: [message("msg_old")], cursor: {} })
      : Response.json({ data: [message("msg_page")], cursor: { next: "older" } })
  }

  fetch.preconnect = () => {}

  const api = OpenCode.make({ baseUrl: "http://opencode.local", fetch })

  const setup = createRoot((dispose) => {
    const data = createData({
      api: () => api,
      directory: "/project",
      event: { on: () => () => {}, listen: () => () => {} },
    })

    createComputed(() => {
      observed.push({
        ids: data.session.message.list("ses_page").map((item) => item.id),
        more: data.session.message.more("ses_page"),
      })
    })

    return { data, dispose }
  })

  try {
    await setup.data.session.message.sync("ses_page")
    // Both pages and the exhausted cursor arrive in one publication.
    expect(observed).toEqual([
      { ids: [], more: false },
      { ids: ["msg_old", "msg_page"], more: false },
    ])
  } finally {
    setup.dispose()
  }
})
