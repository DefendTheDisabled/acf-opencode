// ACF CP-ocp-123 T43 (4.12h): a User Task's waiting form in the TUI's root view shows as much of the agent's
// explanation as the layout leaves room for, measured from the transcript box, and never clips the form's controls.
// The helpers are pure; the hook runs in a bare root; the rest runs the whole application against a fake server.
import type { SessionInfo } from "@opencode/client"
import { describe, expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { TextareaRenderable } from "@opentui/core"
import type { FormWithLocation } from "../../../src/context/data"
import { useUserTaskFormCopy } from "../../../src/routes/session/user-tasks"
import {
  FORM_DESCRIPTION_INSET,
  USER_TASK_EXCERPT_POINTER,
  userTaskFormCopy,
  wrapRows,
} from "../../../src/util/user-task-form"
import { stringWidth } from "../../../src/util/string-width"
import { createAppFixture } from "../../fixture/app"
import { directory, json } from "../../fixture/tui-client"

const model = { providerID: "provider", id: "model" }
const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

/** One paragraph, no newlines, well over 900 characters. */
const LONG = Array.from(
  { length: 18 },
  (_, i) => `Fact ${i + 1}: the filing window closes on the day the court names.`,
).join(" ")
const QUESTION = "Which court should hear it?"
const OPTIONS = ["District", "Appeals", "Supreme", "Tax"]
const TASK = "msg_cpt0000001"
const POINTER = "The full explanation is in the User Task call"
/** The least height at which the four-choice form gets an excerpt at 60 columns: its row, the pointer's two and the
 * blank before the question, above the transcript's reserve. */
const TALL = 25

type Form = FormWithLocation

/** A User Task's form as Core builds it (CP-ocp-123 4.2): with one question, or the one text field. */
function questionForm(id: string, options = 4, explanation = LONG): Form {
  return {
    id,
    sessionID: "ses_view",
    title: "Pick the court",
    metadata: { kind: "question", user_task: TASK, user_task_question: QUESTION },
    fields: [
      {
        key: "q0",
        title: "Court",
        type: "string",
        description: `${explanation}\n\n${QUESTION}`,
        options: OPTIONS.slice(0, options).map((label) => ({ value: label, label, description: `${label} hears it` })),
        custom: true,
      },
    ],
  } as Form
}
function textForm(id: string, explanation = LONG): Form {
  return {
    id,
    sessionID: "ses_view",
    title: "Pick the court",
    metadata: { kind: "question", user_task: TASK },
    fields: [{ key: "answer", type: "string", title: "Pick the court", description: explanation, required: true }],
  } as Form
}
const description = (form: Form) => (form.fields[0] as { description?: string }).description

describe("wrapRows", () => {
  test("words wrap at the width; a word too wide is cut; display width counts", () => {
    expect(wrapRows("one two three", 7)).toEqual(["one two", "three"])
    expect(wrapRows("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"])
    expect(wrapRows("日本語です", 4)).toEqual(["日本", "語で", "す"])
    expect(wrapRows("a\n\nb", 10)).toEqual(["a", "", "b"])
  })

  test("a long single line counts as all the rows it wraps to, none wider than the width", () => {
    const rows = wrapRows(LONG, 50)
    expect(LONG.length).toBeGreaterThan(900)
    expect(LONG).not.toContain("\n")
    expect(rows.length).toBeGreaterThan(20)
    expect(rows.every((row) => stringWidth(row) <= 50)).toBe(true)
    expect(rows.join(" ")).toBe(LONG)
  })
})

describe("userTaskFormCopy", () => {
  const width = 56
  const inner = width - FORM_DESCRIPTION_INSET
  const pointer = wrapRows(USER_TASK_EXCERPT_POINTER, inner).length

  test("a form that is not a User Task's, or whose description doesn't end with its question, is left as it is", () => {
    const plain = { ...questionForm("frm_a"), metadata: { kind: "question" } } as Form
    expect(userTaskFormCopy(plain, { space: 20, width }).form).toBe(plain)
    const odd = { ...questionForm("frm_b"), metadata: { ...questionForm("frm_b").metadata, user_task_question: "x" } }
    expect(userTaskFormCopy(odd as Form, { space: 20, width }).form).toBe(odd)
  })

  test("before both boxes are measured, or with too little space, it adds no rows", () => {
    for (const budget of [{}, { space: 20 }, { width }, { space: 0, width }]) {
      const copy = userTaskFormCopy(questionForm("frm_a"), budget)
      expect(copy.added).toBe(0)
      expect(description(copy.form)).toBe(QUESTION)
      const text = userTaskFormCopy(textForm("frm_b"), budget)
      expect(text.added).toBe(0)
      expect(description(text.form)).toBeUndefined()
    }
  })

  test("an excerpt: the first rows that fit, at most six, then the pointer, the blank before the question counted", () => {
    const rows = wrapRows(LONG, inner)
    // Room for one row, the pointer and the blank.
    const one = userTaskFormCopy(questionForm("frm_a"), { space: 1 + pointer + 1, width })
    expect(one.added).toBe(1 + pointer + 1)
    expect(description(one.form)).toBe(
      [rows[0], ...wrapRows(USER_TASK_EXCERPT_POINTER, inner)].join("\n") + `\n\n${QUESTION}`,
    )
    const many = userTaskFormCopy(questionForm("frm_a"), { space: 100, width })
    expect(many.added).toBe(6 + pointer + 1)
    expect(description(many.form)!.split("\n").slice(0, 6)).toEqual(rows.slice(0, 6))
    // The one text field: the excerpt replaces the label's row.
    const text = userTaskFormCopy(textForm("frm_b"), { space: 3 + pointer - 1, width })
    expect(text.added).toBe(3 + pointer - 1)
    expect(description(text.form)!.split("\n")).toEqual([
      ...rows.slice(0, 3),
      ...wrapRows(USER_TASK_EXCERPT_POINTER, inner),
    ])
  })

  test("a short explanation that fits is shown whole, with no pointer", () => {
    const short = userTaskFormCopy(questionForm("frm_a", 4, "Two courts could hear it."), { space: 2, width })
    expect(short.added).toBe(2)
    expect(description(short.form)).toBe(`Two courts could hear it.\n\n${QUESTION}`)
    expect(description(short.form)).not.toContain(POINTER)
    const text = userTaskFormCopy(textForm("frm_b", "Two courts could hear it."), { space: 0, width })
    expect(text.added).toBe(0)
    expect(description(text.form)).toBe("Two courts could hear it.")
  })
})

describe("useUserTaskFormCopy", () => {
  test("adds no rows until this form's box is measured, then settles: its own rows don't move the budget", async () => {
    const form = questionForm("frm_a")
    const hook = createRoot(() => useUserTaskFormCopy(() => form))
    const settled = () => new Promise<void>((resolve) => queueMicrotask(resolve))
    hook.transcript(12)
    await settled()
    expect(description(hook.form()!)).toBe(QUESTION)
    // Another form's box measured: still none.
    hook.box("frm_other", 56)
    await settled()
    expect(description(hook.form()!)).toBe(QUESTION)
    hook.box("frm_a", 56)
    await settled()
    const shown = description(hook.form()!)!
    expect(shown).toContain(POINTER.slice(0, 20))
    const added = shown.split("\n").length - 1
    // The layout then reports the transcript shrunk by exactly those rows: the copy stays.
    hook.transcript(12 - added)
    await settled()
    expect(description(hook.form()!)).toBe(shown)
    // A sibling takes four rows: the transcript gets none and reads one, its floor; the copy gives way.
    hook.transcript(1)
    await settled()
    expect(description(hook.form()!)).toBe(QUESTION)
    // Measured without it, the space is exact: three excerpt rows fit, and that settles above the floor.
    hook.transcript(12 - 4)
    await settled()
    const fewer = description(hook.form()!)!
    expect(fewer.split("\n").length - 1).toBe(added - 3)
    hook.transcript(12 - 4 - (added - 3))
    await settled()
    expect(description(hook.form()!)).toBe(fewer)
  })
})

function info(id: string, title: string): SessionInfo {
  return {
    id,
    title,
    projectID: "proj_test",
    agent: "build",
    model,
    location: { directory },
    cost: 0,
    tokens,
    time: { created: 1, updated: 1 },
  } as SessionInfo
}

/** The waiting call, still running: its row in the transcript holds the whole explanation. */
const CALL = "call_cpt_sync"
const STEP = "msg_cpt0000000"
function waitingCall() {
  return {
    id: STEP,
    type: "assistant",
    agent: "build",
    model,
    time: { created: 10 },
    cost: 0,
    tokens,
    content: [
      {
        type: "tool",
        id: CALL,
        name: "interlink",
        state: {
          status: "running",
          input: {
            kind: "task",
            user: true,
            async: false,
            prompt: LONG,
            description: "Pick the court",
            questions: [{ question: QUESTION, options: OPTIONS.map((label) => ({ label, description: label })) }],
          },
          metadata: {},
        },
        time: { created: 10, ran: 10 },
      },
    ],
  }
}

/** The view's own session and four peers, each a root; a session with forms is running. */
function server(state: { forms: Record<string, unknown[]>; call: boolean; replies: string[]; tasks: unknown[] }) {
  const sessions: Record<string, SessionInfo> = {
    ses_view: info("ses_view", "Court work"),
    ...Object.fromEntries([1, 2, 3, 4].map((i) => [`ses_peer${i}`, info(`ses_peer${i}`, `Peer ${i}`)])),
  }
  const location = { directory, project: { id: "proj_test", directory, canonical: directory } }
  return async (url: URL, request: Request) => {
    if (url.pathname === "/api/experimental/interlink/user-tasks") return json({ enabled: true, tasks: state.tasks })
    if (url.pathname === "/api/session/active")
      return json({ data: Object.fromEntries(Object.keys(state.forms).map((id) => [id, { type: "running" }])) })
    if (url.pathname === "/api/agent")
      return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
    if (url.pathname === "/api/model")
      return json({ location, data: [{ id: "model", providerID: "provider", name: "Remote Model", variants: [] }] })
    if (url.pathname === "/api/provider") return json({ location, data: [{ id: "provider", name: "Provider" }] })
    if (request.method === "POST" && url.pathname.endsWith("/reply")) {
      state.replies.push(url.pathname)
      return new Response(null, { status: 204 })
    }
    const match = /^\/api\/session\/([^/]+)(?:\/([^/]+))?$/.exec(url.pathname)
    const session = match ? sessions[match[1]!] : undefined
    if (!match || !session) return undefined
    if (!match[2]) return json({ data: session })
    if (match[2] === "message")
      return json({ data: session.id === "ses_view" && state.call ? [waitingCall()] : [], cursor: {} })
    if (match[2] === "permission") return json({ data: [] })
    if (match[2] === "form") return json({ data: state.forms[session.id] ?? [] })
    if (match[2] === "inbox") return json({ data: [] })
    return undefined
  }
}

function peerForm(i: number) {
  return {
    id: `frm_peer${i}`,
    sessionID: `ses_peer${i}`,
    title: "Questions",
    fields: [{ key: "q0", type: "string", title: "Deploy target", description: "Which environment?" }],
  }
}

type App = Awaited<ReturnType<typeof createAppFixture>>

/** After the copy has had time to settle, several frames in a row all satisfy `predicate`: no flicker. */
async function steady(app: App, predicate: (frame: string) => boolean) {
  await Bun.sleep(100)
  for (const _ of [1, 2, 3, 4, 5, 6]) {
    await app.renderOnce()
    await Bun.sleep(10)
    const frame = app.captureCharFrame()
    if (!predicate(frame)) throw new Error(`unsteady frame:\n${frame}`)
  }
}
/** `waitForFrame`, whose failure carries the last frame. */
function shown(app: App, predicate: (frame: string) => boolean, options: { maxPasses: number }) {
  return app.waitForFrame(predicate, options).catch((error: Error) => {
    throw new Error(`${error.message}\n${app.captureCharFrame()}`)
  })
}

async function view(input: { width: number; height: number; forms?: Record<string, unknown[]>; call?: boolean }) {
  const state = { forms: input.forms ?? {}, call: input.call ?? true, replies: [] as string[], tasks: [] as unknown[] }
  const app = await createAppFixture({
    width: input.width,
    height: input.height,
    config: { animations: false, tabs: { mode: "off" }, session: { pending_asks: true } },
    args: { sessionID: "ses_view" },
    fetch: server(state),
  })
  await app.ready
  return { app, state, [Symbol.asyncDispose]: () => app[Symbol.asyncDispose]() }
}

const announce = (form: { id: string; sessionID: string }, created: number) =>
  ({
    id: `evt_${form.id}_${created}`,
    created,
    type: "form.created",
    location: { directory },
    data: { form },
  }) as never
const withdraw = (form: { id: string; sessionID: string }, created: number) =>
  ({
    id: `evt_${form.id}_gone_${created}`,
    created,
    type: "form.cancelled",
    location: { directory },
    data: { sessionID: form.sessionID, id: form.id },
  }) as never

/** Every control the form needs is on screen: its title, question, each choice, the custom entry and the footer. */
function controls(frame: string, options = OPTIONS, footer = "dismiss") {
  return (
    frame.includes("Pick the court") &&
    frame.includes(QUESTION) &&
    options.every((label) => frame.includes(`${label} hears it`)) &&
    (frame.includes("Type your own answer") || frame.includes("my own court")) &&
    new RegExp(`esc\\s+${footer}`).test(frame)
  )
}
const excerpt = (frame: string) => frame.includes("Fact 1:")
const pointed = (frame: string) => frame.includes("The full explanation is in the User Task")

test("T43: at 60x20 a long explanation never hides the controls, with questions and without; the call row holds it", async () => {
  {
    await using fixture = await view({ width: 60, height: 20, forms: { ses_view: [questionForm("frm_q1")] } })
    const frame = await shown(fixture.app, (value) => controls(value), { maxPasses: 300 })
    expect(frame).toContain("Pick the court")
    // The call row's body, in the transcript above, holds the whole explanation.
    const body = fixture.app.renderer.root.findDescendantById(`user-task-body-${STEP}-${CALL}`)
    expect(body).toBeDefined()
  }
  {
    await using fixture = await view({ width: 60, height: 20, forms: { ses_view: [textForm("frm_t")] } })
    const frame = await shown(fixture.app, (value) => value.includes("Pick the court") && /esc\s+dismiss/.test(value), {
      maxPasses: 300,
    })
    expect(frame).toContain("Type your answer")
  }
})

// The reviewer's witness. A form that adds no rows stays so: it is checked again after the copy would have settled.
test("T43 tight pair: four described choices add no rows at 60x20 or 60x24; 60x25 and one choice get the excerpt", async () => {
  for (const height of [20, 24]) {
    await using fixture = await view({ width: 60, height, forms: { ses_view: [questionForm("frm_q2")] } })
    const frame = await shown(fixture.app, (value) => controls(value), { maxPasses: 300 })
    await Bun.sleep(100)
    const later = await shown(fixture.app, (value) => controls(value), { maxPasses: 50 })
    expect(excerpt(frame) || excerpt(later)).toBe(false)
    expect(pointed(later)).toBe(false)
  }
  {
    await using fixture = await view({ width: 60, height: TALL, forms: { ses_view: [questionForm("frm_q2")] } })
    const frame = await shown(fixture.app, (value) => controls(value) && excerpt(value) && pointed(value), {
      maxPasses: 300,
    })
    expect(frame).toContain("Fact 1:")
    await steady(fixture.app, (value) => controls(value) && excerpt(value) && pointed(value))
  }
  {
    await using fixture = await view({ width: 60, height: 20, forms: { ses_view: [questionForm("frm_q2", 1)] } })
    const settled = (value: string) => controls(value, OPTIONS.slice(0, 1)) && excerpt(value) && pointed(value)
    await shown(fixture.app, settled, { maxPasses: 300 })
    await steady(fixture.app, settled)
  }
})

test("T43: a cold call while drafting: the excerpt comes from the form itself, and the budget holds", async () => {
  await using fixture = await view({ width: 60, height: TALL, call: false })
  const app = fixture.app
  await shown(app, (value) => value.includes("Remote Model"), { maxPasses: 300 })
  await app.mockInput.typeText("a draft for later")
  await shown(app, (value) => value.includes("a draft for later"), { maxPasses: 100 })
  fixture.state.forms.ses_view = [questionForm("frm_q3")]
  app.events.emit(announce(questionForm("frm_q3"), 1))
  const frame = await shown(app, (value) => controls(value) && excerpt(value) && pointed(value), {
    maxPasses: 300,
  })
  expect(app.renderer.root.findDescendantById(`user-task-body-${STEP}-${CALL}`)).toBeUndefined()
  expect(frame).not.toContain("a draft for later")
})

test("T43: the layout changes under the same form: the excerpt gives way and returns; the draft and the editor stay", async () => {
  await using fixture = await view({ width: 60, height: TALL, forms: { ses_view: [questionForm("frm_q4")] } })
  const app = fixture.app
  await shown(app, (value) => controls(value) && excerpt(value), { maxPasses: 300 })
  // A draft in its custom field: the fifth row, edited.
  for (const _ of OPTIONS) app.mockInput.pressArrow("down")
  app.mockInput.pressEnter()
  await app.mockInput.typeText("my own court")
  await shown(app, (value) => value.includes("my own court") && excerpt(value), { maxPasses: 200 })
  const editor = app.renderer.currentFocusedEditor
  expect(editor).toBeInstanceOf(TextareaRenderable)
  // Four foreign forms reach the banner: three rows and "+1 more".
  for (const i of [1, 2, 3, 4]) {
    fixture.state.forms[`ses_peer${i}`] = [peerForm(i)]
    app.events.emit(announce(peerForm(i), i))
  }
  const crowded = await shown(
    app,
    (value) => value.includes("+1 more") && controls(value, OPTIONS, "close") && !excerpt(value),
    { maxPasses: 300 },
  )
  expect(crowded).toContain("my own court")
  expect(app.renderer.currentFocusedEditor).toBe(editor)
  // They leave: the excerpt returns, under the same form and editor.
  for (const i of [1, 2, 3, 4]) {
    delete fixture.state.forms[`ses_peer${i}`]
    app.events.emit(withdraw(peerForm(i), 10 + i))
  }
  await shown(app, (value) => !value.includes("+1 more") && controls(value, OPTIONS, "close") && excerpt(value), {
    maxPasses: 300,
  })
  expect(app.renderer.currentFocusedEditor).toBe(editor)
  expect((editor as TextareaRenderable).plainText).toBe("my own court")
  expect(fixture.state.replies).toEqual([])
})

// The queue dock is hidden while a form is shown (`disabled()` counts forms), so it can't grow under one; the other
// sibling that can is the User Tasks strip, compact while a form is shown: a task of another session adds its line.
test("T43: the same when the User Tasks strip grows under the form instead of the banner", async () => {
  await using fixture = await view({ width: 60, height: TALL, forms: { ses_view: [questionForm("frm_strip")] } })
  const app = fixture.app
  await shown(app, (value) => controls(value) && excerpt(value), { maxPasses: 300 })
  fixture.state.tasks = [
    {
      id: "msg_cpt0000099",
      sessionID: "ses_peer1",
      projectID: "proj_test",
      title: "Peer 1",
      messageID: "msg_cpt0000098",
      callID: "call_cpt_peer",
      subject: "Review the exhibit list",
      created: Date.now(),
    },
  ]
  const changed = (created: number) =>
    ({
      id: `evt_tasks_${created}`,
      created,
      type: "interlink.user_tasks.changed",
      location: { directory },
      data: { sessionID: "ses_peer1" },
    }) as never
  app.events.emit(changed(20))
  await shown(app, (value) => value.includes("User Task in another session") && controls(value) && !excerpt(value), {
    maxPasses: 300,
  })
  fixture.state.tasks = []
  app.events.emit(changed(21))
  await shown(app, (value) => !value.includes("User Task in another") && controls(value) && excerpt(value), {
    maxPasses: 300,
  })
})

test("T43: an in-place resize keeps the draft and the selection, with the controls visible at each size", async () => {
  await using fixture = await view({ width: 60, height: TALL, forms: { ses_view: [questionForm("frm_q5")] } })
  const app = fixture.app
  await shown(app, (value) => controls(value) && excerpt(value), { maxPasses: 300 })
  for (const _ of OPTIONS) app.mockInput.pressArrow("down")
  app.mockInput.pressEnter()
  await app.mockInput.typeText("my own court")
  await shown(app, (value) => value.includes("my own court"), { maxPasses: 200 })
  const editor = app.renderer.currentFocusedEditor
  app.resize(60, 20)
  await shown(app, (value) => controls(value, OPTIONS, "close") && !excerpt(value), { maxPasses: 300 })
  app.resize(60, TALL)
  await shown(app, (value) => controls(value, OPTIONS, "close") && excerpt(value), { maxPasses: 300 })
  expect(app.renderer.currentFocusedEditor).toBe(editor)
  expect((editor as TextareaRenderable).plainText).toBe("my own court")
})

test("T43 controls: a short explanation is shown whole; a long form that isn't a User Task's is drawn as before", async () => {
  {
    const form = questionForm("frm_q6", 4, "Two courts could hear it.")
    await using fixture = await view({ width: 60, height: TALL, forms: { ses_view: [form] } })
    const frame = await shown(fixture.app, (value) => controls(value) && value.includes("Two courts could hear it."), {
      maxPasses: 300,
    })
    expect(pointed(frame)).toBe(false)
  }
  {
    const plain = { ...questionForm("frm_p"), metadata: { kind: "question" } }
    await using fixture = await view({ width: 60, height: 40, forms: { ses_view: [plain] }, call: false })
    const frame = await shown(fixture.app, (value) => value.includes("Fact 18:"), { maxPasses: 300 })
    expect(pointed(frame)).toBe(false)
  }
})
