/** @jsxImportSource @opentui/solid */
// ACF CP-ocp-059 v0.6, ported to v2: with the server's continue_loop_on_deny on, a top-level Reject opens
// the "Tell OpenCode what to do differently" box, as a subagent's Reject always does. A typed reason travels with the
// reject, Enter with an empty box is a plain reject, and Esc in the box returns to the prompt. While the setting is not
// known (config loading or unreadable) the box opens too. With the setting known to be off a top-level Reject is sent
// at once (upstream). Mount pattern from permission-petition.test.tsx.
import type { ConfigEntry, PermissionRequest } from "@opencode/client"
import { testRender } from "@opentui/solid"
import { describe, expect, test } from "bun:test"
import { onMount } from "solid-js"
import { ConfigProvider } from "../../../src/config"
import { ClientProvider } from "../../../src/context/client"
import { DataProvider, useData } from "../../../src/context/data"
import { Keymap } from "../../../src/context/keymap"
import { InteractivityProvider } from "../../../src/context/interactivity"
import { LocationProvider } from "../../../src/context/location"
import { ThemeProvider } from "../../../src/context/theme"
import { PermissionPrompt } from "../../../src/routes/session/permission"
import { ToastProvider } from "../../../src/ui/toast"
import { continueLoopOnDeny } from "../../../src/util/permission"
import { emptyThemeSource, tmpdir } from "../../fixture/fixture"
import { createApi, createEventStream, createFetch, json } from "../../fixture/tui-client"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

const box = "Tell OpenCode what to do differently"
const choices = "Allow once Allow until restart Always allow Reject"
const reason = "Use the staging bucket instead"

// ACF: CP-ocp-117. The setting sits at the top level of a normalized entry.
const configured = (settings: Record<string, unknown>): ConfigEntry => ({
  type: "document",
  info: settings,
})

const request: PermissionRequest = {
  id: "per_reject",
  sessionID: "ses_reject",
  action: "edit",
  resources: ["src/deploy.ts"],
  save: ["src/deploy.ts"],
  metadata: {},
}

// The location's server config: its entries, a load that never finishes, or a load that fails.
type Served = ConfigEntry[] | "pending" | "error"

async function mountPrompt(root: string, config: Served, parentID?: string) {
  const replies: unknown[] = []
  const ready = Promise.withResolvers<void>()
  const transport = createFetch((url, init) => {
    if (url.pathname === "/api/config") {
      if (config === "pending") return new Promise<Response>(() => {})
      if (config === "error") return new Response("config unavailable", { status: 500 })
      return json(config)
    }
    if (url.pathname === "/api/session/ses_reject")
      return json({
        data: {
          id: "ses_reject",
          ...(parentID ? { parentID } : {}),
          title: "Reject session",
          projectID: "proj_test",
          location: { directory: root },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 0, updated: 0 },
        },
      })
    if (url.pathname === "/api/session/ses_reject/message") return json({ data: [], cursor: {} })
    if (url.pathname.endsWith("/reply"))
      return init.json().then((body) => {
        replies.push(body)
        return new Response(null, { status: 204 })
      })
  }, createEventStream())

  let data!: ReturnType<typeof useData>
  function Pane() {
    data = useData()
    onMount(() => void data.session.sync("ses_reject").then(() => ready.resolve(), ready.reject))
    return (
      <InteractivityProvider enabled={true}>
        <PermissionPrompt request={request} />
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
    { width: 100, height: 30, kittyKeyboard: true },
  )
  app.renderer.start()
  await ready.promise
  // The prompt reads its session location's server config; wait until it has arrived when it is served.
  if (Array.isArray(config)) await app.waitFor(() => data.location.config.list({ directory: root }) !== undefined)
  await app.waitForFrame((frame) => flat(frame).includes(choices))
  return { app, replies }
}

function flat(frame: string) {
  return frame.replace(/\s+/g, " ")
}

// Highlights Reject (the fourth choice of a request that offers reusable approval) and picks it.
function chooseReject(app: Awaited<ReturnType<typeof mountPrompt>>["app"]) {
  app.mockInput.pressArrow("right")
  app.mockInput.pressArrow("right")
  app.mockInput.pressArrow("right")
  app.mockInput.pressEnter()
}

describe("continueLoopOnDeny", () => {
  test("is off when nothing sets it", () => {
    expect(continueLoopOnDeny(undefined)).toBe(false)
    expect(continueLoopOnDeny([])).toBe(false)
    expect(continueLoopOnDeny([configured({ permission_timeout: 10 })])).toBe(false)
  })

  test("the last document that sets it wins, and other keys do not erase it", () => {
    expect(continueLoopOnDeny([configured({ continue_loop_on_deny: true })])).toBe(true)
    expect(
      continueLoopOnDeny([configured({ continue_loop_on_deny: true }), configured({ permission_timeout: 10 })]),
    ).toBe(true)
    expect(
      continueLoopOnDeny([configured({ continue_loop_on_deny: true }), configured({ continue_loop_on_deny: false })]),
    ).toBe(false)
    expect(
      continueLoopOnDeny([configured({ continue_loop_on_deny: false }), configured({ continue_loop_on_deny: true })]),
    ).toBe(true)
  })

  test("directory entries carry no settings", () => {
    const directory: ConfigEntry = { type: "directory", path: "/config" as never }
    expect(continueLoopOnDeny([configured({ continue_loop_on_deny: true }), directory])).toBe(true)
  })
})

describe("top-level Reject with continue_loop_on_deny", () => {
  test("a typed reason travels with the reject", async () => {
    await using tmp = await tmpdir()
    const prompt = await mountPrompt(tmp.path, [configured({ continue_loop_on_deny: true })])
    try {
      chooseReject(prompt.app)
      await prompt.app.waitForFrame((frame) => frame.includes(box))
      expect(prompt.replies).toEqual([])
      await prompt.app.mockInput.typeText(reason)
      prompt.app.mockInput.pressEnter()
      await prompt.app.waitFor(() => prompt.replies.length === 1)
      expect(prompt.replies).toEqual([{ decision: "reject", message: reason }])
    } finally {
      prompt.app.renderer.destroy()
    }
  })

  test("Esc in the box returns to the prompt, and an empty box is a plain reject", async () => {
    await using tmp = await tmpdir()
    const prompt = await mountPrompt(tmp.path, [configured({ continue_loop_on_deny: true })])
    try {
      chooseReject(prompt.app)
      await prompt.app.waitForFrame((frame) => frame.includes(box))
      prompt.app.mockInput.pressEscape()
      await prompt.app.waitForFrame((frame) => !frame.includes(box) && flat(frame).includes(choices))
      expect(prompt.replies).toEqual([])

      chooseReject(prompt.app)
      await prompt.app.waitForFrame((frame) => frame.includes(box))
      prompt.app.mockInput.pressEnter()
      await prompt.app.waitFor(() => prompt.replies.length === 1)
      expect(prompt.replies).toEqual([{ decision: "reject" }])
    } finally {
      prompt.app.renderer.destroy()
    }
  })

  test("without the setting a top-level Reject is sent at once", async () => {
    await using tmp = await tmpdir()
    // A later document turning it off wins over an earlier one turning it on, as on the server.
    const prompt = await mountPrompt(tmp.path, [
      configured({ continue_loop_on_deny: true }),
      configured({ continue_loop_on_deny: false }),
    ])
    try {
      chooseReject(prompt.app)
      await prompt.app.waitFor(() => prompt.replies.length === 1)
      expect(prompt.replies).toEqual([{ decision: "reject" }])
      expect(prompt.app.captureCharFrame()).not.toContain(box)
    } finally {
      prompt.app.renderer.destroy()
    }
  })

  test("Esc at the prompt is its Reject and opens the box", async () => {
    await using tmp = await tmpdir()
    const prompt = await mountPrompt(tmp.path, [configured({ continue_loop_on_deny: true })])
    try {
      prompt.app.mockInput.pressEscape()
      await prompt.app.waitForFrame((frame) => frame.includes(box))
      expect(prompt.replies).toEqual([])
      await prompt.app.mockInput.typeText(reason)
      prompt.app.mockInput.pressEnter()
      await prompt.app.waitFor(() => prompt.replies.length === 1)
      expect(prompt.replies).toEqual([{ decision: "reject", message: reason }])
    } finally {
      prompt.app.renderer.destroy()
    }
  })

  // Until the setting is known the box opens: an empty box is still a plain reject, and a typed reason is never lost.
  test("while the location's config is still loading, Reject asks", async () => {
    await using tmp = await tmpdir()
    const prompt = await mountPrompt(tmp.path, "pending")
    try {
      chooseReject(prompt.app)
      await prompt.app.waitForFrame((frame) => frame.includes(box))
      prompt.app.mockInput.pressEnter()
      await prompt.app.waitFor(() => prompt.replies.length === 1)
      expect(prompt.replies).toEqual([{ decision: "reject" }])
    } finally {
      prompt.app.renderer.destroy()
    }
  })

  test("when the location's config cannot be read, Reject asks", async () => {
    await using tmp = await tmpdir()
    const prompt = await mountPrompt(tmp.path, "error")
    try {
      chooseReject(prompt.app)
      await prompt.app.waitForFrame((frame) => frame.includes(box))
      await prompt.app.mockInput.typeText(reason)
      prompt.app.mockInput.pressEnter()
      await prompt.app.waitFor(() => prompt.replies.length === 1)
      expect(prompt.replies).toEqual([{ decision: "reject", message: reason }])
    } finally {
      prompt.app.renderer.destroy()
    }
  })

  test("a subagent's Reject still asks without the setting", async () => {
    await using tmp = await tmpdir()
    const prompt = await mountPrompt(tmp.path, [], "ses_parent")
    try {
      chooseReject(prompt.app)
      await prompt.app.waitForFrame((frame) => frame.includes(box))
      prompt.app.mockInput.pressEnter()
      await prompt.app.waitFor(() => prompt.replies.length === 1)
      expect(prompt.replies).toEqual([{ decision: "reject" }])
    } finally {
      prompt.app.renderer.destroy()
    }
  })
})
