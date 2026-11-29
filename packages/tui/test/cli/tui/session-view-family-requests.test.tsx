import { expect, test } from "bun:test"
import { createAppFixture } from "../../fixture/app"
import { tmpdir } from "../../fixture/fixture"
import { json } from "../../fixture/tui-client"

// ACF: the root session view reads only the family members with pending requests for its prompts. Each member's
// permission and form lists are read once per connection however often the family grows or the window reopens, and a
// list that could not be read is read again when the family next changes.
const root = "ses_familyview_root"
const child = "ses_familyview_child"
const grand = "ses_familyview_grand"
async function wait(fn: () => boolean, timeout = 5000) {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeout) throw new Error("timed out waiting for condition")
    await Bun.sleep(10)
  }
}

const records = [root, child, grand].map((id, index) => ({
  id,
  ...(index ? { parentID: index === 1 ? root : child, agent: "general" } : {}),
  title: index ? `Family member ${index}` : "Family view root",
  projectID: "proj_test",
  location: { directory: "/tmp/opencode" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: index + 1, updated: index + 1 },
}))

test("a deep member's permission and question reach the root view's prompt; others do not; lists are read once", async () => {
  const lists = new Map<string, number>()
  await using state = await tmpdir()
  await using app = await createAppFixture({
    width: 120,
    height: 40,
    state: state.path,
    config: { animations: false, keybinds: { "session.tree": "f6" } },
    args: { sessionID: root },
    fetch: (url) => {
      if (url.pathname === "/api/session") {
        const parent = url.searchParams.get("parentID")
        return json({
          data: records.filter((row) => (row.parentID ?? null) === (parent === "null" ? null : parent)),
          cursor: {},
        })
      }
      const id = url.pathname.match(/^\/api\/session\/([^/]+)$/)?.[1]
      if (id && id !== "active") return json({ data: records.find((row) => row.id === id) })
      const ask = url.pathname.match(/^\/api\/session\/([^/]+)\/(permission|form)$/)
      if (ask) {
        const key = `${ask[2]} ${ask[1]}`
        lists.set(key, (lists.get(key) ?? 0) + 1)
        return json({ data: [] })
      }
      if (/^\/api\/session\/[^/]+\/(message|inbox)$/.test(url.pathname)) return json({ data: [], cursor: {} })
      return undefined
    },
  })
  const prompt = () => app.renderer.root.findDescendantById("session.permission") !== undefined
  await app.ready
  await app.waitForFrame((frame) => frame.includes("Family view root") && frame.includes("ctrl+p commands"))
  // Opening the window loads the deep member; the view then reads its lists, once.
  for (const _ of [1, 2]) {
    app.mockInput.pressKey("F6")
    await app.waitForFrame(
      (frame) => frame.includes("Sessions   User Activity   Shell") && !frame.includes("Loading the family"),
    )
    app.mockInput.pressEscape()
    await app.waitForFrame((frame) => !frame.includes("Sessions   User Activity   Shell"))
  }
  await wait(() => lists.get(`permission ${grand}`) === 1 && lists.get(`form ${grand}`) === 1)

  // Control: a session outside this family asks; its request is not this view's.
  app.events.emit({
    id: "evt_stranger_ask",
    created: 4,
    type: "permission.asked",
    data: { id: "per_stranger", sessionID: "ses_familyview_stranger", action: "shell", resources: ["ls"] },
  } as never)
  await Bun.sleep(100)
  expect(prompt()).toBe(false)

  app.events.emit({
    id: "evt_grand_ask",
    created: 5,
    type: "permission.asked",
    data: { id: "per_grand", sessionID: grand, action: "shell", resources: ["git status"] },
  } as never)
  await wait(prompt)
  app.events.emit({
    id: "evt_grand_reply",
    created: 6,
    type: "permission.replied",
    data: { sessionID: grand, requestID: "per_grand", reply: "once" },
  } as never)
  await wait(() => !prompt())

  app.events.emit({
    id: "evt_grand_form",
    created: 7,
    type: "form.created",
    location: { directory: "/tmp/opencode" },
    data: {
      form: {
        id: "frm_grand",
        sessionID: grand,
        title: "Deep member question",
        fields: [{ key: "authorization", type: "external", url: "https://example.com", title: "Authorize access" }],
      },
    },
  } as never)
  await app.waitForFrame((frame) => frame.includes("Deep member question"))
  app.events.emit({
    id: "evt_grand_form_reply",
    created: 8,
    type: "form.replied",
    location: { directory: "/tmp/opencode" },
    data: { sessionID: grand, id: "frm_grand", answer: {} },
  } as never)
  await app.waitForFrame((frame) => !frame.includes("Deep member question"))

  for (const id of [child, grand]) {
    expect(lists.get(`permission ${id}`)).toBe(1)
    expect(lists.get(`form ${id}`)).toBe(1)
  }

  // A reconnect may have missed events, so every member's lists are read again, once.
  app.events.disconnect()
  await wait(() => [child, grand].every((id) => lists.get(`permission ${id}`) === 2 && lists.get(`form ${id}`) === 2))
})

test("a member's list that could not be read is read again when the family changes, without a reconnect", async () => {
  const lists = new Map<string, number>()
  const members = records.slice(0, 2)
  await using state = await tmpdir()
  await using app = await createAppFixture({
    width: 120,
    height: 40,
    state: state.path,
    config: { animations: false },
    args: { sessionID: root },
    fetch: (url) => {
      if (url.pathname === "/api/session") {
        const parent = url.searchParams.get("parentID")
        return json({
          data: members.filter((row) => (row.parentID ?? null) === (parent === "null" ? null : parent)),
          cursor: {},
        })
      }
      const id = url.pathname.match(/^\/api\/session\/([^/]+)$/)?.[1]
      if (id && id !== "active") return json({ data: members.find((row) => row.id === id) })
      const ask = url.pathname.match(/^\/api\/session\/([^/]+)\/(permission|form)$/)
      if (ask) {
        const key = `${ask[2]} ${ask[1]}`
        lists.set(key, (lists.get(key) ?? 0) + 1)
        if (key !== `permission ${child}`) return json({ data: [] })
        if (lists.get(key) === 1) return json({ message: "unavailable" }, { status: 503 })
        return json({ data: [{ id: "per_child", sessionID: child, action: "shell", resources: ["git status"] }] })
      }
      if (/^\/api\/session\/[^/]+\/(message|inbox)$/.test(url.pathname)) return json({ data: [], cursor: {} })
      return undefined
    },
  })
  const prompt = () => app.renderer.root.findDescendantById("session.permission") !== undefined
  await app.ready
  await app.waitForFrame((frame) => frame.includes("Family view root") && frame.includes("ctrl+p commands"))
  await wait(() => lists.get(`permission ${child}`) === 1 && lists.get(`form ${child}`) === 1)
  await Bun.sleep(100)
  expect(prompt()).toBe(false)

  // The family grows: the failed list is read again and its request shown; the list read before is not read again.
  members.push(records[2]!)
  app.events.emit({
    id: "evt_grand_created",
    created: 3,
    type: "session.created",
    location: { directory: "/tmp/opencode" },
    data: { sessionID: grand },
  } as never)
  await wait(() => lists.get(`permission ${grand}`) === 1 && lists.get(`form ${grand}`) === 1)
  await wait(prompt)
  expect(lists.get(`permission ${child}`)).toBe(2)
  expect(lists.get(`form ${child}`)).toBe(1)
})

// ACF: as upstream's every-member scan did, a change in the view's family re-runs auto-accept, which retries an answer
// whose reply failed; a request in another family does not.
test("auto-accept retries a failed answer when the family changes, not when another family asks", async () => {
  const replies: string[] = []
  const members = records.slice(0, 2)
  await using state = await tmpdir()
  await using app = await createAppFixture({
    width: 120,
    height: 40,
    state: state.path,
    config: { animations: false, session: { permissions: "autoaccept" } },
    args: { sessionID: root },
    fetch: async (url, request) => {
      if (request.method === "POST" && url.pathname.endsWith("/reply")) {
        replies.push(url.pathname)
        if (replies.length === 1) return json({ message: "unavailable" }, { status: 503 })
        return new Response(null, { status: 204 })
      }
      if (url.pathname === "/api/session") {
        const parent = url.searchParams.get("parentID")
        return json({
          data: members.filter((row) => (row.parentID ?? null) === (parent === "null" ? null : parent)),
          cursor: {},
        })
      }
      const id = url.pathname.match(/^\/api\/session\/([^/]+)$/)?.[1]
      if (id && id !== "active") return json({ data: members.find((row) => row.id === id) })
      if (/^\/api\/session\/[^/]+\/(permission|form)$/.test(url.pathname)) return json({ data: [] })
      if (/^\/api\/session\/[^/]+\/(message|inbox)$/.test(url.pathname)) return json({ data: [], cursor: {} })
      return undefined
    },
  })
  await app.ready
  await app.waitForFrame((frame) => frame.includes("Family view root") && frame.includes("ctrl+p commands"))
  app.events.emit({
    id: "evt_child_ask",
    created: 4,
    type: "permission.asked",
    data: { id: "per_child", sessionID: child, action: "read", resources: ["notes.txt"] },
  } as never)
  await wait(() => replies.length === 1)
  await Bun.sleep(100)

  // Control: another family's request changes nothing this view answers for.
  app.events.emit({
    id: "evt_stranger_ask",
    created: 5,
    type: "permission.asked",
    data: { id: "per_stranger", sessionID: "ses_familyview_stranger", action: "read", resources: ["other.txt"] },
  } as never)
  await Bun.sleep(200)
  expect(replies).toEqual([`/api/session/${child}/permission/per_child/reply`])

  // The family grows: the failed answer is sent again.
  members.push(records[2]!)
  app.events.emit({
    id: "evt_grand_created",
    created: 6,
    type: "session.created",
    location: { directory: "/tmp/opencode" },
    data: { sessionID: grand },
  } as never)
  await wait(() => replies.length === 2)
  expect(replies[1]).toBe(`/api/session/${child}/permission/per_child/reply`)
})
