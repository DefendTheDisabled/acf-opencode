/** @jsxImportSource @opentui/solid */
// ACF CP-ocp-061 T-11, mini footer: an access petition shows the same label and reason as the full TUI above the
// original request's body, and because the footer prunes the declined call's finished tool source the body falls back
// to the request's own resources instead of showing the current `request_access` call's input as the command. The
// native choices stay usable at narrow widths and small heights.
import { expect, test } from "bun:test"
import { TextRenderable, type RGBA, type Renderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { RunPermissionBody } from "../../src/mini/footer.permission"
import { RUN_THEME_FALLBACK, RUN_THEME_MONO } from "../../src/mini/theme"
import type { MiniPermissionRequest, PermissionReply } from "../../src/mini/types"
import { canonicalToolPart } from "./fixture/tool-part"

const label = "Access petition: the agent will wait for your answer"
const reason = "The stale build output blocks the retry."
const raised = {
  reason,
  originalRequestID: "per_declined",
  originalSource: { type: "tool", messageID: "msg_declined", id: "call_declined" },
}
const diff =
  "--- a/auth.ts\n+++ b/auth.ts\n@@ -1,2 +1,2 @@\n-const allow = false\n+const allow = true\n export { allow }\n"

// The footer holds the current `request_access` call (it is still running) but not the declined one, which finished
// and was pruned. The current call carries a `command` its real input never has, so borrowing it would be visible.
const currentTool = canonicalToolPart(
  "request_access",
  {
    status: "running",
    input: { request_id: "per_declined", reason, command: "echo CURRENT_TOOL_INPUT" },
    metadata: {},
  },
  "call_current",
)

function request(input: Partial<MiniPermissionRequest> = {}): MiniPermissionRequest {
  return {
    id: "per_petition",
    sessionID: "ses_petition",
    action: "shell",
    resources: ["git push *"],
    save: ["git push *"],
    source: { type: "tool", messageID: "msg_current", id: "call_current" },
    tool: currentTool,
    metadata: { petition: raised },
    ...input,
  }
}

function descendants(root: Renderable): Renderable[] {
  return root.getChildren().flatMap((child) => [child, ...descendants(child)])
}

async function settle(app: Pick<Awaited<ReturnType<typeof testRender>>, "renderOnce">) {
  await app.renderOnce()
  await Bun.sleep(0)
  await app.renderOnce()
  await app.renderOnce()
}

async function mount(input: MiniPermissionRequest, size: { width: number; height: number }, mono = false) {
  const replies: PermissionReply[] = []
  const app = await testRender(
    () => (
      <RunPermissionBody
        request={input}
        theme={mono ? RUN_THEME_MONO.footer : RUN_THEME_FALLBACK.footer}
        block={mono ? RUN_THEME_MONO.block : RUN_THEME_FALLBACK.block}
        mono={mono}
        onReply={(reply) => {
          replies.push(reply)
        }}
      />
    ),
    { ...size, kittyKeyboard: true },
  )
  await settle(app)
  return { app, replies }
}

type Mounted = Awaited<ReturnType<typeof mount>>

// The footer's text with the scrollbar removed and wrapped lines joined back.
function flat(mounted: Mounted) {
  return mounted.app
    .captureCharFrame()
    .split("\n")
    .map((line) => line.replace(/\s*[\u2580-\u259f]+$/, "").trim())
    .join(" ")
    .replace(/\s+/g, " ")
}

// The three native choices are whole and inside the footer, whatever the body does.
function expectChoices(mounted: Mounted, size: { width: number; height: number }) {
  for (const choice of ["Allow once", "Always allow", "Reject"]) {
    const found = descendants(mounted.app.renderer.root).find(
      (node) => node instanceof TextRenderable && node.plainText === choice,
    )
    if (!found) throw new Error(`Missing ${choice}\n${mounted.app.captureCharFrame()}`)
    expect(found.x + found.width).toBeLessThanOrEqual(size.width)
    expect(found.y + found.height).toBeLessThanOrEqual(size.height)
  }
}

const sizes = [
  { width: 100, height: 20 },
  { width: 44, height: 12 },
]

test.each(sizes)("shows the petition above the resource-line body at $width x $height", async (size) => {
  const mounted = await mount(request(), size)
  try {
    const text = flat(mounted)
    expect(text).toContain(label)
    expect(text).toContain(reason)
    expect(text).toContain("- git push *")
    expect(text.indexOf("Shell command")).toBeLessThan(text.indexOf(label))
    expect(text.indexOf(label)).toBeLessThan(text.indexOf(reason))
    expect(text.indexOf(reason)).toBeLessThan(text.indexOf("- git push *"))
    // The pruned declined call is not replaced by the current call's input, and nothing internal or Unknown shows.
    expect(text).not.toContain("CURRENT_TOOL_INPUT")
    expect(text).not.toContain("originalRequestID")
    expect(text).not.toContain("Unknown")
    expectChoices(mounted, size)
    mounted.app.mockInput.pressEnter()
    await settle(mounted.app)
    expect(mounted.replies).toEqual([{ sessionID: "ses_petition", requestID: "per_petition", decision: "once" }])
  } finally {
    mounted.app.renderer.destroy()
  }
})

test("an ordinary request still shows its own source's input, with no petition", async () => {
  // Control for the test above: the same current tool is the body's source when the request is not a petition.
  const mounted = await mount(request({ metadata: {} }), sizes[0])
  try {
    expect(flat(mounted)).toContain("$ echo CURRENT_TOOL_INPUT")
    expect(flat(mounted)).not.toContain("Access petition")
  } finally {
    mounted.app.renderer.destroy()
  }
})

test("a long reason scrolls inside the footer while the choices stay put at 44 x 8", async () => {
  const size = { width: 44, height: 8 }
  const long = `${"wipe the stale cache and retry ".repeat(15)}END_OF_REASON`
  const mounted = await mount(request({ metadata: { petition: { ...raised, reason: long } } }), size)
  try {
    expect(flat(mounted)).toContain(label)
    expectChoices(mounted, size)
    const frames = [flat(mounted)]
    for (let index = 0; index < 10; index++) {
      mounted.app.mockInput.pressKey("\x1b[6~")
      await settle(mounted.app)
      expectChoices(mounted, size)
      frames.push(flat(mounted))
    }
    expect(frames.join(" ")).toContain("END_OF_REASON")
    expect(mounted.replies).toEqual([])
    mounted.app.mockInput.pressEnter()
    await settle(mounted.app)
    expect(mounted.replies).toEqual([{ sessionID: "ses_petition", requestID: "per_petition", decision: "once" }])
  } finally {
    mounted.app.renderer.destroy()
  }
})

test("an edit's diff and a plugin's own rows stay below the petition", async () => {
  const size = { width: 100, height: 20 }
  const edit = await mount(
    request({ action: "edit", resources: ["auth.ts"], metadata: { diff, petition: raised } }),
    size,
  )
  try {
    const text = flat(edit)
    expect(text).toContain("const allow = true")
    expect(text.indexOf(label)).toBeLessThan(text.indexOf("const allow = false"))
  } finally {
    edit.app.renderer.destroy()
  }
  const plugin = await mount(
    request({
      action: "sams_sql:maintenance",
      resources: ["sams_sql:maintenance:ses_x"],
      metadata: { reason: "Remove the duplicate entry", operation: "DELETE", petition: raised },
    }),
    size,
  )
  try {
    const text = flat(plugin)
    // The plugin's own reason and rows are kept after the petition; the internal key is not a row.
    expect(text.indexOf(reason)).toBeLessThan(text.indexOf("Remove the duplicate entry"))
    expect(text).toContain("operation: DELETE")
    expect(text).not.toContain("originalRequestID")
    expect(text).not.toContain("(no reason provided)")
  } finally {
    plugin.app.renderer.destroy()
  }
})

test("the label uses the warning text token and the reason the base text token", async () => {
  const mounted = await mount(request(), sizes[0])
  try {
    const spans = mounted.app.captureSpans().lines.flatMap((line) => line.spans)
    const warning = spans.find((item) => item.text.includes("Access petition"))
    const agent = spans.find((item) => item.text.includes("stale build output"))
    expect(warning?.fg.toInts()).toEqual((RUN_THEME_FALLBACK.footer.warning as RGBA).toInts())
    expect(agent?.fg.toInts()).toEqual((RUN_THEME_FALLBACK.footer.text as RGBA).toInts())
    expect(warning?.fg.toInts()).not.toEqual(agent?.fg.toInts())
  } finally {
    mounted.app.renderer.destroy()
  }
})
test("the reason is shown escaped", async () => {
  const mounted = await mount(
    request({ metadata: { petition: { ...raised, reason: "wipe \x1b[2J \u202e then ask" } } }),
    sizes[0],
  )
  try {
    expect(flat(mounted)).toContain("wipe \\x1b[2J \\u202e then ask")
    expect(mounted.app.captureCharFrame()).not.toContain("\x1b")
  } finally {
    mounted.app.renderer.destroy()
  }
})

test("mono mode keeps the label and maps the reason's leading glyph like every footer line", async () => {
  const mounted = await mount(
    request({ metadata: { petition: { ...raised, reason: "→ move the release tag" } } }),
    sizes[0],
    true,
  )
  try {
    const text = flat(mounted)
    expect(text).toContain(label)
    expect(text).toContain("-> move the release tag")
    expect(text).toContain("- git push *")
  } finally {
    mounted.app.renderer.destroy()
  }
})

test("the Always confirmation is the native one, with the petition stepping aside", async () => {
  const size = { width: 44, height: 12 }
  const mounted = await mount(request(), size)
  try {
    mounted.app.mockInput.pressArrow("right")
    await settle(mounted.app)
    mounted.app.mockInput.pressEnter()
    await settle(mounted.app)
    const text = flat(mounted)
    expect(text).toContain("This will always allow the following patterns for this project.")
    expect(text).toContain("- git push *")
    expect(text).toContain("Confirm")
    expect(text).not.toContain("Access petition")
    expect(mounted.replies).toEqual([])
    mounted.app.mockInput.pressEnter()
    await settle(mounted.app)
    expect(mounted.replies).toEqual([{ sessionID: "ses_petition", requestID: "per_petition", decision: "always" }])
  } finally {
    mounted.app.renderer.destroy()
  }
})

test("a blank reason is a petition that shows the label alone", async () => {
  // The producer's shape with an empty or blank reason: the label shows, nothing sits beside it, and the body uses the
  // resources.
  for (const blank of ["", "   "]) {
    const mounted = await mount(
      request({ metadata: { petition: { reason: blank, originalRequestID: "per_declined" } } }),
      sizes[0],
    )
    try {
      const text = flat(mounted)
      expect(text).toContain(label)
      expect(text).toContain("- git push *")
      expect(text).not.toContain("CURRENT_TOOL_INPUT")
      expect(text).not.toContain("(no reason provided)")
    } finally {
      mounted.app.renderer.destroy()
    }
  }
})

test("a petition key of any other shape is the plugin's own metadata: no label, a visible row", async () => {
  const invalid: NonNullable<MiniPermissionRequest["metadata"]>[string][] = [
    { reason: 42, originalRequestID: "per_declined", originalSource: raised.originalSource },
    { reason: "Needed.", originalRequestID: "" },
    { reason: "Needed." },
    {},
    ["x"],
    "plugin text",
  ]
  for (const petition of invalid) {
    // A shell request takes its body from its own (current) source, with no label.
    const shell = await mount(request({ metadata: { petition } }), sizes[0])
    try {
      expect(flat(shell)).toContain("$ echo CURRENT_TOOL_INPUT")
      expect(flat(shell)).not.toContain("Access petition")
    } finally {
      shell.app.renderer.destroy()
    }
    // A plugin request keeps the key as one of its own visible rows instead of dropping it.
    const plugin = await mount(
      request({
        action: "sams_sql:maintenance",
        resources: ["sams_sql:maintenance:ses_x"],
        metadata: { reason: "Remove the duplicate entry", petition },
      }),
      sizes[0],
    )
    try {
      expect(flat(plugin)).toContain("petition:")
      expect(flat(plugin)).not.toContain("Access petition")
    } finally {
      plugin.app.renderer.destroy()
    }
  }
})
