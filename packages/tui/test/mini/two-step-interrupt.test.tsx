// ACF CP-ocp-122: Mini's interrupt key in two steps, through the production footer.
import { expect, test } from "bun:test"
import { createTestRenderer } from "@opentui/core/testing"
import { RunFooter } from "../../src/mini/footer"
import { createSubagentTracker } from "../../src/mini/stream-v2.subagent"
import { miniInterruptStep, type MiniInterruptStep } from "../../src/mini/interrupt"
import { resolveMiniSettings } from "../../src/mini/runtime.boot"
import { RUN_THEME_FALLBACK } from "../../src/mini/theme"
import type { FooterSubagentTab } from "../../src/mini/types"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

// A subagent tab; `call` is the parent's latest evidence on it (`outlasting`: its call returned while it ran on).
function tab(
  sessionID: string,
  status: FooterSubagentTab["status"],
  call?: FooterSubagentTab["call"],
): FooterSubagentTab {
  return { sessionID, label: "Worker", description: sessionID, status, call }
}

async function setup() {
  const app = await createTestRenderer({
    width: 112,
    height: 30,
    screenMode: "split-footer",
    footerHeight: 4,
    externalOutputMode: "capture-stdout",
  })
  const steps: MiniInterruptStep[] = []
  const footer = new RunFooter(app.renderer, {
    directory: () => "/project",
    findFiles: async () => [],
    agents: [{ id: "build", name: "Build", mode: "primary", hidden: false }],
    references: [],
    agent: "build",
    modelLabel: "GPT-5",
    model: undefined,
    variant: undefined,
    first: false,
    theme: RUN_THEME_FALLBACK,
    tuiConfig: createTuiResolvedConfig(),
    miniSettings: { current: resolveMiniSettings() },
    onPermissionReply: () => {},
    onFormReply: () => {},
    onFormCancel: () => {},
    onEditorOpen: async () => undefined,
    subscribeThemeSignal: () => () => {},
    onInterrupt: (step) => steps.push(step),
  })
  footer.event({ type: "catalog", agents: [], references: [], commands: [] })
  const settle = async () => {
    await app.renderOnce()
    await app.renderOnce()
  }
  return {
    steps,
    settle,
    frame: () => app.captureCharFrame(),
    subagents(tabs: FooterSubagentTab[]) {
      footer.event({ type: "stream.subagent", state: { tabs, details: {}, permissions: [], forms: [] } })
    },
    patch(patch: { phase: "running" | "idle"; status?: string }) {
      footer.event({ type: "stream.patch", patch })
    },
    async press() {
      const before = steps.length
      const shown = app.captureCharFrame()
      app.mockInput.pressEscape()
      // A lone escape is told from the start of an escape sequence only after the parser's wait; poll for its effect.
      const deadline = Date.now() + 2_000
      while (Date.now() < deadline) {
        await settle()
        if (steps.length !== before || app.captureCharFrame() !== shown) return
        await Bun.sleep(10)
      }
    },
    cleanup() {
      footer.destroy()
      app.renderer.destroy()
    },
  }
}

test.each([
  ["a running session with a background subagent running", true, [tab("a", "running", "outlasting")], "session"],
  ["a running session whose only running subagent it waits on", true, [tab("w", "running", "waited")], "branch"],
  // The call decides, not the history: a subagent once sent in the background that the session now waits on.
  [
    "a running session waiting on a subagent it once sent in the background",
    true,
    [{ ...tab("w", "running", "waited"), background: true }],
    "branch",
  ],
  ["a running session with a running subagent and no call of its own on it", true, [tab("d", "running")], "branch"],
  ["a running session whose background subagent has finished", true, [tab("a", "completed", "outlasting")], "branch"],
  ["a running session without subagents", true, [], "branch"],
  ["an idle session with a subagent still running", false, [tab("w", "running")], "subagents"],
  [
    "an idle session whose subagents have all ended",
    false,
    [tab("a", "completed", "outlasting"), tab("b", "cancelled")],
    "branch",
  ],
] as const)("step: %s", (_name, running, tabs, step) => {
  expect(miniInterruptStep(running, tabs)).toBe(step)
})

test("a running session with a background subagent is interrupted alone; then the key stops the subagent", async () => {
  const app = await setup()
  try {
    app.subagents([tab("ses_bg", "running", "outlasting")])
    app.patch({ phase: "running" })
    await app.settle()
    expect(app.frame()).toContain("esc interrupt")
    expect(app.frame()).not.toContain("interrupt subagents")

    await app.press()
    expect(app.frame()).toContain("Press esc again to interrupt")
    expect(app.frame()).not.toContain("subagents")
    await app.press()
    expect(app.steps).toEqual(["session"])

    // The transport paints the session idle at the interrupt's acknowledgement (paintIdle: phase and its blocker
    // status, here none); its subagent still runs.
    app.patch({ phase: "idle", status: "" })
    await app.settle()
    expect(app.frame()).toContain("esc interrupt subagents")
    await app.press()
    expect(app.frame()).toContain("Press esc again to interrupt subagents")
    await app.press()
    expect(app.steps).toEqual(["session", "subagents"])

    app.subagents([tab("ses_bg", "cancelled", "outlasting")])
    await app.settle()
    expect(app.frame()).not.toContain("interrupt subagents")
  } finally {
    app.cleanup()
  }
})

test("control: with only a subagent it waits on, the confirmed press stops the branch, as before", async () => {
  const app = await setup()
  try {
    app.subagents([tab("ses_waited", "running")])
    app.patch({ phase: "running" })
    await app.settle()
    await app.press()
    expect(app.frame()).toContain("Press esc again to interrupt")
    expect(app.frame()).not.toContain("subagents")
    await app.press()
    expect(app.steps).toEqual(["branch"])
  } finally {
    app.cleanup()
  }
})

test("control: an idle session without a running subagent leaves the key alone", async () => {
  const app = await setup()
  try {
    app.subagents([tab("ses_done", "completed", "outlasting")])
    app.patch({ phase: "idle" })
    await app.settle()
    await app.press()
    await app.press()
    expect(app.frame()).not.toContain("again to interrupt")
    expect(app.frame()).not.toContain("interrupt subagents")
    expect(app.steps).toEqual([])
  } finally {
    app.cleanup()
  }
})

test("an idle session's own status (a waiting permission) comes before the subagents hint", async () => {
  const app = await setup()
  try {
    app.subagents([tab("ses_bg", "running", "outlasting")])
    app.patch({ phase: "idle", status: "awaiting permission" })
    await app.settle()
    expect(app.frame()).toContain("awaiting permission")
    expect(app.frame()).not.toContain("interrupt subagents")
  } finally {
    app.cleanup()
  }
})

test("an armed stop of the subagents does not carry into the next turn", async () => {
  const app = await setup()
  try {
    app.subagents([tab("ses_waited", "running")])
    app.patch({ phase: "idle" })
    await app.settle()
    await app.press()
    expect(app.frame()).toContain("Press esc again to interrupt subagents")

    app.patch({ phase: "running" })
    await app.settle()
    expect(app.frame()).not.toContain("again to interrupt")
    await app.press()
    expect(app.steps).toEqual([])
    expect(app.frame()).toContain("Press esc again to interrupt")
    await app.press()
    expect(app.steps).toEqual(["branch"])
  } finally {
    app.cleanup()
  }
})

// An armed press confirms only the action it armed: a subagent update that changes the action disarms it; one that
// leaves the action as it was (the control) keeps it armed.
for (const change of ["changes", "keeps"] as const)
  test(`a subagent update that ${change} the armed press's action ${change === "changes" ? "disarms it" : "leaves it armed"}`, async () => {
    const app = await setup()
    try {
      app.subagents([tab("ses_bg", "running", "outlasting")])
      app.patch({ phase: "running" })
      await app.settle()
      await app.press()
      expect(app.frame()).toContain("Press esc again to interrupt")

      // The background subagent finishes (the press would now stop the branch), or only its title changes.
      app.subagents([
        change === "changes"
          ? tab("ses_bg", "completed", "outlasting")
          : { ...tab("ses_bg", "running", "outlasting"), title: "Renamed" },
      ])
      await app.settle()
      if (change === "keeps") {
        expect(app.frame()).toContain("Press esc again to interrupt")
        await app.press()
        expect(app.steps).toEqual(["session"])
        return
      }
      expect(app.frame()).not.toContain("again to interrupt")
      await app.press()
      expect(app.steps).toEqual([])
      expect(app.frame()).toContain("Press esc again to interrupt")
      await app.press()
      expect(app.steps).toEqual(["branch"])
    } finally {
      app.cleanup()
    }
  })

test("an armed stop of the subagents lapses after five seconds", async () => {
  const app = await setup()
  try {
    app.subagents([tab("ses_bg", "running", "outlasting")])
    app.patch({ phase: "idle" })
    await app.settle()
    await app.press()
    expect(app.frame()).toContain("Press esc again to interrupt subagents")
    await Bun.sleep(5_300)
    await app.settle()
    expect(app.frame()).not.toContain("again to interrupt")
    await app.press()
    expect(app.steps).toEqual([])
    expect(app.frame()).toContain("Press esc again to interrupt subagents")
  } finally {
    app.cleanup()
  }
}, 15_000)

// The tracker's evidence, through the real tracker: the parent's latest subagent call on each child decides.
const empty = () => Promise.resolve([])
const sdk = {
  permission: { list: empty },
  message: { list: () => Promise.resolve({ data: [] }) },
  session: { list: () => Promise.resolve({ data: [] }), inbox: { list: empty }, form: { list: empty } },
} as never
const child = "ses_child00000000review"
const running = { sessionID: child, status: "running" }

function tracker() {
  const track = createSubagentTracker({
    sessionID: "ses_parent0000000review",
    thinking: false,
    signal: new AbortController().signal,
    emit() {},
  })
  const main = (type: string, callID: string, data: object) =>
    track.main(sdk, {
      type,
      created: Date.now(),
      data: { id: callID, assistantMessageID: `msg_${callID}`, ...data },
    } as never)
  // A subagent call on the child, in the parent: started, and running (the parent waits on it).
  const call = (callID: string, background: boolean) => {
    main("session.tool.input.started", callID, { name: "subagent" })
    main("session.tool.called", callID, { input: { sessionID: child, background } })
    main("session.tool.progress", callID, { metadata: running })
  }
  const returned = (callID: string, receipt: string) =>
    main("session.tool.success", callID, { metadata: { ...running, receipt } })
  // A call on the child that failed before it reported progress.
  const failed = (callID: string) => {
    main("session.tool.input.started", callID, { name: "subagent" })
    main("session.tool.called", callID, { input: { sessionID: child, background: false } })
    main("session.tool.failed", callID, { metadata: running })
  }
  // The child's own execution events.
  const life = (type: string) =>
    track.foreign(sdk, child, { type, created: Date.now(), data: { sessionID: child } } as never)
  return {
    track,
    call,
    returned,
    failed,
    life,
    tab: () => track.snapshot().tabs[0],
    step: () => miniInterruptStep(true, track.snapshot().tabs),
  }
}

// ACF CP-ocp-122 (re-review M4): whether the child runs comes from its own execution events and the active map, never
// from its parent's call; the call only says how the parent left it.
test.each([
  ["the result before the child's terminal event", "result", "terminal", "completed", "branch"],
  ["the child's terminal event before the result", "terminal", "result", "completed", "branch"],
  ["the result, with the child still running", "result", undefined, "running", "session"],
] as const)(
  "tracker: a background call's result does not set its child running: %s",
  async (_name, first, second, status, step) => {
    const state = tracker()
    try {
      state.call("call_0", true)
      await state.track.ready()
      state.life("session.execution.started")
      const apply = (event: "result" | "terminal" | undefined) =>
        event === "result"
          ? state.returned("call_0", "started")
          : event === "terminal"
            ? state.life("session.execution.succeeded")
            : undefined
      apply(first)
      apply(second)
      await state.track.ready()
      expect(state.tab()?.status).toBe(status)
      expect(state.step()).toBe(step)
    } finally {
      state.track.close()
    }
  },
)

test.each([
  ["no receipt", undefined, "branch"],
  ["a receipt it does not know", "queued", "branch"],
  ["a background receipt", "started", "session"],
] as const)("tracker: a call that returned with its child running and %s", async (_name, receipt, step) => {
  const state = tracker()
  try {
    // A background call first: a later call with no known receipt replaces its evidence rather than keeping it.
    state.call("call_0", true)
    state.returned("call_0", "started")
    state.call("call_1", false)
    state.returned("call_1", receipt as string)
    await state.track.ready()
    expect(state.step()).toBe(step)
  } finally {
    state.track.close()
  }
})

test.each([
  ["the active map lists the child", true, "running", "session"],
  ["the active map does not list it", false, "completed", "branch"],
] as const)(
  "tracker hydration: a foreground result, then a background call on the same child: %s",
  async (_name, listed, status, step) => {
    const state = tracker()
    const part = (id: string, metadata: object, created: number) => ({
      type: "tool",
      id,
      name: "subagent",
      state: { status: "completed", input: { sessionID: child }, content: [{ type: "text", text: "done" }], metadata },
      time: { created },
    })
    try {
      await state.track.hydrate({
        sdk,
        active: listed ? { [child]: {} } : {},
        messages: [
          {
            id: "msg_parent_assistant",
            sessionID: "ses_parent0000000review",
            type: "assistant",
            content: [
              part("call_old", { sessionID: child, status: "completed" }, 1),
              part("call_new", { ...running, receipt: "started" }, 2),
            ],
            time: { created: 1 },
          },
        ] as never,
      })
      await state.track.ready()
      expect(state.tab()?.status).toBe(status)
      expect(state.tab()?.call).toBe("outlasting")
      expect(state.step()).toBe(step)
    } finally {
      state.track.close()
    }
  },
)

test.each([
  ["a call that returned with its subagent running in the background", ["async"], "session"],
  ["a call that released its subagent", ["released"], "session"],
  ["a call still waiting on its subagent", ["waiting"], "branch"],
  ["a background call, then a call that waits on the same subagent", ["async", "waiting"], "branch"],
  ["a waiting call, then a synchronous join of the same subagent that returned", ["waiting", "joined-sync"], "branch"],
  ["a waiting call, then an asynchronous join of it", ["waiting", "joined-async"], "session"],
  ["a background call, then a call on it that failed", ["async", "failed"], "branch"],
] as const)("tracker: %s", async (_name, calls, step) => {
  const state = tracker()
  try {
    calls.forEach((kind, index) => {
      const id = `call_${index}`
      if (kind === "failed") return state.failed(id)
      state.call(id, kind === "async")
      if (kind === "async") state.returned(id, "started")
      if (kind !== "async" && kind !== "waiting") state.returned(id, kind)
    })
    await state.track.ready()
    expect(state.step()).toBe(step)
  } finally {
    state.track.close()
  }
})

test.each([
  ["the projected call returned with its subagent running", [["completed", "started"]], "session"],
  ["a projected background call, then one still waiting", [["completed", "started"], ["running"]], "branch"],
] as const)("tracker hydration: %s", async (_name, parts, step) => {
  const state = tracker()
  try {
    await state.track.hydrate({
      sdk,
      active: { [child]: {} },
      messages: [
        {
          id: "msg_parent_assistant",
          sessionID: "ses_parent0000000review",
          type: "assistant",
          content: parts.map(([status, receipt], index) => ({
            type: "tool",
            id: `call_${index}`,
            name: "subagent",
            state:
              status === "running"
                ? { status, input: { sessionID: child }, metadata: running }
                : {
                    status,
                    input: { sessionID: child },
                    content: [{ type: "text", text: "started" }],
                    metadata: { ...running, receipt },
                  },
            time: { created: index },
          })),
          time: { created: 1 },
        },
      ] as never,
    })
    await state.track.ready()
    expect(state.step()).toBe(step)
  } finally {
    state.track.close()
  }
})
