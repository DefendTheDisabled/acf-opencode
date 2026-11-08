// ACF CP-ocp-104 §2.4: the asks list. The entry builder is pure; the rest runs the whole application against a fake
// server: off reads nothing new, on lists only the questions this view's own prompt does not show, a chosen question
// is answered in place for the session that asked, and a reconnection re-reads every active session's questions.
import type { PermissionRequest, SessionInfo } from "@opencode/client"
import { describe, expect, test } from "bun:test"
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
// have a question pending.
function server(state: { late: boolean; requests: string[]; replies: { path: string; body: unknown }[] }) {
  const sessions: Record<string, SessionInfo> = {
    ses_view: info("ses_view", "My session"),
    ses_mine: info("ses_mine", "My child (@explore subagent)", { parentID: "ses_view", agent: "explore" }),
    ses_peer: info("ses_peer", "Peer work", { agent: "principal" }),
  }
  const permissions = (): Record<string, PermissionRequest[]> => ({
    ses_view: [],
    ses_mine: [ask("per_mine", "ses_mine", { action: "read", resources: ["mine.txt"] })],
    ses_peer: [
      ask("per_peer", "ses_peer", { source: { type: "tool", messageID: "msg_peer", id: "call_peer" } }),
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
