/** @jsxImportSource @opentui/solid */
// ACF CP-ocp-061 T-11, full TUI: an access petition shows its label and the agent's reason above whichever body the
// original request has, in one scrolling viewport with it, so even a maximum-length reason leaves the body and the
// native choices reachable; that body comes from the declined call (only once the loaded current call is
// `request_access`), not from the current call that stays the request's source; and the native choices are untouched.
// Mount pattern from permission-metadata-prompt.test.tsx.
import type { PermissionRequest } from "@opencode/client"
import { DiffRenderable, ScrollBoxRenderable, TextRenderable, type Renderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { onMount } from "solid-js"
import { ConfigProvider } from "../../../src/config"
import { ClientProvider } from "../../../src/context/client"
import { DataProvider, useData } from "../../../src/context/data"
import { Keymap } from "../../../src/context/keymap"
import { InteractivityProvider } from "../../../src/context/interactivity"
import { LocationProvider } from "../../../src/context/location"
import { ThemeProvider, useTheme } from "../../../src/context/theme"
import { PermissionPrompt } from "../../../src/routes/session/permission"
import { ToastProvider } from "../../../src/ui/toast"
import { emptyThemeSource, tmpdir } from "../../fixture/fixture"
import { createApi, createEventStream, createFetch, json } from "../../fixture/tui-client"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

const label = "Access petition: the agent will wait for your answer"
const reason = "The stale build output blocks the retry."
const declined = { type: "tool" as const, messageID: "msg_declined", id: "call_declined" }
const current = { type: "tool" as const, messageID: "msg_current", id: "call_current" }
const raised = { reason, originalRequestID: "per_declined", originalSource: declined }
const diff =
  "--- a/auth.ts\n+++ b/auth.ts\n@@ -1,2 +1,2 @@\n-const allow = false\n+const allow = true\n export { allow }\n"

function assistant(id: string, created: number, tool: Record<string, unknown>, finished: boolean) {
  return {
    id,
    type: "assistant",
    agent: "build",
    model: { id: "model", providerID: "provider" },
    time: finished ? { created, completed: created } : { created },
    ...(finished ? { finish: "tool-calls" } : {}),
    content: [{ type: "tool", ...tool }],
  }
}

// The declined call finished with its error and the current `request_access` call is still running. The current call
// carries a `command` its real input never has, so borrowing it for the body would be visible.
function declinedCall(command: string) {
  return assistant(
    "msg_declined",
    1,
    {
      id: "call_declined",
      name: "shell",
      time: { created: 1, ran: 1, completed: 1 },
      state: {
        status: "error",
        input: { command },
        error: { type: "tool.error", message: "No reply: the user did not answer the permission request." },
      },
    },
    true,
  )
}
const declinedMessage = declinedCall("git push --force origin main")
const currentMessage = assistant(
  "msg_current",
  2,
  {
    id: "call_current",
    name: "request_access",
    time: { created: 2, ran: 2 },
    state: {
      status: "running",
      input: { request_id: "per_declined", reason, command: "echo CURRENT_TOOL_INPUT" },
      metadata: {},
    },
  },
  false,
)
const transcript = [declinedMessage, currentMessage]

function request(input: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    id: "per_petition",
    sessionID: "ses_petition",
    action: "shell",
    resources: ["git push *"],
    save: ["git push *"],
    source: current,
    metadata: { petition: raised },
    ...input,
  }
}

async function mountPrompt(
  root: string,
  input: PermissionRequest,
  options: { width?: number; height?: number; messages?: unknown[]; bottom?: boolean } = {},
) {
  const replies: unknown[] = []
  const ready = Promise.withResolvers<void>()
  const transport = createFetch((url, init) => {
    if (url.pathname === "/api/session/ses_petition")
      return json({
        data: {
          id: "ses_petition",
          title: "Petition session",
          projectID: "proj_test",
          location: { directory: root },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 0, updated: 0 },
        },
      })
    if (url.pathname === "/api/session/ses_petition/message")
      return json({ data: (options.messages ?? []).toReversed(), cursor: {} })
    if (url.pathname.endsWith("/reply"))
      return init.json().then((body) => {
        replies.push(body)
        return new Response(null, { status: 204 })
      })
  }, createEventStream())

  let theme!: ReturnType<typeof useTheme>
  function Pane() {
    const data = useData()
    theme = useTheme()
    onMount(
      () =>
        void Promise.all([data.session.sync("ses_petition"), data.session.message.sync("ses_petition")]).then(
          () => ready.resolve(),
          ready.reject,
        ),
    )
    return (
      <InteractivityProvider enabled={true}>
        {options.bottom ? (
          // The session screen puts the prompt at the bottom of a full-height column, which is where the fullscreen
          // overlay measures from.
          <box width="100%" height="100%" justifyContent="flex-end">
            <PermissionPrompt request={input} />
          </box>
        ) : (
          <PermissionPrompt request={input} />
        )}
      </InteractivityProvider>
    )
  }

  const app = await testRender(
    () => (
      <TestTuiContexts directory={root} paths={{ home: root, state: root, worktree: root }}>
        <ConfigProvider config={createTuiResolvedConfig({ animations: false })}>
          <Keymap.Provider>
            <ClientProvider api={createApi(transport.fetch)}>
              <DataProvider directory={root}>
                <LocationProvider>
                  <ThemeProvider mode="dark" source={emptyThemeSource}>
                    <ToastProvider>
                      <Pane />
                    </ToastProvider>
                  </ThemeProvider>
                </LocationProvider>
              </DataProvider>
            </ClientProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: options.width ?? 100, height: options.height ?? 30, kittyKeyboard: true },
  )
  app.renderer.start()
  await ready.promise
  await app.renderOnce()
  return { app, replies, theme }
}

type Mounted = Awaited<ReturnType<typeof mountPrompt>>

// The prompt's text with the left border, padding and scrollbar removed and wrapped lines joined back, as a 44-column
// terminal wraps the label and the reason.
function flat(prompt: Mounted) {
  return prompt.app
    .captureCharFrame()
    .split("\n")
    .map((line) => line.replace(/^[\s│┃▌]+/, "").replace(/[\s\u2580-\u259f]+$/, ""))
    .join(" ")
    .replace(/\s+/g, " ")
}

async function shown(prompt: Mounted) {
  await prompt.app.waitForFrame((frame) => frame.includes("Access petition"))
  return flat(prompt)
}

function node(prompt: Mounted, id: string) {
  const found = prompt.app.renderer.root.findDescendantById(id)
  if (!found) throw new Error(`Missing ${id}\n${prompt.app.captureCharFrame()}`)
  return found
}

function descendants(root: Renderable): Renderable[] {
  return root.getChildren().flatMap((child) => [child, ...descendants(child)])
}

// The prompt's scrolling viewports. A petition has exactly one, whatever the original request's body is.
function scrollboxes(prompt: Mounted) {
  return descendants(prompt.app.renderer.root).filter(
    (item): item is ScrollBoxRenderable => item instanceof ScrollBoxRenderable,
  )
}

function viewport(prompt: Mounted) {
  const found = scrollboxes(prompt)[0]
  if (!found) throw new Error(`No viewport\n${prompt.app.captureCharFrame()}`)
  return found
}

async function settle(prompt: Mounted) {
  await prompt.app.renderOnce()
  await prompt.app.renderOnce()
}

// Everything the prompt draws stays inside its box: the viewport ends above the three native choices, which are whole,
// on screen and inside the box, and no row beyond the box carries content (unscrolled content was once drawn there).
function expectContained(prompt: Mounted, width: number) {
  const box = node(prompt, "session.permission")
  const choices = node(prompt, "session.permission.actions")
  const view = viewport(prompt)
  expect(choices.x + choices.width).toBeLessThanOrEqual(width)
  expect(choices.y + choices.height).toBeLessThanOrEqual(box.y + box.height)
  expect(view.y).toBeGreaterThanOrEqual(box.y)
  expect(view.y + view.height).toBeLessThanOrEqual(choices.y)
  const rows = prompt.app.captureCharFrame().split("\n")
  expect(rows[choices.y]?.replace(/\s+/g, " ")).toContain("Allow once Always allow Reject")
  expect(rows.filter((row, index) => (index < box.y || index >= box.y + box.height) && row.trim() !== "")).toEqual([])
  expect(flat(prompt)).toContain("Permission required")
}

// Turns the mouse wheel over the viewport until `marker` is on screen, returning each frame's text on the way.
async function wheelTo(prompt: Mounted, marker: string) {
  const view = viewport(prompt)
  const frames = [flat(prompt)]
  for (let step = 0; step < 80 && !frames.at(-1)?.includes(marker); step++) {
    await prompt.app.mockMouse.scroll(view.viewport.x + 2, view.viewport.y + 1, "down")
    await prompt.app.renderOnce()
    frames.push(flat(prompt))
  }
  return frames
}

test.each([44, 100])("shows the petition above the declined call's command at %i columns", async (width) => {
  await using tmp = await tmpdir()
  const prompt = await mountPrompt(tmp.path, request(), { width, messages: transcript })
  try {
    const text = await shown(prompt)
    expect(text).toContain(label)
    expect(text).toContain(reason)
    expect(text).toContain("$ git push --force origin main")
    expect(text.indexOf("Permission required")).toBeLessThan(text.indexOf(label))
    expect(text.indexOf(label)).toBeLessThan(text.indexOf(reason))
    expect(text.indexOf(reason)).toBeLessThan(text.indexOf("$ git push"))
    // Neither the current call's input nor the internal metadata is shown, and nothing is called Unknown.
    expect(text).not.toContain("CURRENT_TOOL_INPUT")
    expect(text).not.toContain("originalRequestID")
    expect(text).not.toContain("Unknown")
  } finally {
    prompt.app.renderer.destroy()
  }
})

test.each([44, 100])(
  "falls back to the request's own resources when the declined call is not available at %i columns",
  async (width) => {
    await using tmp = await tmpdir()
    for (const scenario of [
      // The declined call is not in the loaded transcript.
      { input: request(), messages: [currentMessage] },
      // The petition names no declined call.
      {
        input: request({ metadata: { petition: { reason, originalRequestID: "per_declined" } } }),
        messages: transcript,
      },
    ]) {
      const prompt = await mountPrompt(tmp.path, scenario.input, { width, messages: scenario.messages })
      try {
        const text = await shown(prompt)
        expect(text).toContain(label)
        expect(text).toContain("- git push *")
        expect(text).not.toContain("$ git push --force")
        expect(text).not.toContain("CURRENT_TOOL_INPUT")
        expect(text).not.toContain("Unknown")
      } finally {
        prompt.app.renderer.destroy()
      }
    }
  },
)

test("an ordinary request's body still comes from its own source", async () => {
  await using tmp = await tmpdir()
  for (const [source, command] of [
    [current, "$ echo CURRENT_TOOL_INPUT"],
    [declined, "$ git push --force origin main"],
  ] as const) {
    const prompt = await mountPrompt(tmp.path, request({ source, metadata: {} }), { messages: transcript })
    try {
      await prompt.app.waitForFrame((frame) => frame.includes(command))
      expect(flat(prompt)).not.toContain("Access petition")
    } finally {
      prompt.app.renderer.destroy()
    }
  }
})

test.each([
  {
    name: "edit",
    input: request({
      action: "edit",
      resources: ["auth.ts"],
      save: ["auth.ts"],
      metadata: { diff, petition: raised },
    }),
    marker: "const allow = true",
  },
  {
    name: "external directory",
    input: request({
      action: "external_directory",
      resources: ["/srv/data/*"],
      save: ["/srv/data/*"],
      metadata: { parentDir: "/srv/data", petition: raised },
    }),
    marker: "- /srv/data/*",
  },
  {
    name: "plugin tool",
    input: request({
      action: "sams_sql:maintenance",
      resources: ["sams_sql:maintenance:ses_x"],
      save: ["sams_sql:maintenance:ses_x"],
      metadata: { reason: "Remove the duplicate entry", operation: "DELETE", petition: raised },
    }),
    marker: "operation: DELETE",
  },
])("the $name body stays below the petition at 100 columns", async (scenario) => {
  await using tmp = await tmpdir()
  const prompt = await mountPrompt(tmp.path, scenario.input, { messages: transcript })
  try {
    const text = await shown(prompt)
    expect(text).toContain(reason)
    expect(text).toContain(scenario.marker)
    expect(text.indexOf(label)).toBeLessThan(text.indexOf(scenario.marker))
    expect(text.indexOf(reason)).toBeLessThan(text.indexOf(scenario.marker))
    // The plugin's own reason is kept, the internal key is not a row, and the petition fills in for a missing reason.
    expect(text).not.toContain("originalRequestID")
    expect(text).not.toContain("(no reason provided)")
  } finally {
    prompt.app.renderer.destroy()
  }
})

const hostile = `\x1b]0;pwned\x07 ${"wipe the stale cache and retry ".repeat(40)}`

test.each([44, 100])("a long hostile reason is escaped and leaves the choices usable at %i columns", async (width) => {
  await using tmp = await tmpdir()
  const prompt = await mountPrompt(tmp.path, request({ metadata: { petition: { ...raised, reason: hostile } } }), {
    width,
    messages: transcript,
  })
  try {
    const text = await shown(prompt)
    // The raw ESC byte never reaches the screen; its escaped form does, after the label.
    expect(prompt.app.captureCharFrame()).not.toContain("\x1b")
    expect(text).toContain(label)
    expect(text.indexOf(label)).toBeLessThan(text.indexOf("\\x1b]0;pwned\\x07 wipe the stale cache"))
    // The three native choices are whole, on screen and inside the capped prompt (15 rows): the petition does not
    // overdraw them, and nothing is drawn below the prompt.
    expectContained(prompt, width)

    // The reason is capped at 600 characters, visibly: the marker is where the reason ends, and it is reachable.
    const frames = await wheelTo(prompt, "chars)")
    expect(frames.join(" ")).toMatch(/\(truncated: 600 of \d+ chars\)/)
    expectContained(prompt, width)

    // And the choices work with the pointer.
    const once = node(prompt, "session.permission.action.once")
    await prompt.app.mockMouse.click(once.x + 1, once.y)
    await prompt.app.waitFor(() => prompt.replies.length === 1)
    expect(prompt.replies).toEqual([{ decision: "once" }])
  } finally {
    prompt.app.renderer.destroy()
  }
})

// A reason as long as one may be (600 characters, ending in a marker) and a declined command whose scope sits at its
// end: both are below the fold of the capped prompt, so they are reachable only by scrolling or in fullscreen.
const ending = "END_OF_REASON"
const scope = "END_OF_SCOPE"
const maxReason = `${"wipe the stale cache and retry ".repeat(20).slice(0, 600 - ending.length)}${ending}`
const farMessages = [declinedCall(`git push --force origin main # ${scope}`), currentMessage]

test.each([
  { width: 44, height: 30 },
  { width: 44, height: 12 },
  { width: 100, height: 30 },
  { width: 100, height: 12 },
])(
  "a maximum-length reason and the declined command stay reachable above fixed choices at $width x $height",
  async (size) => {
    await using tmp = await tmpdir()
    const prompt = await mountPrompt(tmp.path, request({ metadata: { petition: { ...raised, reason: maxReason } } }), {
      ...size,
      messages: farMessages,
    })
    try {
      await shown(prompt)
      await settle(prompt)
      // The content is taller than its viewport, so reaching its end takes scrolling; without it the end is not shown.
      const view = viewport(prompt)
      expect(view.scrollHeight).toBeGreaterThan(view.viewport.height)
      expect(scrollboxes(prompt)).toHaveLength(1)
      expect(flat(prompt)).toContain(label)
      expect(flat(prompt)).not.toContain(scope)
      expectContained(prompt, size.width)

      const frames = await wheelTo(prompt, scope)
      expectContained(prompt, size.width)
      // Every part of the display was on screen at some point: the label, the reason to its end, and the declined
      // call's command with its scope.
      expect(frames[0]).toContain(label)
      expect(frames.join(" ")).toContain(ending)
      expect(frames.at(-1)).toContain(`$ git push --force origin main # ${scope}`)
      expect(view.scrollTop).toBeGreaterThan(0)

      // The fixed choices still work after scrolling.
      const once = node(prompt, "session.permission.action.once")
      await prompt.app.mockMouse.click(once.x + 1, once.y)
      await prompt.app.waitFor(() => prompt.replies.length === 1)
      expect(prompt.replies).toEqual([{ decision: "once" }])
    } finally {
      prompt.app.renderer.destroy()
    }
  },
)

test.each([44, 100])("fullscreen gives a petition more room and reaches its end at %i columns", async (width) => {
  await using tmp = await tmpdir()
  // The prompt sits at the bottom of a full-height column, as on the session screen: the fullscreen overlay measures
  // up from there.
  const prompt = await mountPrompt(tmp.path, request({ metadata: { petition: { ...raised, reason: maxReason } } }), {
    width,
    height: 30,
    messages: farMessages,
    bottom: true,
  })
  try {
    await shown(prompt)
    await settle(prompt)
    const collapsed = { box: node(prompt, "session.permission").height, rows: viewport(prompt).viewport.height }
    expect(collapsed.box).toBe(15)
    expectContained(prompt, width)

    prompt.app.mockInput.pressKey("f", { ctrl: true })
    await prompt.app.waitForFrame((frame) => frame.includes("minimize"))
    await settle(prompt)
    expect(node(prompt, "session.permission").height).toBeGreaterThan(collapsed.box)
    expect(viewport(prompt).viewport.height).toBeGreaterThan(collapsed.rows)
    expectContained(prompt, width)

    const frames = await wheelTo(prompt, scope)
    expect(frames.join(" ")).toContain(ending)
    expect(frames.at(-1)).toContain(`$ git push --force origin main # ${scope}`)
    expectContained(prompt, width)

    // The same key returns to the collapsed prompt, whose choices work.
    prompt.app.mockInput.pressKey("f", { ctrl: true })
    await prompt.app.waitForFrame((frame) => frame.includes("ctrl+f fullscreen"))
    await settle(prompt)
    expect(node(prompt, "session.permission").height).toBe(collapsed.box)
    prompt.app.mockInput.pressEnter()
    await prompt.app.waitFor(() => prompt.replies.length === 1)
    expect(prompt.replies).toEqual([{ decision: "once" }])
  } finally {
    prompt.app.renderer.destroy()
  }
})

// An edit's diff, a plugin's rows and the external-directory list are the original request's body; under a petition
// they scroll with the label and the reason in the petition's one viewport instead of a second one nested in it.
const fields = Object.fromEntries(Array.from({ length: 14 }, (_, index) => [`field${index + 1}`, `value ${index + 1}`]))
const changes = Array.from(
  { length: 24 },
  (_, index) => `-const value${index} = ${index}\n+const value${index} = ${index + 1}`,
)
const longDiff = `--- a/auth.ts\n+++ b/auth.ts\n@@ -1,24 +1,24 @@\n${changes.join("\n")}\n`
const directories = Array.from({ length: 20 }, (_, index) => `/srv/data/dir${index + 1}/*`)

test.each([
  {
    name: "edit",
    input: request({
      action: "edit",
      resources: ["auth.ts"],
      save: ["auth.ts"],
      metadata: { diff: longDiff, petition: { ...raised, reason: maxReason } },
    }),
    last: "const value23 = 24",
    diff: true,
  },
  {
    name: "plugin tool",
    input: request({
      action: "sams_sql:maintenance",
      resources: ["sams_sql:maintenance:ses_x"],
      save: ["sams_sql:maintenance:ses_x"],
      metadata: { reason: "Remove the duplicate entry", ...fields, petition: { ...raised, reason: maxReason } },
    }),
    last: "field14: value 14",
    diff: false,
  },
  {
    name: "external directory",
    input: request({
      action: "external_directory",
      resources: directories,
      save: directories,
      metadata: { parentDir: "/srv/data", petition: { ...raised, reason: maxReason } },
    }),
    last: "- /srv/data/dir20/*",
    diff: false,
  },
])("the $name body scrolls in the petition's one viewport at 44 columns", async (scenario) => {
  await using tmp = await tmpdir()
  const prompt = await mountPrompt(tmp.path, scenario.input, { width: 44, height: 30, messages: transcript })
  try {
    await shown(prompt)
    await settle(prompt)
    expect(scrollboxes(prompt)).toHaveLength(1)
    // That one viewport holds the label and the body, so neither is reachable only by a second, nested scroll.
    const nodes = descendants(viewport(prompt).content)
    const held = nodes
      .filter((item): item is TextRenderable => item instanceof TextRenderable)
      .map((item) => item.plainText)
      .join("\n")
    expect(held).toContain(label)
    if (scenario.diff) expect(nodes.some((item) => item instanceof DiffRenderable)).toBe(true)
    else expect(held).toContain(scenario.last)
    expectContained(prompt, 44)

    const frames = await wheelTo(prompt, scenario.last)
    expect(frames.join(" ")).toContain(ending)
    expect(frames.at(-1)).toContain(scenario.last)
    expectContained(prompt, 44)
  } finally {
    prompt.app.renderer.destroy()
  }
})

test("no petition text is drawn under the scrollbar", async () => {
  await using tmp = await tmpdir()
  // At 44 columns the label and the reason wrap. Without the petition viewport's right padding the text came out one
  // column wider than the space beside the scrollbar and the bar covered each row's last column, so a petition's
  // text stays clear of it: nothing is hidden at a row's end.
  const prompt = await mountPrompt(tmp.path, request({ metadata: { petition: { ...raised, reason: hostile } } }), {
    width: 44,
    messages: transcript,
  })
  try {
    await shown(prompt)
    await settle(prompt)
    const view = viewport(prompt)
    expect(view.verticalScrollBar.visible).toBe(true)
    const texts = descendants(view.content).filter((item): item is TextRenderable => item instanceof TextRenderable)
    expect(texts.length).toBeGreaterThan(2)
    for (const text of texts) expect(text.x + text.width).toBeLessThanOrEqual(view.verticalScrollBar.x)
    // So the wrapped label is whole on screen, not cut after "wai".
    expect(flat(prompt)).toContain(label)
  } finally {
    prompt.app.renderer.destroy()
  }
})

// The native choices answer the same for a petition and for an ordinary request whose source is the declined call.
test.each([
  ["petition", "once", 0],
  ["petition", "always", 1],
  ["petition", "reject", 2],
  ["ordinary", "once", 0],
  ["ordinary", "always", 1],
  ["ordinary", "reject", 2],
] as const)("the %s request replies %s from the keyboard", async (kind, decision, steps) => {
  await using tmp = await tmpdir()
  const input = kind === "petition" ? request() : request({ source: declined, metadata: {} })
  const prompt = await mountPrompt(tmp.path, input, { width: 44, messages: transcript })
  try {
    await prompt.app.waitForFrame((frame) => frame.includes("$ git push --force origin main"))
    expect(flat(prompt).includes(label)).toBe(kind === "petition")
    for (let index = 0; index < steps; index++) prompt.app.mockInput.pressArrow("right")
    if (decision === "always") {
      // Highlighting Always swaps the body for the native persistent-approval wording. It keeps all its room at 44
      // columns, so a clipped "for this project" cannot hide the grant's scope; the petition returns with its body.
      await prompt.app.waitForFrame((frame) => frame.includes("patterns for this project."))
      const text = flat(prompt)
      expect(text).toContain("This will always allow the following patterns for this project.")
      expect(text).toContain("- git push *")
      expect(text).not.toContain("$ git push --force")
      expect(text).not.toContain(label)
      prompt.app.mockInput.pressArrow("left")
      await prompt.app.waitForFrame((frame) => frame.includes("$ git push --force origin main"))
      expect(flat(prompt).includes(label)).toBe(kind === "petition")
      prompt.app.mockInput.pressArrow("right")
      await prompt.app.waitForFrame((frame) => frame.includes("patterns for this project."))
    }
    prompt.app.mockInput.pressEnter()
    await prompt.app.waitFor(() => prompt.replies.length === 1)
    expect(prompt.replies).toEqual([{ decision }])
  } finally {
    prompt.app.renderer.destroy()
  }
})

test("the label uses the warning text token and the reason the base text token", async () => {
  await using tmp = await tmpdir()
  const prompt = await mountPrompt(tmp.path, request(), { messages: transcript })
  try {
    await shown(prompt)
    const spans = prompt.app.captureSpans().lines.flatMap((line) => line.spans)
    const warning = spans.find((item) => item.text.includes("Access petition"))
    const agent = spans.find((item) => item.text.includes("stale build output"))
    expect(warning?.fg.toInts()).toEqual(prompt.theme.text.feedback.warning.base.toInts())
    expect(agent?.fg.toInts()).toEqual(prompt.theme.text.base.toInts())
    expect(warning?.fg.toInts()).not.toEqual(agent?.fg.toInts())
  } finally {
    prompt.app.renderer.destroy()
  }
})

test("a blank reason is a petition that shows the label alone", async () => {
  await using tmp = await tmpdir()
  // The producer's shape with an empty or blank reason: the label shows, nothing sits beside it, the body falls back
  // to the resources (the petition names no declined call), and the choices work.
  for (const blank of ["", "   "]) {
    const prompt = await mountPrompt(
      tmp.path,
      request({ metadata: { petition: { reason: blank, originalRequestID: "per_declined" } } }),
      { messages: transcript },
    )
    try {
      const text = await shown(prompt)
      expect(text).toContain(label)
      expect(text).toContain("- git push *")
      expect(text).not.toContain("CURRENT_TOOL_INPUT")
      expect(text).not.toContain("(no reason provided)")
      prompt.app.mockInput.pressEnter()
      await prompt.app.waitFor(() => prompt.replies.length === 1)
      expect(prompt.replies).toEqual([{ decision: "once" }])
    } finally {
      prompt.app.renderer.destroy()
    }
  }
})

test("a petition key of any other shape is the plugin's own metadata: no label, a visible row", async () => {
  await using tmp = await tmpdir()
  const invalid: NonNullable<PermissionRequest["metadata"]>[string][] = [
    { reason: 42, originalRequestID: "per_declined", originalSource: declined },
    { reason: "Needed.", originalRequestID: "", originalSource: declined },
    { reason: "Needed." },
    {},
    ["x"],
    "plugin text",
  ]
  for (const petition of invalid) {
    // A shell request takes its body from its own (current) source, with no label.
    const shell = await mountPrompt(tmp.path, request({ metadata: { petition } }), { messages: transcript })
    try {
      await shell.app.waitForFrame((frame) => frame.includes("$ echo CURRENT_TOOL_INPUT"))
      expect(flat(shell)).not.toContain("Access petition")
      shell.app.mockInput.pressEnter()
      await shell.app.waitFor(() => shell.replies.length === 1)
      expect(shell.replies).toEqual([{ decision: "once" }])
    } finally {
      shell.app.renderer.destroy()
    }
    // A plugin request keeps the key as one of its own visible rows instead of dropping it.
    const plugin = await mountPrompt(
      tmp.path,
      request({
        action: "sams_sql:maintenance",
        resources: ["sams_sql:maintenance:ses_x"],
        save: ["sams_sql:maintenance:ses_x"],
        metadata: { reason: "Remove the duplicate entry", petition },
      }),
      { messages: transcript },
    )
    try {
      await plugin.app.waitForFrame((frame) => frame.includes("Remove the duplicate entry"))
      expect(flat(plugin)).toContain("petition:")
      expect(flat(plugin)).not.toContain("Access petition")
    } finally {
      plugin.app.renderer.destroy()
    }
  }
})

test("a petition's body comes from the declined call only once the loaded current call is request_access", async () => {
  await using tmp = await tmpdir()
  const named = (name: string) => ({
    ...currentMessage,
    content: [{ ...currentMessage.content[0], name }],
  })
  for (const messages of [
    // The current call is loaded but is another tool: nothing vouches that the petition's declined call is real.
    [declinedMessage, named("shell")],
    [declinedMessage, named("task")],
    // The current call is not loaded.
    [declinedMessage],
    [],
  ]) {
    const prompt = await mountPrompt(tmp.path, request(), { messages })
    try {
      const text = await shown(prompt)
      expect(text).toContain(label)
      expect(text).toContain("- git push *")
      expect(text).not.toContain("$ git push --force")
      expect(text).not.toContain("CURRENT_TOOL_INPUT")
      expect(text).not.toContain("Unknown")
    } finally {
      prompt.app.renderer.destroy()
    }
  }
})
