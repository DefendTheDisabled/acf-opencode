// ACF CP-ocp-121 U5 (tests 22-28): User Tasks in the TUI. The helpers are pure; the rest runs the whole application
// against a fake server: "go to message" pages older history to land on the message, the strip and the bubble above
// the composer, the list and its command, the home count and the sent row. CP-ocp-123 4.12a: go-to follows nothing.
import type { SessionInfo, SessionMessageInfo } from "@opencode/client"
import type { AcfUserTasks } from "@opencode/schema/acf-user-tasks"
import { describe, expect, setSystemTime, spyOn, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import {
  InputRenderable,
  ScrollBoxRenderable,
  TextareaRenderable,
  TextRenderable,
  type Renderable,
} from "@opentui/core"
import { TuiKeybind } from "../../../src/config/keybind"
import { planReveal, platform } from "../../../src/ui/reveal"
import { interlinkSent, userTaskCall } from "../../../src/util/interlink-sent"
import { Locale } from "../../../src/util/locale"
import {
  USER_TASK_UNDONE_NOTICE,
  userTaskAnswerLine,
  userTaskAnswerMark,
  userTaskAnswerRefusal,
  userTaskClock,
  userTaskCompletedLine,
  userTaskCountLine,
  userTaskQuestionLines,
  userTaskLanding,
  userTaskLine,
  userTaskOwnLine,
  userTaskReadFailure,
  userTaskRowDetail,
  userTaskSentLine,
  userTaskSessionLabels,
  userTaskWhen,
} from "../../../src/util/user-tasks"
import {
  USER_ACTIVITY_DELETED,
  USER_ACTIVITY_END,
  USER_ACTIVITY_FAILED,
  USER_ACTIVITY_NEWER,
  USER_ACTIVITY_OFF,
  USER_ACTIVITY_READING,
  USER_ACTIVITY_REST,
} from "../../../src/util/user-activity"
import { createAppFixture } from "../../fixture/app"
import { tmpdir } from "../../fixture/fixture"
import { waitForHighlightedFrame } from "../../fixture/frame"
import { directory, json, worktree } from "../../fixture/tui-client"

const model = { providerID: "provider", id: "model" }
const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
const id = (prefix: string, at: number) => `msg_${prefix}_${String(at).padStart(4, "0")}`

function user(prefix: string, text: string, at: number) {
  return { id: id(prefix, at), type: "user", text, time: { created: at } }
}
function said(prefix: string, text: string, at: number) {
  return {
    id: id(prefix, at),
    type: "assistant",
    agent: "build",
    model,
    time: { created: at, completed: at + 1 },
    finish: "stop",
    cost: 0,
    tokens,
    content: [{ type: "text", text }],
  }
}
type Tool = {
  input: Record<string, unknown>
  metadata?: Record<string, unknown>
  running?: boolean
  error?: string
}
/** An `interlink` tool part as the service stores it: its ID is the call's ID. */
function toolPart(callID: string, at: number, tool: Tool) {
  return {
    type: "tool",
    id: callID,
    name: "interlink",
    state: tool.running
      ? { status: "running", input: tool.input, metadata: {} }
      : tool.error !== undefined
        ? { status: "error", input: tool.input, error: { type: "unknown", message: tool.error } }
        : {
            status: "completed",
            input: tool.input,
            content: [{ type: "text", text: "done" }],
            metadata: tool.metadata ?? {},
          },
    time: { created: at, ran: at, completed: at + 1 },
  }
}
/** One assistant step holding the given parts, in order. */
function step(prefix: string, at: number, content: unknown[]) {
  return {
    id: id(prefix, at),
    type: "assistant",
    agent: "build",
    model,
    time: { created: at, completed: at + 1 },
    finish: "tool-calls",
    cost: 0,
    tokens,
    content,
  }
}
function called(
  prefix: string,
  at: number,
  tool: Tool & {
    /** Text the step holds before its call. */
    narration?: string
    /** The call's ID; by default `call_<prefix>_<at>`. */
    callID?: string
  },
) {
  return step(prefix, at, [
    ...(tool.narration === undefined ? [] : [{ type: "text", text: tool.narration }]),
    toolPart(tool.callID ?? `call_${prefix}_${at}`, at, tool),
  ])
}
/** A sent User Task call's input and receipt (§14.2): the subject in `description`, the explanation in `prompt`. */
const sentTool = (subject: string, taskID: string, explanation = subject): Tool => ({
  input: { kind: "task", user: true, prompt: explanation, description: subject },
  metadata: { title: "User Task", user_task: { id: taskID, action: "sent" } },
})
const sentCall = (
  prefix: string,
  at: number,
  subject: string,
  taskID: string,
  explanation = subject,
  more: { narration?: string; callID?: string } = {},
) => called(prefix, at, { ...sentTool(subject, taskID, explanation), ...more })

function task(
  taskID: string,
  sessionID: string,
  messageID: string,
  subject: string,
  input: { title?: string; projectID?: string; minutes?: number; callID?: string | null } = {},
): AcfUserTasks.Task {
  // §14.11: the service names the call that sent the task. The fixture's calls are `call_<prefix>_<at>` inside
  // `msg_<prefix>_<at>`; `null` leaves it out, as a service from before §14.11 does.
  const derived = /^msg_(.+)_(\d+)$/.exec(messageID)
  const callID =
    input.callID === null ? undefined : (input.callID ?? (derived && `call_${derived[1]}_${Number(derived[2])}`))
  return {
    id: taskID,
    sessionID,
    projectID: input.projectID ?? "proj_far",
    ...(input.title === undefined ? {} : { title: input.title }),
    messageID,
    ...(callID ? { callID } : {}),
    subject,
    created: Date.now() - (input.minutes ?? 5) * 60_000,
  } as AcfUserTasks.Task
}

describe("User Task helpers", () => {
  const list = (...items: unknown[]) => items as SessionMessageInfo[]

  // §14.4: the pointed step is where the explanation is (the call's row), so landing never looks elsewhere.
  test("landing: on the pointer, whether it is a tool-only retry or holds narration, with text before or after", () => {
    const messages = list(
      user("t", "Request", 1),
      said("t", "Earlier text in the turn", 2),
      called("t", 3, { input: {}, narration: "Narration before the call" }),
      // A retry: the first call was refused, and this tool-only step became the pointer.
      called("t", 4, { input: {} }),
      said("t", "Later text in the turn", 5),
    )
    for (const at of [3, 4])
      expect(userTaskLanding({ messages, messageID: id("t", at), more: true })).toEqual({
        type: "message",
        messageID: id("t", at),
      })
  })

  test("landing: a tool-only first row of the loaded history lands on itself; it pages only for an unloaded one", () => {
    const messages = list(called("t", 3, { input: {} }), user("t", "Later", 4))
    for (const more of [true, false])
      expect(userTaskLanding({ messages, messageID: id("t", 3), more })).toEqual({
        type: "message",
        messageID: id("t", 3),
      })
  })

  test("landing: not loaded pages older, then is missing; at or after a staged undo it is hidden", () => {
    const messages = list(user("t", "Request", 1), said("t", "Answer", 2))
    expect(userTaskLanding({ messages, messageID: "msg_absent", more: true })).toEqual({ type: "older" })
    expect(userTaskLanding({ messages, messageID: "msg_absent", more: false })).toEqual({ type: "missing" })
    expect(userTaskLanding({ messages, messageID: id("t", 2), more: false, revert: id("t", 1) })).toEqual({
      type: "staged",
    })
    expect(userTaskLanding({ messages, messageID: id("t", 1), more: false, revert: id("t", 2) })).toEqual({
      type: "message",
      messageID: id("t", 1),
    })
  })

  test("labels: a unique title alone; shared or missing titles add the project and the end of the session ID", () => {
    const groups = userTaskSessionLabels(
      [
        task("msg_g1", "ses_one_aaaaaa", "msg_m1", "A", { title: "Review", projectID: "proj_1" }),
        task("msg_g2", "ses_two_bbbbbb", "msg_m2", "B", { title: "Review", projectID: "proj_2" }),
        task("msg_g3", "ses_three_cccc", "msg_m3", "C", { title: "Unique" }),
        task("msg_g4", "ses_four_dddddd", "msg_m4", "D"),
      ],
      (projectID) => ({ proj_1: "One", proj_2: "Two" })[projectID],
    )
    expect(groups.get("ses_one_aaaaaa")).toBe("Review · One · aaaaaa")
    expect(groups.get("ses_two_bbbbbb")).toBe("Review · Two · bbbbbb")
    expect(groups.get("ses_three_cccc")).toBe("Unique")
    expect(groups.get("ses_four_dddddd")).toBe("Untitled session · dddddd")
  })

  test("the bubble row carries no agent: subject and age only", () => {
    // §14.13: the bubble is the viewed session's own task, whose agent the footer already shows.
    const row = task("msg_b1", "ses_b", "msg_m", "Pick  a\ndeadline", { title: "Home work", minutes: 5 })
    const line = userTaskOwnLine({ ...row, sender: { agentID: "principal" } } as AcfUserTasks.Task, Date.now())
    expect(line).toBe("Pick a deadline · 5m")
    expect(line).not.toContain("principal")
  })

  test("a strip row from another session still shows its folder and title", () => {
    const row = task("msg_r1", "ses_r", "msg_m", "Pick  a\ndeadline", { title: "Far work", minutes: 5 })
    // §14.4 F4: the strip names the project's folder, not the agent, and says when the session is a tab here.
    expect(
      userTaskLine({ ...row, sender: { agentID: "principal" } } as AcfUserTasks.Task, Date.now(), {
        project: "far-project",
      }),
    ).toBe('far-project · "Far work" · Pick a deadline · 5m')
    expect(userTaskLine(row, Date.now(), { project: "far-project", tab: true })).toBe(
      'far-project · "Far work" · Pick a deadline · 5m · tab here',
    )
  })

  test("counts", () => {
    expect(userTaskCountLine(1, "other")).toBe("1 User Task in another session")
    expect(userTaskCountLine(4, "here")).toBe("4 User Tasks here")
  })

  // CP-ocp-123 T42: a sync call's receipt keeps action "sent", with an outcome; the row reads it by action.
  test("T42: a sent User Task with either outcome is a verified row to the user and a User Task call", () => {
    for (const outcome of ["answered", "waited"]) {
      const metadata = { title: "User Task", user_task: { id: "msg_s", action: "sent", outcome } }
      expect(interlinkSent("interlink", { user: true, kind: "task", async: false }, metadata)).toEqual({
        kind: "User Task",
        label: "the user",
        user: true,
        verified: true,
      })
      const part = toolPart("call_x", 1, {
        input: { kind: "task", user: true, prompt: "Body", async: false },
        metadata,
      }) as unknown as Parameters<typeof userTaskCall>[0]
      expect(userTaskCall(part, () => false)).toBe(true)
    }
  })

  test("T42: questions read only, the answer line, and the transcript's answer mark", () => {
    const asked = [
      { question: "Which court?", header: "Court", options: [{ label: "District" }, { label: "Appeals" }] },
      { question: "Which exhibits?", options: [{ label: "A" }, { label: "B" }], multiple: true },
    ]
    expect(userTaskQuestionLines(asked)).toEqual([
      "Which court?",
      "  District · Appeals",
      "Which exhibits?",
      "  A · B  (choose any)",
    ])
    expect(userTaskQuestionLines(undefined)).toEqual([])
    expect(userTaskAnswerLine([["Appeals"], ["A", "B"]], asked)).toBe("Answered: Court: Appeals; Which exhibits?: A, B")
    expect(userTaskAnswerLine([["Appeals"], []], asked)).toBe("Answered: Court: Appeals; Which exhibits?: Unanswered")
    expect(userTaskAnswerLine([["Tuesday"]], undefined)).toBe("Answered: Tuesday")
    expect(userTaskAnswerLine(undefined, asked)).toBeUndefined()
    expect(userTaskAnswerMark("Pick a\n deadline")).toBe('◇ Answer to User Task "Pick a deadline"')
  })

  test("sent row: a sent User Task names the user; closed is ordinary; a pending call is unverified", () => {
    const sent = { title: "User Task", user_task: { id: "msg_s", action: "sent" } }
    expect(interlinkSent("interlink", { user: true, kind: "task" }, sent)).toEqual({
      kind: "User Task",
      label: "the user",
      user: true,
      verified: true,
    })
    expect(
      interlinkSent("interlink", { cancel: "msg_s" }, { user_task: { id: "msg_s", action: "closed" } }),
    ).toBeUndefined()
    expect(interlinkSent("interlink", { user: true, kind: "task" }, {})).toMatchObject({ user: true, verified: false })
    // Only the interlink tool's receipt is one: another tool's metadata never makes a User Task row.
    expect(interlinkSent("other", {}, sent)).toBeUndefined()
    expect(
      interlinkSent(
        "interlink",
        { sessionID: "ses_peer", kind: "task" },
        { kind: "task", recipient: "ses_peer", acf_interlink: { sessions: ["ses_peer"] } },
      ),
    ).toEqual({ kind: "task", recipient: "ses_peer", label: "ses_peer", verified: true })
  })

  // §14.11 (review M4): a cancel may carry the harmless keys Core ignores (§14.10); it is still a cancel, pending or done.
  test("sent row: a pending cancel with user, kind and description is a cancel, not a User Task", () => {
    const pending = interlinkSent(
      "interlink",
      { cancel: "msg_s", user: true, kind: "task", description: "x", sessionID: "ses_far" },
      {},
    )
    expect(pending).toMatchObject({ kind: "cancel", verified: false })
    expect(pending?.user).toBeUndefined()
  })

  // §14.11 (review M2, M4): one rule for the row and the group.
  test("which calls are User Tasks: a sent receipt whatever the switch, a pending send, a failed call still listed", () => {
    const part = (tool: Tool, callID = "call_x") =>
      toolPart(callID, 1, tool) as unknown as Parameters<typeof userTaskCall>[0]
    const none = () => false
    const sent = sentTool("Subject", "msg_s", "Body")
    const peer = { kind: "cancel", recipient: "ses_far", acf_interlink: { sessions: ["ses_far"] } }
    // A stored receipt decides.
    expect(userTaskCall(part(sent), none)).toBe(true)
    expect(
      userTaskCall(part({ input: sent.input, metadata: { user_task: { id: "msg_s", action: "closed" } } }), none),
    ).toBe(false)
    // A peer receipt never qualifies, whatever keys its call carried.
    expect(userTaskCall(part({ input: { cancel: "msg_p", user: true, kind: "task" }, metadata: peer }), none)).toBe(
      false,
    )
    expect(userTaskCall(part({ input: { cancel: "msg_p" }, metadata: peer }), none)).toBe(false)
    // Pending: an actual task send to the user, and nothing else.
    expect(userTaskCall(part({ input: sent.input, running: true }), none)).toBe(true)
    expect(userTaskCall(part({ input: { cancel: "msg_p", user: true, kind: "task" }, running: true }), none)).toBe(
      false,
    )
    expect(userTaskCall(part({ input: { user: true, kind: "message" }, running: true }), none)).toBe(false)
    // Ended without its receipt: only while its task is listed open, by this call's ID.
    const failed = part({ input: sent.input, error: "interrupted" }, "call_listed")
    expect(userTaskCall(failed, (callID) => callID === "call_listed")).toBe(true)
    expect(userTaskCall(failed, none)).toBe(false)
    // Another tool never qualifies.
    expect(userTaskCall({ ...part(sent), name: "other" } as Parameters<typeof userTaskCall>[0], () => true)).toBe(false)
  })
})

// The viewed session is ses_view. ses_far is not loaded until the window opens it: its first page holds later turns;
// the page before holds the agent's User Task call (§14.2: a tool-only step whose prompt is the explanation), with
// text before it in the same turn and text after it.
const EXPLANATION = ["EXPLANATION START", ...Array.from({ length: 18 }, (_, i) => `Explanation detail ${i + 1}.`)].join(
  "\n\n",
)
const TARGET = id("far", 300)
/** The far project's directory, with the `apart` option. */
const FAR = "/tmp/far-project"

type Answer = { id?: string; text: string; files?: { uri: string; filename?: string }[] }

type Options = {
  tasks?: readonly AcfUserTasks.Task[]
  enabled?: boolean
  interlink?: boolean
  /** Text the pointed step holds before its call. */
  narration?: string
  /** The pointed step itself, in place of the single call at 300 (§14.11 M1 shapes). */
  step?: unknown
  revert?: string
  older?: Promise<void>
  /** CP-ocp-123: the answer route's response. */
  answer?: (taskID: string) => Response | Promise<Response>
  /** CP-ocp-123 T38: the far session's waiting form for this User Task. */
  farForm?: string
  view?: unknown[]
  asks?: boolean | number
  own?: "permission" | "form"
  /** The far session in its own project and directory, so going to it crosses a Location (audit S3). */
  apart?: boolean
  /** The project list read fails (§14.11 S2). */
  projectFails?: boolean
  /** CP-ocp-123 audit MUST-2: a second primary agent, and the agent switch's response. */
  agents?: boolean
  switchAgent?: () => Response | Promise<Response>
  /** CP-ocp-125: the list's recently ended tasks; left out of the response when not given, as an older server does. */
  recent?: readonly AcfUserTasks.Ended[]
  /** CP-ocp-125: the User Activity route's answer to a read at a cursor; off when not given. */
  activity?: (cursor: string | undefined) => unknown
}

function server(options: Options = {}) {
  const state = {
    requests: [] as string[],
    /** POSTs to one User Task's routes. */
    posts: [] as string[],
    answers: [] as { taskID: string; body: Answer }[],
    prompts: [] as string[],
    /** Each request's Location: the client names it in the location[directory] query parameter. */
    directories: [] as { path: string; directory?: string }[],
    // CP-ocp-123 T39: the listed tasks and the far session's waiting form, which a test may change; and the forms cancelled.
    tasks: [...(options.tasks ?? [])] as AcfUserTasks.Task[],
    farForm: options.farForm,
    cancels: [] as string[],
    // CP-ocp-125: whether the list read fails, which a test may change; and each User Activity read's cursor.
    listFails: false,
    activity: [] as (string | undefined)[],
  }
  const located = (where: string) =>
    where === FAR
      ? { directory: FAR, project: { id: "proj_far", directory: FAR, canonical: FAR } }
      : { directory, project: { id: "proj_test", directory: worktree, canonical: worktree } }
  const info = (sessionID: string, title: string, projectID: string, extra: Record<string, unknown> = {}) =>
    ({
      id: sessionID,
      title,
      projectID,
      agent: "build",
      model,
      location: { directory },
      cost: 0,
      tokens,
      time: { created: 1, updated: 1 },
      ...extra,
    }) as SessionInfo
  const sessions: Record<string, SessionInfo> = {
    ses_view: info("ses_view", "Home work", "proj_test"),
    ses_far: info("ses_far", "Far work", "proj_far", {
      ...(options.apart ? { location: { directory: FAR } } : {}),
      ...(options.revert ? { revert: { messageID: options.revert } } : {}),
    }),
  }
  const older = [
    user("far", "Older question", 100),
    said("far", "Older answer", 101),
    user("far", "Original request", 200),
    said("far", "Earlier text in the turn", 250),
    options.step ??
      sentCall("far", 300, "Pick a filing deadline", "msg_utask0001", EXPLANATION, { narration: options.narration }),
    said("far", "Later text in the turn", 350),
  ]
  const newest = [
    called("far", 450, { input: { kind: "task", user: true, prompt: "Second question" } }),
    ...Array.from({ length: 12 }, (_, i) => [
      user("far", `Filler question ${i + 1}`, 500 + i * 2),
      said("far", `Filler answer ${i + 1}`, 501 + i * 2),
    ]).flat(),
  ]
  const asks = Array.from({ length: options.asks === true ? 1 : options.asks || 0 }, (_, i) => ({
    id: i === 0 ? "per_peer" : `per_peer_${i}`,
    sessionID: "ses_far",
    action: "shell",
    resources: [i === 0 ? "git push origin main" : `fixture request ${i}`],
  }))
  const ownPermission = { id: "per_own", sessionID: "ses_view", action: "shell", resources: ["npm publish --tag next"] }
  const ownForm = {
    id: "frm_own",
    sessionID: "ses_view",
    title: "Input requested",
    fields: [
      {
        key: "target",
        title: "Target",
        type: "string",
        options: ["Staging", "Canary", "Beta", "Production"].map((label) => ({ value: label.toLowerCase(), label })),
      },
    ],
  }
  const handler = async (url: URL, request: Request) => {
    state.requests.push(`${request.method} ${url.pathname}${url.search}`)
    const where = url.searchParams.get("location[directory]") ?? undefined
    state.directories.push({ path: url.pathname, directory: where })
    const location = located(where ?? directory)
    if (url.pathname === "/api/config")
      return json([{ type: "document", info: { interlink: { enabled: options.interlink ?? true } } }])
    if (url.pathname === "/api/experimental/interlink/user-tasks")
      return state.listFails
        ? json({ message: "unavailable" }, { status: 500 })
        : json({
            enabled: options.enabled ?? true,
            tasks: state.tasks,
            ...(options.recent === undefined ? {} : { recent: options.recent }),
          })
    if (url.pathname === "/api/experimental/interlink/user-activity") {
      const cursor = url.searchParams.get("cursor") ?? undefined
      state.activity.push(cursor)
      const answer = options.activity ? await options.activity(cursor) : { status: "disabled" }
      return answer instanceof Response ? answer : json(answer)
    }
    if (url.pathname === "/api/project" && options.projectFails)
      return json({ message: "unavailable" }, { status: 500 })
    if (url.pathname === "/api/project")
      return json(
        [
          { id: "proj_test", canonical: worktree },
          { id: "proj_far", canonical: FAR },
        ].map((project) => ({ ...project, time: { created: 1, updated: 1 }, sandboxes: [] })),
      )
    // B5's window reads, with Interlink on: no peer tasks or contacts here.
    const view = /^\/api\/experimental\/interlink\/session\/([^/]+)(\/contacts)?$/.exec(url.pathname)
    if (view) return json(view[2] ? { root: view[1], contacts: [] } : { root: view[1], counts: {}, tasks: [] })
    if (request.method === "POST" && url.pathname.startsWith("/api/experimental/interlink/user-tasks/")) {
      state.posts.push(url.pathname)
      // CP-ocp-123 4.11: an answer, with its body.
      const answer = /^\/api\/experimental\/interlink\/user-tasks\/([^/]+)\/answer$/.exec(url.pathname)
      if (!answer) return json({ message: "unknown" }, { status: 404 })
      state.answers.push({ taskID: answer[1]!, body: (await request.json()) as Answer })
      return options.answer ? options.answer(answer[1]!) : json({ answered: true })
    }
    if (request.method === "DELETE" && /^\/api\/session\/[^/]+\/form\/[^/]+$/.test(url.pathname)) {
      state.cancels.push(url.pathname)
      return new Response(null, { status: 204 })
    }
    if (url.pathname === "/api/command") return json({ location, data: [{ name: "review" }] })
    if (
      request.method === "POST" &&
      /^\/api\/session\/[^/]+\/(shell|command|interrupt|revert\/commit)$/.test(url.pathname)
    )
      return new Response(null, { status: 204 })
    if (request.method === "POST" && /^\/api\/session\/[^/]+\/agent$/.test(url.pathname))
      return options.switchAgent ? options.switchAgent() : new Response(null, { status: 204 })
    if (url.pathname === "/api/agent")
      return json({
        location,
        data: [
          { id: "build", mode: "primary", hidden: false, permissions: [] },
          ...(options.agents ? [{ id: "plan", mode: "primary", hidden: false, permissions: [] }] : []),
        ],
      })
    if (url.pathname === "/api/model")
      return json({ location, data: [{ id: "model", providerID: "provider", name: "Remote Model", variants: [] }] })
    if (url.pathname === "/api/provider") return json({ location, data: [{ id: "provider", name: "Provider" }] })
    if (url.pathname === "/api/session/active")
      return json({ data: options.asks || state.farForm ? { ses_far: { type: "running" } } : {} })
    if (request.method === "POST" && /^\/api\/session\/[^/]+\/prompt$/.test(url.pathname)) {
      state.prompts.push(url.pathname)
      return json({ data: {} })
    }
    const match = /^\/api\/session\/([^/]+)(?:\/([^/]+))?$/.exec(url.pathname)
    const session = match ? sessions[match[1]!] : undefined
    if (!match || !session) return undefined
    if (!match[2]) return json({ data: session })
    if (match[2] === "message") {
      if (session.id === "ses_view") return json({ data: (options.view ?? []).toReversed(), cursor: {} })
      if (url.searchParams.get("cursor") === "older") {
        await options.older
        return json({ data: older.toReversed(), cursor: {} })
      }
      return json({ data: newest.toReversed(), cursor: { next: "older" } })
    }
    if (match[2] === "permission")
      return json({ data: session.id === "ses_far" ? asks : options.own === "permission" ? [ownPermission] : [] })
    if (match[2] === "form")
      return json({
        data:
          session.id === "ses_view" && options.own === "form"
            ? [ownForm]
            : session.id === "ses_far" && state.farForm
              ? [
                  {
                    id: "frm_utask",
                    sessionID: "ses_far",
                    title: "Pick date",
                    metadata: { kind: "question", user_task: state.farForm },
                    fields: [
                      { key: "answer", type: "string", title: "Pick date", description: "Which date?", required: true },
                    ],
                  },
                ]
              : [],
      })
    if (match[2] === "inbox") return json({ data: [] })
    return undefined
  }
  return { state, handler }
}

const keyed = (extra: Record<string, unknown> = {}) => ({
  animations: false,
  keybinds: { "session.user_tasks": "f7" },
  ...extra,
})

type App = Awaited<ReturnType<typeof createAppFixture>>

/** The User Tasks list is open: its title row, which ends with the dialog's `esc`. */
const listShown = (frame: string) => frame.split("\n").some((row) => /User Tasks {2,}esc$/.test(row.trimEnd()))

async function openList(app: App) {
  app.mockInput.pressKey("F7")
  await app.waitForFrame(
    (frame) => listShown(frame) && app.renderer.currentFocusedRenderable instanceof InputRenderable,
    { maxPasses: 200 },
  )
}

const index = (requests: string[], match: (request: string) => boolean) => requests.findIndex(match)
const olderPage = (request: string) =>
  request.includes("/api/session/ses_far/message") && request.includes("cursor=older")

for (const tabs of [false, true])
  test(`22: go to message (tabs ${tabs ? "on" : "off"}) pages older and lands on the call's row`, async () => {
    const fake = server({
      apart: true,
      tasks: [task("msg_utask0001", "ses_far", TARGET, "Pick a filing deadline", { title: "Far work" })],
    })
    await using app = await createAppFixture({
      width: 100,
      height: 30,
      config: keyed(tabs ? {} : { tabs: { mode: "off" } }),
      args: { sessionID: "ses_view" },
      fetch: fake.handler,
    })
    await app.ready
    await app.waitForFrame((frame) => frame.includes("Pick a filing deadline"), { maxPasses: 200 })
    await openList(app)
    // Audit S3: the far session lives in another project and directory. Listing it reads no Location there.
    const far = () => fake.state.directories.filter((request) => request.directory === FAR)
    expect(far()).toEqual([])
    expect(fake.state.directories.some((request) => request.path === "/api/experimental/interlink/user-tasks")).toBe(
      true,
    )
    app.mockInput.pressEnter()
    // The destination first: the view reads the far session's own Location, and its history.
    await app.waitFor(() => far().some((request) => request.path === "/api/config"))
    await app.waitFor(() => fake.state.requests.some(olderPage))
    // §14.4: it lands on the pointed step, the call's row, whose body is the explanation the call carries.
    const frame = await waitForHighlightedFrame(app, (value) => value.includes("EXPLANATION START"), {
      maxPasses: 300,
    })
    expect(frame).toContain("Interlink: User Task to the user")
    // The target row's top in view means the newest turns are not: the view moved, it did not merely load.
    expect(frame).not.toContain("Filler answer 12")
    // The pointer is a tool-only step: landing does not look back to the text before it in the turn (v0.7 did).
    expect(frame).not.toContain("Earlier text in the turn")
    // CP-ocp-123 4.12a: going to a task posts nothing.
    expect(fake.state.posts).toEqual([])
  })

test("23: at Low detail the call's row and body stay below its collapsed group, and go to message lands on them", async () => {
  const fake = server({
    tasks: [task("msg_utask0001", "ses_far", TARGET, "Pick a filing deadline", { title: "Far work" })],
  })
  await using app = await createAppFixture({
    width: 100,
    height: 30,
    config: keyed({ tabs: { mode: "off" }, session: { verbosity: "low" } }),
    args: { sessionID: "ses_view" },
    fetch: fake.handler,
  })
  await app.ready
  await app.waitForFrame((frame) => frame.includes("Pick a filing deadline"), { maxPasses: 200 })
  await openList(app)
  app.mockInput.pressEnter()
  // Low groups every tool call; the User Task's row registers the step's anchor below the collapsed group, so the
  // jump has a visible target (without it the step has no mounted part and the jump does nothing).
  const frame = await waitForHighlightedFrame(app, (value) => value.includes("EXPLANATION START"), {
    maxPasses: 300,
  })
  expect(index(fake.state.requests, olderPage)).toBeGreaterThan(-1)
  expect(frame).toContain("Interlink: User Task to the user")
  expect(frame).not.toContain("Filler answer 12")
  // The group the call belongs to stays collapsed: its summary row is drawn with its "+" disclosure.
  expect(frame.split("\n").some((row) => /^\s*\+ \d+ /.test(row))).toBe(true)
})

// §14.11 (review M1): go to message lands on the call that sent the task, not on the first row of its message. Each
// shape puts a tall row above the call inside the same step; landing on the message would show that row instead.
const tall = (start: string) =>
  [start, ...Array.from({ length: 18 }, (_, i) => `${start.toLowerCase()} detail ${i + 1}.`)].join("\n\n")
const M1 = [
  {
    name: "the second of two calls in one step",
    step: step("far", 300, [
      toolPart("call_far_300_a", 300, sentTool("Other subject", "msg_utask0009", tall("OTHER CALL BEGINS"))),
      toolPart("call_far_300_b", 300, sentTool("Pick a filing deadline", "msg_utask0001", EXPLANATION)),
    ]),
    callID: "call_far_300_b",
    above: "OTHER CALL BEGINS",
    levels: ["medium", "low"],
  },
  {
    name: "a call after reasoning in its step",
    step: step("far", 300, [
      { type: "reasoning", text: tall("REASONING BEGINS"), time: { created: 300, completed: 301 } },
      toolPart("call_far_300", 300, sentTool("Pick a filing deadline", "msg_utask0001", EXPLANATION)),
    ]),
    callID: "call_far_300",
    above: "REASONING BEGINS",
    // Low folds reasoning into its group: the shape needs it drawn.
    levels: ["medium"],
  },
  {
    name: "a call after a long text preface in its step",
    step: called("far", 300, {
      ...sentTool("Pick a filing deadline", "msg_utask0001", EXPLANATION),
      narration: tall("PREFACE BEGINS"),
    }),
    callID: "call_far_300",
    above: "PREFACE BEGINS",
    levels: ["medium", "low"],
  },
] as const
for (const shape of M1)
  for (const verbosity of shape.levels)
    test(`§14.11 M1 (${verbosity}): go to message lands on ${shape.name}`, async () => {
      const fake = server({
        step: shape.step,
        tasks: [
          task("msg_utask0001", "ses_far", TARGET, "Pick a filing deadline", {
            title: "Far work",
            callID: shape.callID,
          }),
        ],
      })
      await using app = await createAppFixture({
        width: 108,
        height: 23,
        config: keyed({ tabs: { mode: "off" }, session: { verbosity, thinking: "show" } }),
        args: { sessionID: "ses_view" },
        fetch: fake.handler,
      })
      await app.ready
      await app.waitForFrame((frame) => frame.includes("Pick a filing deadline"), { maxPasses: 200 })
      await openList(app)
      app.mockInput.pressEnter()
      const frame = await waitForHighlightedFrame(app, (value) => value.includes("EXPLANATION START"), {
        maxPasses: 300,
      })
      expect(frame).not.toContain(shape.above)
      expect(frame).toContain("Interlink: User Task to the user")
    })

// §14.11 (review M2): the transcript keeps a committed task's explanation readable. Its stored receipt decides, not
// whether Interlink is on in the project now; a call that ended after its task was committed (a Stop while the task
// was being published) shows it too, keeping its failed status. A refused call has no task and stays generic.
test("§14.11 M2: a sent User Task stays readable after Interlink is turned off in its project", async () => {
  const fake = server({
    interlink: false,
    tasks: [task("msg_utask0001", "ses_far", TARGET, "Pick a filing deadline", { title: "Far work" })],
  })
  await using app = await createAppFixture({
    width: 100,
    height: 30,
    config: keyed({ tabs: { mode: "off" } }),
    args: { sessionID: "ses_view" },
    fetch: fake.handler,
  })
  await app.ready
  await app.waitForFrame((frame) => frame.includes("Pick a filing deadline"), { maxPasses: 200 })
  await openList(app)
  app.mockInput.pressEnter()
  const frame = await waitForHighlightedFrame(app, (value) => value.includes("EXPLANATION START"), {
    maxPasses: 300,
  })
  expect(frame).toContain("Interlink: User Task to the user")
})

const groupingModes = ["medium", "low"] as const

test.each(groupingModes)("§14.11 M2: the committed task shows its explanation, not the refused call (%s)", async (verbosity) => {
  const fake = server({
    tasks: [
      task("msg_view0007", "ses_view", id("view", 10), "Interrupted subject", {
        title: "Home work",
        projectID: "proj_test",
      }),
    ],
    view: [
      user("view", "Start", 5),
      called("view", 10, {
        input: { kind: "task", user: true, prompt: "INTERRUPTED BODY TEXT", description: "Interrupted subject" },
        error: "Tool execution was interrupted",
      }),
      called("view", 20, {
        input: { kind: "task", user: true, prompt: "REFUSED BODY TEXT", description: "Refused subject" },
        error: "Permission denied: you may not send User Tasks.",
      }),
    ],
  })
  await using app = await createAppFixture({
    width: 120,
    height: 30,
    config: keyed({ tabs: { mode: "off" }, session: { verbosity } }),
    args: { sessionID: "ses_view" },
    fetch: fake.handler,
  })
  await app.ready
  const frame = await waitForHighlightedFrame(
    app,
    (value) =>
      value.includes("INTERRUPTED BODY TEXT") &&
      (verbosity === "medium"
        ? rowsWith(value, "Interlink: User Task to").length === 2
        : /^\s*\+ \d+ tools?\b/m.test(value)),
    { maxPasses: 300 },
  )
  expect(frame).not.toContain("REFUSED BODY TEXT")
  expect(frame).not.toContain("Refused subject")
  const rows = rowsWith(frame, "Interlink: User Task to")
  // Medium shows both failures individually; low groups the refused call but still shows the committed one's status.
  expect(rows).toHaveLength(verbosity === "medium" ? 2 : 1)
  for (const row of rows) expect(row.startsWith("✗")).toBe(true)
})

// §14.11 (review M4): a peer cancel stays in its collapsed group whatever harmless keys its call carried.
test("§14.11 M4: a peer cancel stays in its group with or without the keys Core ignores", async () => {
  const peer = { kind: "cancel", recipient: "ses_far", acf_interlink: { sessions: ["ses_far"] } }
  const fake = server({
    view: [
      user("view", "Start", 5),
      called("view", 10, { input: { cancel: "msg_peer0001" }, metadata: peer }),
      user("view", "Next", 15),
      called("view", 20, {
        input: { cancel: "msg_peer0002", user: true, kind: "task", description: "harmless" },
        metadata: peer,
      }),
    ],
  })
  await using app = await createAppFixture({
    width: 120,
    height: 30,
    config: keyed({ tabs: { mode: "off" }, session: { verbosity: "low" } }),
    args: { sessionID: "ses_view" },
    fetch: fake.handler,
  })
  await app.ready
  const frame = await app.waitForFrame(
    (value) => value.split("\n").filter((row) => /^\s*\+ 1 tool/.test(row)).length === 2,
    { maxPasses: 300 },
  )
  expect(frame).not.toContain("Interlink: cancel")
})

test.each(groupingModes)("§14.11 M4: a running peer cancel never reads as a User Task (%s)", async (verbosity) => {
  const running = server({
    view: [
      user("view", "Start", 5),
      called("view", 10, {
        input: { cancel: "msg_peer0003", user: true, kind: "task", sessionID: "ses_far" },
        running: true,
      }),
    ],
  })
  await using second = await createAppFixture({
    width: 120,
    height: 30,
    config: keyed({ tabs: { mode: "off" }, session: { verbosity } }),
    args: { sessionID: "ses_view" },
    fetch: running.handler,
  })
  await second.ready
  const pending = await second.waitForFrame(
    (value) => value.includes(verbosity === "medium" ? "Interlink: cancel to" : "Running interlink…"),
    { maxPasses: 300 },
  )
  expect(pending).not.toContain("User Task")
  if (verbosity === "low") expect(pending).not.toContain("Interlink: cancel to")
})

// ACF CP-ocp-123 4.12b: a leading group can hold initial transcript sync, not the composer reply. Medium is the
// old default, low is the new default, and high is the opposed ungrouped route to that same held page.
for (const [verbosity, action] of [
  [undefined, "answer"],
  ["medium", "answer"],
  ["high", "answer"],
  ["low", "escape"],
] as const) {
  const result = action === "answer" ? "Enter answers the exact task" : "Esc leaves reply mode without a late rearm"
  test(`22: with paging held at ${verbosity ?? "default (low)"} verbosity, ${result}`, async () => {
    const page = Promise.withResolvers<void>()
    const paged = server({
      older: page.promise,
      tasks: [task("msg_utask0001", "ses_far", TARGET, "Pick a filing deadline", { title: "Far work" })],
    })
    await using app = await createAppFixture({
      width: 100,
      height: 30,
      config: keyed({ tabs: { mode: "off" }, ...(verbosity === undefined ? {} : { session: { verbosity } }) }),
      args: { sessionID: "ses_view" },
      fetch: paged.handler,
    })
    try {
      await app.ready
      // Drive the normal task-list event through the fixture; this test is about an already listed task, not which
      // startup refresh happens to populate the list first.
      app.events.emit({
        id: "evt_held_task_changed",
        created: 1,
        type: "interlink.user_tasks.changed",
        location: { directory },
        data: { sessionID: "ses_far" },
      } as never)
      await app.waitForFrame((frame) => frame.includes("Pick a filing deadline"), { maxPasses: 200 })
      await openList(app)
      app.mockInput.pressEnter()
      await app.waitFor(() => index(paged.state.requests, olderPage) !== -1, { maxPasses: 150 })
      const frame = await app.waitForFrame(
        (value) => value.includes("Filler answer") && app.renderer.currentFocusedRenderable instanceof TextareaRenderable,
        { maxPasses: 150 },
      )
      if (action === "escape") {
        expect(frame).toContain(REPLY)
        app.mockInput.pressEscape()
        await app.waitForFrame((value) => !value.includes(REPLY))
        page.resolve()
        const landed = await waitForHighlightedFrame(app, (value) => value.includes("EXPLANATION START"), {
          maxPasses: 150,
        })
        expect(landed).not.toContain(REPLY)
        expect(paged.state.answers).toEqual([])
        expect(paged.state.prompts).toEqual([])
        return
      }
      // Don't wait on the reply banner: a regression presents a usable ordinary composer in this exact window.
      await app.mockInput.typeText("Answer while it loads")
      app.mockInput.pressEnter()
      await app.waitFor(() => paged.state.answers.length + paged.state.prompts.length > 0, { maxPasses: 150 })
      expect(paged.state.prompts).toEqual([])
      expect(paged.state.answers).toEqual([
        { taskID: "msg_utask0001", body: expect.objectContaining({ text: "Answer while it loads" }) },
      ])
      expect(frame).toContain(REPLY)
      await app.waitForFrame((value) => !value.includes(REPLY))
    } finally {
      page.resolve()
    }
  }, 12_000)
}

// CP-ocp-123 4.12b (T33-T37): reply mode.
const REPLY = "Replying to User Task: Pick a filing deadline"

async function replyApp(options: Options = {}, keys: Record<string, string> = {}) {
  const fake = server({
    tasks: [task("msg_utask0001", "ses_far", TARGET, "Pick a filing deadline", { title: "Far work" })],
    ...options,
  })
  const app = await createAppFixture({
    width: 100,
    height: 30,
    config: { ...keyed({ tabs: { mode: "off" } }), keybinds: { "session.user_tasks": "f7", ...keys } },
    args: { sessionID: "ses_view" },
    fetch: fake.handler,
  })
  await app.ready
  await app.waitForFrame((frame) => frame.includes(options.tasks?.[0]?.subject ?? "Pick a filing deadline"), {
    maxPasses: 200,
  })
  return { fake, app }
}

async function enterReply(app: App, line = REPLY, down = 0) {
  await openList(app)
  for (let step = 0; step < down; step++) app.mockInput.pressArrow("down")
  app.mockInput.pressEnter()
  await app.waitForFrame(
    (value) => value.includes(line) && app.renderer.currentFocusedRenderable instanceof TextareaRenderable,
    { maxPasses: 300 },
  )
}

test("T33: go to message on an async task enters reply mode; text with a file goes to the answer route, with no revert commit", async () => {
  await using state = await tmpdir()
  const image = path.join(state.path, "scan.png")
  writeFileSync(image, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  // A staged undo after the call: an ordinary prompt would commit it first; an answer leaves it to the route.
  const setup = await replyApp({ revert: id("far", 523) })
  await using app = setup.app
  await enterReply(app)
  const frame = await waitForHighlightedFrame(app, (value) => value.includes("EXPLANATION START"), { maxPasses: 300 })
  expect(frame).toContain(`↳ ${REPLY} · Esc to leave`)
  await app.mockInput.pasteBracketedText(image)
  await app.waitForFrame((value) => value.includes("[Image 1]"), { maxPasses: 200 })
  await app.mockInput.typeText(" See the scan")
  app.mockInput.pressEnter()
  await app.waitFor(() => setup.fake.state.answers.length === 1, { maxPasses: 300 })
  const sent = setup.fake.state.answers[0]!
  expect(sent.taskID).toBe("msg_utask0001")
  expect(sent.body.text).toContain("See the scan")
  expect(sent.body.files).toHaveLength(1)
  expect(sent.body.id).toStartWith("msg_")
  expect(setup.fake.state.prompts).toEqual([])
  expect(setup.fake.state.requests.some((request) => request.includes("/revert/commit"))).toBe(false)
  // Success ends reply mode.
  await app.waitForFrame((value) => !value.includes(REPLY), { maxPasses: 300 })
})

test("T34: Esc leaves reply mode first, then arms and interrupts; a modal over reply mode takes Esc first", async () => {
  const setup = await replyApp()
  await using app = setup.app
  await enterReply(app)
  const interrupts = () =>
    setup.fake.state.requests.filter((request) => request.startsWith("POST") && request.includes("interrupt"))
  // The list over reply mode closes on Esc, and reply mode stays.
  await openList(app)
  app.mockInput.pressEscape()
  await app.waitForFrame(
    (value) =>
      !value.includes("Search User Tasks") &&
      value.includes(REPLY) &&
      app.renderer.currentFocusedRenderable instanceof TextareaRenderable,
    { maxPasses: 300 },
  )
  app.mockInput.pressEscape()
  await app.waitForFrame((value) => !value.includes(REPLY), { maxPasses: 300 })
  expect(interrupts()).toEqual([])
  app.mockInput.pressEscape()
  await Bun.sleep(100)
  expect(interrupts()).toEqual([])
  app.mockInput.pressEscape()
  await app.waitFor(() => interrupts().length === 1, { maxPasses: 300 })
})

test("T35: a refused answer names the reason, keeps its text in the composer and ends reply mode", async () => {
  const setup = await replyApp({ answer: () => json({ answered: false, reason: "answered" }) })
  await using app = setup.app
  await enterReply(app)
  await app.mockInput.typeText("My late answer")
  app.mockInput.pressEnter()
  // The toast wraps, so it is matched by words that cannot break across lines.
  const toast = await app.waitForFrame((value) => value.includes("already") && value.includes("answered"), {
    maxPasses: 300,
  })
  expect(toast).toContain("kept")
  await app.waitForFrame((value) => value.includes("My late answer") && !value.includes(REPLY), { maxPasses: 300 })
  expect(setup.fake.state.prompts).toEqual([])
})

for (const outcome of ["admitted", "refused"] as const)
  test(`T36: answer A held, then task B chosen; A ${outcome} late leaves B's reply mode and empty composer`, async () => {
    const hold = Promise.withResolvers<Response>()
    const setup = await replyApp({
      tasks: [
        task("msg_utask0002", "ses_far", id("far", 523), "Second choice", { title: "Far work", minutes: 1 }),
        task("msg_utask0001", "ses_far", TARGET, "First choice", { title: "Far work", minutes: 10 }),
      ],
      answer: (taskID) => (taskID === "msg_utask0001" ? hold.promise : json({ answered: true })),
    })
    await using app = setup.app
    // The list is newest first: "Second choice", then "First choice".
    await enterReply(app, "Replying to User Task: First choice", 1)
    await app.mockInput.typeText("Answer A")
    app.mockInput.pressEnter()
    await app.waitFor(() => setup.fake.state.answers.length === 1, { maxPasses: 300 })
    await enterReply(app, "Replying to User Task: Second choice")
    hold.resolve(outcome === "admitted" ? json({ answered: true }) : json({ answered: false, reason: "closed" }))
    if (outcome === "refused")
      await app.waitForFrame((value) => value.includes("already") && value.includes("closed"), { maxPasses: 300 })
    await Bun.sleep(200)
    const frame = await app.waitForFrame((value) => value.includes("Replying to User Task: Second choice"), {
      maxPasses: 100,
    })
    if (outcome === "refused") expect(frame).not.toContain("Answer A")
    await app.mockInput.typeText("Answer B")
    app.mockInput.pressEnter()
    await app.waitFor(() => setup.fake.state.answers.length === 2, { maxPasses: 300 })
    expect(setup.fake.state.answers[1]).toMatchObject({ taskID: "msg_utask0002", body: { text: "Answer B" } })
    if (outcome === "admitted") return
    // A's draft is kept in the prompt history, behind B's.
    await app.waitForFrame((value) => !value.includes("Replying to User Task"), { maxPasses: 300 })
    app.mockInput.pressArrow("up")
    await app.waitForFrame((value) => value.includes("Answer B"), { maxPasses: 200 })
    app.mockInput.pressArrow("up")
    await app.waitForFrame((value) => value.includes("Answer A"), { maxPasses: 200 })
  })

// CP-ocp-123 audit MUST-2: the same rule holds for a failure before the answer request. Answer A waits on its
// preparation (the agent switch); task B is chosen; the preparation fails. B's composer stays empty, A's draft is in
// the history, and B's next submission carries only what is typed for B.
test("T36: answer A held in preparation, then task B chosen; A's preparation fails and B's composer stays empty", async () => {
  const hold = Promise.withResolvers<Response>()
  const setup = await replyApp(
    {
      tasks: [
        task("msg_utask0002", "ses_far", id("far", 523), "Second choice", { title: "Far work", minutes: 1 }),
        task("msg_utask0001", "ses_far", TARGET, "First choice", { title: "Far work", minutes: 10 }),
      ],
      agents: true,
      switchAgent: () => hold.promise,
    },
    { "agent.cycle": "f9" },
  )
  await using app = setup.app
  const switches = () =>
    setup.fake.state.requests.filter((request) => request.startsWith("POST /api/session/ses_far/agent"))
  await enterReply(app, "Replying to User Task: First choice", 1)
  // Another agent, so the submission first switches the session's agent.
  app.mockInput.pressKey("F9")
  await app.waitForFrame((value) => value.includes("Plan"), { maxPasses: 200 })
  await app.mockInput.typeText("Answer A")
  app.mockInput.pressEnter()
  await app.waitFor(() => switches().length === 1, { maxPasses: 300 })
  await enterReply(app, "Replying to User Task: Second choice")
  hold.resolve(json({ name: "UnknownError", data: { message: "agent setup failed" } }, { status: 500 }))
  await app.waitForFrame((value) => value.includes("Failed to prepare session"), { maxPasses: 300 })
  await Bun.sleep(200)
  const frame = await app.waitForFrame((value) => value.includes("Replying to User Task: Second choice"), {
    maxPasses: 100,
  })
  expect(frame).not.toContain("Answer A")
  expect(setup.fake.state.answers).toEqual([])
  // Back to the session's own agent, so B's submission needs no switch.
  app.mockInput.pressKey("F9")
  await app.waitForFrame((value) => !value.includes("Plan"), { maxPasses: 200 })
  await app.mockInput.typeText("Answer B")
  app.mockInput.pressEnter()
  await app.waitFor(() => setup.fake.state.answers.length === 1, { maxPasses: 300 })
  expect(setup.fake.state.answers[0]).toMatchObject({ taskID: "msg_utask0002", body: { text: "Answer B" } })
  // A's draft is kept in the prompt history, behind B's.
  await app.waitForFrame((value) => !value.includes("Replying to User Task"), { maxPasses: 300 })
  app.mockInput.pressArrow("up")
  await app.waitForFrame((value) => value.includes("Answer B"), { maxPasses: 200 })
  app.mockInput.pressArrow("up")
  await app.waitForFrame((value) => value.includes("Answer A"), { maxPasses: 200 })
})

test("T37: shell and a command in reply mode run as usual and leave reply mode and the task", async () => {
  const setup = await replyApp()
  await using app = setup.app
  await enterReply(app)
  await app.mockInput.typeText("!")
  await app.mockInput.typeText("echo hi")
  app.mockInput.pressEnter()
  await app.waitFor(
    () => setup.fake.state.requests.some((request) => request.startsWith("POST /api/session/ses_far/shell")),
    {
      maxPasses: 300,
    },
  )
  await app.mockInput.typeText("/review now")
  app.mockInput.pressEnter()
  await app.waitFor(
    () => setup.fake.state.requests.some((request) => request.startsWith("POST /api/session/ses_far/command")),
    { maxPasses: 300 },
  )
  expect(setup.fake.state.answers).toEqual([])
  await app.waitForFrame((value) => value.includes(REPLY), { maxPasses: 100 })
})

// CP-ocp-123 T42 and 4.12i, drawn: the call row's questions and its form's answer; an async answer's mark.
test("T42: the call row shows its questions and the answer from its form; an async answer names its task", async () => {
  const asked = [
    { question: "Which court?", header: "Court", options: [{ label: "District" }, { label: "Appeals" }] },
    { question: "Which exhibits?", options: [{ label: "A" }, { label: "B" }], multiple: true },
  ]
  const fake = server({
    view: [
      called("view", 300, {
        input: {
          kind: "task",
          user: true,
          async: false,
          prompt: "Choose the court.",
          description: "Court",
          questions: asked,
        },
        metadata: {
          title: "User Task",
          user_task: { id: "msg_vt0001", action: "sent", outcome: "answered" },
          answer: [["Appeals"], ["A", "B"]],
        },
      }),
      {
        ...user("view", "My answer text", 310),
        metadata: {
          acf: {
            origin: {
              kind: "user",
              channel: "tui",
              at: 1,
              answers: { task: "msg_vt0002", subject: "Pick a filing deadline" },
            },
          },
        },
      },
    ],
  })
  await using app = await createAppFixture({
    width: 100,
    height: 40,
    config: keyed({ tabs: { mode: "off" } }),
    args: { sessionID: "ses_view" },
    fetch: fake.handler,
  })
  await app.ready
  const frame = await app.waitForFrame(
    (value) =>
      value.includes("Answered: Court: Appeals; Which exhibits?: A, B") &&
      value.includes('◇ Answer to User Task "Pick a filing deadline"'),
    { maxPasses: 300 },
  )
  expect(frame).toContain("District · Appeals")
  expect(frame).toContain("A · B  (choose any)")
  expect(frame).toContain("My answer text")
})

// CP-ocp-123 T38 (4.12d, 4.12e): a waiting task, at 60x20.
test("T38: a waiting task reads waiting, has no ? row once listed, and opens its form without reply mode", async () => {
  const formRow = (frame: string) => frame.split("\n").some((line) => line.includes("? ") && line.includes("Pick date"))
  // A form whose task the list does not hold (as before the list is read) keeps its `?` row, so it is never hidden
  // from every row.
  const unlisted = server({ tasks: [], farForm: "msg_utask0001" })
  await using first = await createAppFixture({
    width: 60,
    height: 20,
    config: keyed({ tabs: { mode: "off" }, session: { pending_asks: true } }),
    args: { sessionID: "ses_view" },
    fetch: unlisted.handler,
  })
  await first.ready
  await first.waitForFrame(formRow, { maxPasses: 300 })

  const waiting = {
    ...task("msg_utask0001", "ses_far", TARGET, "Pick date", { title: "Far work" }),
    waiting: true as const,
  }
  const fake = server({ tasks: [waiting], farForm: "msg_utask0001" })
  await using app = await createAppFixture({
    width: 60,
    height: 20,
    config: keyed({ tabs: { mode: "off" }, session: { pending_asks: true } }),
    args: { sessionID: "ses_view" },
    fetch: fake.handler,
  })
  await app.ready
  // Listed, it shows as the task's ◇ row, which says it waits, and the `?` row goes.
  const listed = await app.waitForFrame(
    (value) =>
      value.split("\n").some((line) => line.includes("Pick date · ") && line.trimEnd().endsWith("· waiting")) &&
      !formRow(value),
    { maxPasses: 300 },
  )
  expect(listed).toContain("◇ ")
  await openList(app)
  app.mockInput.pressEnter()
  // Its own view shows the waiting form in the composer's place, and no reply line.
  const view = await app.waitForFrame((value) => value.includes("Which date?"), { maxPasses: 300 })
  expect(view).not.toContain("Replying to User Task")
})

// CP-ocp-123 T39: Esc on the waiting form ends the wait and leaves the task open; choosing it then enters reply mode,
// and it is answered, with a file, through the answer route.
test("T39: Esc on a waiting form ends the wait; choosing the task then enters reply mode, and it is answered with a file", async () => {
  await using files = await tmpdir()
  const image = path.join(files.path, "scan.png")
  writeFileSync(image, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  const open = task("msg_utask0001", "ses_far", TARGET, "Pick a filing deadline", { title: "Far work" })
  const setup = await replyApp({ tasks: [{ ...open, waiting: true }], farForm: "msg_utask0001" })
  await using app = setup.app
  const state = setup.fake.state
  await openList(app)
  app.mockInput.pressEnter()
  const form = await app.waitForFrame((value) => value.includes("Which date?"), { maxPasses: 300 })
  expect(form).not.toContain(REPLY)
  app.mockInput.pressEscape()
  await app.waitFor(() => state.cancels.length === 1, { maxPasses: 300 })
  expect(state.cancels).toEqual(["/api/session/ses_far/form/frm_utask"])
  // The service ends the wait: the form goes and the task, still open, no longer waits.
  state.farForm = undefined
  state.tasks = [open]
  app.events.emit({
    id: "evt_t39_cancelled",
    created: 1,
    type: "form.cancelled",
    location: { directory },
    data: { sessionID: "ses_far", id: "frm_utask" },
  } as never)
  app.events.emit({
    id: "evt_t39_changed",
    created: 2,
    type: "interlink.user_tasks.changed",
    location: { directory },
    data: { sessionID: "ses_far" },
  } as never)
  await app.waitForFrame(
    (value) =>
      !value.includes("Which date?") &&
      !value.includes("· waiting") &&
      app.renderer.currentFocusedRenderable instanceof TextareaRenderable,
    { maxPasses: 300 },
  )
  await enterReply(app)
  await app.mockInput.pasteBracketedText(image)
  await app.waitForFrame((value) => value.includes("[Image 1]"), { maxPasses: 200 })
  await app.mockInput.typeText(" The 12th")
  app.mockInput.pressEnter()
  await app.waitFor(() => state.answers.length === 1, { maxPasses: 300 })
  expect(state.answers[0]!.taskID).toBe("msg_utask0001")
  expect(state.answers[0]!.body.text).toContain("The 12th")
  expect(state.answers[0]!.body.files).toHaveLength(1)
  expect(state.prompts).toEqual([])
})

test("24: a missing message and one hidden by a staged undo say so; a newer choice supersedes an older one", async () => {
  // The notice wraps inside the toast, so each is matched by a word that cannot break across lines.
  for (const [options, notice] of [
    [{ tasks: [task("msg_utask0001", "ses_far", "msg_far_9999", "Gone", { title: "Far work" })] }, "longer"],
    [
      {
        revert: id("far", 200),
        tasks: [task("msg_utask0001", "ses_far", TARGET, "Pick a filing deadline", { title: "Far work" })],
      },
      "staged",
    ],
  ] as const) {
    const fake = server(options)
    await using app = await createAppFixture({
      width: 140,
      height: 30,
      config: keyed({ tabs: { mode: "off" } }),
      args: { sessionID: "ses_view" },
      fetch: fake.handler,
    })
    await app.ready
    await app.waitForFrame((frame) => frame.includes(options.tasks[0]!.subject), { maxPasses: 200 })
    await openList(app)
    app.mockInput.pressEnter()
    await app.waitForFrame((frame) => frame.includes("The message this User Task") && frame.includes(notice), {
      maxPasses: 300,
    })
  }

  // Rapid reselection: A pages older (held); B is chosen before the page arrives, and only B aligns: B is the newest
  // message of the first page, A the explanation one page older.
  const page = Promise.withResolvers<void>()
  const fake = server({
    older: page.promise,
    // Newest first, as the service lists them.
    tasks: [
      task("msg_utask0002", "ses_far", id("far", 523), "Second choice", { title: "Far work", minutes: 1 }),
      task("msg_utask0001", "ses_far", id("far", 300), "First choice", { title: "Far work", minutes: 10 }),
    ],
  })
  await using app = await createAppFixture({
    width: 100,
    height: 30,
    config: keyed({ tabs: { mode: "off" } }),
    args: { sessionID: "ses_view" },
    fetch: fake.handler,
  })
  await app.ready
  await app.waitForFrame((frame) => frame.includes("First choice") && frame.includes("Second choice"), {
    maxPasses: 200,
  })
  // The list is newest first: "Second choice", then "First choice".
  await openList(app)
  app.mockInput.pressArrow("down")
  app.mockInput.pressEnter()
  await app.waitFor(() => index(fake.state.requests, olderPage) !== -1, { maxPasses: 300 })
  await openList(app)
  app.mockInput.pressEnter()
  await app.waitForFrame((value) => !value.includes("Search User Tasks"), { maxPasses: 300 })
  page.resolve()
  const frame = await waitForHighlightedFrame(app, (value) => value.includes("Filler answer 12"), { maxPasses: 300 })
  await Bun.sleep(300)
  const settled = await waitForHighlightedFrame(app, (value) => value.includes("Filler answer 12"), { maxPasses: 50 })
  expect(fake.state.posts).toEqual([])
  expect(frame).not.toContain("EXPLANATION START")
  expect(settled).not.toContain("EXPLANATION START")
})

for (const [width, height] of [
  [120, 40],
  [60, 16],
] as const)
  test(`25 at ${width}x${height}: strip and bubble beside a foreign ask; the ask stays answerable, the composer usable`, async () => {
    const own = Array.from({ length: 4 }, (_, i) =>
      task(`msg_own000${i + 1}`, "ses_view", `msg_view_000${i + 1}`, `Own question ${i + 1}`, {
        title: "Home work",
        projectID: "proj_test",
        minutes: i + 1,
      }),
    )
    const fake = server({
      asks: true,
      tasks: [...own, task("msg_far0001", "ses_far", TARGET, "Pick a filing deadline", { title: "Far work" })],
    })
    await using app = await createAppFixture({
      width,
      height,
      config: keyed({ tabs: { mode: "off" }, session: { pending_asks: true } }),
      args: { sessionID: "ses_view" },
      fetch: fake.handler,
    })
    await app.ready
    const compact = height < 20
    // The foreign question is in the asks list ("△ Far work ..."), answerable from there as CP-104 built it.
    const frame = await app.waitForFrame(
      (value) =>
        value.includes("△ Far work") &&
        (compact
          ? value.includes("1 User Task in another session") && value.includes("4 User Tasks here")
          : value.includes("Pick a filing deadline") && value.includes("+1 more")),
      { maxPasses: 300 },
    )
    if (!compact) {
      expect(frame).toContain("Own question 1")
      expect(frame).toContain("Own question 3")
      expect(frame).not.toContain("Own question 4")
    }
    // The composer still takes typing.
    await app.waitForFrame(() => app.renderer.currentFocusedRenderable instanceof TextareaRenderable, {
      maxPasses: 200,
    })
    await app.mockInput.typeText("still usable")
    await app.waitForFrame((value) => value.includes("still usable"), { maxPasses: 100 })
    // "+1 more" (or the one-line form) opens the list.
    const rows = (await app.waitForFrame(() => true)).split("\n")
    const text = compact ? "4 User Tasks here" : "+1 more"
    const y = rows.findIndex((row) => row.includes(text))
    await app.mockMouse.click(rows[y]!.indexOf(text) + 1, y)
    await app.waitForFrame((value) => value.includes("Search User Tasks") || value.includes("Home work"), {
      maxPasses: 200,
    })
    await app.waitForFrame(() => app.renderer.currentFocusedRenderable instanceof InputRenderable, { maxPasses: 200 })
  })

// Audit A3: a chosen question keeps its choices on screen. At 60x20 both groups are full (three rows and "+1 more"
// each), so without the rule the question's choices fall below the frame. With one shown, the groups take their
// one-line counts, which still open the list. 60x19 (already compact) and no tasks are the controls.
for (const [height, full] of [
  [20, true],
  [19, true],
  [20, false],
] as const)
  test(`25 at 60x${height}, ${full ? "four tasks in each group" : "no tasks"}: a chosen ask shows its choices`, async () => {
    const tasks = full
      ? (["ses_view", "ses_far"] as const).flatMap((sessionID) =>
          Array.from({ length: 4 }, (_, i) =>
            task(`msg_${sessionID}_task${i}`, sessionID, `msg_${sessionID}_src${i}`, `Subject ${sessionID} ${i}`, {
              title: sessionID === "ses_view" ? "Home work" : "Far work",
              minutes: i + 1,
            }),
          ),
        )
      : []
    const fake = server({ asks: 3, tasks })
    await using app = await createAppFixture({
      width: 60,
      height,
      config: keyed({ tabs: { mode: "off" }, session: { pending_asks: true } }),
      args: { sessionID: "ses_view" },
      fetch: fake.handler,
    })
    await app.ready
    await app.waitForFrame(
      (value) =>
        value.includes("△") &&
        (!full || (height < 20 ? value.includes("4 User Tasks here") : value.includes("+1 more"))),
      { maxPasses: 300 },
    )
    // Choose the first question through the palette, as the asks list's own tests do; a click on its row is the same.
    app.mockInput.pressKey("p", { ctrl: true })
    await app.waitForFrame((value) => value.includes("Commands"), { maxPasses: 200 })
    await app.mockInput.typeText("Answer pending")
    await app.waitForFrame((value) => value.includes("Answer pending questions"), { maxPasses: 200 })
    app.mockInput.pressEnter()
    await app.waitForFrame(listShown, { maxPasses: 200 })
    // CP-ocp-123 4.12c: the User Tasks list holds User Tasks first; the search finds the permission requests.
    await app.mockInput.typeText("Shell command")
    await app.waitForFrame((value) => value.includes("△ Shell command"), { maxPasses: 200 })
    app.mockInput.pressEnter()
    const shown = await app.waitForFrame((value) => value.includes("Permission required") && /reject/i.test(value), {
      maxPasses: 200,
    })
    if (full) {
      expect(shown).toContain("4 User Tasks in other sessions")
      expect(shown).toContain("4 User Tasks here")
      expect(shown).not.toContain("+1 more")
    }
  })

// The same for this session's own questions: a permission prompt and a form replace the composer, and the groups
// give way to their choices in the same way.
for (const own of ["permission", "form"] as const)
  test(`25 at 60x20, four tasks in each group: this session's own ${own} shows its choices`, async () => {
    const tasks = (["ses_view", "ses_far"] as const).flatMap((sessionID) =>
      Array.from({ length: 4 }, (_, i) =>
        task(`msg_${sessionID}_task${i}`, sessionID, `msg_${sessionID}_src${i}`, `Subject ${sessionID} ${i}`, {
          title: sessionID === "ses_view" ? "Home work" : "Far work",
          minutes: i + 1,
        }),
      ),
    )
    const fake = server({ own, tasks })
    await using app = await createAppFixture({
      width: 60,
      height: 20,
      config: keyed({ tabs: { mode: "off" }, session: { pending_asks: true } }),
      args: { sessionID: "ses_view" },
      fetch: fake.handler,
    })
    await app.ready
    const shown = await app.waitForFrame(
      (value) =>
        value.includes("4 User Tasks here") &&
        (own === "permission"
          ? value.includes("Permission required") && /reject/i.test(value)
          : value.includes("Staging") && value.includes("Production")),
      { maxPasses: 300 },
    )
    expect(shown).toContain("4 User Tasks in other sessions")
    expect(shown).not.toContain("+1 more")
  })

test("25: the list groups by session with distinct labels; the home count reads the same snapshot", async () => {
  const fake = server({
    tasks: [
      task("msg_lst0001", "ses_alpha_aaaaaa", "msg_a", "Alpha subject", { title: "Review", projectID: "proj_test" }),
      task("msg_lst0002", "ses_beta_bbbbbb", "msg_b", "Beta subject", { title: "Review", projectID: "proj_test" }),
    ],
  })
  await using app = await createAppFixture({
    width: 120,
    height: 30,
    config: keyed({ tabs: { mode: "off" } }),
    fetch: fake.handler,
  })
  await app.ready
  await app.waitForFrame((frame) => frame.includes("2 User Tasks"), { maxPasses: 200 })
  await openList(app)
  const frame = await app.waitForFrame((value) => value.includes("Alpha subject") && value.includes("Beta subject"), {
    maxPasses: 200,
  })
  expect(frame).toContain("aaaaaa")
  expect(frame).toContain("bbbbbb")
})

// §14.13: an entry is its subject alone; its group names the session and its footer the age, which tells apart two of
// one session's tasks that share a subject.
test("14.13: list entries carry no agent; two of one session's tasks with one subject differ by age", async () => {
  const sent = (taskID: string, messageID: string, minutes: number) =>
    ({
      ...task(taskID, "ses_alpha_aaaaaa", messageID, "Same subject", {
        title: "Review",
        projectID: "proj_test",
        minutes,
      }),
      sender: {
        sessionID: "ses_alpha_aaaaaa",
        projectID: "proj_test",
        agentID: "principal",
        profile: { state: "none" },
        served: { state: "unknown" },
        scope: "attempt",
      },
    }) as AcfUserTasks.Task
  const fake = server({ tasks: [sent("msg_lst0003", "msg_c", 5), sent("msg_lst0004", "msg_d", 120)] })
  await using app = await createAppFixture({
    width: 120,
    height: 30,
    config: keyed({ tabs: { mode: "off" } }),
    fetch: fake.handler,
  })
  await app.ready
  await app.waitForFrame((frame) => frame.includes("2 User Tasks"), { maxPasses: 200 })
  await openList(app)
  const frame = await app.waitForFrame((value) => value.includes("◇ Same subject") && value.includes("2h ago"), {
    maxPasses: 200,
  })
  // Each entry is its subject's line and the line below it: its time and its session.
  const rows = frame.split("\n")
  const entries = rows.flatMap((line, index) =>
    line.includes("◇ Same subject") ? [`${line}\n${rows[index + 1]}`] : [],
  )
  expect(entries).toHaveLength(2)
  expect(entries.some((entry) => entry.includes("principal"))).toBe(false)
  expect(entries.filter((entry) => entry.includes("· 5m ago · Review"))).toHaveLength(1)
  expect(entries.filter((entry) => entry.includes("· 2h ago · Review"))).toHaveLength(1)
})

// §14.4 F4: a strip row names its project's folder rather than the agent, and says "tab here" when its session is
// already a tab in this window. Go to a task in ses_far: there the strip shows ses_view's task (a tab since the window
// opened on it) and a task of a session never opened.
for (const tabs of [true, false])
  test(`F4 (tabs ${tabs ? "on" : "off"}): a strip row is folder, title, subject and age; "tab here" only for a tab`, async () => {
    const fake = server({
      tasks: [
        task("msg_f4far", "ses_far", TARGET, "Pick a filing deadline", { title: "Far work", minutes: 1 }),
        task("msg_f4view", "ses_view", id("view", 10), "Alpha subject", { title: "Home work", projectID: "proj_test" }),
        task("msg_f4other", "ses_other", "msg_o", "Other subject", { title: "Other work", projectID: "proj_test" }),
      ],
    })
    await using app = await createAppFixture({
      width: 120,
      height: 30,
      config: keyed(tabs ? {} : { tabs: { mode: "off" } }),
      args: { sessionID: "ses_view" },
      fetch: fake.handler,
    })
    await app.ready
    await app.waitForFrame((frame) => frame.includes("Pick a filing deadline"), { maxPasses: 200 })
    // The list is newest first: the far task is chosen.
    await openList(app)
    app.mockInput.pressEnter()
    const frame = await waitForHighlightedFrame(
      app,
      (value) =>
        value.includes("EXPLANATION START") && value.includes("Alpha subject") && value.includes("Other subject"),
      { maxPasses: 300 },
    )
    const strip = (subject: string) => rowsWith(frame, subject)[0] ?? ""
    expect(strip("Alpha subject")).toContain('opencode · "Home work" · Alpha subject · 5m')
    expect(strip("Other subject")).toContain('opencode · "Other work" · Other subject · 5m')
    // No agent on a strip row.
    expect(strip("Alpha subject")).not.toContain("an agent")
    expect(strip("Alpha subject").endsWith("tab here")).toBe(tabs)
    expect(strip("Other subject")).not.toContain("tab here")
  })

// §14.11 (review S2): the strip uses the project list the client loads on connecting. When that read fails, a row
// has no folder label, and the strip makes no read of its own.
test("F4: with the project list unavailable a strip row has no folder, and the strip reads it no further", async () => {
  const fake = server({
    projectFails: true,
    tasks: [
      task("msg_f4far", "ses_far", TARGET, "Pick a filing deadline", { title: "Far work", minutes: 1 }),
      task("msg_f4other", "ses_other", "msg_o", "Other subject", { title: "Other work", projectID: "proj_test" }),
    ],
  })
  await using app = await createAppFixture({
    width: 120,
    height: 30,
    config: keyed({ tabs: { mode: "off" } }),
    args: { sessionID: "ses_view" },
    fetch: fake.handler,
  })
  await app.ready
  const frame = await app.waitForFrame((value) => value.includes("Other subject"), { maxPasses: 300 })
  await Bun.sleep(300)
  expect(rowsWith(frame, "Other subject")[0]).toContain('"Other work" · Other subject · 5m')
  expect(rowsWith(frame, "Other subject")[0]).not.toContain("opencode ·")
  // The client reads the list once per connection (a reset event stream reconnects); the strip adds no read.
  const count = (prefix: string) => fake.state.requests.filter((request) => request.startsWith(prefix)).length
  expect(count("GET /api/project")).toBeGreaterThan(0)
  expect(count("GET /api/project")).toBeLessThanOrEqual(count("GET /api/event"))
})

test("26: the sent row names the user and opens the list; closed is an ordinary row; pending is not a link", async () => {
  const fake = server({
    tasks: [task("msg_view0001", "ses_view", id("view", 10), "Pick a filing deadline", { title: "Home work" })],
    view: [
      user("view", "Start", 5),
      sentCall("view", 10, "Pick a filing deadline", "msg_view0001"),
      called("view", 20, {
        input: { cancel: "msg_view0001" },
        metadata: { title: "User Task", user_task: { id: "msg_view0001", action: "closed" } },
      }),
    ],
  })
  await using app = await createAppFixture({
    width: 120,
    height: 30,
    config: keyed({ tabs: { mode: "off" } }),
    args: { sessionID: "ses_view" },
    fetch: fake.handler,
  })
  await app.ready
  const frame = await app.waitForFrame((value) => value.includes("Interlink: User Task to the user"), {
    maxPasses: 300,
  })
  expect(frame.split("\n").filter((row) => row.includes("Interlink: User Task to the user"))).toHaveLength(1)
  expect(frame).not.toContain("Interlink: cancel")
  const rows = frame.split("\n")
  const y = rows.findIndex((row) => row.includes("Interlink: User Task to the user"))
  await app.mockMouse.click(rows[y]!.indexOf("the user") + 1, y)
  await app.waitForFrame(() => app.renderer.currentFocusedRenderable instanceof InputRenderable, { maxPasses: 200 })
})

// §14.4 C22: the call's row shows the subject, and the explanation in full below it, open, rendered as a reply is.
const LAYOUT = [
  "## Layout options",
  "",
  "- First layout",
  "- Second layout",
  "",
  "```ts",
  "const answer = 42",
  "```",
].join("\n")
const rowsWith = (frame: string, needle: string) =>
  frame
    .split("\n")
    .filter((row) => row.includes(needle))
    .map((row) => row.trim())

for (const [width, height] of [
  [120, 40],
  [60, 20],
] as const)
  test(`C22 at ${width}x${height}: the row shows the subject and the whole explanation, open, as a reply renders`, async () => {
    const wide = width === 120
    const fake = server({
      view: [
        user("view", "Start", 5),
        // Wide: the same Markdown as an ordinary reply, to compare the two renderings line by line.
        ...(wide ? [said("view", LAYOUT, 8)] : []),
        sentCall("view", 10, "Choose a layout", "msg_view0002", LAYOUT),
      ],
    })
    await using app = await createAppFixture({
      width,
      height,
      config: keyed({ tabs: { mode: "off" } }),
      args: { sessionID: "ses_view" },
      fetch: fake.handler,
    })
    await app.ready
    // Markdown text is drawn once highlighting settles.
    const frame = await waitForHighlightedFrame(
      app,
      (value) =>
        value.includes("Interlink: User Task to the user") &&
        rowsWith(value, "First layout").length === (wide ? 2 : 1) &&
        rowsWith(value, "Layout options").length === (wide ? 2 : 1),
      { maxPasses: 300 },
    )
    const rows = frame.split("\n")
    const row = rows.findIndex((value) => value.includes("Interlink: User Task to the user"))
    // The subject sits on the row (its second line); the explanation follows without expanding anything.
    expect(rows[row + 1]).toContain("Choose a layout")
    // Markdown, not source: no heading marks or code fences, as an assistant reply draws it.
    expect(frame).not.toContain("## Layout options")
    expect(frame).not.toContain("```")
    for (const needle of ["Layout options", "First layout", "Second layout", "const answer = 42"]) {
      const drawn = rowsWith(frame, needle)
      expect(drawn.length).toBe(wide ? 2 : 1)
      // The body draws each line exactly as the reply above it does.
      if (wide) expect(drawn[1]).toBe(drawn[0])
    }
  })

for (const notices of ["show", undefined] as const)
  test(`C22 (notices ${notices ?? "unset"}): each body starts open; a click on a row collapses only that one, a second reopens it`, async () => {
    // §14.11 (review M3): the two calls share one call ID, in different messages, as a provider may give them. Each row
    // keeps its own open state all the same.
    const fake = server({
      view: [
        user("view", "Start", 5),
        sentCall("view", 10, "First subject", "msg_view0003", "FIRST BODY TEXT", { callID: "call_shared" }),
        sentCall("view", 20, "Second subject", "msg_view0004", "SECOND BODY TEXT", { callID: "call_shared" }),
      ],
    })
    await using app = await createAppFixture({
      width: 120,
      height: 30,
      config: keyed({ tabs: { mode: "off" }, ...(notices ? { session: { notices } } : {}) }),
      args: { sessionID: "ses_view" },
      fetch: fake.handler,
    })
    await app.ready
    // Markdown settles after its first draw; place the click on the settled layout.
    await waitForHighlightedFrame(
      app,
      (value) => value.includes("FIRST BODY TEXT") && value.includes("SECOND BODY TEXT"),
      {
        maxPasses: 300,
      },
    )
    // The row's own click, not its "the user" link (which opens the list): its subject line, or its first line. Two
    // clicks on one cell in quick succession would be a double-click, which selects a word instead.
    const clickRow = async (subject: string, line: "subject" | "first") => {
      const rows = app.captureCharFrame().split("\n")
      const at = rows.findIndex((value) => value.includes(subject))
      const y = line === "subject" ? at : at - 1
      await app.mockMouse.click(rows[y]!.indexOf(line === "subject" ? subject : "Interlink") + 1, y)
    }
    await clickRow("First subject", "subject")
    // Markdown redraws after the layout changes; wait for the settled frame.
    const collapsed = await waitForHighlightedFrame(
      app,
      (value) => !value.includes("FIRST BODY TEXT") && value.includes("SECOND BODY TEXT"),
      { maxPasses: 300 },
    )
    expect(collapsed).toContain("First subject")
    // No raw-input expansion: it would repeat `prompt`.
    expect(collapsed).not.toContain("prompt:")
    expect(collapsed).not.toContain("kind:")
    await Bun.sleep(600)
    await clickRow("First subject", "first")
    const reopened = await waitForHighlightedFrame(
      app,
      (value) => value.includes("FIRST BODY TEXT") && value.includes("SECOND BODY TEXT"),
      { maxPasses: 300 },
    )
    expect(reopened).not.toContain("prompt:")
  })

test("C22: a click on a path in the body shows it in the file manager; elsewhere in the body, nothing happens", async () => {
  await using state = await tmpdir()
  const folder = path.join(state.path, "task notes")
  mkdirSync(folder)
  const file = path.join(folder, "layout-report.md")
  writeFileSync(file, "x")
  const spawn = Bun.spawn
  const reveals: string[][] = []
  // Every file-manager launch is recorded and faked, so a regression cannot open a window here.
  const launcher = /(?:^|[\\/])(?:explorer\.exe|powershell\.exe|dbus-send|xdg-open|open)$/i
  using _spawn = spyOn(Bun, "spawn").mockImplementation(((cmd: string[], options?: object) => {
    if (!Array.isArray(cmd) || !launcher.test(String(cmd[0]))) return spawn(cmd as never, options as never)
    reveals.push(cmd)
    return { exited: Promise.resolve(0) } as never
  }) as never)
  const fake = server({
    view: [
      user("view", "Start", 5),
      sentCall("view", 10, "Review the report", "msg_view0005", `Report saved at \`${file}\`.\n\nPlease review it.`),
    ],
  })
  await using app = await createAppFixture({
    width: 140,
    height: 30,
    state: state.path,
    config: keyed({ tabs: { mode: "off" } }),
    args: { sessionID: "ses_view" },
    fetch: fake.handler,
  })
  await app.ready
  await waitForHighlightedFrame(app, (value) => value.includes("layout-report.md") && value.includes("Please review"), {
    maxPasses: 300,
  })
  const click = async (needle: string) => {
    const rows = app.captureCharFrame().split("\n")
    const y = rows.findIndex((value) => value.includes(needle))
    await app.mockMouse.click(rows[y]!.indexOf(needle) + 1, y)
    await Bun.sleep(100)
  }
  await click("Please review")
  // Not a path: no reveal, and the body stays open (only the row's own click collapses it).
  expect(reveals).toEqual([])
  expect(app.captureCharFrame()).toContain("Please review")
  await click("layout-report.md")
  await app.waitFor(() => reveals.length === 1, { maxPasses: 300 })
  expect(reveals).toEqual([planReveal(file, platform())!.cmd])
  expect(app.captureCharFrame()).toContain("Please review")
})

test.each(groupingModes)("C22: a refused or failed User Task keeps no subject line or body (%s)", async (verbosity) => {
  const fake = server({
    view: [
      user("view", "Start", 5),
      called("view", 10, {
        input: { kind: "task", user: true, prompt: "REFUSED BODY TEXT", description: "Refused subject" },
        error: "Permission denied: you may not send User Tasks.",
      }),
      sentCall("view", 20, "Accepted subject", "msg_view0006", "ACCEPTED BODY TEXT"),
    ],
  })
  await using app = await createAppFixture({
    width: 120,
    height: 30,
    config: keyed({ tabs: { mode: "off" }, session: { verbosity } }),
    args: { sessionID: "ses_view" },
    fetch: fake.handler,
  })
  await app.ready
  // The accepted call is readable in both. Medium shows the refused call as its generic row; low folds it.
  const frame = await waitForHighlightedFrame(
    app,
    (value) =>
      value.includes("ACCEPTED BODY TEXT") &&
      (verbosity === "medium"
        ? rowsWith(value, "Interlink: User Task to").length === 2
        : /^\s*\+ \d+ tools?\b/m.test(value)),
    { maxPasses: 300 },
  )
  expect(frame).not.toContain("REFUSED BODY TEXT")
  expect(frame).not.toContain("Refused subject")
  expect(rowsWith(frame, "Interlink: User Task to")).toHaveLength(verbosity === "medium" ? 2 : 1)
})

test("27: the command is reachable from home and session, unbound by default, and absent while not offered", async () => {
  const tasks = [task("msg_utask0001", "ses_far", TARGET, "Pick a filing deadline", { title: "Far work" })]
  // ACF: the default key is still "none". Upstream #66841 consumes a leader miss without typing its suffix.
  {
    const fake = server({ tasks })
    await using app = await createAppFixture({
      width: 120,
      height: 30,
      config: { animations: false, tabs: { mode: "off" } },
      args: { sessionID: "ses_view" },
      fetch: fake.handler,
    })
    await app.ready
    await app.waitForFrame(
      (value) =>
        value.includes("Pick a filing deadline") && app.renderer.currentFocusedRenderable instanceof TextareaRenderable,
      { maxPasses: 200 },
    )
    const prompt = app.renderer.currentFocusedRenderable as TextareaRenderable
    const draft = prompt.plainText
    app.mockInput.pressKey("x", { ctrl: true })
    app.mockInput.pressKey("j")
    await app.renderOnce()
    expect(prompt.plainText).toBe(draft)
    expect(app.renderer.currentFocusedRenderable).toBe(prompt)
    expect(listShown(app.captureCharFrame())).toBe(false)
  }
  // ACF's cli.json line binds <leader>j: from home it opens the list.
  {
    const fake = server({ tasks })
    await using app = await createAppFixture({
      width: 120,
      height: 30,
      config: { animations: false, tabs: { mode: "off" }, keybinds: { "session.user_tasks": "<leader>j" } },
      fetch: fake.handler,
    })
    await app.ready
    await app.waitForFrame((value) => value.includes("1 User Task"), { maxPasses: 200 })
    app.mockInput.pressKey("x", { ctrl: true })
    app.mockInput.pressKey("j")
    await app.waitForFrame((value) => value.includes("Far work") && value.includes("Pick a filing deadline"), {
      maxPasses: 200,
    })
    await app.waitForFrame(() => app.renderer.currentFocusedRenderable instanceof InputRenderable, { maxPasses: 200 })
  }
  // The palette lists it while offered and not otherwise.
  for (const enabled of [true, false]) {
    const fake = server({ enabled, tasks: enabled ? tasks : [] })
    await using app = await createAppFixture({
      width: 120,
      height: 30,
      config: { animations: false, tabs: { mode: "off" } },
      args: { sessionID: "ses_view" },
      fetch: fake.handler,
    })
    await app.ready
    await app.waitFor(() => fake.state.requests.some((request) => request.includes("/interlink/user-tasks")), {
      maxPasses: 300,
    })
    await Bun.sleep(200)
    app.mockInput.pressKey("p", { ctrl: true })
    await app.waitForFrame((value) => value.includes("Commands"), { maxPasses: 200 })
    await app.mockInput.typeText("User Tasks")
    await Bun.sleep(200)
    const frame = await app.waitForFrame(() => true)
    // The search input shows the typed text; the command, when offered, is a second row.
    expect(frame.split("\n").filter((row) => row.includes("User Tasks")).length).toBe(enabled ? 2 : 1)
  }
}, 20_000)

test("28: a window on an Interlink-off project offers another project's task; a service offering none shows nothing", async () => {
  for (const enabled of [true, false]) {
    const fake = server({
      enabled,
      interlink: false,
      tasks: enabled ? [task("msg_utask0001", "ses_far", TARGET, "Pick a filing deadline", { title: "Far work" })] : [],
    })
    await using app = await createAppFixture({
      width: 120,
      height: 30,
      config: { animations: false, tabs: { mode: "off" } },
      args: { sessionID: "ses_view" },
      fetch: fake.handler,
    })
    await app.ready
    await app.waitFor(() => fake.state.requests.some((request) => request.includes("/interlink/user-tasks")), {
      maxPasses: 300,
    })
    if (enabled) {
      await app.waitForFrame((value) => value.includes("Pick a filing deadline"), { maxPasses: 200 })
      continue
    }
    await Bun.sleep(300)
    const frame = await app.waitForFrame(() => true)
    expect(frame).not.toContain("User Task")
  }
})

// CP-ocp-125 T2: history in the User Tasks list. The recently ended User Tasks come last, under Completed, each with how
// it ended and when on its second line; choosing one opens its call with no reply mode, and one cancelled by undo opens
// nothing. Every row names its session.
const ended = (
  taskID: string,
  subject: string,
  outcome: Omit<AcfUserTasks.Ended, "task">,
  input: { sessionID?: string; messageID?: string; title?: string; minutes?: number; now?: number } = {},
): AcfUserTasks.Ended => ({
  task: task(taskID, input.sessionID ?? "ses_far", input.messageID ?? TARGET, subject, {
    title: input.title ?? "Far work",
  }),
  ...outcome,
  ...(outcome.ended === "gone" ? {} : { at: (input.now ?? Date.now()) - (input.minutes ?? 5) * 60_000 }),
})
const done = (now: number) => [
  ended("msg_done0001", "Answered by message", { ended: "answered", by: "message" }, { now }),
  ended("msg_done0002", "Answer still queued", { ended: "answered", by: "message", queued: true }, { now }),
  ended("msg_done0003", "Answered on its form", { ended: "answered", by: "form" }, { now }),
  ended("msg_done0004", "Cancelled by the agent", { ended: "cancelled" }, { now }),
  ended("msg_done0005", "Its call was undone", { ended: "gone" }, { now }),
]
const DONE = done(Date.now())

describe("CP-ocp-125 T2: the history helpers", () => {
  test("a completed row's time says how it ended, when and how long ago; one cancelled by undo has no time", () => {
    const now = new Date(2026, 10, 29, 14, 30).getTime()
    const recent = done(now)
    const at = (item: AcfUserTasks.Ended) => userTaskClock(item.at!, now)
    expect(recent.map((item) => userTaskCompletedLine(item, now))).toEqual([
      `answered ${at(recent[0]!)} · 5m ago`,
      `answer queued ${at(recent[1]!)} · 5m ago`,
      `answered on the form ${at(recent[2]!)} · 5m ago`,
      `cancelled by the agent ${at(recent[3]!)} · 5m ago`,
      "cancelled by undo",
    ])
    // A recorded end with no time keeps how it ended.
    expect(userTaskCompletedLine({ ...recent[0]!, at: undefined }, now)).toBe("answered")
  })

  // Sean, Nov 29: "don't make people do math". The clock is the transcript footer's own: its time today; its date and
  // time (`Locale.datetime`, what a message footer shows) any other day.
  test("the clock reads as the transcript's footers do, then how long ago", () => {
    const now = new Date(2026, 10, 29, 14, 30).getTime()
    const today = new Date(2026, 10, 29, 14, 5).getTime()
    const yesterday = new Date(2026, 10, 28, 9, 5).getTime()
    expect(userTaskClock(today, now)).toBe(Locale.time(today))
    expect(userTaskClock(today, now)).not.toContain(new Date(today).toLocaleDateString())
    expect(userTaskClock(yesterday, now)).toBe(Locale.datetime(yesterday))
    expect(userTaskWhen(today, now)).toBe(`${Locale.time(today)} · 25m ago`)
    expect(userTaskWhen(now - 30_000, now)).toEndWith(" · just now")
    expect(userTaskWhen(now - 3 * 3_600_000, now)).toEndWith(" · 3h ago")
    expect(userTaskWhen(yesterday, now)).toBe(`${Locale.datetime(yesterday)} · 1d ago`)
  })

  test("an open task's time: sent, when, how long ago, and waiting while its call waits", () => {
    const now = new Date(2026, 10, 29, 14, 30).getTime()
    const created = new Date(2026, 10, 29, 14, 18).getTime()
    expect(userTaskSentLine({ created }, now)).toBe(`sent ${Locale.time(created)} · 12m ago`)
    expect(userTaskSentLine({ created, waiting: true }, now)).toBe(`sent ${Locale.time(created)} · 12m ago · waiting`)
  })

  test("the second line keeps the time whole and cuts where it waits from its end", () => {
    const time = "sent 2:05 PM · 12m ago"
    const where = "A long session title · far-project · abc123"
    const cut = userTaskRowDetail(time, where, 40)
    expect(cut.startsWith(`  ${time} · A`)).toBe(true)
    expect(cut.endsWith("…")).toBe(true)
    expect(cut.length).toBe(40)
    expect(userTaskRowDetail(time, where, 80)).toBe(`  ${time} · ${where}`)
    // No room for where it waits: the time alone. No time (a permission request, a question): where it waits alone.
    expect(userTaskRowDetail(time, where, time.length + 5)).toBe(`  ${time}`)
    expect(userTaskRowDetail(undefined, where, 10)).toBe(`  ${where}`)
  })

  test("a session's label is its title, even one that names a section: sessions head no groups", () => {
    const labels = userTaskSessionLabels(
      [
        task("msg_g1", "ses_pend_aaaaaa", "msg_a", "One", { title: "Pending", projectID: "proj_test" }),
        task("msg_g2", "ses_comp_bbbbbb", "msg_b", "Two", { title: "Completed", projectID: "proj_test" }),
      ],
      () => "test",
    )
    expect([...labels.values()]).toEqual(["Pending", "Completed"])
  })

  test("a refused answer: what blocked it, said the same to anyone, and the draft kept", () => {
    expect(userTaskAnswerRefusal("waiting")).toBe(
      "Answer not sent: it is waiting for an answer on its form. The draft is kept.",
    )
    expect(userTaskAnswerRefusal("closed")).toBe("Answer not sent: it is already closed. The draft is kept.")
  })
})

async function historyApp(options: Options, config: Record<string, unknown> = {}) {
  const fake = server(options)
  const app = await createAppFixture({
    width: 120,
    height: 44,
    config: keyed({ tabs: { mode: "off" }, ...config }),
    args: { sessionID: "ses_view" },
    fetch: fake.handler,
  })
  await app.ready
  await app.waitFor(() => fake.state.requests.some((request) => request.includes("/interlink/user-tasks")), {
    maxPasses: 300,
  })
  return { fake, app }
}

test("T2: Pending, then Completed; each row its mark and subject, then its time and its session", async () => {
  const clock = new Date(2026, 10, 29, 14, 30)
  const now = clock.getTime()
  setSystemTime(clock)
  try {
    const open = task("msg_utask0001", "ses_far", TARGET, "Pick a filing deadline", { title: "Far work" })
    const recent = done(now)
    const setup = await historyApp({ tasks: [open], recent })
    await using app = setup.app
    await app.waitForFrame((value) => value.includes("Pick a filing deadline"), { maxPasses: 200 })
    await openList(app)
    const frame = await app.waitForFrame((value) => value.includes("◇ Its call was undone"), { maxPasses: 300 })
    const rows = frame.split("\n")
    const at = (text: string) => rows.findIndex((row) => row.includes(text))
    const pending = rows.findIndex((row) => row.trim() === "Pending")
    const completed = rows.findIndex((row) => row.trim() === "Completed")
    expect(pending).toBeGreaterThan(-1)
    expect(at("◇ Pick a filing deadline")).toBe(pending + 1)
    expect(rows[pending + 2]!.trim()).toBe(`${userTaskSentLine(open, now)} · Far work`)
    expect(completed).toBeGreaterThan(pending + 2)
    for (const item of recent) {
      const row = at(`◇ ${item.task.subject}`)
      expect(row).toBeGreaterThan(completed)
      expect(rows[row + 1]!.trim()).toBe(`${userTaskCompletedLine(item, now)} · Far work`)
    }
    expect(rows[at("◇ Answered by message") + 1]!.trim()).toContain("5m ago")
    expect(rows[at("◇ Its call was undone") + 1]!.trim()).toBe("cancelled by undo · Far work")
  } finally {
    setSystemTime()
  }
})

test("T2: choosing a completed row opens its call with no reply mode; one cancelled by undo says why and opens nothing", async () => {
  {
    const setup = await historyApp({ recent: [DONE[0]!] })
    await using app = setup.app
    await openList(app)
    await app.waitForFrame((value) => value.includes("Answered by message"), { maxPasses: 300 })
    app.mockInput.pressEnter()
    await app.waitFor(() => setup.fake.state.requests.some(olderPage), { maxPasses: 300 })
    const frame = await waitForHighlightedFrame(app, (value) => value.includes("EXPLANATION START"), {
      maxPasses: 300,
    })
    expect(frame).toContain("Interlink: User Task to the user")
    expect(frame).not.toContain("Replying to User Task")
    expect(setup.fake.state.posts).toEqual([])
  }
  {
    // The completed row's route names no reply. CP-123 enters reply mode only for a task listed open, which would hide a
    // reply on the route; so here the same task is also listed open, and only the route's own reply could enter it.
    const reopened = task(DONE[0]!.task.id, "ses_far", TARGET, "Reopened since", { title: "Far work" })
    const setup = await historyApp({ tasks: [reopened], recent: [DONE[0]!] })
    await using app = setup.app
    await openList(app)
    await app.waitForFrame((value) => value.includes("◇ Reopened since") && value.includes("◇ Answered by message"), {
      maxPasses: 300,
    })
    // Down to the completed row. Had Enter chosen the open row instead, reply mode would follow and fail this case too.
    app.mockInput.pressArrow("down")
    await app.renderOnce()
    app.mockInput.pressEnter()
    await app.waitFor(() => setup.fake.state.requests.some(olderPage), { maxPasses: 300 })
    const frame = await waitForHighlightedFrame(app, (value) => value.includes("EXPLANATION START"), {
      maxPasses: 300,
    })
    expect(frame).not.toContain("Replying to User Task")
    expect(setup.fake.state.posts).toEqual([])
  }
  {
    const setup = await historyApp({ recent: [DONE[4]!] })
    await using app = setup.app
    await openList(app)
    await app.waitForFrame((value) => value.includes("Its call was undone"), { maxPasses: 300 })
    app.mockInput.pressEnter()
    const frame = await app.waitForFrame((value) => value.includes(USER_TASK_UNDONE_NOTICE), { maxPasses: 300 })
    // The list stays open, and nothing of the far session is read.
    expect(listShown(frame)).toBe(true)
    expect(frame).toContain("Completed")
    expect(setup.fake.state.requests.some((request) => request.includes("/api/session/ses_far/message"))).toBe(false)
  }
})

test("T2: search finds a completed row, and a row by its session; sessions titled like the sections head nothing", async () => {
  {
    const setup = await historyApp({
      tasks: [
        task("msg_utask0002", "ses_pend_aaaaaa", "msg_a", "Review the filing", {
          title: "Pending",
          projectID: "proj_test",
        }),
        task("msg_utask0003", "ses_comp_bbbbbb", "msg_b", "Review the exhibits", {
          title: "Completed",
          projectID: "proj_test",
        }),
      ],
      recent: [ended("msg_done0006", "Review the draft", { ended: "cancelled" })],
    })
    await using app = setup.app
    await openList(app)
    const sections = (frame: string) => {
      const rows = frame.split("\n").map((row) => row.trim())
      return {
        pending: rows.filter((row) => row === "Pending").length,
        completed: rows.filter((row) => row === "Completed").length,
        // The sessions titled like the sections are named on their rows' second lines.
        named: rows.some((row) => row.endsWith("· Pending")) && rows.some((row) => row.endsWith("· Completed")),
      }
    }
    const full = await app.waitForFrame((value) => value.includes("◇ Review the draft"), { maxPasses: 300 })
    expect(sections(full)).toEqual({ pending: 1, completed: 1, named: true })
    await app.mockInput.typeText("Review")
    const searched = await app.waitForFrame(
      (value) => value.includes("◇ Review the draft") && value.includes("◇ Review the filing"),
      { maxPasses: 300 },
    )
    expect(sections(searched)).toEqual({ pending: 1, completed: 1, named: true })
    await app.mockInput.typeText(" the draft")
    const narrowed = await app.waitForFrame((value) => !value.includes("◇ Review the filing"), { maxPasses: 300 })
    expect(sections(narrowed)).toEqual({ pending: 0, completed: 1, named: false })
    const rows = narrowed.split("\n")
    const row = rows.findIndex((line) => line.includes("◇ Review the draft"))
    // Its session has no open task here, and its row still names it.
    expect(rows[row + 1]!.trim()).toStartWith("cancelled by the agent ")
    expect(rows[row + 1]!.trim()).toEndWith(" · Far work")
  }
  // A session's name finds its rows, as its group header did: two tasks of one subject, told apart by their sessions.
  {
    const setup = await historyApp({
      tasks: [
        task("msg_utask0004", "ses_far", TARGET, "Pick a filing deadline", { title: "Far work" }),
        task("msg_utask0005", "ses_motion_cccccc", "msg_c", "Pick a filing deadline", {
          title: "Motion draft",
          projectID: "proj_test",
        }),
      ],
    })
    await using app = setup.app
    await openList(app)
    await app.mockInput.typeText("Motion")
    const found = await app.waitForFrame(
      (value) =>
        value.split("\n").some((row) => row.trim().endsWith("· Motion draft")) && !value.includes("· Far work"),
      { maxPasses: 300 },
    )
    expect(found.split("\n").filter((row) => row.includes("◇ Pick a filing deadline")).length).toBe(1)
  }
})

// CP-ocp-125 T3: the command's gate is unchanged, `enabled || pending_asks`; a list with only recent tasks is enabled.
test("T3: the list opens on an empty enabled list and on one with only recent tasks", async () => {
  for (const recent of [[], [DONE[3]!]]) {
    const setup = await historyApp({ tasks: [], recent })
    await using app = setup.app
    await openList(app)
    const frame = await app.waitForFrame(
      (value) => value.includes(recent.length === 0 ? "No User Tasks." : "Cancelled by the agent"),
      { maxPasses: 300 },
    )
    if (recent.length > 0) expect(frame).toContain("Completed")
  }
})

test("T2: a failed read says so, with or without a list read before", async () => {
  // Never read: with nothing else to list, the dialog says so in place of "No User Tasks.".
  {
    const fake = server({ enabled: true })
    fake.state.listFails = true
    await using app = await createAppFixture({
      width: 120,
      height: 40,
      config: keyed({ tabs: { mode: "off" }, session: { pending_asks: true } }),
      args: { sessionID: "ses_view" },
      fetch: fake.handler,
    })
    await app.ready
    await app.waitFor(() => fake.state.requests.some((request) => request.includes("/interlink/user-tasks")), {
      maxPasses: 300,
    })
    await openList(app)
    const frame = await app.waitForFrame((value) => value.includes(userTaskReadFailure(false)), { maxPasses: 300 })
    expect(frame).not.toContain("No User Tasks.")
  }
  // Read once, then a refresh fails: the list keeps the last one read and says so first.
  {
    const open = task("msg_utask0001", "ses_far", TARGET, "Pick a filing deadline", { title: "Far work" })
    const setup = await historyApp({ tasks: [open] })
    await using app = setup.app
    await app.waitForFrame((value) => value.includes("Pick a filing deadline"), { maxPasses: 200 })
    const reads = () => setup.fake.state.requests.filter((request) => request.includes("/interlink/user-tasks")).length
    const before = reads()
    setup.fake.state.listFails = true
    app.events.emit({
      id: "evt_t2_changed",
      created: 1,
      type: "interlink.user_tasks.changed",
      location: { directory },
      data: { sessionID: "ses_far" },
    } as never)
    await app.waitFor(() => reads() > before, { maxPasses: 1000 })
    await openList(app)
    // The line may wrap under the title; read the frame as one run of words.
    const words = (value: string) => value.replace(/\s+/g, " ")
    const frame = await app.waitForFrame((value) => words(value).includes(userTaskReadFailure(true)), {
      maxPasses: 300,
    })
    const rows = frame.split("\n")
    expect(rows.findIndex((row) => row.includes("Couldn't read User Tasks"))).toBeLessThan(
      rows.findIndex((row) => row.includes("Pick a filing deadline")),
    )
  }
})

// CP-ocp-125 T8-T10: the Session Tree window's User Activity view, against the fake server's log route.
const SPENT = {
  candidates: 0,
  revisits: 0,
  bodies: 0,
  tasks: 0,
  sessions: 0,
  forks: 0,
  boundaries: 0,
  calls: 0,
  links: 0,
}
const FAR_SESSION = { title: "Far work", projectID: "proj_far", agent: "build", archived: false }
/** A typed message in ses_far at the fixture's message `at`, delivered `at` seconds into the last hour. */
const typed = (at: number, text: string, extra: Record<string, unknown> = {}) => ({
  kind: "message",
  messageID: id("far", at),
  sessionID: "ses_far",
  time: Date.now() - 3_600_000 + at * 1000,
  text,
  files: [],
  skills: [],
  session: FAR_SESSION,
  ...extra,
})
/** The User Task fixture's form answer, on its call at 300. */
const FORM_ANSWER = {
  kind: "form",
  taskID: "msg_utask0001",
  sessionID: "ses_far",
  messageID: TARGET,
  callID: "call_far_300",
  time: Date.now() - 60_000,
  subject: "Pick a filing deadline",
  session: FAR_SESSION,
}
const activityPage = (entries: unknown[], cursor?: string) => ({
  status: "page",
  entries,
  ...(cursor === undefined ? {} : { cursor, through: Date.now() - 7_200_000 }),
  more: cursor !== undefined,
  spent: SPENT,
})
const activityKeys = {
  animations: false,
  tabs: { mode: "off" as const },
  keybinds: { "session.user_activity": "f8" },
}

async function activityApp(options: Options, size: { width: number; height: number } = { width: 120, height: 44 }) {
  const fake = server(options)
  const app = await createAppFixture({
    ...size,
    config: activityKeys,
    args: { sessionID: "ses_view" },
    fetch: fake.handler,
  })
  await app.ready
  await app.waitForFrame((value) => value.includes("ctrl+p commands"), { maxPasses: 300 })
  app.mockInput.pressKey("F8")
  await app.waitFor(() => fake.state.activity.length > 0, { maxPasses: 300 })
  return { fake, app }
}
const emit = (app: App, type: string, data: Record<string, unknown>, serial: number) =>
  app.events.emit({ id: `evt_activity${serial}`, created: serial, type, location: { directory }, data } as never)
async function clickRow(app: App, text: string) {
  const rows = app.captureCharFrame().split("\n")
  const y = rows.findIndex((row) => row.includes(text))
  if (y < 0) throw new Error(`"${text}" is not on screen`)
  await app.mockMouse.click(rows[y]!.indexOf(text) + 1, y)
}

test("T8: → expands and ← collapses; Enter on a form answer opens its call, never in reply mode", async () => {
  const text = Array.from({ length: 5 }, (_, i) => `Typed line ${i + 1}`).join("\n")
  const setup = await activityApp({ activity: () => activityPage([FORM_ANSWER, typed(200, text)]) })
  await using app = setup.app
  const collapsed = await app.waitForFrame(
    (value) => value.includes("+3 more lines") && value.includes('◇ Answered on the form: "Pick a filing deadline"'),
    { maxPasses: 300 },
  )
  expect(collapsed).toContain("Typed line 2")
  expect(collapsed).not.toContain("Typed line 3")
  expect(collapsed).toContain("Titles, projects and agents are as they are now.")
  expect(collapsed).toMatch(/"Far work" · far-project · build/)
  expect(collapsed).toContain("expand →")
  expect(collapsed).toContain("open enter")
  app.mockInput.pressArrow("down")
  app.mockInput.pressArrow("right")
  const expanded = await app.waitForFrame((value) => value.includes("Typed line 5"), { maxPasses: 300 })
  expect(expanded).not.toContain("+3 more lines")
  app.mockInput.pressArrow("left")
  await app.waitForFrame((value) => value.includes("+3 more lines") && !value.includes("Typed line 5"), {
    maxPasses: 300,
  })
  app.mockInput.pressArrow("up")
  app.mockInput.pressEnter()
  await app.waitFor(() => setup.fake.state.requests.some(olderPage), { maxPasses: 300 })
  const frame = await waitForHighlightedFrame(app, (value) => value.includes("EXPLANATION START"), { maxPasses: 300 })
  expect(frame).toContain("Interlink: User Task to the user")
  expect(frame).not.toContain("Replying to User Task")
  expect(frame).not.toContain("Titles, projects and agents")
  expect(setup.fake.state.posts).toEqual([])
})

test("T8: Enter on a message opens its session at the message", async () => {
  const setup = await activityApp({ activity: () => activityPage([typed(200, "Original request")]) })
  await using app = setup.app
  await app.waitForFrame((value) => value.includes("Original request") && value.includes(USER_ACTIVITY_END), {
    maxPasses: 300,
  })
  app.mockInput.pressEnter()
  await app.waitFor(() => setup.fake.state.requests.some(olderPage), { maxPasses: 300 })
  const frame = await app.waitForFrame(
    (value) => value.includes("Original request") && !value.includes("Titles, projects and agents"),
    { maxPasses: 300 },
  )
  // The view moved to the message: the newest turns are below it.
  expect(frame).not.toContain("Filler answer 12")
  expect(frame).not.toContain("Replying to User Task")
})

test("T8: opening the view reads on until about 20 entries are found, and says it is reading meanwhile", async () => {
  const held = Promise.withResolvers<void>()
  const eight = (from: number, label: string) =>
    Array.from({ length: 8 }, (_, index) => typed(from - index, `${label} ${index + 1}`))
  const setup = await activityApp({
    activity: async (cursor) => {
      if (cursor === undefined) return activityPage([typed(250, "Newest typed"), typed(249, "Next typed")], "c1")
      if (cursor === "c1") {
        await held.promise
        return activityPage(eight(240, "Middle"), "c2")
      }
      if (cursor === "c2") return activityPage(eight(230, "Lower"), "c3")
      return activityPage(eight(220, "Lowest"), "c4")
    },
  })
  await using app = setup.app
  const reads = () => setup.fake.state.activity
  // The first page shows while the next read is held, with the line that says more is being read.
  const frame = await app.waitForFrame(
    (value) => value.includes("Next typed") && value.includes(USER_ACTIVITY_READING),
    { maxPasses: 300 },
  )
  expect(frame).not.toContain("Load older")
  held.resolve()
  // 2, 10, 18 and then 26 entries: the fourth read is the last.
  await app.waitFor(() => reads().length === 4, { maxPasses: 1000 })
  await quiet(app, () => reads().length)
  expect(reads()).toEqual([undefined, "c1", "c2", "c3"])
  expect(app.captureCharFrame()).not.toContain(USER_ACTIVITY_READING)
})

test("T8: an action's reads stop at 10; Load older reads on; after reads that find nothing it waits for Enter", async () => {
  // The first page holds two entries; then empty pages, until c20 holds the last.
  const setup = await activityApp({
    activity: (cursor) => {
      const n = cursor === undefined ? 0 : Number(cursor.slice(1))
      if (n === 0) return activityPage([typed(9, "Entry nine"), typed(8, "Entry eight")], "c1")
      if (n < 20) return activityPage([], `c${n + 1}`)
      return activityPage([typed(6, "Entry six")])
    },
  })
  await using app = setup.app
  const reads = () => setup.fake.state.activity
  const cursors = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => `c${from + index}`)
  await app.waitFor(() => reads().length === 10, { maxPasses: 1000 })
  await app.waitForFrame((value) => value.includes("Entry eight") && value.includes("Load older"), { maxPasses: 300 })
  expect(app.captureCharFrame()).toContain("Read back to ")
  expect(reads()).toEqual([undefined, ...cursors(1, 9)])
  // Onto the end row: the opening's reads found entries, so it reads on, ten more.
  app.mockInput.pressArrow("up")
  await app.waitFor(() => reads().length === 20, { maxPasses: 1000 })
  await app.waitForFrame((value) => value.includes("Load older") && !value.includes(USER_ACTIVITY_READING), {
    maxPasses: 300,
  })
  expect(reads()).toEqual([undefined, ...cursors(1, 19)])
  // Those found nothing: leaving the row and coming back reads nothing.
  app.mockInput.pressArrow("down")
  await app.renderOnce()
  app.mockInput.pressArrow("up")
  await app.renderOnce()
  await Bun.sleep(150)
  expect(reads()).toHaveLength(20)
  expect(app.captureCharFrame()).toContain("Load older")
  app.mockInput.pressEnter()
  const end = await app.waitForFrame((value) => value.includes("Entry six") && value.includes(USER_ACTIVITY_END), {
    maxPasses: 300,
  })
  expect(end).not.toContain("Load older")
  expect(reads()).toEqual([undefined, ...cursors(1, 20)])
})

test("T8: off, a failed read and reload each say so or reread", async () => {
  {
    const setup = await activityApp({})
    await using app = setup.app
    await app.waitForFrame((value) => value.includes(USER_ACTIVITY_OFF), { maxPasses: 300 })
  }
  {
    const setup = await activityApp({ activity: () => json({ message: "unavailable" }, { status: 500 }) })
    await using app = setup.app
    await app.waitForFrame((value) => value.includes(USER_ACTIVITY_FAILED), { maxPasses: 300 })
  }
  {
    const answers = [{ status: "reload" }, activityPage([typed(200, "After the reload")])]
    const setup = await activityApp({ activity: () => answers.shift() })
    await using app = setup.app
    await app.waitForFrame((value) => value.includes("After the reload"), { maxPasses: 300 })
    expect(setup.fake.state.activity).toEqual([undefined, undefined])
  }
})

test("T8: a deleted session's entries stop opening at once", async () => {
  const setup = await activityApp({ activity: () => activityPage([typed(200, "Original request")]) })
  await using app = setup.app
  await app.waitForFrame((value) => value.includes("Original request"), { maxPasses: 300 })
  emit(app, "session.deleted", { sessionID: "ses_far" }, 1)
  // The event is heard once it rereads; the fake server still lists the entry.
  await app.waitFor(() => setup.fake.state.activity.length === 2, { maxPasses: 1000 })
  await app.renderOnce()
  app.mockInput.pressEnter()
  const frame = await app.waitForFrame((value) => value.includes(USER_ACTIVITY_DELETED), { maxPasses: 300 })
  expect(frame).toContain("Titles, projects and agents")
  expect(setup.fake.state.requests.some((request) => request.includes("/api/session/ses_far/message"))).toBe(false)
})

test("T8: at 60×20 an entry taller than the window shows what fits, at the top and in the middle", async () => {
  const tall = Array.from({ length: 12 }, (_, i) => `Tall line ${i + 1}`).join("\n")
  // At the top: the header, the lines that fit, and the line that points to the session.
  {
    const setup = await activityApp(
      { activity: () => activityPage([typed(200, tall), typed(199, "Below it")]) },
      { width: 60, height: 20 },
    )
    await using app = setup.app
    await app.waitForFrame((value) => value.includes("Tall line 2"), { maxPasses: 300 })
    app.mockInput.pressArrow("right")
    const frame = await app.waitForFrame((value) => value.includes(USER_ACTIVITY_REST), { maxPasses: 300 })
    expect(frame).toContain("Tall line 1")
    expect(frame).toContain("the rest enter")
    expect(frame).not.toContain("Tall line 12")
    // The arrows move to the next entry, not into the text.
    app.mockInput.pressArrow("down")
    await app.waitForFrame((value) => value.includes("open enter"), { maxPasses: 300 })
    app.mockInput.pressArrow("up")
    await app.waitForFrame((value) => value.includes("the rest enter"), { maxPasses: 300 })
    app.mockInput.pressEnter()
    await app.waitFor(() => setup.fake.state.requests.some(olderPage), { maxPasses: 300 })
  }
  // In the middle, reached by the arrows, with a User Task mark and an attachments line: what is shown is on screen.
  {
    const marked = typed(200, tall, {
      answers: { task: "msg_utask0001", subject: "Pick a filing deadline" },
      files: ["notes.txt"],
    })
    const setup = await activityApp(
      {
        activity: () =>
          activityPage([
            typed(205, "Newest"),
            marked,
            typed(198, "Next one"),
            typed(197, "Last one"),
            typed(196, "End"),
          ]),
      },
      { width: 60, height: 20 },
    )
    await using app = setup.app
    await app.waitForFrame((value) => value.includes("Newest"), { maxPasses: 300 })
    app.mockInput.pressArrow("down")
    await app.renderOnce()
    app.mockInput.pressArrow("right")
    const frame = await app.waitForFrame((value) => value.includes("the rest enter"), { maxPasses: 300 })
    const rows = frame.split("\n")
    const mark = rows.findIndex((row) => row.includes('◇ Answer to User Task "Pick a filing deadline"'))
    expect(mark).toBeGreaterThan(0)
    // Its header is the row above the mark, and both are inside the list: below the note under the view names,
    // above the footer's hints.
    expect(rows[mark - 1]).toContain('"Far work"')
    expect(mark - 1).toBeGreaterThan(rows.findIndex((row) => row.includes("Titles, projects and agents")))
    expect(mark).toBeLessThan(rows.findIndex((row) => row.includes("view tab")))
    expect(frame).not.toContain("Tall line 12")
    // Every line the entry shows lies inside the list's viewport, none laid out below it.
    const nodes = (node: Renderable): Renderable[] => [node, ...node.getChildren().flatMap(nodes)]
    const lines = ['◇ Answer to User Task "Pick a filing deadline"', "files: notes.txt", USER_ACTIVITY_REST]
    const texts = (node: Renderable) =>
      nodes(node).filter(
        (item): item is TextRenderable => item instanceof TextRenderable && lines.includes(item.plainText),
      )
    const scroll = nodes(app.renderer.root).find(
      (node): node is ScrollBoxRenderable => node instanceof ScrollBoxRenderable && texts(node).length > 0,
    )!
    const shown = texts(scroll)
    expect(shown.length).toBeGreaterThan(0)
    for (const node of shown) {
      expect(node.y).toBeGreaterThanOrEqual(scroll.viewport.y)
      expect(node.y).toBeLessThan(scroll.viewport.y + scroll.viewport.height)
    }
  }
})

test("T9: a delivery anywhere rereads the first page; one that isn't Sean's keeps the entries and the selection", async () => {
  const first = typed(210, ["First", "first line 2", "first line 3", "first line 4"].join("\n"))
  const serving = { page: activityPage([typed(220, "Second"), first]) }
  const setup = await activityApp({ activity: () => serving.page })
  await using app = setup.app
  await app.waitForFrame((value) => value.includes("+2 more lines"), { maxPasses: 300 })
  app.mockInput.pressArrow("down")
  await app.renderOnce()
  // Delivered into a session the client never loaded: the read decides whether anything changed.
  emit(app, "session.inbox.delivered", { sessionID: "ses_unloaded", inboxID: "msg_elsewhere" }, 1)
  await app.waitFor(() => setup.fake.state.activity.length === 2, { maxPasses: 1000 })
  await app.renderOnce()
  app.mockInput.pressArrow("right")
  await app.waitForFrame((value) => value.includes("first line 4"), { maxPasses: 300 })
  serving.page = activityPage([typed(230, "Third"), typed(220, "Second"), first])
  emit(app, "session.inbox.delivered", { sessionID: "ses_unloaded", inboxID: "msg_elsewhere2" }, 2)
  await app.waitForFrame((value) => value.includes("Third") && value.includes("first line 4"), { maxPasses: 1000 })
})

test("T9: with an older page loaded a delivery offers Show newest and reads nothing; a reconnect too", async () => {
  // Opening reads the first page and nine empty ones: ten reads, the head. Load older then reads c10.
  const setup = await activityApp({
    activity: (cursor) => {
      const n = cursor === undefined ? 0 : Number(cursor.slice(1))
      if (n === 0) return activityPage([typed(9, "Entry nine"), typed(8, "Entry eight")], "c1")
      if (n < 10) return activityPage([], `c${n + 1}`)
      return activityPage([typed(6, "Entry six")])
    },
  })
  await using app = setup.app
  const reads = () => setup.fake.state.activity
  const head = [undefined, ...Array.from({ length: 9 }, (_, index) => `c${index + 1}`)]
  await app.waitFor(() => reads().length === 10, { maxPasses: 1000 })
  await app.waitForFrame((value) => value.includes("Load older"), { maxPasses: 300 })
  app.mockInput.pressArrow("up")
  await app.waitForFrame((value) => value.includes("Entry six"), { maxPasses: 300 })
  emit(app, "session.inbox.delivered", { sessionID: "ses_unloaded", inboxID: "msg_a" }, 1)
  await app.waitForFrame((value) => value.includes(USER_ACTIVITY_NEWER), { maxPasses: 1000 })
  await Bun.sleep(100)
  expect(reads()).toEqual([...head, "c10"])
  await clickRow(app, "Show newest")
  await app.waitForFrame((value) => !value.includes("Entry six") && !value.includes(USER_ACTIVITY_NEWER), {
    maxPasses: 300,
  })
  await app.waitFor(() => reads().length === 21, { maxPasses: 1000 })
  expect(reads()).toEqual([...head, "c10", ...head])
  // With only the head, a reconnect rereads it, as far as opening read.
  emit(app, "server.connected", {}, 2)
  await app.waitFor(() => reads().length === 31, { maxPasses: 1000 })
  await app.waitForFrame((value) => value.includes("Load older") && !value.includes(USER_ACTIVITY_READING), {
    maxPasses: 300,
  })
  // With an older page, it offers Show newest instead.
  app.mockInput.pressArrow("up")
  await app.waitForFrame((value) => value.includes("Entry six"), { maxPasses: 300 })
  emit(app, "server.connected", {}, 3)
  await app.waitForFrame((value) => value.includes(USER_ACTIVITY_NEWER), { maxPasses: 1000 })
  expect(reads()).toEqual([...head, "c10", ...head, ...head, "c10"])
})

test("T9: every trigger rereads; a staged undo drops a shown entry, a rename and an agent switch relabel", async () => {
  const serving = { page: activityPage([typed(220, "Kept"), typed(210, "Undone later")]) }
  const setup = await activityApp({ activity: () => serving.page })
  await using app = setup.app
  const reads = () => setup.fake.state.activity.length
  await app.waitForFrame((value) => value.includes("Undone later"), { maxPasses: 300 })
  const triggers: [string, Record<string, unknown>, (() => void)?][] = [
    [
      "session.revert.staged",
      { sessionID: "ses_quiet", revert: { messageID: "msg_quiet" } },
      () => (serving.page = activityPage([typed(220, "Kept")])),
    ],
    ["session.revert.cleared", { sessionID: "ses_quiet" }],
    ["session.revert.committed", { sessionID: "ses_quiet", to: "msg_quiet" }],
    ["session.archived", { sessionID: "ses_quiet" }],
    ["session.unarchived", { sessionID: "ses_quiet" }],
    [
      "session.renamed",
      { sessionID: "ses_quiet", title: "Renamed" },
      () => (serving.page = activityPage([typed(220, "Kept", { session: { ...FAR_SESSION, title: "Renamed far" } })])),
    ],
    ["session.moved", { sessionID: "ses_quiet", location: { directory }, projectID: "proj_test" }],
    [
      "session.agent.selected",
      { sessionID: "ses_quiet", agent: "plan" },
      () =>
        (serving.page = activityPage([
          typed(220, "Kept", { session: { ...FAR_SESSION, title: "Renamed far", agent: "plan" } }),
        ])),
    ],
    ["session.deleted", { sessionID: "ses_quiet" }],
    ["interlink.user_tasks.changed", { sessionID: "ses_quiet" }],
    ["session.inbox.delivered", { sessionID: "ses_quiet", inboxID: "msg_quiet2" }],
  ]
  for (const [index, [type, data, change]] of triggers.entries()) {
    const before = reads()
    change?.()
    emit(app, type, data, index + 1)
    await app.waitFor(() => reads() === before + 1, { maxPasses: 1000 })
  }
  const frame = await app.waitForFrame(
    (value) => value.includes('"Renamed far" · far') || value.includes('"Renamed far"'),
    {
      maxPasses: 300,
    },
  )
  expect(frame).not.toContain("Undone later")
  expect(frame).toMatch(/"Renamed far" .*· plan/)
  // Eleven triggers, each waiting out the 750 ms refresh delay before its reread, take about ten seconds; the test
  // carries the package script's 30 s budget itself, so a direct `bun test` of this file does not time it out at 5 s.
}, 30_000)

/** Waits until no read has started for a second, longer than the refresh deadline: none is in flight or armed. */
async function quiet(app: App, reads: () => number) {
  let last = reads()
  let since = Date.now()
  while (Date.now() - since < 1_000) {
    await Bun.sleep(50)
    await app.renderOnce()
    if (reads() !== last) {
      last = reads()
      since = Date.now()
    }
  }
}

test("T9: an agent switch alone rereads and relabels (audit S2)", async () => {
  const serving = { page: activityPage([typed(220, "Kept")]) }
  const setup = await activityApp({ activity: () => serving.page })
  await using app = setup.app
  const reads = () => setup.fake.state.activity.length
  // The fixture's server ends an idle event stream after ten seconds; the client then reconnects, and the reconnect's
  // server.connected rereads the view. Counting the stream's requests shows that no reconnect stood in for the switch.
  const streams = () => setup.fake.state.requests.filter((request) => request.startsWith("GET /api/event")).length
  const shown = await app.waitForFrame((value) => /"Far work" .*· build/.test(value), { maxPasses: 300 })
  expect(shown).not.toMatch(/· plan/)
  // Nothing in flight or armed, so the one stimulus is the agent switch, and the read it causes is the only one.
  await quiet(app, reads)
  const before = { reads: reads(), streams: streams() }
  serving.page = activityPage([typed(220, "Kept", { session: { ...FAR_SESSION, agent: "plan" } })])
  emit(app, "session.agent.selected", { sessionID: "ses_quiet", agent: "plan" }, 1)
  const relabelled = await app.waitForFrame((value) => /"Far work" .*· plan/.test(value), { maxPasses: 1000 })
  expect(relabelled).not.toMatch(/"Far work" .*· build/)
  expect({ reads: reads(), streams: streams() }).toEqual({ reads: before.reads + 1, streams: before.streams })
})

// The chained-reads re-check's two app-level witnesses (C3, then C1), held to the feed's rules.
test("T9: a refresh whose cursor goes stale rereads out of sight, and the list changes only once its reads are complete", async () => {
  const sawStale = Promise.withResolvers<void>()
  const releaseStale = Promise.withResolvers<void>()
  const sawRetry = Promise.withResolvers<void>()
  const releaseRetry = Promise.withResolvers<void>()
  const sawRest = Promise.withResolvers<void>()
  const releaseRest = Promise.withResolvers<void>()
  const heads = { count: 0 }
  const setup = await activityApp({
    activity: async (cursor) => {
      if (cursor === undefined) {
        heads.count += 1
        if (heads.count === 1) return activityPage([typed(100, "Previously visible answer")])
        if (heads.count === 2) return activityPage([typed(101, "Buffered refresh only")], "stale-head")
        sawRetry.resolve()
        await releaseRetry.promise
        return activityPage([typed(102, "Reread from the top")], "rest-of-head")
      }
      if (cursor === "stale-head") {
        sawStale.resolve()
        await releaseStale.promise
        return { status: "reload" }
      }
      if (cursor === "rest-of-head") {
        sawRest.resolve()
        await releaseRest.promise
        return activityPage([typed(100, "Previously visible answer")])
      }
      throw new Error(`Unexpected cursor ${cursor}`)
    },
  })
  await using app = setup.app
  const unchanged = async () => {
    for (let pass = 0; pass < 3; pass++) await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("Previously visible answer")
    expect(frame).not.toContain("Buffered refresh only")
    expect(frame).not.toContain("Reread from the top")
    expect(frame).not.toContain(USER_ACTIVITY_READING)
  }
  try {
    await app.waitForFrame(
      (frame) => frame.includes("Previously visible answer") && frame.includes(USER_ACTIVITY_END),
      { maxPasses: 300 },
    )
    emit(app, "session.inbox.delivered", { sessionID: "ses_far", inboxID: "msg_chain_probe" }, 701)
    await sawStale.promise
    await unchanged()
    releaseStale.resolve()
    // The reload restarts the refresh from the top, still out of sight.
    await sawRetry.promise
    await unchanged()
    releaseRetry.resolve()
    await sawRest.promise
    await unchanged()
    releaseRest.resolve()
    const done = await app.waitForFrame((frame) => frame.includes("Reread from the top"), { maxPasses: 300 })
    expect(done).toContain("Previously visible answer")
    expect(done).not.toContain("Buffered refresh only")
    expect(done).not.toContain(USER_ACTIVITY_READING)
    expect(setup.fake.state.activity).toEqual([undefined, undefined, "stale-head", undefined, "rest-of-head"])
  } finally {
    releaseStale.resolve()
    releaseRetry.resolve()
    releaseRest.resolve()
  }
})

test("T9: Show newest supersedes a held Load older when chosen; if Show newest fails, nothing reads on below and the error stays", async () => {
  const sawHeld = Promise.withResolvers<void>()
  const releaseHeld = Promise.withResolvers<void>()
  const many = (top: number, text: string) =>
    Array.from({ length: 20 }, (_, index) => typed(top - index, index === 0 ? text : ""))
  const heads = { count: 0 }
  const setup = await activityApp(
    {
      activity: async (cursor) => {
        if (cursor === undefined) {
          heads.count += 1
          if (heads.count === 1) return activityPage(many(400, "First action"), "first-tail")
          return json({ message: "reset unavailable" }, { status: 500 })
        }
        if (cursor === "first-tail") return activityPage(many(380, "Older action"), "held-tail")
        if (cursor === "held-tail") {
          sawHeld.resolve()
          await releaseHeld.promise
          return activityPage([typed(359, "Superseded load")], "ghost-tail")
        }
        if (cursor === "ghost-tail") return activityPage([typed(358, "Superseded continuation")])
        throw new Error(`Unexpected cursor ${cursor}`)
      },
    },
    { width: 120, height: 106 },
  )
  await using app = setup.app
  const reads = () => setup.fake.state.activity
  try {
    await app.waitForFrame((frame) => frame.includes("First action"), { maxPasses: 300 })
    // Onto Load older: the opening found entries, so it reads on.
    app.mockInput.pressKey("END")
    await app.waitFor(() => reads().includes("first-tail"), { maxPasses: 300 })
    emit(app, "session.inbox.delivered", { sessionID: "ses_far", inboxID: "msg_chain_probe" }, 702)
    app.mockInput.pressKey("HOME")
    await app.waitForFrame((frame) => frame.includes("Show newest"), { maxPasses: 300 })
    // Load older again, held, then Show newest while it is.
    app.mockInput.pressKey("END")
    await sawHeld.promise
    app.mockInput.pressKey("HOME")
    await app.waitForFrame((frame) => frame.includes("Show newest"), { maxPasses: 300 })
    app.mockInput.pressEnter()
    await app.waitForFrame((frame) => !frame.includes("Show newest"), { maxPasses: 300 })
    expect(reads()).toEqual([undefined, "first-tail", "held-tail"])
    releaseHeld.resolve()
    const failed = await app.waitForFrame(
      (frame) => frame.includes(USER_ACTIVITY_FAILED) && !frame.includes(USER_ACTIVITY_READING),
      { maxPasses: 300 },
    )
    expect(failed).not.toContain("Superseded load")
    // The held load's answer was dropped with its cursor: nothing reads on, and nothing clears the error.
    await quiet(app, () => reads().length)
    expect(reads()).toEqual([undefined, "first-tail", "held-tail", undefined])
    const after = app.captureCharFrame()
    expect(after).toContain(USER_ACTIVITY_FAILED)
    expect(after).not.toContain("Superseded")
  } finally {
    releaseHeld.resolve()
  }
})

test("T10: User Activity is a command that opens the window on its view, with no default key", async () => {
  expect(TuiKeybind.defaultValue("session.user_activity")).toBe("none")
  const fake = server({ activity: () => activityPage([typed(200, "From the palette")]) })
  await using app = await createAppFixture({
    width: 120,
    height: 40,
    config: { animations: false, tabs: { mode: "off" } },
    args: { sessionID: "ses_view" },
    fetch: fake.handler,
  })
  await app.ready
  await app.waitForFrame((value) => value.includes("ctrl+p commands"), { maxPasses: 300 })
  app.mockInput.pressKey("p", { ctrl: true })
  await app.waitForFrame((value) => value.includes("Commands"), { maxPasses: 200 })
  await app.mockInput.typeText("User Activity")
  await app.waitForFrame((value) => value.split("\n").filter((row) => row.includes("User Activity")).length === 2, {
    maxPasses: 300,
  })
  app.mockInput.pressEnter()
  const frame = await app.waitForFrame((value) => value.includes("From the palette"), { maxPasses: 300 })
  expect(frame).toMatch(/Sessions {3}User Activity {3}Shell/)
})
