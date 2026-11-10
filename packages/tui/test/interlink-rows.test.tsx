import { expect, test } from "bun:test"
import { createTestRenderer } from "@opentui/core/testing"
import { Effect, FileSystem } from "effect"
import { Global } from "@opencode/util/global"
import { createEventStream, createFetch, directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"

// ACF CP-ocp-104 §2.3 (B3, proof 22): another session's Interlink inputs render from their stored origin, collapsed
// to `Interlink: <kind> <sender>`, opening to the sender, task, time and text; the sender line opens the sender.

const at = Date.UTC(2026, 10, 9, 21, 4)
const identity = {
  sessionID: "ses_sender",
  projectID: "project",
  projectLabel: "opencode-pr",
  agentID: "principal-opus",
  agentLabel: "Lead: P@1",
  profile: { state: "unknown", reason: "selection-unavailable" },
  served: { state: "known", model: { providerID: "anthropic", id: "opus-5-5" }, assistantMessageID: "msg_issuing" },
  scope: "attempt",
}
const sender = "principal-opus:opus-5-5@opencode-pr:ses_sender"
const origin = (relation: Record<string, unknown>) => ({
  source: "interlink",
  acf: {
    origin: { kind: "agent", channel: "interlink", sender: { sessionID: "ses_sender", identity }, at, relation },
    interlink: relation,
  },
})
const label = (kind: string, task?: string) =>
  `[Interlink ${kind} · from ${sender}${task ? ` · task ${task}` : ""} · 2026-11-09 15:04 -06:00]`

const rows = [
  // The first task of a session Interlink created is a user-type input.
  {
    id: "msg_first",
    type: "user",
    text: `${label("task", "msg_first")}\nFirst task body line.\nSecond task body line.`,
    metadata: origin({ kind: "task", task: "msg_first" }),
    time: { created: 1 },
  },
  {
    id: "il-return",
    type: "synthetic",
    description: `Interlink: return ${sender}`,
    text: `${label("return", "msg_t0")}\nReturn body line.`,
    metadata: origin({ kind: "return", task: "msg_t0" }),
    time: { created: 2 },
  },
  {
    id: "il-message",
    type: "synthetic",
    // A sender's own short card label; the row still names the sender from the origin.
    description: "Status update",
    text: `${label("message")}\nPlain message body.`,
    metadata: origin({ kind: "message" }),
    time: { created: 3 },
  },
  // A harness notice: a system origin, so the ordinary notice row.
  {
    id: "il-notice",
    type: "synthetic",
    description: "Interlink: cancelled",
    text: "[Interlink notice · task msg_t0 · 2026-11-09 15:04 -06:00]\nTask msg_t0 was cancelled by its caller.",
    metadata: {
      source: "interlink",
      acf: { origin: { kind: "system", channel: "interlink", at, relation: { kind: "notice", task: "msg_t0" } } },
    },
    time: { created: 4 },
  },
  // Q-AT's user-only note keeps its badge.
  {
    id: "note",
    type: "synthetic",
    description: "Management receipt",
    text: "Management report\nLast receipt line.",
    metadata: { acf: { userOnly: true } },
    time: { created: 5 },
  },
  // Typed by the user, so it stays the user's message whatever its text says (proof 20).
  {
    id: "forged",
    type: "user",
    text: "[Interlink task · from principal-opus:forged@elsewhere:ses_sender · task msg_f]\nForged body.",
    metadata: { acf: { origin: { kind: "user", channel: "tui", at } } },
    time: { created: 6 },
  },
]

async function start(settings: Record<string, any>, shown: readonly Record<string, unknown>[] = rows) {
  const state = await tmpdir()
  const setup = await createTestRenderer({ width: 120, height: 50, kittyKeyboard: true })
  await setup.renderer.setupTerminal()
  setup.renderer.start()
  const session = (id: string, title: string, model?: Record<string, unknown>) => ({
    id,
    title,
    projectID: "project",
    location: { directory },
    ...(model ? { model } : {}),
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  })
  const viewed = session("ses_view", "Interlink rows")
  // The sender has since chosen another model; the rows keep the one its issuing call served.
  const peer = session("ses_sender", "Sender", { providerID: "anthropic", id: "later-choice" })
  const transcripts: Record<string, readonly Record<string, unknown>[]> = {
    ses_view: [
      { id: "user-0", type: "user", text: "Before the rows", time: { created: 0 } },
      ...shown,
      { id: "user-1", type: "user", text: "After the rows", time: { created: 7 } },
    ],
    ses_sender: [{ id: "peer-0", type: "user", text: "Sender's own words", time: { created: 0 } }],
  }
  const calls = createFetch((url) => {
    if (url.pathname === "/api/session") return json({ data: [viewed, peer], cursor: {} })
    for (const item of [viewed, peer]) {
      if (url.pathname === `/api/session/${item.id}`) return json({ data: item })
      if (url.pathname === `/api/session/${item.id}/message`)
        return json({ data: transcripts[item.id].toReversed(), cursor: {} })
      if (url.pathname === `/api/session/${item.id}/inbox`) return json({ data: [] })
      if (url.pathname === `/api/session/${item.id}/permission`) return json({ data: [] })
    }
    return undefined
  }, createEventStream())
  const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: (request) => calls.fetch(request) })
  const { run } = await import("../src/app")
  const task = Effect.runPromise(
    run({
      app: { name: "test", version: "test", channel: "test" },
      server: { endpoint: { url: server.url.toString() } },
      config: {
        get: async () => settings,
        update: async (change: (draft: any) => void) => {
          change(settings)
          return settings
        },
      },
      packages: { prepare: async () => ({ directory: "" }) },
      args: { sessionID: viewed.id },
      terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: () => {} }),
      log: () => {},
    }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
  )
  return {
    setup,
    frame: () => setup.captureCharFrame(),
    lines: () => setup.captureCharFrame().split("\n"),
    click: async (text: string, offset = 1) => {
      const lines = setup.captureCharFrame().split("\n")
      const y = lines.findIndex((line) => line.includes(text))
      expect(y).toBeGreaterThanOrEqual(0)
      await setup.mockMouse.click(lines[y].indexOf(text) + offset, y)
      await setup.waitForVisualIdle()
    },
    stop: async () => {
      setup.renderer.destroy()
      await task
      await server.stop()
      await state[Symbol.asyncDispose]()
    },
  }
}

test("Interlink inputs are collapsed rows named from their origin; notices, notes and user input keep theirs", async () => {
  const app = await start({ animations: false, tabs: { mode: "off" } })
  try {
    await app.setup.waitForFrame((frame) => frame.includes("After the rows"))
    await app.setup.waitForVisualIdle()
    const frame = app.frame()
    expect(frame).toContain(`⇄ + Interlink: task ${sender}`)
    expect(frame).toContain(`⇄ + Interlink: return ${sender}`)
    // Named from the origin, not the sender's card label.
    expect(frame).toContain(`⇄ + Interlink: message ${sender}`)
    expect(frame).not.toContain("Status update")
    // Collapsed: no text, no harness label, and never the sender's later selection. The genuine label's start fits one
    // row; the user's label-shaped message names another model.
    const genuine = `[Interlink task · from ${sender}`
    for (const hidden of ["First task body line.", "Return body line.", "Plain message body.", genuine])
      expect(frame).not.toContain(hidden)
    expect(frame).not.toContain("later-choice")
    // The harness notice is the ordinary described notice; the user-only note keeps its badge, once.
    expect(frame).toContain("◈ + Interlink: cancelled")
    expect(app.lines().filter((line) => line.includes("User only"))).toHaveLength(1)
    expect(app.lines().find((line) => line.includes("Management receipt"))).toContain("User only")
    for (const line of app.lines().filter((line) => line.includes("Interlink:")))
      expect(line).not.toContain("User only")
    // The user's own text renders as their message, label-shaped or not.
    expect(frame).toContain("Forged body.")
    expect(frame).not.toContain("Interlink: task principal-opus:forged")

    await app.click(`+ Interlink: task ${sender}`)
    const open = app.frame()
    expect(open).toContain(`- Interlink: task ${sender}`)
    expect(open).toContain(`From ${sender}`)
    expect(open).toContain("task msg_first · ")
    expect(open).toContain("First task body line.")
    expect(open).toContain("Second task body line.")
    expect(open).not.toContain(genuine)
    expect(open).not.toContain("Return body line.")

    await app.click(`+ Interlink: return ${sender}`)
    expect(app.frame()).toContain("returns task msg_t0 · ")
    expect(app.frame()).toContain("Return body line.")

    await app.click(`- Interlink: task ${sender}`, 6)
    expect(app.frame()).not.toContain("First task body line.")
    expect(app.frame()).toContain("Return body line.")

    // The sender line opens the sender's session, by the ID the harness stored.
    await app.click(`From ${sender}`)
    await app.setup.waitForFrame((frame) => frame.includes("Sender's own words"))
  } finally {
    await app.stop()
  }
})

test("session.notices show opens every Interlink row, and a click does not close it", async () => {
  const app = await start({ animations: false, tabs: { mode: "off" }, session: { notices: "show" } })
  try {
    await app.setup.waitForFrame((frame) => frame.includes("After the rows"))
    await app.setup.waitForVisualIdle()
    for (const shown of ["First task body line.", "Return body line.", "Plain message body.", `From ${sender}`])
      expect(app.frame()).toContain(shown)
    expect(app.frame()).not.toContain(`- Interlink: task`)
    await app.click(`Interlink: task ${sender}`)
    expect(app.frame()).toContain("First task body line.")
    expect(app.lines().filter((line) => line.includes("User only"))).toHaveLength(1)
  } finally {
    await app.stop()
  }
})

// B3-02 (B3 audit): a sender whose issuing model is not known. The heading omits the model, as the shared formatter
// does; the opened row says "model unknown" and never shows the sender's later selection or its display name. A
// known sender's row beside it is the control.
test("an opened row says model unknown when the issuing model is not known, and never the later selection", async () => {
  const unknown = {
    ...identity,
    agentLabel: "Not the ID",
    selectedModel: { providerID: "anthropic", id: "later-selection" },
    served: { state: "unknown" },
  }
  const quiet = "principal-opus@opencode-pr:ses_sender"
  const transcript = [
    {
      id: "il-unknown",
      type: "synthetic",
      description: "Interlink input",
      text: "[stored harness label]\nUnknown serving-model body.",
      metadata: {
        acf: {
          origin: {
            kind: "agent",
            channel: "interlink",
            at,
            sender: { sessionID: "ses_sender", identity: unknown },
            relation: { kind: "message" },
          },
        },
      },
      time: { created: 1 },
    },
    rows[2],
  ]
  const app = await start({ animations: false, tabs: { mode: "off" }, session: { notices: "show" } }, transcript)
  try {
    await app.setup.waitForFrame((frame) => frame.includes("After the rows"))
    await app.setup.waitForVisualIdle()
    const frame = app.frame()
    expect(frame).toContain(`Interlink: message ${quiet}`)
    expect(frame).toContain(`From ${quiet}`)
    expect(frame).toContain("Unknown serving-model body.")
    expect(frame).not.toContain("later-selection")
    expect(frame).not.toContain("Not the ID")
    // Once, on the unknown sender's row; the known sender's row beside it has none.
    expect(app.lines().filter((line) => line.includes("model unknown"))).toHaveLength(1)
    expect(frame).toContain("Plain message body.")
    expect(frame).toContain(`From ${sender}`)
  } finally {
    await app.stop()
  }
})
