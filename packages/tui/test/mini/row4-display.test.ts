import { expect, test } from "bun:test"
import { createTestRenderer } from "@opentui/core/testing"
import type { SessionMessageAssistantTool } from "@opencode/client/promise"
import { entryBody } from "../../src/mini/entry.body"
import { RunFooter } from "../../src/mini/footer"
import { resolveMiniSettings } from "../../src/mini/runtime.boot"
import { RUN_THEME_MONO } from "../../src/mini/theme"
import { toolInlineInfo, toolScroll } from "../../src/mini/tool"
import type { RunAgent, RunPrompt, StreamCommit } from "../../src/mini/types"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"
import { canonicalToolPart } from "./fixture/tool-part"

// Row 4 stage 3a (a6fee87a §6): Mini's footer and Task rows. Model-free: the catalog and tool parts are injected.

const opus = { providerID: "anthropic", id: "opus-5-5", variant: "xhigh" }

/** A subagent call naming the superseded `associate-opus`, with the given extra metadata. */
function task(
  status: "completed" | "running",
  metadata: Record<string, unknown>,
  description: string | null = "Review the diff",
) {
  return canonicalToolPart(
    "subagent",
    {
      status,
      input: { ...(description === null ? {} : { description }), agent: "associate-opus", prompt: "Look" },
      ...(status === "completed" ? { content: [{ type: "text", text: "" }] } : {}),
      metadata: { sessionID: "ses_child100DDDDDDDD", status, ...metadata },
    } as SessionMessageAssistantTool["state"],
    "call_1",
  )
}

const metadata = {
  full: { agent: "associate", model: opus },
  partial: { agent: "associate" },
  malformed: { agent: "associate", model: { providerID: 1, id: "opus-5-5" } },
  none: {},
} as const

test("the Task row names a complete launch selection as `agent:model`; anything less keeps the native agent", () => {
  for (const [kind, value] of Object.entries(metadata)) {
    const row = toolInlineInfo(task("completed", value))
    expect(row.title).toBe("Review the diff")
    expect(row.description).toBe(kind === "full" ? "associate:opus-5-5 Agent" : "Associate-Opus Agent")
  }
})

test("the scrollback snapshot and final text use the same title", () => {
  for (const [kind, value] of Object.entries(metadata)) {
    const want = kind === "full" ? "# associate:opus-5-5 Subagent" : "# Associate-Opus Subagent"
    const part = task("completed", value)
    const commit = (toolState: StreamCommit["toolState"]): StreamCommit => ({
      kind: "tool",
      text: "",
      phase: "final",
      source: "tool",
      tool: "subagent",
      toolState,
      part,
    })
    // A completed call draws its structured snapshot.
    const snapshot = entryBody(commit("completed"))
    expect(snapshot).toMatchObject({ type: "structured", snapshot: { kind: "task", title: want } })
    // The final text, the snapshot's fallback.
    const frame: Parameters<typeof toolScroll>[1] = {
      raw: "",
      name: "subagent",
      input: { description: "Review the diff", agent: "associate-opus" },
      meta: { sessionID: "ses_child100DDDDDDDD", ...value },
      state: {},
      status: "completed",
      error: "",
      output: "",
      time: {},
    }
    expect(toolScroll("final", frame)).toBe(`${want}\nReview the diff`)
  }
})

for (const profiles of [true, false]) {
  test(`F3 ${profiles ? "ON" : "OFF"} Mini card formatters retain the existing gate`, () => {
    for (const [kind, value] of Object.entries(metadata)) {
      const name = kind === "full" ? "associate:opus-5-5" : "Associate-Opus"
      const title = `# ${name}${profiles ? "" : " Subagent"}`
      const part = task("completed", value, null)
      const commit: StreamCommit = { kind: "tool", text: "", phase: "final", source: "tool", tool: "subagent", part }
      expect(entryBody(commit, { roleProfiles: profiles })).toMatchObject({
        type: "structured",
        snapshot: { kind: "task", title, rows: [] },
      })
      expect(
        toolScroll("final", {
          raw: "",
          name: "subagent",
          input: { agent: "associate-opus" },
          meta: value,
          state: {},
          status: "completed",
          error: "",
          output: "",
          time: {},
          roleProfiles: profiles,
        }),
      ).toBe(title)
    }
  })
}

async function footer(profiles: boolean, width: number) {
  const app = await createTestRenderer({
    width,
    height: 24,
    exitOnCtrlC: false,
    screenMode: "split-footer",
    footerHeight: 4,
    externalOutputMode: "capture-stdout",
    bufferedOutput: "memory",
  })
  const agents: RunAgent[] = [
    {
      id: "build",
      name: "build",
      mode: "primary",
      hidden: false,
      ...(profiles ? { roleProfiles: true as const } : {}),
    },
  ]
  const footer = new RunFooter(app.renderer, {
    directory: () => "/project",
    findFiles: async () => [],
    agents,
    references: [],
    agent: "build",
    modelLabel: "first",
    model: { providerID: "demo", modelID: "first" },
    variant: undefined,
    // A session that does not exist yet: Mini creates it with the first prompt.
    first: true,
    wrote: false,
    theme: RUN_THEME_MONO,
    tuiConfig: createTuiResolvedConfig({}),
    miniSettings: { current: { ...resolveMiniSettings(), mono: true, tools: "show" } },
    onPermissionReply: () => {},
    onFormReply: () => {},
    onFormCancel: () => {},
    onEditorOpen: async () => undefined,
    subscribeThemeSignal: () => () => {},
  })
  return { ...app, footer }
}

for (const profiles of [true, false]) {
  test(`F3 ${profiles ? "ON" : "OFF"} Mini footer passes its current catalog to task cards`, async () => {
    const app = await footer(!profiles, 120)
    try {
      await app.renderOnce()
      app.footer.event({
        type: "catalog",
        agents: [
          { id: "build", name: "build", mode: "primary", hidden: false, ...(profiles ? { roleProfiles: true } : {}) },
        ],
        references: [],
      })
      for (const value of [metadata.full, metadata.none]) {
        const part = task("completed", value, null)
        app.footer.append({ kind: "tool", text: "", phase: "final", source: "tool", tool: "subagent", part })
      }
      await app.footer.idle()
      const text = app.externalOutput.takeText()
      expect(text).toContain(`# associate:opus-5-5${profiles ? "" : " Subagent"}`)
      expect(text).toContain(`# Associate-Opus${profiles ? "" : " Subagent"}`)
      if (profiles) expect(text).not.toContain("Subagent")
      if (!profiles && process.env.ROW4_F3_CAPTURE_ROOT)
        await Bun.write(`${process.env.ROW4_F3_CAPTURE_ROOT}/mini-off.txt`, text)
    } finally {
      app.footer.destroy()
      app.renderer.destroy()
    }
  })
}

// Defect at 12ad: with role profiles on, the footer built an identity from an empty session ID, which the Session ID
// schema refuses, so a brand-new Mini session could not draw its footer or send.
for (const profiles of [true, false]) {
  test.each([120, 60])(
    `a brand-new session's footer names the agent alone and its first send works (profiles ${profiles}, %i columns)`,
    async (width) => {
      const app = await footer(profiles, width)
      const prompts: RunPrompt[] = []
      const off = app.footer.onPrompt((prompt) => prompts.push(prompt))
      try {
        await app.renderOnce()
        // The agent field names the agent alone; its model sits in the footer's own model field.
        const frame = app.captureCharFrame()
        if (width === 120) expect(frame).toMatch(/\bbuild\b/)
        expect(frame).not.toContain("build:first")
        await app.mockInput.typeText("FIRST_SEND")
        app.mockInput.pressEnter()
        for (let attempt = 0; attempt < 50 && prompts.length === 0; attempt++) {
          await Bun.sleep(10)
          await app.renderOnce()
        }
        expect(prompts.map((prompt) => prompt.text)).toEqual(["FIRST_SEND"])
      } finally {
        off()
        app.footer.destroy()
        app.renderer.destroy()
      }
    },
  )
}
