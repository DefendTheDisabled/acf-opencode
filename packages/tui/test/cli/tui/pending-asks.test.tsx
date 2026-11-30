// ACF CP-ocp-104 §2.4: the asks list. The entry builder is pure; the rest runs the whole application against a fake
// server: off reads nothing new, on lists only the questions this view's own prompt does not show, a chosen question
// is answered in place for the session that asked, and a reconnection re-reads every active session's questions.
import type { FormInfo, PermissionRequest, SessionInfo, SessionMessageInfo } from "@opencode/client"
import { describe, expect, test } from "bun:test"
import { Renderable, TextareaRenderable } from "@opentui/core"
import { takeDraft } from "../../../src/component/prompt/draft-stash"
import {
  familyRoot,
  formTitle,
  pendingAskLine,
  pendingAsks,
  pendingFormLine,
  pendingForms,
  pendingOption,
} from "../../../src/routes/session/pending-asks"
import { createAppFixture } from "../../fixture/app"
import { createEventStream, directory, json } from "../../fixture/tui-client"

/** The User Tasks list is open: its title row, which ends with the dialog's `esc`. */
const listShown = (frame: string) => frame.split("\n").some((row) => /User Tasks {2,}esc$/.test(row.trimEnd()))
/** The User Tasks list's own lines: each frame row from the list's left edge, past what the backdrop leaves visible. */
const listLines = (frame: string) => {
  const rows = frame.split("\n")
  const title = rows.find((row) => /User Tasks {2,}esc$/.test(row.trimEnd()))
  const left = title ? title.indexOf("User Tasks") : 0
  return rows.map((row) => row.slice(left))
}

function info(id: string, title: string, input: { parentID?: string; agent?: string; projectID?: string } = {}) {
  return {
    id,
    title,
    projectID: input.projectID ?? "proj_test",
    location: { directory: "/tmp/asks" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
    ...(input.parentID ? { parentID: input.parentID } : {}),
    ...(input.agent ? { agent: input.agent } : {}),
  } as SessionInfo
}

function ask(id: string, sessionID: string, input: Partial<PermissionRequest> = {}): PermissionRequest {
  return { id, sessionID, action: "shell", resources: ["git push origin main"], ...input }
}

describe("pendingAsks", () => {
  const sessions = new Map(
    [
      info("ses_root", "Root"),
      info("ses_child", "Child work (@explore subagent)", { parentID: "ses_root", agent: "explore" }),
      info("ses_peer", "Peer", { agent: "principal", projectID: "proj_other" }),
      info("ses_orphan", "Orphan", { parentID: "ses_gone", agent: "general" }),
    ].map((item) => [item.id, item]),
  )
  const lists = new Map<string, PermissionRequest[]>([
    ["ses_root", [ask("per_root", "ses_root")]],
    ["ses_child", [ask("per_child", "ses_child", { action: "read", resources: ["notes.md"] })]],
    ["ses_peer", [ask("per_peer", "ses_peer")]],
    ["ses_orphan", [ask("per_orphan", "ses_orphan")]],
    ["ses_unloaded", [ask("per_unloaded", "ses_unloaded")]],
  ])
  const source = {
    sessions: () => [...lists.keys()],
    list: (id: string) => lists.get(id),
    session: (id: string) => sessions.get(id),
    project: (id: string) => (id === "proj_other" ? { canonical: "/work/other", name: "Other project" } : undefined),
  }

  test("leaves out the sessions this view's prompt shows and places the rest by breadcrumb", () => {
    const asks = pendingAsks(source, new Set(["ses_root"]))
    expect(asks.map((item) => item.request.id)).toEqual(["per_child", "per_peer", "per_orphan", "per_unloaded"])
    expect(asks.map((item) => item.place)).toEqual(["Root › Child work", "Peer", "ses_gone › Orphan", "ses_unloaded"])
    expect(asks.find((item) => item.request.id === "per_peer")).toMatchObject({
      agent: "principal",
      project: "Other project",
    })
    expect(asks.find((item) => item.request.id === "per_unloaded")?.agent).toBeUndefined()
  })

  test("a view that shows no prompt for any session lists every question", () => {
    expect(pendingAsks(source, new Set()).map((item) => item.request.id)).toEqual([
      "per_root",
      "per_child",
      "per_peer",
      "per_orphan",
      "per_unloaded",
    ])
  })

  test("one line: place and agent, project, then what the question is for", () => {
    const [peer] = pendingAsks(source, new Set(["ses_root", "ses_child", "ses_orphan", "ses_unloaded"]))
    expect(pendingAskLine(peer!)).toBe(`Peer (principal) · Other project · ${peer!.title}`)
    expect(peer!.title).not.toBe("")
    const unloaded = pendingAsks(source, new Set(["ses_root", "ses_child", "ses_peer", "ses_orphan"]))[0]!
    expect(pendingAskLine(unloaded)).toBe(`ses_unloaded · ${unloaded.title}`)
  })

  // CP-ocp-125, Sean's labels: in the User Tasks list a permission request leads with the banner's mark, as a question
  // and a User Task do, and gives where it waits on its own line.
  test("a permission request's User Tasks row: its mark and what it is for, then where it waits", () => {
    const [peer] = pendingAsks(source, new Set(["ses_root", "ses_child", "ses_orphan", "ses_unloaded"]))
    expect(pendingOption({ type: "permission", ask: peer! })).toEqual({
      title: `△ ${peer!.title}`,
      where: "Peer (principal) · Other project",
      value: "permission:per_peer",
    })
  })
})

function form(id: string, sessionID: string, input: Partial<FormInfo> = {}): FormInfo {
  return {
    id,
    sessionID,
    title: "Questions",
    fields: [{ key: "q0", type: "string", title: "Deploy target", description: "Which environment should it go to?" }],
    ...input,
  }
}

describe("pendingForms", () => {
  const sessions = new Map(
    [
      info("ses_root", "Root"),
      info("ses_child", "Child work (@explore subagent)", { parentID: "ses_root", agent: "explore" }),
      info("ses_peer", "Peer", { agent: "principal", projectID: "proj_other" }),
      info("ses_peer_child", "Peer child (@explore subagent)", { parentID: "ses_peer", agent: "explore" }),
    ].map((item) => [item.id, item]),
  )
  const lists = new Map<string, FormInfo[]>([
    ["ses_child", [form("frm_child", "ses_child")]],
    ["ses_peer", [form("frm_peer", "ses_peer")]],
    ["ses_peer_child", [form("frm_peer_child", "ses_peer_child")]],
  ])
  const source = {
    sessions: () => [...lists.keys()],
    list: (id: string) => lists.get(id),
    session: (id: string) => sessions.get(id),
    project: (id: string) => (id === "proj_other" ? { canonical: "/work/other", name: "Other project" } : undefined),
  }

  test("the notice banner lists forms outside this view's family, each with where it waits", () => {
    const forms = pendingForms(source, new Set(["ses_root", "ses_child"]))
    expect(forms.map((item) => [item.form.id, item.place])).toEqual([
      ["frm_peer", "Peer"],
      ["frm_peer_child", "Peer › Peer child"],
    ])
    expect(pendingFormLine(forms[0]!)).toBe("Peer (principal) · Other project · Questions: Deploy target")
  })

  test("a subagent view shows no session-owned forms, so the notice banner lists its own family's too", () => {
    expect(pendingForms(source, new Set()).map((item) => item.form.id)).toEqual([
      "frm_child",
      "frm_peer",
      "frm_peer_child",
    ])
  })

  test("what a form asks: its title, then its first shown question's header or the question itself", () => {
    expect(formTitle(form("a", "s"))).toBe("Questions: Deploy target")
    expect(formTitle(form("b", "s", { fields: [{ key: "q", type: "string", description: "Which\n  one?" }] }))).toBe(
      "Questions: Which one?",
    )
    expect(
      formTitle(
        form("c", "s", {
          title: "Connect Slack",
          fields: [
            { key: "token", type: "string", title: "Hidden", hidden: true },
            { key: "workspace", type: "string", title: "Workspace" },
          ],
        }),
      ),
    ).toBe("Connect Slack: Workspace")
    expect(
      formTitle(form("d", "s", { title: "Approve", fields: [{ key: "ok", type: "boolean", title: "Approve" }] })),
    ).toBe("Approve")
  })

  test("a blank or repeated header gives way to the question itself", () => {
    const asks = (title?: string) =>
      formTitle(form("e", "s", { fields: [{ key: "q", type: "string", title, description: "Which day?" }] }))
    // A whitespace header is blank: the question shows, as with no header at all.
    expect(asks(" \r\n ")).toBe("Questions: Which day?")
    expect(asks(undefined)).toBe("Questions: Which day?")
    // A header that only repeats the title adds nothing; the question does.
    expect(asks("Questions")).toBe("Questions: Which day?")
    // Control: a real header still leads.
    expect(asks("Filing date")).toBe("Questions: Filing date")
  })

  test("a question's User Tasks row leads with its mark and what it asks; where it waits is apart", () => {
    const deep = pendingForms(source, new Set())[2]!
    expect(pendingOption({ type: "form", form: deep })).toEqual({
      title: "? Questions: Deploy target",
      where: "Peer › Peer child (explore)",
      value: "form:frm_peer_child",
    })
  })
})

describe("familyRoot", () => {
  const sessions = new Map(
    [
      info("ses_top", "Top"),
      info("ses_middle", "Middle", { parentID: "ses_top" }),
      info("ses_asker", "Asker", { parentID: "ses_middle" }),
    ].map((item) => [item.id, item]),
  )

  test("waits for an ancestor still loading, then goes on to the root", async () => {
    // Only the asker is held: its parent's read is in flight, so the cached walk would stop at that parent.
    const held = new Map([["ses_asker", sessions.get("ses_asker")!]])
    const release = Promise.withResolvers<void>()
    const reads: string[] = []
    const resolving = familyRoot(
      {
        get: (id) => held.get(id),
        sync: async (id) => {
          reads.push(id)
          await release.promise
          held.set(id, sessions.get(id)!)
        },
      },
      "ses_asker",
    )
    release.resolve()
    expect(await resolving).toBe("ses_top")
    expect(reads).toEqual(["ses_middle", "ses_top"])
  })

  test("names no root when an ancestor cannot be read, or reads as missing, or the ancestry loops", async () => {
    const asker = (id: string) => (id === "ses_asker" ? sessions.get(id) : undefined)
    expect(await familyRoot({ get: asker, sync: () => Promise.reject(new Error("unavailable")) }, "ses_asker")).toBe(
      undefined,
    )
    expect(await familyRoot({ get: asker, sync: () => Promise.resolve() }, "ses_asker")).toBe(undefined)
    const loop = new Map([
      ["ses_a", info("ses_a", "A", { parentID: "ses_b" })],
      ["ses_b", info("ses_b", "B", { parentID: "ses_a" })],
    ])
    expect(await familyRoot({ get: (id) => loop.get(id), sync: () => Promise.resolve() }, "ses_a")).toBe(undefined)
  })
})

// The view is a root with one running child; a second root is running elsewhere. Both the child and the other root
// have a question pending unless a test gives its own lists. Forms wait only where a test gives them; a session given
// forms is running.
function server(
  state: { late: boolean; requests: string[]; replies: { path: string; body: unknown }[] },
  lists: { mine?: PermissionRequest[]; peer?: PermissionRequest[]; forms?: Record<string, FormInfo[]> } = {},
) {
  const sessions: Record<string, SessionInfo> = {
    ses_view: info("ses_view", "My session"),
    ses_mine: info("ses_mine", "My child (@explore subagent)", { parentID: "ses_view", agent: "explore" }),
    ses_peer: info("ses_peer", "Peer work", { agent: "principal" }),
    ses_peer_child: info("ses_peer_child", "Peer child (@explore subagent)", {
      parentID: "ses_peer",
      agent: "explore",
    }),
  }
  const permissions = (): Record<string, PermissionRequest[]> => ({
    ses_view: [],
    ses_mine: lists.mine ?? [ask("per_mine", "ses_mine", { action: "read", resources: ["mine.txt"] })],
    ses_peer: [
      ...(lists.peer ?? [
        ask("per_peer", "ses_peer", { source: { type: "tool", messageID: "msg_peer", id: "call_peer" } }),
      ]),
      ...(state.late ? [ask("per_late", "ses_peer", { action: "read", resources: ["late-question.txt"] })] : []),
    ],
  })
  return async (url: URL, request: Request) => {
    state.requests.push(url.pathname)
    if (url.pathname === "/api/session/active")
      return json({
        data: {
          ses_mine: { type: "running" },
          ses_peer: { type: "running" },
          ...Object.fromEntries(Object.keys(lists.forms ?? {}).map((id) => [id, { type: "running" }])),
        },
      })
    if (request.method === "POST" && url.pathname.endsWith("/reply")) {
      state.replies.push({ path: url.pathname, body: await request.json() })
      return new Response(null, { status: 204 })
    }
    const match = /^\/api\/session\/([^/]+)(?:\/([^/]+))?$/.exec(url.pathname)
    const session = match ? sessions[match[1]!] : undefined
    if (!match || !session) return undefined
    if (!match[2]) return json({ data: session })
    if (match[2] === "message") return json({ data: [], cursor: {} })
    if (match[2] === "permission") return json({ data: permissions()[session.id] ?? [] })
    if (match[2] === "form") return json({ data: lists.forms?.[session.id] ?? [] })
    if (match[2] === "inbox") return json({ data: [] })
    return undefined
  }
}

// List entries start with "△ "; the native prompt's own header ("△ Permission required") is not one.
const listed = (frame: string) =>
  frame.split("\n").filter((line) => line.includes("△ ") && !line.includes("Permission required"))

test("off: no asks list, and no other session's questions are read", async () => {
  const state = { late: false, requests: [] as string[], replies: [] }
  await using app = await createAppFixture({
    config: { animations: false },
    args: { sessionID: "ses_view" },
    fetch: server(state),
  })
  // The view's own family is hydrated as today: its child's question is prompted here.
  const frame = await app.waitForFrame((value) => value.includes("mine.txt"), { maxPasses: 200 })
  expect(listed(frame)).toEqual([])
  expect(state.requests).not.toContain("/api/session/ses_peer/permission")
})

// ISC 106 condition 1 / §4 row 1 (B4 off): what the asks list adds is reads of other sessions' questions, and only
// with it on. Connect, then a reconnect, recording every request: off (the key absent, or false) and on make the same
// kinds of request, and the same reads of questions one by one, except those about a session outside this view's
// family, which off never makes. Kinds, not counts, for the rest: native background reads (the terminal plugin's
// list, the plugin list, the goal) coalesce differently with load, at base as here, and the list touches none.
const family = new Set(["ses_view", "ses_mine"])
const question = (pathname: string) => /^\/api\/session\/([^/]+)\/(permission|form)$/.exec(pathname)
/** A read of the questions (permission or form requests) of a session outside the view's family. */
const outside = (pathname: string) => {
  const match = question(pathname)
  return match !== null && !family.has(match[1]!)
}
async function recorded(asks: boolean | undefined) {
  const state = { late: false, requests: [] as string[], replies: [] }
  await using app = await createAppFixture({
    width: 120,
    config: { animations: false, ...(asks === undefined ? {} : { session: { pending_asks: asks } }) },
    args: { sessionID: "ses_view" },
    fetch: server(state),
  })
  await app.waitForFrame((value) => value.includes("mine.txt"), { maxPasses: 200 })
  await Bun.sleep(300)
  const streams = () => state.requests.filter((pathname) => pathname === "/api/event").length
  expect(streams()).toBe(1)
  app.events.disconnect()
  for (let pass = 0; pass < 200 && streams() < 2; pass++) await Bun.sleep(25)
  expect(streams()).toBe(2)
  await Bun.sleep(500)
  return {
    kinds: [...new Set(state.requests)].toSorted(),
    questions: state.requests.filter((pathname) => question(pathname) !== null).toSorted(),
  }
}

// Three applications each connect and reconnect, well past bun's default five seconds under ordinary load.
test("off: connect and reconnect make the same requests as on, less the reads of other sessions' questions", async () => {
  const absent = await recorded(undefined)
  const off = await recorded(false)
  const on = await recorded(true)
  expect(off).toEqual(absent)
  expect(off.questions.filter(outside)).toEqual([])
  expect(on.kinds.filter((pathname) => !outside(pathname))).toEqual(off.kinds)
  expect(on.questions.filter((pathname) => !outside(pathname))).toEqual(off.questions)
  // The positive control: with the list on, the other session's questions are read, at connect and again after.
  expect(
    on.questions.filter((pathname) => pathname === "/api/session/ses_peer/permission").length,
  ).toBeGreaterThanOrEqual(2)
}, 15_000)
test("off: a child's question shown before its tool call has synced names only what the request carries", async () => {
  // Native, with Interlink and the asks list off: the root view prompts its child's question while the child's call
  // is not yet in this client (its messages are empty here). Upstream rendered an invented "General Subagent".
  const state = { late: false, requests: [] as string[], replies: [] }
  await using app = await createAppFixture({
    config: { animations: false },
    args: { sessionID: "ses_view" },
    fetch: server(state, {
      mine: [
        ask("per_mine", "ses_mine", {
          action: "subagent",
          resources: ["worker"],
          source: { type: "tool", messageID: "msg_mine", id: "call_mine" },
        }),
      ],
    }),
  })
  const frame = await app.waitForFrame((value) => value.includes("Details not loaded"), { maxPasses: 200 })
  expect(frame).toContain("Worker Subagent")
  expect(frame).not.toContain("General Subagent")
  expect(listed(frame)).toEqual([])
})

test("on: lists the question from outside this view's family and answers it for the session that asked", async () => {
  const state = { late: false, requests: [] as string[], replies: [] as { path: string; body: unknown }[] }
  await using app = await createAppFixture({
    width: 120,
    config: { animations: false, session: { pending_asks: true } },
    args: { sessionID: "ses_view" },
    fetch: server(state),
  })
  const frame = await app.waitForFrame(
    (value) => value.includes("△ Peer work (principal)") && value.includes("mine.txt"),
    { maxPasses: 200 },
  )
  // The child's question is this view's own prompt, not a list entry; the list leaves the view usable.
  expect(listed(frame)).toHaveLength(1)
  expect(frame).not.toContain("Details not loaded")

  app.mockInput.pressKey("p", { ctrl: true })
  await app.waitForFrame((value) => value.includes("Commands"), { maxPasses: 200 })
  await app.mockInput.typeText("Answer pending")
  await app.waitForFrame((value) => value.includes("Answer pending questions"), { maxPasses: 200 })
  app.mockInput.pressEnter()
  // The chosen question replaces this view's own prompt, shown from the request alone: its tool call is not loaded.
  const answering = await app.waitForFrame((value) => value.includes("Details not loaded"), { maxPasses: 200 })
  expect(answering).toContain("git push origin main")
  expect(listed(answering)).toEqual([])

  app.mockInput.pressEnter()
  await app.waitFor(() => state.replies.length > 0)
  expect(state.replies).toEqual([
    { path: "/api/session/ses_peer/permission/per_peer/reply", body: expect.objectContaining({ decision: "once" }) },
  ])
})

// ACF: CP-105 binds this in config, not by default. With no reachable pending-asks command, #66841 handles the
// leader miss natively: it does not type the last key. A bare key must still type after every case.
for (const item of [
  { enabled: true, bound: true, notice: true, label: "enabled and bound" },
  { enabled: false, bound: true, notice: false, label: "disabled and bound" },
  { enabled: true, bound: false, notice: false, label: "enabled but unbound" },
])
  test(`empty pending-asks chord: ${item.label} runs only a reachable shortcut without changing the draft`, async () => {
    // Each fixture has its own state directory, but the TUI's in-process draft stash is keyed by session ID.
    using draft = {
      sessionID: "ses_view",
      [Symbol.dispose]() {
        takeDraft(this.sessionID)
      },
    }
    takeDraft(draft.sessionID)
    const state = { late: false, requests: [] as string[], replies: [] }
    await using app = await createAppFixture({
      width: 120,
      height: 36,
      config: {
        animations: false,
        session: { pending_asks: item.enabled },
        ...(item.bound ? { keybinds: { "session.pending_asks": "<leader>p" } } : {}),
      },
      args: { sessionID: draft.sessionID },
      fetch: server(state, { mine: [], peer: [] }),
    })
    await app.waitForFrame(
      (value) => value.includes("My session") && app.renderer.currentFocusedRenderable instanceof TextareaRenderable,
      { maxPasses: 200 },
    )
    const prompt = app.renderer.currentFocusedRenderable as TextareaRenderable
    app.mockInput.pressKey("a")
    await app.waitForFrame(() => prompt.plainText === "a", { maxPasses: 100 })
    app.mockInput.pressKey("x", { ctrl: true })
    app.mockInput.pressKey("p")
    if (item.notice) await app.waitForFrame((value) => value.includes("No questions waiting"), { maxPasses: 100 })
    await app.renderOnce()
    expect(prompt.plainText).toBe("a")
    app.mockInput.pressKey("p")
    const frame = await app.waitForFrame(() => prompt.plainText === "ap", { maxPasses: 100 })
    expect(frame.includes("No questions waiting")).toBe(item.notice)
    expect(listShown(frame)).toBe(false)
    expect(listed(frame)).toEqual([])
  })

for (const configured of [true, false])
  test(`on: ctrl+x p ${configured ? "opens the question when ACF's config binds it" : "does nothing with the source default"}`, async () => {
    const state = { late: false, requests: [] as string[], replies: [] as { path: string; body: unknown }[] }
    await using app = await createAppFixture({
      width: 120,
      config: {
        animations: false,
        session: { pending_asks: true },
        ...(configured ? { keybinds: { "session.pending_asks": "<leader>p" } } : {}),
      },
      args: { sessionID: "ses_view" },
      fetch: server(state),
    })
    await app.waitForFrame((value) => value.includes("△ Peer work (principal)") && value.includes("mine.txt"), {
      maxPasses: 200,
    })
    app.mockInput.pressKey("x", { ctrl: true })
    app.mockInput.pressKey("p")
    if (configured) {
      const answering = await app.waitForFrame((value) => value.includes("Details not loaded"), { maxPasses: 200 })
      expect(answering).toContain("git push origin main")
      return
    }
    await Bun.sleep(150)
    const frame = await app.waitForFrame(() => true, { maxPasses: 20 })
    expect(frame).not.toContain("Details not loaded")
    expect(listed(frame)).toHaveLength(1)
  })

test("on: a reconnection re-reads the questions of every active session", async () => {
  const state = { late: false, requests: [] as string[], replies: [] }
  await using app = await createAppFixture({
    width: 120,
    config: { animations: false, session: { pending_asks: true } },
    args: { sessionID: "ses_view" },
    fetch: server(state),
  })
  await app.waitForFrame((value) => value.includes("△ Peer work (principal)"), { maxPasses: 200 })
  // A question asked while this client was disconnected: the event stream never replays it.
  state.late = true
  app.events.disconnect()
  const frame = await app.waitForFrame((value) => value.includes("late-question.txt"), { maxPasses: 200 })
  expect(listed(frame)).toHaveLength(2)
})

// The exchange-limit question as CP-ocp-103 raises it: no `save`, so the native prompt offers Allow once and Reject.
const reset = (id: string, sessionID: string) =>
  ask(id, sessionID, {
    action: "interlink_reset",
    resources: ["principal@proj:ses_view principal@proj:ses_peer"],
    metadata: {
      interlink_reset: {
        pair: ["principal@proj:ses_view", "principal@proj:ses_peer"],
        sender: "principal@proj:ses_peer",
        count: 100,
        limit: 100,
        since: 0,
        recent: [],
      },
    },
  })

async function openChosen(app: Awaited<ReturnType<typeof createAppFixture>>) {
  app.mockInput.pressKey("p", { ctrl: true })
  await app.waitForFrame((value) => value.includes("Commands") || value.includes("Search commands"), { maxPasses: 200 })
  await app.mockInput.typeText("Answer pending")
  await app.waitForFrame((value) => value.includes("Answer pending questions"), { maxPasses: 200 })
  app.mockInput.pressEnter()
}

test("on: a chosen question answered elsewhere gives the bottom back to this view's own prompt", async () => {
  const state = { late: false, requests: [] as string[], replies: [] as { path: string; body: unknown }[] }
  await using app = await createAppFixture({
    width: 120,
    config: { animations: false, session: { pending_asks: true } },
    args: { sessionID: "ses_view" },
    fetch: server(state),
  })
  await app.waitForFrame((value) => value.includes("△ Peer work (principal)") && value.includes("mine.txt"), {
    maxPasses: 200,
  })
  await openChosen(app)
  await app.waitForFrame((value) => value.includes("Details not loaded") && !value.includes("mine.txt"), {
    maxPasses: 200,
  })
  app.events.emit({
    id: "evt_peer_replied",
    created: 0,
    type: "permission.replied",
    data: { sessionID: "ses_peer", requestID: "per_peer", reply: "once" },
  })
  const frame = await app.waitForFrame((value) => !value.includes("Details not loaded") && value.includes("mine.txt"), {
    maxPasses: 200,
  })
  expect(listed(frame)).toEqual([])
  expect(state.replies).toEqual([])
})

test("on: the list does not take typing focus", async () => {
  const state = { late: false, requests: [] as string[], replies: [] }
  await using app = await createAppFixture({
    width: 120,
    config: { animations: false, session: { pending_asks: true } },
    args: { sessionID: "ses_view" },
    fetch: server(state, { mine: [] }),
  })
  await app.waitForFrame((value) => value.includes("△ Peer work (principal)"), { maxPasses: 200 })
  await app.mockInput.typeText("typed into the composer")
  const frame = await app.waitForFrame((value) => value.includes("typed into the composer"), { maxPasses: 200 })
  expect(listed(frame)).toHaveLength(1)
})

test("auto-accept: this view answers its own ordinary question and still prompts its own limit question", async () => {
  const state = { late: false, requests: [] as string[], replies: [] as { path: string; body: unknown }[] }
  await using app = await createAppFixture({
    width: 120,
    config: { animations: false, session: { pending_asks: true, permissions: "autoaccept" } },
    args: { sessionID: "ses_view" },
    fetch: server(state, {
      mine: [ask("per_mine", "ses_mine", { action: "read", resources: ["mine.txt"] }), reset("per_reset", "ses_mine")],
    }),
  })
  await app.waitFor(() => state.replies.length > 0)
  await app.waitForFrame((value) => value.includes("Reset the Interlink exchange limit"), { maxPasses: 200 })
  expect(state.replies).toEqual([
    { path: "/api/session/ses_mine/permission/per_mine/reply", body: expect.objectContaining({ decision: "once" }) },
  ])
})

test("proof 30: a limit question chosen from the list offers Allow once and Reject only", async () => {
  const state = { late: false, requests: [] as string[], replies: [] as { path: string; body: unknown }[] }
  await using app = await createAppFixture({
    width: 120,
    config: { animations: false, session: { pending_asks: true } },
    args: { sessionID: "ses_view" },
    fetch: server(state, { mine: [], peer: [reset("per_reset", "ses_peer")] }),
  })
  await app.waitForFrame((value) => value.includes("△ Peer work (principal)"), { maxPasses: 200 })
  await openChosen(app)
  const frame = await app.waitForFrame(
    (value) => value.includes("Reset the Interlink exchange limit") && value.includes("Allow once"),
    {
      maxPasses: 200,
    },
  )
  expect(frame).toContain("Reject")
  expect(frame).not.toContain("Allow always")
  expect(frame).toContain("100 of 100 exchanges")
})

function foreignPatch(resources: string[], save?: string[]) {
  const files = resources.map((path, index) => ({
    file: path,
    patch: `--- ${path}\n+++ ${path}\n@@ -1 +1 @@\n-before-${index}\n+after-${index}\n`,
  }))
  return ask("per_patch", "ses_peer", {
    action: "edit",
    resources,
    save,
    source: { type: "tool", messageID: "msg_patch", id: "call_patch" },
    metadata: { filepath: resources.join(", "), diff: files.map((file) => file.patch).join(""), files },
  })
}

async function openForeignPatch(app: Awaited<ReturnType<typeof createAppFixture>>) {
  await app.ready
  await app.waitForFrame((frame) => frame.includes("△ Peer work (principal)"), { maxPasses: 200 })
  await openChosen(app)
  return app.waitForFrame(
    (frame) => frame.includes("Details not loaded") && frame.includes("Edit first.txt") && frame.includes("Allow once"),
    { maxPasses: 200 },
  )
}

// ACF B4-02: this request is answered from the request alone. Check the drawn rows in the collapsed dock, not
// just the presenter data or a fullscreen frame (both already showed the second file when the dock clipped it).
for (const redesign of [false, true])
  test(`audit B4-02: foreign native patch consent shows every resource (${redesign ? "new" : "classic"})`, async () => {
    const state = { late: false, requests: [] as string[], replies: [] }
    await using app = await createAppFixture({
      width: 120,
      height: 35,
      config: {
        animations: false,
        session: { pending_asks: true },
        experimental: { "new-designs": redesign },
        theme: { name: redesign ? "opencode" : "opencode-classic" },
      },
      args: { sessionID: "ses_view" },
      fetch: server(state, { mine: [], peer: [foreignPatch(["first.txt", "second.txt"])] }),
    })
    const frame = await openForeignPatch(app)
    expect(frame).toContain("Also changes (diff not shown):")
    expect(frame).toContain("- second.txt")
    const diff = await app.waitForFrame((value) => value.includes("+ after-0"), { maxPasses: 100 })
    expect(diff).not.toContain("after-1")
    expect(diff).toContain("Allow once")
    expect(state.replies).toEqual([])
  })

test("audit B4-02: narrow foreign patch dock scrolls all filenames and the first diff, keeping choices fixed", async () => {
  const state = { late: false, requests: [] as string[], replies: [] as { path: string; body: unknown }[] }
  const extras = Array.from({ length: 12 }, (_, index) => `extra-${String(index).padStart(2, "0")}.txt`)
  await using app = await createAppFixture({
    width: 76,
    height: 24,
    config: { animations: false, session: { pending_asks: true }, scroll: { speed: 1 } },
    args: { sessionID: "ses_view" },
    fetch: server(state, { mine: [], peer: [foreignPatch(["first.txt", ...extras], ["project/*"])] }),
  })
  const initial = await openForeignPatch(app)
  expect(initial).not.toContain(extras.at(-1)!)
  const row = initial.split("\n").findIndex((line) => line.includes("Also changes (diff not shown):"))
  expect(row).toBeGreaterThanOrEqual(0)
  const frames = [initial]
  for (let i = 0; i < extras.length + 6 && !frames.at(-1)?.includes("+ after-0"); i++) {
    await app.mockMouse.scroll(12, row, "down")
    await app.renderOnce()
    frames.push(app.captureCharFrame())
  }
  for (const file of extras) expect(frames.some((frame) => frame.includes(`- ${file}`))).toBe(true)
  expect(frames.at(-1)).toContain("+ after-0")
  for (const frame of frames) {
    expect(frame).toContain("Edit first.txt")
    expect(frame).toContain("Allow once")
    expect(frame).toContain("Allow until restart")
    expect(frame).toContain("Always allow")
    expect(frame).toContain("Reject")
  }
  expect(state.replies).toEqual([])
  app.mockInput.pressEnter()
  await app.waitFor(() => state.replies.length > 0)
  expect(state.replies).toEqual([
    { path: "/api/session/ses_peer/permission/per_patch/reply", body: expect.objectContaining({ decision: "once" }) },
  ])
})

for (const verbosity of ["low", "high"] as const)
  test(`audit B4-02: a short collapsed dock at ${verbosity} verbosity shows four filenames at once`, async () => {
    const state = { late: false, requests: [] as string[], replies: [] }
    const files = ["first.txt", "second.txt", "third.txt", "fourth.txt"]
    await using app = await createAppFixture({
      width: 120,
      height: 18,
      config: { animations: false, session: { pending_asks: true, verbosity } },
      args: { sessionID: "ses_view" },
      fetch: server(state, { mine: [], peer: [foreignPatch(files)] }),
    })
    const frame = await openForeignPatch(app)
    expect(frame).toContain("Also changes (diff not shown):")
    for (const file of files.slice(1)) expect(frame).toContain(`- ${file}`)
    expect(frame).toContain("Allow once")
    expect(frame).toContain("Reject")
    expect(frame).not.toContain("ctrl+f minimize")
    expect(state.replies).toEqual([])
  })

// ACF L1: the native Edit permission covers the whole patch even when its tool call is loaded in this own session.
for (const verbosity of ["low", "high"] as const)
  test(`audit L1: the loaded patch lists all three files at ${verbosity} verbosity in the 18-row dock`, async () => {
    const state = { late: false, requests: [] as string[], replies: [] as { path: string; body: unknown }[] }
    const files = ["first.txt", "second.txt", "third.txt"]
    const request = { ...foreignPatch(files, files), sessionID: "ses_view" }
    const message: SessionMessageInfo = {
      type: "assistant",
      id: "msg_patch",
      agent: "build",
      model: { providerID: "provider", id: "model" },
      time: { created: 1 },
      content: [
        {
          type: "tool",
          id: "call_patch",
          name: "patch",
          time: { created: 1, ran: 1 },
          state: {
            status: "running",
            input: {
              patchText: [
                "*** Begin Patch",
                ...files.flatMap((file, index) => [`*** Update File: ${file}`, "@@", `-before-${index}`, `+after-${index}`]),
                "*** End Patch",
              ].join("\n"),
            },
            metadata: {},
          },
        },
      ],
    }
    const fallback = server(state, { mine: [], peer: [] })
    await using app = await createAppFixture({
      width: 120,
      height: 18,
      config: { animations: false, session: { verbosity } },
      args: { sessionID: "ses_view" },
      fetch: (url, requestInfo) => {
        if (url.pathname === "/api/session/ses_view/message") return json({ data: [message], cursor: {} })
        if (url.pathname === "/api/session/ses_view/permission") return json({ data: [request] })
        return fallback(url, requestInfo)
      },
    })
    const frame = await app.waitForFrame(
      (value) => value.includes("Edit first.txt") && value.includes("Allow once") && !value.includes("Details not loaded"),
      { maxPasses: 200 },
    )
    for (const file of files.slice(1)) expect(frame).toContain(`- ${file}`)
    expect(frame).toContain("Also changes (diff not shown):")
    expect(frame).toContain("Allow until restart")
    expect(frame).toContain("Always allow")
    expect(frame).toContain("Reject")
    expect(frame).not.toContain("ctrl+f minimize")
    expect(state.replies).toEqual([])
    app.mockInput.pressEnter()
    await app.waitFor(() => state.replies.length > 0, { maxPasses: 100 })
    expect(state.replies).toEqual([
      { path: "/api/session/ses_view/permission/per_patch/reply", body: expect.objectContaining({ decision: "once" }) },
    ])
  })

// B4 audit B4-01: a foreign grep shows the search scope its request carries.
test("audit B4-01: foreign native grep consent shows the request's scope", async () => {
  const state = { late: false, requests: [] as string[], replies: [] as { path: string; body: unknown }[] }
  await using app = await createAppFixture({
    width: 120,
    height: 35,
    config: { animations: false, session: { pending_asks: true } },
    args: { sessionID: "ses_view" },
    fetch: server(state, {
      mine: [],
      peer: [
        ask("per_grep", "ses_peer", {
          action: "grep",
          resources: ["needle"],
          source: { type: "tool", messageID: "msg_grep", id: "call_grep" },
          metadata: { root: ".", path: "private-root", include: "*.case", literal: true },
        }),
      ],
    }),
  })
  await app.ready
  await app.waitForFrame((frame) => frame.includes("△ Peer work (principal)"), { maxPasses: 200 })
  await openChosen(app)
  const frame = await app.waitForFrame(
    (frame) => frame.includes("Details not loaded") && frame.includes("Pattern: needle"),
    { maxPasses: 200 },
  )
  expect(frame).toContain("path: private-root")
  expect(frame).toContain("include: *.case")
})

// Questions (forms) in the notice banner. A form row starts with "? ", names its place and continues after " · ";
// the tab strip's own "?" (a tab waiting on a question) and the in-view form's question text are not rows.
const questionRows = (frame: string) => frame.split("\n").filter((line) => /\? (My |Peer ).* · /.test(line))
const QUESTION = "Which environment should it go to?"

/** The server's announcement of a form, as `form()` builds it (the event feed's form type is its own). */
function announced(
  created: number,
  input: { id: string; sessionID: string; title?: string },
): Parameters<ReturnType<typeof createEventStream>["emit"]>[0] {
  return {
    id: `evt_${input.id}`,
    created,
    type: "form.created",
    location: { directory: "/tmp/asks" },
    data: {
      form: {
        id: input.id,
        sessionID: input.sessionID,
        title: input.title ?? "Questions",
        fields: [{ key: "q0", type: "string", title: "Deploy target", description: QUESTION }],
      },
    },
  }
}

test("notice banner: a question waiting in another session shows a row", async () => {
  const state = { late: false, requests: [] as string[], replies: [] }
  await using app = await createAppFixture({
    width: 120,
    config: { animations: false, session: { pending_asks: true } },
    args: { sessionID: "ses_view" },
    fetch: server(state, { peer: [], forms: { ses_peer: [form("frm_peer", "ses_peer")] } }),
  })
  const frame = await app.waitForFrame((value) => questionRows(value).length > 0 && value.includes("mine.txt"), {
    maxPasses: 200,
  })
  expect(questionRows(frame)).toHaveLength(1)
  expect(questionRows(frame)[0]).toContain("? Peer work (principal) · Questions: Deploy target")
  // The view's own child's permission is still this view's prompt, not a row.
  expect(listed(frame)).toEqual([])
})

test("notice banner: a question in this view's own family is shown by the view, not as a row", async () => {
  const state = { late: false, requests: [] as string[], replies: [] }
  await using app = await createAppFixture({
    width: 120,
    config: { animations: false, session: { pending_asks: true } },
    args: { sessionID: "ses_view" },
    fetch: server(state, { mine: [], forms: { ses_mine: [form("frm_mine", "ses_mine")] } }),
  })
  // The control: the other session's permission is a row; the child's question is the view's own form.
  const frame = await app.waitForFrame(
    (value) => value.includes("△ Peer work (principal)") && value.includes(QUESTION),
    { maxPasses: 200 },
  )
  expect(questionRows(frame)).toEqual([])
  expect(listed(frame)).toHaveLength(1)
})

test("notice banner: with no questions elsewhere, no question row", async () => {
  const state = { late: false, requests: [] as string[], replies: [] }
  await using app = await createAppFixture({
    width: 120,
    config: { animations: false, session: { pending_asks: true } },
    args: { sessionID: "ses_view" },
    fetch: server(state),
  })
  const frame = await app.waitForFrame((value) => value.includes("△ Peer work (principal)"), { maxPasses: 200 })
  expect(questionRows(frame)).toEqual([])
  expect(listed(frame)).toHaveLength(1)
})

// Off, the application reads no other session's questions; a question announced by event still reaches the client,
// so only the switch keeps it out of the notice banner. On is the control. The server lists the question from the
// moment it is announced, as a real one does.
for (const on of [true, false])
  test(`notice banner: pending_asks ${on ? "on lists" : "off gives no row for"} a question the client holds`, async () => {
    const state = { late: false, requests: [] as string[], replies: [] }
    const forms: Record<string, FormInfo[]> = {}
    await using app = await createAppFixture({
      width: 120,
      config: { animations: false, ...(on ? { session: { pending_asks: true } } : {}) },
      args: { sessionID: "ses_view" },
      fetch: server(state, { peer: [], forms }),
    })
    await app.waitForFrame((value) => value.includes("mine.txt"), { maxPasses: 200 })
    forms.ses_peer = [form("frm_peer", "ses_peer")]
    app.events.emit(announced(1, { id: "frm_peer", sessionID: "ses_peer" }))
    if (on) {
      const frame = await app.waitForFrame((value) => questionRows(value).length > 0, { maxPasses: 200 })
      expect(questionRows(frame)[0]).toContain("Questions: Deploy target")
      return
    }
    await Bun.sleep(500)
    const frame = await app.waitForFrame((value) => value.includes("mine.txt"), { maxPasses: 200 })
    expect(questionRows(frame)).toEqual([])
  })

// A subagent's question is answered in its family's root view, so its row opens the root, in that root's tab: a new
// tab the first time, the same tab again after.
test("notice banner: choosing a question row opens the asking session's root, opening or focusing its tab", async () => {
  const state = { late: false, requests: [] as string[], replies: [] }
  await using app = await createAppFixture({
    width: 120,
    height: 40,
    config: { animations: false, session: { pending_asks: true } },
    args: { sessionID: "ses_view" },
    fetch: server(state, {
      mine: [],
      peer: [],
      forms: { ses_peer_child: [form("frm_peer_child", "ses_peer_child")] },
    }),
  })
  const choose = async () => {
    await app.waitForFrame((value) => questionRows(value).some((line) => line.includes("Peer work › Peer child")), {
      maxPasses: 200,
    })
    await clickShown(app, shownAt(["? ", "Peer work › Peer child"], "Peer work", 1))
  }
  // The tab strip is the frame's first line.
  const strip = (frame: string) => frame.split("\n")[0] ?? ""
  await choose()
  // Only the peer family's root view shows the child's question; the child's own view shows none.
  const opened = await app.waitForFrame(
    (value) => value.includes(QUESTION) && questionRows(value).length === 0 && strip(value).includes("Peer work"),
    { maxPasses: 200 },
  )
  // Back to this view's tab: the row is there again; choosing it focuses the peer's tab rather than adding one.
  expect(strip(opened)).toContain("My session")
  await clickShown(app, (lines) =>
    lines[0]?.includes("My session") ? { x: lines[0].indexOf("My session") + 1, y: 0 } : undefined,
  )
  await choose()
  const again = await app.waitForFrame(
    (value) => value.includes(QUESTION) && questionRows(value).length === 0 && strip(value).includes("Peer work"),
    { maxPasses: 200 },
  )
  expect(strip(again).split("Peer work").length - 1).toBe(1)
  expect(strip(again).split("My session").length - 1).toBe(1)
})

test("notice banner: permission rows come first and the count covers question rows", async () => {
  const state = { late: false, requests: [] as string[], replies: [] }
  await using app = await createAppFixture({
    width: 120,
    config: { animations: false, session: { pending_asks: true } },
    args: { sessionID: "ses_view" },
    fetch: server(state, {
      mine: [],
      peer: ["one.txt", "two.txt", "three.txt"].map((file, index) =>
        ask(`per_peer_${index}`, "ses_peer", { action: "read", resources: [file] }),
      ),
      forms: { ses_peer: [form("frm_peer", "ses_peer")] },
    }),
  })
  const frame = await app.waitForFrame((value) => listed(value).length === 3 && value.includes("+1 more"), {
    maxPasses: 200,
  })
  expect(questionRows(frame)).toEqual([])
})

test("notice banner: a location's global form is the view's own, never a row", async () => {
  const state = { late: false, requests: [] as string[], replies: [] }
  const forms: Record<string, FormInfo[]> = {}
  await using app = await createAppFixture({
    width: 120,
    config: { animations: false, session: { pending_asks: true } },
    args: { sessionID: "ses_view" },
    fetch: server(state, { mine: [], forms }),
  })
  await app.waitForFrame((value) => value.includes("△ Peer work (principal)"), { maxPasses: 200 })
  app.events.emit(announced(1, { id: "frm_global", sessionID: "global", title: "Global sign-in" }))
  forms.ses_peer = [form("frm_peer", "ses_peer")]
  app.events.emit(announced(2, { id: "frm_peer", sessionID: "ses_peer" }))
  // The global form shows in this view, as before; the other session's question is the one row.
  const frame = await app.waitForFrame((value) => value.includes("Global sign-in") && questionRows(value).length > 0, {
    maxPasses: 200,
  })
  expect(questionRows(frame)).toHaveLength(1)
  expect(frame).not.toContain("? global")
})
// The pending-asks command reads the questions the notice banner lists: a question waiting elsewhere is no empty
// list, and as the only entry it opens its family's root view at once, as its row does. Nothing pending anywhere
// still gives the notice (the empty pending-asks chord test).
test("notice banner: the pending-asks command opens a question waiting elsewhere, its only entry, at the root", async () => {
  const state = { late: false, requests: [] as string[], replies: [] }
  await using app = await createAppFixture({
    width: 120,
    height: 40,
    config: { animations: false, session: { pending_asks: true } },
    args: { sessionID: "ses_view" },
    fetch: server(state, {
      mine: [],
      peer: [],
      forms: { ses_peer_child: [form("frm_peer_child", "ses_peer_child")] },
    }),
  })
  await app.waitForFrame((value) => questionRows(value).length === 1 && !value.includes(QUESTION), { maxPasses: 200 })
  await openChosen(app)
  // Only the peer family's root view shows the child's question; this view's tab strip gains that root's tab.
  const frame = await app.waitForFrame(
    (value) =>
      value.includes(QUESTION) &&
      questionRows(value).length === 0 &&
      (value.split("\n")[0] ?? "").includes("Peer work"),
    { maxPasses: 200 },
  )
  expect(frame).not.toContain("No questions waiting")
  expect(listShown(frame)).toBe(false)
  expect(state.replies).toEqual([])
})

// Past the notice banner's three rows a question is still reachable: the command lists every entry, permissions first,
// and choosing the question opens its session.
test("notice banner: the pending-asks command lists questions after permissions, and opens one past the banner's rows", async () => {
  const state = { late: false, requests: [] as string[], replies: [] as { path: string; body: unknown }[] }
  await using app = await createAppFixture({
    width: 120,
    height: 40,
    config: { animations: false, session: { pending_asks: true } },
    args: { sessionID: "ses_view" },
    fetch: server(state, {
      mine: [],
      peer: ["one.txt", "two.txt", "three.txt"].map((file, index) =>
        ask(`per_peer_${index}`, "ses_peer", { action: "read", resources: [file] }),
      ),
      forms: { ses_peer_child: [form("frm_peer_child", "ses_peer_child")] },
    }),
  })
  await app.waitForFrame((value) => listed(value).length === 3 && value.includes("+1 more"), { maxPasses: 200 })
  await openChosen(app)
  const dialog = await app.waitForFrame((value) => listShown(value) && value.includes("? Questions: Deploy target"), {
    maxPasses: 200,
  })
  const lines = listLines(dialog)
  // The question leads its entry with its mark, and where it waits is on the line below.
  const question = lines.findIndex((line) => line.startsWith("? Questions: Deploy target"))
  expect(question).toBeGreaterThan(-1)
  expect(lines[question + 1]).toContain("Peer work › Peer child")
  for (const file of ["one.txt", "two.txt", "three.txt"]) {
    const entry = lines.findIndex((line) => line.startsWith("△ ") && line.includes(file))
    expect(entry).toBeGreaterThan(-1)
    expect(entry).toBeLessThan(question)
  }
  // The fourth entry, below the three permissions.
  for (const _ of [1, 2, 3]) {
    app.mockInput.pressArrow("down")
    await Bun.sleep(30)
  }
  app.mockInput.pressEnter()
  // The peer family's root view opens in a new tab (where its own permission requests are prompted first); answering
  // a permission in place instead would leave the tab strip as it was.
  await app.waitForFrame((value) => !listShown(value) && (value.split("\n")[0] ?? "").includes("Peer work"), {
    maxPasses: 200,
  })
  expect(state.replies).toEqual([])
})

// Review M1/M2 (asks-questions): a question asked three levels down, whose middle ancestor's info can be held in
// flight. The notice banner then shows the row with the cached walk's provisional place, and choosing it must still
// open the family's root, where the native form is shown.
const deepConfig = {
  animations: false,
  session: { pending_asks: true },
  keybinds: { "session.pending_asks": "f7" },
}
const DEEP = { viewer: "ses_viewer", root: "ses_farroot", middle: "ses_middlenode", asker: "ses_askingnode" }
const DEEP_QUESTION = "Which day should the appeal be filed?"
const OTHER_QUESTION = "Which other thing?"
/** CP-ocp-123 audit MUST-1: the question on a waiting User Task's form. */
const WAIT_QUESTION = "Which exhibits are missing?"
/** CP-ocp-123 T40: a top-level session that asks a permission or sent a User Task. */
const ASKING = "ses_askingroot"
const deepRows = (frame: string) => frame.split("\n").filter((line) => line.includes("? ") && line.includes(" · "))

/**
 * Clicks the text `locate` finds on the current frame, once that point is on a live renderable, and checks that the
 * release reached it. A frame shows a row that the next update may already have rebuilt, and a row not drawn since takes
 * no click; a click on such a point would reach nothing and its test would only time out later.
 */
async function clickShown(
  app: Awaited<ReturnType<typeof createAppFixture>>,
  locate: (lines: readonly string[]) => { x: number; y: number } | undefined,
) {
  const found: { point?: { x: number; y: number }; target?: Renderable } = {}
  await app.waitForFrame(
    (frame) => {
      found.point = locate(frame.split("\n"))
      const node = found.point && Renderable.renderablesByNumber.get(app.renderer.hitTest(found.point.x, found.point.y))
      found.target = node && !node.isDestroyed ? node : undefined
      return found.target !== undefined
    },
    { maxPasses: 120 },
  )
  const target = found.target!
  const process = target.processMouseEvent
  const released: string[] = []
  target.processMouseEvent = function (event: Parameters<Renderable["processMouseEvent"]>[0]) {
    if (event.type === "up") released.push(event.type)
    return process.call(this, event)
  }
  try {
    await app.mockMouse.click(found.point!.x, found.point!.y)
  } finally {
    target.processMouseEvent = process
  }
  expect(released).toEqual(["up"])
}

/** The point to click on the first line holding every fragment: just inside the given one, or the line's question. */
const shownAt =
  (fragments: readonly string[], at = "? ", offset = 2) =>
  (lines: readonly string[]) => {
    const y = lines.findIndex((line) => fragments.every((fragment) => line.includes(fragment)))
    return y < 0 ? undefined : { x: lines[y]!.indexOf(at) + offset, y }
  }

function deepFamily(
  input: {
    held?: boolean
    long?: boolean
    headers?: readonly string[]
    // Another family's question: in a top-level session, or ("held") two levels down, its middle's read held too.
    other?: boolean | "held"
    // The middle ancestor's first read answers 500; later reads answer.
    failOnce?: boolean
    // The middle ancestor's parent is the asking session: the ancestry loops and reaches no root.
    cycle?: boolean
    // ACF CP-ocp-123 T40: a top-level session with a permission request (a △ row), and an open User Task (a ◇ row).
    ask?: boolean
    // "own": the task is the viewer's own, in its bubble, so choosing it keeps the view open.
    task?: boolean | "own"
    // CP-ocp-123 audit MUST-1: the asking root's task waits on its form, which the root's form list holds.
    waitingForm?: boolean
  } = {},
) {
  const failing = { left: input.failOnce ? 1 : 0 }
  const releaseOther = Promise.withResolvers<void>()
  const holdingOther = Promise.withResolvers<void>()
  const otherAsker = input.other === "held" ? "ses_otherask" : "ses_otherroot"
  const release = Promise.withResolvers<void>()
  const holding = Promise.withResolvers<void>()
  const requests: string[] = []
  const replies: string[] = []
  const long = (title: string) => (input.long ? `${title} for the quarterly report and its review` : title)
  const session = (id: string, title: string, parentID?: string) => ({
    ...info(id, title, parentID ? { parentID, agent: "build" } : { agent: "build" }),
    location: { directory },
  })
  const sessions = [
    session(DEEP.viewer, "Viewer work"),
    session(DEEP.root, long("Remote root")),
    session(DEEP.middle, long("Middle work"), input.cycle ? DEEP.asker : DEEP.root),
    session(DEEP.asker, long("Asking child"), DEEP.middle),
    ...(input.other ? [session("ses_otherroot", "Other root")] : []),
    ...(input.other === "held"
      ? [session("ses_othermid", "Other middle", "ses_otherroot"), session(otherAsker, "Other asking", "ses_othermid")]
      : []),
    ...(input.ask || input.task === true || input.waitingForm ? [session(ASKING, "Asking root")] : []),
  ]
  const forms = (input.headers ?? ["Decide the filing date"]).map((header, index) => ({
    id: `frm_deep_${index}`,
    sessionID: DEEP.asker,
    title: "Questions",
    fields: [{ key: "q0", type: "string", title: header, description: DEEP_QUESTION }],
  }))
  const other = [
    {
      ...forms[0]!,
      id: "frm_other",
      sessionID: otherAsker,
      fields: [{ key: "q0", type: "string", title: "Other header", description: OTHER_QUESTION }],
    },
  ]
  const waiting = {
    id: "frm_t40_wait",
    sessionID: ASKING,
    title: "Review the exhibit list",
    metadata: { kind: "question", user_task: "msg_t40_task" },
    fields: [
      { key: "answer", type: "string", title: "Review the exhibit list", description: WAIT_QUESTION, required: true },
    ],
  }
  const fetch = async (url: URL, request: Request) => {
    const route = url.pathname
    if (route === "/api/session/active")
      return json({
        data: {
          [DEEP.asker]: { type: "running" },
          ...(input.other ? { [otherAsker]: { type: "running" } } : {}),
          ...(input.ask || input.waitingForm ? { [ASKING]: { type: "running" } } : {}),
        },
      })
    if (route === "/api/experimental/interlink/user-tasks")
      return json({
        enabled: input.task !== undefined && input.task !== false,
        tasks: input.task
          ? [
              {
                id: "msg_t40_task",
                sessionID: input.task === "own" ? DEEP.viewer : ASKING,
                projectID: "proj_test",
                title: input.task === "own" ? "Viewer work" : "Asking root",
                messageID: "msg_t40_call",
                subject: "Review the exhibit list",
                created: Date.now(),
                ...(input.waitingForm ? { waiting: true } : {}),
              },
            ]
          : [],
      })
    if (route === "/api/session" && url.searchParams.has("parentID"))
      return json({ data: sessions.filter((item) => item.parentID === url.searchParams.get("parentID")), cursor: {} })
    if (request.method === "POST" && /\/(reply|cancel)$/.test(route)) {
      replies.push(route)
      return new Response(null, { status: 204 })
    }
    const match = /^\/api\/session\/(ses_[^/]+)(?:\/([^/]+))?$/.exec(route)
    if (!match) return undefined
    requests.push(route)
    const found = sessions.find((item) => item.id === match[1])
    if (!found) return undefined
    if (!match[2]) {
      if (found.id === DEEP.middle && input.held) {
        holding.resolve()
        await release.promise
      }
      if (found.id === "ses_othermid" && input.other === "held") {
        holdingOther.resolve()
        await releaseOther.promise
      }
      if (found.id === DEEP.middle && failing.left > 0) {
        failing.left--
        return json({ name: "InternalServerError", data: { message: "Ancestor unavailable" } }, { status: 500 })
      }
      return json({ data: found })
    }
    if (match[2] === "message") return json({ data: [], cursor: {} })
    if (match[2] === "permission")
      return json({
        data: found.id === ASKING && input.ask ? [ask("per_t40", ASKING, { resources: ["npm publish"] })] : [],
      })
    if (match[2] === "inbox") return json({ data: [] })
    if (match[2] === "form")
      return json({
        data:
          found.id === DEEP.asker
            ? forms
            : found.id === otherAsker
              ? other
              : found.id === ASKING && input.waitingForm
                ? [waiting]
                : [],
      })
  }
  return { fetch, requests, replies, release, holding, releaseOther, holdingOther }
}

for (const action of ["banner", "command"] as const)
  test(`notice banner: a question whose family is still loading opens its root by the ${action}`, async () => {
    const fake = deepFamily({ held: true })
    await using app = await createAppFixture({
      width: 125,
      height: 35,
      args: { sessionID: DEEP.viewer },
      config: deepConfig,
      fetch: fake.fetch,
    })
    try {
      await app.ready
      await fake.holding.promise
      // The row shows while the middle ancestor's info is in flight: the cached walk places it there.
      const shown = await app.waitForFrame(
        (value) => deepRows(value).some((line) => line.includes(DEEP.middle) && line.includes("Decide the filing")),
        { maxPasses: 180 },
      )
      expect(shown).not.toContain(DEEP_QUESTION)
      if (action === "command") app.mockInput.pressKey("F7")
      if (action === "banner") await clickShown(app, shownAt(["? ", DEEP.middle]))
      // Nothing opens the middle subagent while its info is held; the selection waits for it.
      await Bun.sleep(300)
      expect(fake.requests).not.toContain(`/api/session/${DEEP.middle}/message`)
      fake.release.resolve()
      const landed = await app.waitForFrame(
        (value) => value.includes(DEEP_QUESTION) && deepRows(value).length === 0 && value.includes("Remote root"),
        {
          maxPasses: 120,
        },
      )
      expect(landed).toContain("Remote root")
      expect(fake.requests).not.toContain(`/api/session/${DEEP.middle}/message`)
      expect(fake.replies).toEqual([])
    } finally {
      fake.release.resolve()
    }
  })

test("notice banner: with the family loaded, choosing its row opens the root and its form (control)", async () => {
  const fake = deepFamily()
  await using app = await createAppFixture({
    width: 125,
    height: 35,
    args: { sessionID: DEEP.viewer },
    config: deepConfig,
    fetch: fake.fetch,
  })
  await app.ready
  await app.waitForFrame(
    (value) => deepRows(value).some((line) => line.includes("Remote root") && line.includes("Middle work")),
    { maxPasses: 180 },
  )
  await clickShown(app, shownAt(["? ", "Remote root"]))
  const landed = await app.waitForFrame(
    (value) => value.includes(DEEP_QUESTION) && deepRows(value).length === 0 && value.includes("Remote root"),
    {
      maxPasses: 120,
    },
  )
  expect(landed).toContain("Remote root")
})

// A question row is keyed by its form's ID: an update that rebuilds the banner's entries between two frames keeps the
// row a press started on, so the release on it still opens the question. (Rows keyed by their entries were rebuilt, and
// the release landed on a row not yet drawn, which takes no click.)
test("notice banner: a question row pressed on screen still opens it when an update rebuilds the banner before the release", async () => {
  const fake = deepFamily()
  await using app = await createAppFixture({
    width: 125,
    height: 35,
    args: { sessionID: DEEP.viewer },
    config: deepConfig,
    fetch: fake.fetch,
  })
  await app.ready
  await app.waitForFrame(
    (value) => deepRows(value).some((line) => line.includes("Remote root") && line.includes("Decide the filing")),
    { maxPasses: 180 },
  )
  await app.waitForVisualIdle()
  const point = shownAt(["? ", "Decide the filing"])(app.captureCharFrame().split("\n"))!
  const banner = app.renderer.root.findDescendantById("session.pending_asks")!
  const entries = () => banner.getChildren()[0]!.getChildren().length
  const before = entries()
  await app.mockMouse.pressDown(point.x, point.y)
  // No frame is drawn between the update and the release: rendering is held for that span only.
  const renderer: { requestRender: () => void } = app.renderer
  const requestRender = renderer.requestRender
  renderer.requestRender = () => {}
  try {
    app.events.emit({
      id: "evt_late_question",
      created: 3,
      location: { directory },
      type: "form.created",
      data: {
        form: {
          id: "frm_deep_late",
          sessionID: DEEP.asker,
          title: "Questions",
          fields: [{ key: "q0", type: "string", title: "Approve backup scope", description: DEEP_QUESTION }],
        },
      },
    } as Parameters<typeof app.events.emit>[0])
    for (let tick = 0; tick < 20_000 && entries() <= before; tick++) await new Promise((done) => setImmediate(done))
    expect(entries()).toBeGreaterThan(before)
    await app.mockMouse.release(point.x, point.y)
  } finally {
    renderer.requestRender = requestRender
  }
  app.renderer.requestRender()
  const landed = await app.waitForFrame(
    (value) => value.includes(DEEP_QUESTION) && deepRows(value).length === 0 && value.includes("Remote root"),
    {
      maxPasses: 120,
    },
  )
  expect(landed).toContain("Remote root")
})

test("notice banner: a dialog opened while the family loads opens the root once it has loaded", async () => {
  const fake = deepFamily({ held: true, headers: ["Decide the filing date", "Approve backup scope"] })
  await using app = await createAppFixture({
    width: 125,
    height: 35,
    args: { sessionID: DEEP.viewer },
    config: deepConfig,
    fetch: fake.fetch,
  })
  try {
    await app.ready
    await fake.holding.promise
    await app.waitForFrame((value) => deepRows(value).some((line) => line.includes(DEEP.middle)), { maxPasses: 180 })
    app.mockInput.pressKey("F7")
    await app.waitForFrame(listShown, { maxPasses: 120 })
    fake.release.resolve()
    await app.waitForFrame(
      (value) => listShown(value) && deepRows(value).some((line) => line.includes("Remote root")),
      { maxPasses: 120 },
    )
    app.mockInput.pressEnter()
    const landed = await app.waitForFrame(
      (value) => !listShown(value) && value.includes(DEEP_QUESTION) && value.includes("Remote root"),
      { maxPasses: 120 },
    )
    expect(landed).toContain("Remote root")
    expect(fake.requests).not.toContain(`/api/session/${DEEP.middle}/message`)
  } finally {
    fake.release.resolve()
  }
})

test("notice banner: the command's dialog shows what each question asks under one long breadcrumb, at 80 columns", async () => {
  // Four questions: the banner shows three and "+1 more"; the fourth is reached only through the dialog.
  const headers = ["Decide the filing date", "Approve backup scope", "Name the exhibit", "Pick the reviewer"]
  const fake = deepFamily({ long: true, headers })
  await using app = await createAppFixture({
    width: 80,
    height: 35,
    args: { sessionID: DEEP.viewer },
    config: deepConfig,
    fetch: fake.fetch,
  })
  await app.ready
  await app.waitForFrame((value) => value.includes("+1 more"), { maxPasses: 200 })
  app.mockInput.pressKey("F7")
  const dialog = await app.waitForFrame(listShown, { maxPasses: 120 })
  const entries = dialog.split("\n").filter((line) => line.includes("? Questions: "))
  expect(entries).toHaveLength(headers.length)
  for (const header of headers) expect(entries.some((line) => line.includes(header))).toBe(true)
})

test("notice banner: only the latest choice opens, should an earlier one's family load after it", async () => {
  const fake = deepFamily({ held: true, other: true })
  await using app = await createAppFixture({
    width: 125,
    height: 35,
    args: { sessionID: DEEP.viewer },
    config: deepConfig,
    fetch: fake.fetch,
  })
  try {
    await app.ready
    await fake.holding.promise
    await app.waitForFrame(
      (value) =>
        deepRows(value).some((line) => line.includes(DEEP.middle)) &&
        deepRows(value).some((line) => line.includes("Other root")),
      { maxPasses: 180 },
    )
    // First the question whose family is held, then the other one, which opens at once.
    await clickShown(app, shownAt(["? ", DEEP.middle]))
    await clickShown(app, shownAt(["? ", "Other root"]))
    await app.waitForFrame((value) => value.includes(OTHER_QUESTION), { maxPasses: 120 })
    fake.release.resolve()
    await app.waitFor(() => fake.requests.includes(`/api/session/${DEEP.root}`), { maxPasses: 120 })
    await Bun.sleep(300)
    const after = app.captureCharFrame()
    expect(after).toContain(OTHER_QUESTION)
    expect(after).not.toContain(DEEP_QUESTION)
  } finally {
    fake.release.resolve()
  }
})

// Review M1a (asks-questions): the view's notice banner and its command share one opener, so a later choice made in
// either wins over an earlier one still waiting; and leaving the view drops a choice still waiting, so it cannot take
// the window back when its family loads.
// Both families are held, and the earlier choice's family loads first: only the later choice, made by the command,
// opens.
test("notice banner: a question chosen by the command after one chosen in the banner wins over it", async () => {
  const fake = deepFamily({ held: true, other: "held" })
  await using app = await createAppFixture({
    width: 125,
    height: 35,
    args: { sessionID: DEEP.viewer },
    config: deepConfig,
    fetch: fake.fetch,
  })
  try {
    await app.ready
    await Promise.all([fake.holding.promise, fake.holdingOther.promise])
    await app.waitForFrame(
      (value) =>
        deepRows(value).some((line) => line.includes(DEEP.middle)) &&
        deepRows(value).some((line) => line.includes("ses_othermid")),
      { maxPasses: 180 },
    )
    await clickShown(app, shownAt(["? ", DEEP.middle]))
    app.mockInput.pressKey("F7")
    await app.waitForFrame((value) => listShown(value) && value.includes("? Questions: Other header"), {
      maxPasses: 120,
    })
    await clickShown(app, shownAt(["? Questions: Other header"], "? Questions:", 4))
    await app.waitForFrame((value) => !listShown(value), { maxPasses: 120 })
    fake.release.resolve()
    await app.waitFor(() => fake.requests.includes(`/api/session/${DEEP.root}`), { maxPasses: 120 })
    await Bun.sleep(300)
    const between = app.captureCharFrame()
    expect(between).not.toContain(DEEP_QUESTION)
    expect(fake.requests).not.toContain(`/api/session/${DEEP.root}/message`)
    fake.releaseOther.resolve()
    const landed = await app.waitForFrame((value) => value.includes(OTHER_QUESTION) && value.includes("Other root"), {
      maxPasses: 120,
    })
    expect(landed).toContain("Other root")
    expect(fake.requests).not.toContain(`/api/session/${DEEP.root}/message`)
  } finally {
    fake.release.resolve()
    fake.releaseOther.resolve()
  }
})

test("notice banner: a question chosen in a view that is left before its family loads does not open", async () => {
  const fake = deepFamily({ held: true })
  await using app = await createAppFixture({
    width: 125,
    height: 35,
    args: { sessionID: DEEP.viewer },
    config: deepConfig,
    fetch: fake.fetch,
  })
  try {
    await app.ready
    await fake.holding.promise
    await app.waitForFrame((value) => deepRows(value).some((line) => line.includes(DEEP.middle)), { maxPasses: 180 })
    await clickShown(app, shownAt(["? ", DEEP.middle]))
    app.mockInput.pressKey("p", { ctrl: true })
    await app.waitForFrame((value) => value.includes("Commands"), { maxPasses: 120 })
    await app.mockInput.typeText("New session")
    await app.waitForFrame((value) => value.includes("New session"), { maxPasses: 120 })
    app.mockInput.pressEnter()
    await app.waitForFrame((value) => value.includes("Ask anything") && !value.includes("Commands"), { maxPasses: 120 })
    fake.release.resolve()
    await app.waitFor(() => fake.requests.includes(`/api/session/${DEEP.root}`), { maxPasses: 120 })
    await Bun.sleep(300)
    expect(app.captureCharFrame()).not.toContain(DEEP_QUESTION)
    expect(fake.requests).not.toContain(`/api/session/${DEEP.root}/message`)
  } finally {
    fake.release.resolve()
  }
})

// Review M1b (asks-questions): with no root to open, the view stays where it is and says so; choosing the question
// again tries again.
test("notice banner: a question whose ancestor cannot be read stays put and says so, and opens when chosen again", async () => {
  const fake = deepFamily({ held: true, failOnce: true })
  await using app = await createAppFixture({
    width: 125,
    height: 35,
    args: { sessionID: DEEP.viewer },
    config: deepConfig,
    fetch: fake.fetch,
  })
  try {
    await app.ready
    await fake.holding.promise
    await app.waitForFrame((value) => deepRows(value).some((line) => line.includes(DEEP.middle)), { maxPasses: 180 })
    await clickShown(app, shownAt(["? ", DEEP.middle]))
    fake.release.resolve()
    const failed = await app.waitForFrame((value) => value.includes("Couldn't open this question's session"), {
      maxPasses: 120,
    })
    expect(failed).toContain("Viewer work")
    expect(failed).not.toContain(DEEP_QUESTION)
    for (const id of [DEEP.asker, DEEP.middle, DEEP.root])
      expect(fake.requests).not.toContain(`/api/session/${id}/message`)
    app.mockInput.pressKey("F7")
    const landed = await app.waitForFrame(
      (value) => value.includes(DEEP_QUESTION) && deepRows(value).length === 0 && value.includes("Remote root"),
      {
        maxPasses: 120,
      },
    )
    expect(landed).toContain("Remote root")
  } finally {
    fake.release.resolve()
  }
})

test("notice banner: a question whose ancestry loops opens nothing and says so", async () => {
  const fake = deepFamily({ cycle: true })
  await using app = await createAppFixture({
    width: 125,
    height: 35,
    args: { sessionID: DEEP.viewer },
    config: deepConfig,
    fetch: fake.fetch,
  })
  await app.ready
  await app.waitForFrame((value) => deepRows(value).some((line) => line.includes("Decide the filing")), {
    maxPasses: 180,
  })
  app.mockInput.pressKey("F7")
  const failed = await app.waitForFrame((value) => value.includes("Couldn't open this question's session"), {
    maxPasses: 120,
  })
  expect(failed).toContain("Viewer work")
  expect(failed).not.toContain(DEEP_QUESTION)
  for (const id of [DEEP.asker, DEEP.middle]) expect(fake.requests).not.toContain(`/api/session/${id}/message`)
})

// Review M3 (asks-questions): a question announced while its session's form list is being read stays listed when the
// older snapshot arrives without it, and the command opens it rather than saying nothing is waiting.
for (const flavour of ["older", "fresh"] as const)
  test(`notice banner: a question created during its list read stays after the ${flavour} snapshot`, async () => {
    const release = Promise.withResolvers<void>()
    const holding = Promise.withResolvers<void>()
    const asked = {
      id: "frm_during",
      sessionID: DEEP.root,
      title: "Questions",
      fields: [{ key: "q0", type: "string" as const, title: "Decide the filing date", description: DEEP_QUESTION }],
    }
    const session = (id: string, title: string) => ({ ...info(id, title, { agent: "build" }), location: { directory } })
    const sessions = [session(DEEP.viewer, "Viewer work"), session(DEEP.root, "Remote root")]
    const reads = { count: 0 }
    const fetch = async (url: URL) => {
      const route = url.pathname
      if (route === "/api/session/active") return json({ data: { [DEEP.root]: { type: "running" } } })
      if (route === "/api/session" && url.searchParams.has("parentID")) return json({ data: [], cursor: {} })
      const match = /^\/api\/session\/(ses_[^/]+)(?:\/([^/]+))?$/.exec(route)
      const found = match && sessions.find((item) => item.id === match[1])
      if (!found) return undefined
      if (!match![2]) return json({ data: found })
      if (match![2] === "message") return json({ data: [], cursor: {} })
      if (match![2] === "permission" || match![2] === "inbox") return json({ data: [] })
      if (match![2] !== "form" || found.id !== DEEP.root) return json({ data: [] })
      if (++reads.count > 1) return json({ data: [asked] })
      holding.resolve()
      await release.promise
      return json({ data: flavour === "fresh" ? [asked] : [] })
    }
    await using app = await createAppFixture({
      width: 120,
      height: 35,
      args: { sessionID: DEEP.viewer },
      config: deepConfig,
      fetch,
    })
    try {
      await app.ready
      await holding.promise
      // Typed as the event feed's own (a plain literal widens its IDs and field kinds).
      app.events.emit({
        ...announced(2, { id: asked.id, sessionID: asked.sessionID }),
        location: { directory },
        data: { form: asked },
      } as Parameters<typeof app.events.emit>[0])
      await app.waitForFrame((value) => deepRows(value).some((line) => line.includes("Decide the filing")), {
        maxPasses: 120,
      })
      release.resolve()
      await Bun.sleep(350)
      expect(deepRows(app.captureCharFrame()).some((line) => line.includes("Decide the filing"))).toBe(true)
      app.mockInput.pressKey("F7")
      const after = await app.waitForFrame(
        (value) => value.includes(DEEP_QUESTION) || value.includes("No questions waiting"),
        { maxPasses: 120 },
      )
      expect(after).toContain(DEEP_QUESTION)
      expect(after).not.toContain("No questions waiting")
    } finally {
      release.resolve()
    }
  })

// ACF CP-ocp-123 T40: the one User Tasks list. A selection waits on the view's one opener, not on the dialog, and every
// newer explicit choice in the view wins over it; the command reaches the list wherever either kind is offered.
const needsConfig = { ...deepConfig, keybinds: { ...deepConfig.keybinds, "session.user_tasks": "f8" } }

test("T40: a question chosen in the User Tasks list while its family loads opens once the list has closed", async () => {
  const fake = deepFamily({ held: true, headers: ["Decide the filing date", "Approve backup scope"] })
  await using app = await createAppFixture({
    width: 125,
    height: 35,
    args: { sessionID: DEEP.viewer },
    config: needsConfig,
    fetch: fake.fetch,
  })
  try {
    await app.ready
    await fake.holding.promise
    await app.waitForFrame((value) => deepRows(value).some((line) => line.includes(DEEP.middle)), { maxPasses: 180 })
    app.mockInput.pressKey("F8")
    await app.waitForFrame((value) => listShown(value) && value.includes("? Questions: Decide"), {
      maxPasses: 120,
    })
    app.mockInput.pressEnter()
    await app.waitForFrame((value) => !listShown(value), { maxPasses: 120 })
    fake.release.resolve()
    const landed = await app.waitForFrame((value) => value.includes(DEEP_QUESTION) && value.includes("Remote root"), {
      maxPasses: 120,
    })
    expect(listShown(landed)).toBe(false)
  } finally {
    fake.release.resolve()
  }
})

for (const banner of ["permission", "task"] as const)
  test(`T40: a question chosen in the User Tasks list while its family loads, then a ${banner} chosen in the banner: the ${banner} wins`, async () => {
    const fake = deepFamily({
      held: true,
      headers: ["Decide the filing date", "Approve backup scope"],
      ask: banner === "permission",
      task: banner === "task",
    })
    await using app = await createAppFixture({
      width: 125,
      height: 35,
      args: { sessionID: DEEP.viewer },
      config: needsConfig,
      fetch: fake.fetch,
    })
    try {
      await app.ready
      await fake.holding.promise
      const mark = banner === "permission" ? "△ " : "◇ "
      await app.waitForFrame(
        (value) =>
          deepRows(value).some((line) => line.includes(DEEP.middle)) &&
          value.split("\n").some((line) => line.includes(mark) && line.includes("Asking root")),
        { maxPasses: 180 },
      )
      app.mockInput.pressKey("F8")
      await app.waitForFrame(listShown, { maxPasses: 120 })
      await app.mockInput.typeText("Decide")
      await app.waitForFrame((value) => value.includes("? Questions: Decide"), { maxPasses: 120 })
      app.mockInput.pressEnter()
      await app.waitForFrame((value) => !listShown(value), { maxPasses: 120 })
      await clickShown(app, shownAt([mark, "Asking root"], mark))
      if (banner === "permission")
        await app.waitForFrame((value) => value.includes("Permission required"), { maxPasses: 120 })
      else await app.waitFor(() => fake.requests.includes(`/api/session/${ASKING}/message`), { maxPasses: 120 })
      fake.release.resolve()
      await app.waitFor(() => fake.requests.includes(`/api/session/${DEEP.root}`), { maxPasses: 120 })
      await Bun.sleep(300)
      const after = app.captureCharFrame()
      expect(after).not.toContain(DEEP_QUESTION)
      expect(fake.requests).not.toContain(`/api/session/${DEEP.root}/message`)
      if (banner === "permission") expect(after).toContain("Permission required")
    } finally {
      fake.release.resolve()
    }
  })

// A task in another session leaves the view, which ends its opener's turn by itself; this session's own task, in its
// bubble, keeps the view open, so only the opener's invalidation stops the held question's navigation.
test("T40: a question chosen in the User Tasks list while its family loads, then this session's own task: the task wins", async () => {
  const fake = deepFamily({ held: true, headers: ["Decide the filing date", "Approve backup scope"], task: "own" })
  await using app = await createAppFixture({
    width: 125,
    height: 35,
    args: { sessionID: DEEP.viewer },
    config: needsConfig,
    fetch: fake.fetch,
  })
  try {
    await app.ready
    await fake.holding.promise
    await app.waitForFrame(
      (value) =>
        deepRows(value).some((line) => line.includes(DEEP.middle)) &&
        value.split("\n").some((line) => line.includes("◇ ") && line.includes("Review the exhibit list")),
      { maxPasses: 180 },
    )
    app.mockInput.pressKey("F8")
    await app.waitForFrame(listShown, { maxPasses: 120 })
    await app.mockInput.typeText("Decide")
    await app.waitForFrame((value) => value.includes("? Questions: Decide"), { maxPasses: 120 })
    app.mockInput.pressEnter()
    await app.waitForFrame((value) => !listShown(value), { maxPasses: 120 })
    await clickShown(app, shownAt(["◇ ", "Review the exhibit list"], "◇ "))
    await Bun.sleep(200)
    fake.release.resolve()
    await app.waitFor(() => fake.requests.includes(`/api/session/${DEEP.root}`), { maxPasses: 120 })
    await Bun.sleep(300)
    expect(fake.requests).not.toContain(`/api/session/${DEEP.root}/message`)
    expect(app.captureCharFrame()).not.toContain(DEEP_QUESTION)
  } finally {
    fake.release.resolve()
  }
})

// CP-ocp-123 audit MUST-1: a listed waiting User Task's form shows as its task's ◇ row, not as a `?` row, but it is
// still a question waiting: the command counts it. Alone, it opens it, as it does before the list holds its task.
for (const listed of [false, true] as const)
  test(`T40: the command opens the one waiting User Task form, ${listed ? "listed (its ◇ row)" : "not yet listed (a ? row)"}`, async () => {
    const fake = deepFamily({ headers: [], waitingForm: true, task: listed })
    await using app = await createAppFixture({
      width: 125,
      height: 35,
      args: { sessionID: DEEP.viewer },
      config: needsConfig,
      fetch: fake.fetch,
    })
    await app.ready
    // The banner shows it once: a `?` row while the list doesn't hold its task, its task's ◇ row once it does.
    await app.waitForFrame(
      (value) => {
        const lines = value.split("\n").filter((line) => line.includes("Asking root"))
        const form = lines.some((line) => line.includes("? "))
        const task = lines.some((line) => line.includes("◇ ") && line.includes("· waiting"))
        return listed ? task && !form : form && !task
      },
      { maxPasses: 300 },
    )
    expect(fake.requests).not.toContain(`/api/session/${ASKING}/message`)
    app.mockInput.pressKey("F7")
    // It opens the asking root's view, where the form takes the composer's place, without reply mode.
    await app.waitFor(() => fake.requests.includes(`/api/session/${ASKING}/message`), { maxPasses: 300 })
    const opened = await app.waitForFrame(
      (value) => value.includes(WAIT_QUESTION) && !value.split("\n").some((line) => line.includes("· waiting")),
      { maxPasses: 300 },
    )
    expect(opened).not.toContain("No questions waiting")
    expect(opened).not.toContain("Replying to User Task")
  })

test("T40: a listed waiting question and a permission request: the command opens the User Tasks list with both", async () => {
  const fake = deepFamily({ headers: [], waitingForm: true, task: true, ask: true })
  await using app = await createAppFixture({
    width: 125,
    height: 35,
    args: { sessionID: DEEP.viewer },
    config: needsConfig,
    fetch: fake.fetch,
  })
  await app.ready
  await app.waitForFrame(
    (value) =>
      value.split("\n").some((line) => line.includes("◇ ") && line.includes("· waiting")) && value.includes("△ "),
    { maxPasses: 300 },
  )
  app.mockInput.pressKey("F7")
  const list = await app.waitForFrame(
    // The task's entry reads `waiting`; the permission's row leads with its mark.
    (value) => listShown(value) && value.includes("· waiting") && value.includes("△ Shell command"),
    { maxPasses: 300 },
  )
  expect(list).not.toContain("Permission required")
})

test("T40: in the family's root view, its own question is left out of the User Tasks list; a subagent view lists it and opens the root", async () => {
  const fake = deepFamily()
  await using root = await createAppFixture({
    width: 125,
    height: 35,
    args: { sessionID: DEEP.root },
    config: needsConfig,
    fetch: fake.fetch,
  })
  await root.ready
  await root.waitForFrame((value) => value.includes(DEEP_QUESTION), { maxPasses: 200 })
  root.mockInput.pressKey("F8")
  const shown = await root.waitForFrame(listShown, { maxPasses: 120 })
  expect(shown).not.toContain("? Questions")
  expect(shown).toContain("No User Tasks.")

  const child = deepFamily()
  await using sub = await createAppFixture({
    width: 125,
    height: 35,
    args: { sessionID: DEEP.asker },
    config: needsConfig,
    fetch: child.fetch,
  })
  await sub.ready
  await sub.waitForFrame((value) => deepRows(value).length > 0, { maxPasses: 200 })
  sub.mockInput.pressKey("F8")
  await sub.waitForFrame((value) => listShown(value) && value.includes("? Questions: Decide"), {
    maxPasses: 120,
  })
  sub.mockInput.pressEnter()
  await sub.waitForFrame((value) => value.includes(DEEP_QUESTION) && value.includes("Remote root"), { maxPasses: 200 })
})

for (const [label, pending, ask, task, offered] of [
  ["only asks", true, true, false, true],
  ["only User Tasks", false, false, true, true],
  ["neither", false, false, false, false],
] as const)
  test(`T40: from a cold home with ${label}, the User Tasks command is ${offered ? "offered" : "not offered"}`, async () => {
    const fake = deepFamily({ ask, task })
    await using app = await createAppFixture({
      width: 60,
      height: 20,
      config: { animations: false, session: { pending_asks: pending } },
      fetch: fake.fetch,
    })
    await app.ready
    // The list and the questions are read on connecting.
    await Bun.sleep(300)
    app.mockInput.pressKey("p", { ctrl: true })
    await app.waitForFrame((value) => value.includes("Commands"), { maxPasses: 200 })
    await app.mockInput.typeText("User Tasks")
    await Bun.sleep(200)
    const frame = await app.waitForFrame(() => true)
    expect(frame.split("\n").filter((row) => row.includes("User Tasks")).length).toBe(offered ? 2 : 1)
    if (!offered || !ask) return
    app.mockInput.pressEnter()
    const listed = await app.waitForFrame((value) => listShown(value) && value.includes("△ Shell command"), {
      maxPasses: 200,
    })
    expect(listed).toContain("Asking root")
  })
