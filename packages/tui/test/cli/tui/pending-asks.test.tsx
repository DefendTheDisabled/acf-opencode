// ACF CP-ocp-104 §2.4: the asks list. The entry builder is pure; the rest runs the whole application against a fake
// server: off reads nothing new, on lists only the questions this view's own prompt does not show, a chosen question
// is answered in place for the session that asked, and a reconnection re-reads every active session's questions.
import type { PermissionRequest, SessionInfo } from "@opencode/client"
import { describe, expect, test } from "bun:test"
import { TextareaRenderable } from "@opentui/core"
import { pendingAskLine, pendingAsks } from "../../../src/routes/session/pending-asks"
import { createAppFixture } from "../../fixture/app"
import { json } from "../../fixture/tui-client"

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
})

// The view is a root with one running child; a second root is running elsewhere. Both the child and the other root
// have a question pending unless a test gives its own lists.
function server(
  state: { late: boolean; requests: string[]; replies: { path: string; body: unknown }[] },
  lists: { mine?: PermissionRequest[]; peer?: PermissionRequest[] } = {},
) {
  const sessions: Record<string, SessionInfo> = {
    ses_view: info("ses_view", "My session"),
    ses_mine: info("ses_mine", "My child (@explore subagent)", { parentID: "ses_view", agent: "explore" }),
    ses_peer: info("ses_peer", "Peer work", { agent: "principal" }),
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
      return json({ data: { ses_mine: { type: "running" }, ses_peer: { type: "running" } } })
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
    if (match[2] === "inbox" || match[2] === "form") return json({ data: [] })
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
})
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

// The maintainer's chord (November 8), shipped in ACF's TUI config by CP-105 rather than as a source default: the configured
// `<leader>p` opens the only pending question, and without that config the same keys do nothing ("none").
for (const enabled of [true, false])
  test(`${enabled ? "on" : "off"}: the empty pending-asks chord ${enabled ? "shows a notice without typing p" : "keeps native fallthrough"}`, async () => {
    const state = { late: false, requests: [] as string[], replies: [] }
    await using app = await createAppFixture({
      width: 120,
      height: 36,
      config: {
        animations: false,
        session: { pending_asks: enabled },
        keybinds: { "session.pending_asks": "<leader>p" },
      },
      args: { sessionID: "ses_view" },
      fetch: server(state, { mine: [], peer: [] }),
    })
    await app.waitForFrame(
      (value) => value.includes("My session") && app.renderer.currentFocusedRenderable instanceof TextareaRenderable,
      { maxPasses: 200 },
    )
    const prompt = app.renderer.currentFocusedRenderable as TextareaRenderable
    await app.mockInput.typeText("Keep this draft")
    const draft = prompt.plainText
    app.mockInput.pressKey("x", { ctrl: true })
    app.mockInput.pressKey("p")
    const frame = await app.waitForFrame(
      (value) => (enabled ? value.includes("No questions waiting") : prompt.plainText === draft + "p"),
      { maxPasses: 100 },
    )
    expect(prompt.plainText).toBe(enabled ? draft : draft + "p")
    expect(frame.includes("No questions waiting")).toBe(enabled)
    expect(frame).not.toContain("Pending questions")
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
  await app.waitForFrame((value) => value.includes("Commands"), { maxPasses: 200 })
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

// B4 audit B4-02: a foreign patch is answered from the request alone, so every file it changes must be on screen.
test("audit B4-02: foreign native patch consent shows every resource", async () => {
  const state = { late: false, requests: [] as string[], replies: [] as { path: string; body: unknown }[] }
  const first = "--- first.txt\n+++ first.txt\n@@ -1 +1 @@\n-old\n+new\n"
  const second = "--- second.txt\n+++ second.txt\n@@ -1 +1 @@\n-before\n+after\n"
  await using app = await createAppFixture({
    width: 120,
    height: 35,
    config: { animations: false, session: { pending_asks: true } },
    args: { sessionID: "ses_view" },
    fetch: server(state, {
      mine: [],
      peer: [
        ask("per_patch", "ses_peer", {
          action: "edit",
          resources: ["first.txt", "second.txt"],
          source: { type: "tool", messageID: "msg_patch", id: "call_patch" },
          metadata: {
            filepath: "first.txt, second.txt",
            diff: first + second,
            files: [
              { path: "first.txt", patch: first },
              { path: "second.txt", patch: second },
            ],
          },
        }),
      ],
    }),
  })
  await app.ready
  await app.waitForFrame((frame) => frame.includes("△ Peer work (principal)"), { maxPasses: 200 })
  await openChosen(app)
  const frame = await app.waitForFrame((frame) => frame.includes("Details not loaded") && frame.includes("first.txt"), {
    maxPasses: 200,
  })
  expect(frame).toContain("second.txt")
  expect(frame).toContain("Also changes (diff not shown):")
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
