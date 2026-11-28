/** @jsxImportSource @opentui/solid */
import { InputRenderable } from "@opentui/core"
import type { FormFields, IntegrationAction, IntegrationInfo } from "@opencode/client"
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { onMount } from "solid-js"
import { DialogIntegration } from "../../../src/component/dialog-integration"
import { ConfigProvider } from "../../../src/config"
import { ClientProvider } from "../../../src/context/client"
import { DataProvider, useData } from "../../../src/context/data"
import { Keymap } from "../../../src/context/keymap"
import { LocationProvider } from "../../../src/context/location"
import { ThemeProvider } from "../../../src/context/theme"
import { DialogProvider, useDialog } from "../../../src/ui/dialog"
import { Toast, ToastProvider, useToast } from "../../../src/ui/toast"
import { emptyThemeSource } from "../../fixture/fixture"
import { createApi, createEventStream, createFetch, json } from "../../fixture/tui-client"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

// CP-ocp-058 S1 in Connect: actions beside "Add account", never inside it; current data at invocation (SHOULD-2).

const choiceForm = (labels: string[]): FormFields => [
  {
    type: "string",
    key: "choice",
    title: "What next?",
    required: true,
    options: labels.map((label) => ({ label, value: label.toLowerCase() })),
  },
]
const manage = (labels = ["Use next", "Remove"]): IntegrationAction => ({
  id: "manage",
  label: "Manage accounts",
  form: choiceForm(labels),
})
const refresh: IntegrationAction = { id: "refresh", label: "Refresh usage" }
const signIn = { id: "sign-in", type: "oauth" as const, label: "Sign in with browser" }
const key = { type: "key" as const, label: "Paste API key" }
const rows = [
  { type: "credential" as const, method: "oauth" as const, id: "cred_alpha", label: "Alpha" },
  { type: "credential" as const, method: "oauth" as const, id: "cred_beta", label: "Beta" },
]

type Reply = { status?: number; data?: unknown; message?: string; wait?: Promise<void> }

function acme(input: Partial<IntegrationInfo> = {}): IntegrationInfo {
  return {
    id: "acme",
    name: "Acme",
    methods: [signIn, key],
    actions: [manage(), refresh],
    connections: rows,
    ...input,
  }
}

async function renderConnect(initial: IntegrationInfo, options: { autoConnect?: boolean } = {}) {
  const events = createEventStream()
  const requests: Array<{ path: string; body: unknown }> = []
  const credentialRequests: string[] = []
  const reads = { integration: 0 }
  const state = { integration: initial, failRead: false }
  const replies: Reply[] = []
  const location = (directory: string) => ({
    directory,
    project: { id: "proj_test", directory, canonical: directory },
  })

  const calls = createFetch(async (url, request) => {
    const directory =
      url.searchParams.get("location[directory]") ??
      decodeURIComponent(request.headers.get("x-opencode-directory") ?? process.cwd())
    if (url.pathname === "/api/integration") {
      reads.integration++
      if (state.failRead) return json({ _tag: "UnknownError", message: "list failed" }, { status: 500 })
      return json({ location: location(directory), data: [state.integration] })
    }
    if (url.pathname === "/api/model" || url.pathname === "/api/provider")
      return json({ location: location(directory), data: [] })
    if (url.pathname.startsWith("/api/credential")) {
      credentialRequests.push(`${request.method} ${url.pathname}`)
      return new Response(null, { status: 204 })
    }
    const action = url.pathname.match(/^\/api\/integration\/acme\/action\/([^/]+)$/)
    if (request.method === "POST" && action) {
      requests.push({ path: url.pathname, body: await request.json() })
      const reply = replies.shift() ?? {}
      await reply.wait
      if (reply.status)
        return json(
          { _tag: "InvalidRequestError", message: reply.message ?? "refused", kind: "integration_action" },
          { status: reply.status },
        )
      return json({ location: location(directory), data: reply.data ?? { message: `${action[1]} done` } })
    }
    return undefined
  }, events)

  let probe: ReturnType<typeof useDialog> | undefined
  let toast: ReturnType<typeof useToast> | undefined
  function Probe() {
    const data = useData()
    const dialog = useDialog()
    probe = dialog
    toast = useToast()
    onMount(() => {
      void data.location.integration
        .sync(undefined)
        .then(() =>
          dialog.replace(() => (
            <DialogIntegration
              integrationID={options.autoConnect === false ? undefined : "acme"}
              autoConnect={options.autoConnect ?? true}
            />
          )),
        )
    })
    return null
  }

  const app = await testRender(
    () => (
      <TestTuiContexts>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <Keymap.Provider>
            <ToastProvider>
              <ClientProvider api={createApi(calls.fetch)}>
                <DataProvider directory={process.cwd()}>
                  <LocationProvider>
                    <ThemeProvider mode="dark" source={emptyThemeSource}>
                      <DialogProvider>
                        <Probe />
                      </DialogProvider>
                      <Toast />
                    </ThemeProvider>
                  </LocationProvider>
                </DataProvider>
              </ClientProvider>
            </ToastProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 100, height: 34, kittyKeyboard: true },
  )
  app.renderer.start()

  return {
    app,
    requests,
    credentialRequests,
    reads,
    replies,
    state,
    // An integration update for this directory, as Core now stamps it (S3).
    update(next: IntegrationInfo) {
      state.integration = next
      const before = reads.integration
      events.emit({
        id: `evt_integration_${Date.now()}_${Math.random()}`,
        created: Date.now(),
        type: "integration.updated",
        location: { directory: process.cwd() },
        data: {},
      } as never)
      return app.waitFor(() => reads.integration > before)
    },
    frame: () => app.captureCharFrame(),
    toast: () => toast,
    // Another part of the TUI opens its own dialog over whatever is showing.
    replaceDialog(text: string) {
      probe?.replace(() => <text>{text}</text>)
      return app.waitForFrame((frame) => frame.includes(text))
    },
    async focus() {
      await app.waitFor(() => app.renderer.currentFocusedEditor instanceof InputRenderable)
    },
  }
}

const accountScreen = (frame: string) => frame.includes("Connected accounts") && frame.includes("Add account")

test("lists actions under Add account on the account screen and keeps them out of Add account", async () => {
  const fixture = await renderConnect(acme())
  try {
    await fixture.app.waitForFrame(accountScreen)
    await fixture.focus()
    const frame = fixture.frame()
    expect(frame.indexOf("Add account")).toBeLessThan(frame.indexOf("Manage accounts"))
    expect(frame.indexOf("Manage accounts")).toBeLessThan(frame.indexOf("Refresh usage"))
    expect(frame.indexOf("Refresh usage")).toBeLessThan(frame.indexOf("Connected accounts"))
    expect(frame).not.toContain("rename")

    // Rename and remove belong to saved sign-ins: no hint and no effect on an action row.
    fixture.app.mockInput.pressArrow("down")
    fixture.app.mockInput.pressKey("r", { ctrl: true })
    fixture.app.mockInput.pressKey("d", { ctrl: true })
    fixture.app.mockInput.pressKey("d", { ctrl: true })
    await Bun.sleep(100)
    expect(fixture.frame()).not.toContain("rename")
    expect(fixture.frame()).not.toContain("Rename account")
    expect(fixture.credentialRequests).toEqual([])
    // The second action row too; the first sign-in row then shows the hints.
    fixture.app.mockInput.pressArrow("down")
    await Bun.sleep(50)
    expect(fixture.frame()).not.toContain("rename")
    fixture.app.mockInput.pressArrow("down")
    await fixture.app.waitForFrame((current) => current.includes("rename"))

    fixture.app.mockInput.pressArrow("up")
    fixture.app.mockInput.pressArrow("up")
    fixture.app.mockInput.pressArrow("up")
    await fixture.app.waitForFrame((current) => !current.includes("rename"))
    fixture.app.mockInput.pressEnter()
    await fixture.app.waitForFrame((current) => current.includes("Connect Acme"))
    expect(fixture.frame()).toContain("Sign in with browser")
    expect(fixture.frame()).toContain("Paste API key")
    expect(fixture.frame()).not.toContain("Manage accounts")
    expect(fixture.requests).toEqual([])
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("runs a formless action, notifies, and reopens the account screen from fresh data", async () => {
  const fixture = await renderConnect(acme())
  try {
    await fixture.app.waitForFrame(accountScreen)
    await fixture.focus()
    const before = fixture.reads.integration
    fixture.replies.push({ data: { message: "Beta removed", title: "Accounts" } })
    // The action removes a row; Connect must show the list as it is now.
    fixture.state.integration = acme({ connections: [rows[0]] })
    fixture.app.mockInput.pressArrow("down")
    fixture.app.mockInput.pressArrow("down")
    fixture.app.mockInput.pressEnter()
    await fixture.app.waitForFrame(
      (frame) => frame.includes("Beta removed") && accountScreen(frame) && !frame.includes("Beta\n"),
    )
    expect(fixture.requests).toEqual([{ path: "/api/integration/acme/action/refresh", body: {} }])
    expect(fixture.reads.integration).toBeGreaterThan(before)
    expect(fixture.frame()).toContain("Alpha")
    expect(
      fixture
        .frame()
        .split("\n")
        .some((line) => line.trim() === "Beta"),
    ).toBe(false)
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("collects the current form, sends its answer, then shows the report before returning", async () => {
  const fixture = await renderConnect(acme())
  try {
    await fixture.app.waitForFrame(accountScreen)
    await fixture.focus()
    fixture.replies.push({ data: { message: "Usage refreshed", report: "alpha 12% of 5-hour limit" } })
    fixture.app.mockInput.pressArrow("down")
    fixture.app.mockInput.pressEnter()
    await fixture.app.waitForFrame((frame) => frame.includes("What next?") && frame.includes("Use next"))
    fixture.app.mockInput.pressEnter()
    await fixture.app.waitForFrame((frame) => frame.includes("alpha 12% of 5-hour limit"))
    expect(fixture.frame()).toContain("Manage accounts")
    expect(fixture.requests).toEqual([
      { path: "/api/integration/acme/action/manage", body: { answer: { choice: "use next" } } },
    ])
    fixture.app.mockInput.pressEnter()
    await fixture.app.waitForFrame(accountScreen)
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("Esc in an action's form closes the dialog with nothing sent", async () => {
  const fixture = await renderConnect(acme())
  try {
    await fixture.app.waitForFrame(accountScreen)
    await fixture.focus()
    fixture.app.mockInput.pressArrow("down")
    fixture.app.mockInput.pressEnter()
    await fixture.app.waitForFrame((frame) => frame.includes("What next?"))
    fixture.app.mockInput.pressEscape()
    await fixture.app.waitForFrame((frame) => !frame.includes("What next?") && !frame.includes("Connected accounts"))
    await Bun.sleep(50)
    expect(fixture.requests).toEqual([])
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("uses the current action, form and methods after an update reaches an open screen", async () => {
  const fixture = await renderConnect(acme())
  try {
    await fixture.app.waitForFrame(accountScreen)
    await fixture.focus()
    // Another window changes the accounts; the plugin's menu and sign-in methods change with them (S3).
    await fixture.update(
      acme({
        methods: [signIn, { id: "device", type: "oauth", label: "Sign in with a device code" }, key],
        actions: [manage(["Use next", "Pin to this directory", "Remove"])],
      }),
    )
    await fixture.app.waitForFrame((frame) => !frame.includes("Refresh usage"))
    fixture.app.mockInput.pressArrow("down")
    fixture.app.mockInput.pressEnter()
    await fixture.app.waitForFrame((frame) => frame.includes("What next?"))
    expect(fixture.frame()).toContain("Pin to this directory")
    fixture.app.mockInput.pressEscape()
    await fixture.app.waitForFrame((frame) => !frame.includes("What next?"))
    expect(fixture.requests).toEqual([])
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("Add account lists the sign-in methods current when it is opened", async () => {
  const fixture = await renderConnect(acme())
  try {
    await fixture.app.waitForFrame(accountScreen)
    await fixture.focus()
    await fixture.update(
      acme({ methods: [signIn, { id: "device", type: "oauth", label: "Sign in with a device code" }, key] }),
    )
    fixture.app.mockInput.pressEnter()
    await fixture.app.waitForFrame((frame) => frame.includes("Connect Acme"))
    expect(fixture.frame()).toContain("Sign in with a device code")
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("a refused action shows its message and returns to the screen", async () => {
  const fixture = await renderConnect(acme())
  try {
    await fixture.app.waitForFrame(accountScreen)
    await fixture.focus()
    fixture.replies.push({ status: 400, message: "Integration action not found: acme/refresh" })
    fixture.app.mockInput.pressArrow("down")
    fixture.app.mockInput.pressArrow("down")
    fixture.app.mockInput.pressEnter()
    await fixture.app.waitForFrame(
      (frame) => frame.includes("Integration action not found: acme/refresh") && accountScreen(frame),
    )
    expect(fixture.requests).toHaveLength(1)
  } finally {
    fixture.app.renderer.destroy()
  }
})

// The v2 real-provider check saw a MaxListenersExceededWarning (budget 15) painted over the TUI after a failed
// action. Each mounted dialog part holds one renderer resize listener; a failed action must add only its toast,
// and the account screen's rename/remove footer only its own one, however often the action fails.
test("a failed action leaves the account screen holding only its own resize listeners, each time", async () => {
  const fixture = await renderConnect(acme())
  const resize = () =>
    (fixture.app.renderer as unknown as { listenerCount(event: string): number }).listenerCount("resize")
  try {
    await fixture.app.waitForFrame(accountScreen)
    await fixture.focus()
    const screen = resize()
    const counts: number[] = []
    for (const attempt of [1, 2, 3]) {
      fixture.replies.push({ status: 400, message: `Refused attempt ${attempt}` })
      fixture.app.mockInput.pressArrow("down")
      fixture.app.mockInput.pressArrow("down")
      fixture.app.mockInput.pressEnter()
      await fixture.app.waitForFrame((frame) => frame.includes(`Refused attempt ${attempt}`) && accountScreen(frame))
      // Held on screen while counting: the toast's own timer must not decide the count.
      fixture.toast()?.pause()
      await fixture.focus()
      fixture.app.mockInput.pressArrow("down")
      fixture.app.mockInput.pressArrow("down")
      fixture.app.mockInput.pressArrow("down")
      await fixture.app.waitForFrame(
        (frame) => frame.includes("rename") && frame.includes(`Refused attempt ${attempt}`),
      )
      counts.push(resize())
      fixture.toast()?.dismiss()
      fixture.app.mockInput.pressArrow("up")
      fixture.app.mockInput.pressArrow("up")
      fixture.app.mockInput.pressArrow("up")
      await fixture.app.waitForFrame((frame) => !frame.includes("rename"))
    }
    // The toast and the rename/remove footer, nothing else, and no growth from one failure to the next.
    expect(counts).toEqual([screen + 2, screen + 2, screen + 2])
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("one dispatch per choice, and leaving the pending view leaves only the notification", async () => {
  const fixture = await renderConnect(acme())
  try {
    await fixture.app.waitForFrame(accountScreen)
    await fixture.focus()
    let release = () => {}
    fixture.replies.push({
      wait: new Promise<void>((resolve) => (release = resolve)),
      data: { message: "Refreshed late" },
    })
    fixture.app.mockInput.pressArrow("down")
    fixture.app.mockInput.pressArrow("down")
    fixture.app.mockInput.pressEnter()
    fixture.app.mockInput.pressEnter()
    await fixture.app.waitForFrame((frame) => frame.includes("Working"))
    fixture.app.mockInput.pressEscape()
    await fixture.app.waitForFrame((frame) => !frame.includes("Working"))
    release()
    await fixture.app.waitForFrame((frame) => frame.includes("Refreshed late"))
    await Bun.sleep(50)
    expect(fixture.frame()).not.toContain("Connected accounts")
    expect(fixture.requests).toHaveLength(1)
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("a late failure after another dialog replaced the pending view notifies without replacing that dialog", async () => {
  const fixture = await renderConnect(acme())
  try {
    await fixture.app.waitForFrame(accountScreen)
    await fixture.focus()
    let release = () => {}
    fixture.replies.push({
      wait: new Promise<void>((resolve) => (release = resolve)),
      status: 400,
      message: "Failed late",
    })
    fixture.app.mockInput.pressArrow("down")
    fixture.app.mockInput.pressArrow("down")
    fixture.app.mockInput.pressEnter()
    await fixture.app.waitForFrame((frame) => frame.includes("Working"))
    await fixture.replaceDialog("Another dialog")
    release()
    await fixture.app.waitForFrame((frame) => frame.includes("Failed late"))
    await Bun.sleep(50)
    expect(fixture.frame()).toContain("Another dialog")
    expect(fixture.frame()).not.toContain("Connected accounts")
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("Esc on an action's report returns to the account screen, as Enter does", async () => {
  const fixture = await renderConnect(acme())
  try {
    await fixture.app.waitForFrame(accountScreen)
    await fixture.focus()
    fixture.replies.push({ data: { message: "Usage refreshed", report: "alpha 12% of 5-hour limit" } })
    fixture.app.mockInput.pressArrow("down")
    fixture.app.mockInput.pressEnter()
    await fixture.app.waitForFrame((frame) => frame.includes("What next?"))
    fixture.app.mockInput.pressEnter()
    await fixture.app.waitForFrame((frame) => frame.includes("alpha 12% of 5-hour limit"))
    fixture.app.mockInput.pressEscape()
    await fixture.app.waitForFrame((frame) => accountScreen(frame) && !frame.includes("alpha 12%"))
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("a report replaced by another dialog does not reopen Connect over it", async () => {
  const fixture = await renderConnect(acme())
  try {
    await fixture.app.waitForFrame(accountScreen)
    await fixture.focus()
    fixture.replies.push({ data: { message: "Usage refreshed", report: "alpha 12% of 5-hour limit" } })
    fixture.app.mockInput.pressArrow("down")
    fixture.app.mockInput.pressEnter()
    await fixture.app.waitForFrame((frame) => frame.includes("What next?"))
    fixture.app.mockInput.pressEnter()
    await fixture.app.waitForFrame((frame) => frame.includes("alpha 12% of 5-hour limit"))
    await fixture.replaceDialog("Another dialog")
    await Bun.sleep(50)
    expect(fixture.frame()).toContain("Another dialog")
    expect(fixture.frame()).not.toContain("Connected accounts")
    expect(fixture.frame()).not.toContain("alpha 12%")
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("a failed re-read after a successful action is reported separately", async () => {
  const fixture = await renderConnect(acme())
  try {
    await fixture.app.waitForFrame(accountScreen)
    await fixture.focus()
    fixture.state.failRead = true
    fixture.app.mockInput.pressArrow("down")
    fixture.app.mockInput.pressArrow("down")
    fixture.app.mockInput.pressEnter()
    await fixture.app.waitForFrame((frame) => frame.includes("Connect may show the old list until reopened"))
    expect(fixture.requests).toHaveLength(1)
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("with nothing signed in, the first screen lists actions after the sign-in methods and is not skipped", async () => {
  const fixture = await renderConnect(acme({ methods: [signIn], connections: [], actions: [manage()] }))
  try {
    await fixture.app.waitForFrame((frame) => frame.includes("Connect Acme"))
    const frame = fixture.frame()
    expect(frame.indexOf("Sign in with browser")).toBeGreaterThan(-1)
    expect(frame.indexOf("Sign in with browser")).toBeLessThan(frame.indexOf("Manage accounts"))
    expect(frame).not.toContain("Connected accounts")
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("an integration offering only an action is selectable in the integration list", async () => {
  const fixture = await renderConnect(acme({ methods: [], connections: [], actions: [refresh] }), {
    autoConnect: false,
  })
  try {
    await fixture.app.waitForFrame((frame) => frame.includes("Connect an integration") && frame.includes("Acme"))
    await fixture.focus()
    expect(fixture.frame()).not.toContain("Environment only")
    await fixture.app.mockInput.typeText("Acme")
    fixture.app.mockInput.pressEnter()
    await fixture.app.waitForFrame((frame) => frame.includes("Connect Acme") && frame.includes("Refresh usage"))
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("an integration without actions renders its account screen as before", async () => {
  const fixture = await renderConnect(acme({ actions: undefined }))
  try {
    await fixture.app.waitForFrame(accountScreen)
    const frame = fixture.frame()
    const lines = frame
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("Search"))
    const top = lines.findIndex((line) => line.startsWith("Acme"))
    expect(top).toBeGreaterThan(-1)
    expect(lines.slice(top + 1, top + 5).map((line) => line.replace(/^●\s*/, ""))).toEqual([
      "Add account",
      "Connected accounts",
      "Alpha",
      "Beta",
    ])
  } finally {
    fixture.app.renderer.destroy()
  }
})

// CP-ocp-058 S4: a grouped method's saved sign-ins show as one entry, only while the integration offers an action.

const subscription = {
  id: "subscription",
  type: "oauth" as const,
  label: "Sign in with Acme",
  group: { label: "Acme subscription" },
}
const saved = (
  id: string,
  label: string,
  extra: { status?: { status: "needs_auth"; message: string }; methodID?: string } = {},
) => ({
  type: "credential" as const,
  method: "oauth" as const,
  methodID: "subscription",
  id,
  label,
  ...extra,
})
const keyRow = { type: "credential" as const, method: "key" as const, id: "cred_key", label: "Work key" }
// Core lists the active row first, then the rest newest first.
const pool = (input: Partial<IntegrationInfo> = {}) =>
  acme({
    methods: [subscription, key],
    // Signing in again to one account saves a second row for it: two rows, one account.
    connections: [saved("cred_one", "Claude one@example.com"), saved("cred_again", "Claude one@example.com"), keyRow],
    ...input,
  })
const screenLines = (frame: string) => {
  const lines = frame
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("Search"))
  return lines.slice(lines.findIndex((line) => line.startsWith("Acme")) + 1)
}

test("groups a method's saved sign-ins into one entry with its label, the active mark and no count", async () => {
  const external = {
    type: "credential" as const,
    method: "external" as const,
    methodID: "subscription",
    id: "cred_ext",
    label: "External source",
  }
  const fixture = await renderConnect(pool({ connections: [...pool().connections, external] }))
  try {
    await fixture.app.waitForFrame(accountScreen)
    const lines = screenLines(fixture.frame())
    expect(lines.slice(0, 7)).toEqual([
      "Add account",
      "Manage accounts",
      "Refresh usage",
      "Connected accounts",
      "● Acme subscription",
      "External source",
      "Work key",
    ])
    expect(fixture.frame()).not.toContain("Claude one@example.com")
    expect(fixture.frame()).not.toMatch(/\b2 accounts\b|\(2\)/)
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("the grouped entry offers no rename or remove; the key row beneath keeps them", async () => {
  const fixture = await renderConnect(pool())
  try {
    await fixture.app.waitForFrame(accountScreen)
    await fixture.focus()
    for (const _ of [1, 2, 3]) fixture.app.mockInput.pressArrow("down")
    await Bun.sleep(100)
    fixture.app.mockInput.pressKey("r", { ctrl: true })
    fixture.app.mockInput.pressKey("d", { ctrl: true })
    fixture.app.mockInput.pressKey("d", { ctrl: true })
    await Bun.sleep(100)
    expect(fixture.frame()).not.toContain("rename")
    expect(fixture.frame()).not.toContain("Rename account")
    expect(fixture.frame()).not.toContain("again to confirm")
    expect(fixture.credentialRequests).toEqual([])
    fixture.app.mockInput.pressArrow("down")
    await fixture.app.waitForFrame((frame) => frame.includes("rename"))
    fixture.app.mockInput.pressKey("d", { ctrl: true })
    fixture.app.mockInput.pressKey("d", { ctrl: true })
    await fixture.app.waitFor(() => fixture.credentialRequests.length > 0)
    expect(fixture.credentialRequests).toEqual(["DELETE /api/credential/cred_key"])
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("selecting the grouped entry activates its newest row only when none of its rows is active", async () => {
  // A key is active; the grouped rows follow newest first.
  const fixture = await renderConnect(
    pool({
      connections: [keyRow, saved("cred_new", "Claude two@example.com"), saved("cred_old", "Claude one@example.com")],
    }),
  )
  try {
    await fixture.app.waitForFrame(accountScreen)
    await fixture.focus()
    expect(screenLines(fixture.frame()).slice(3, 6)).toEqual(["Connected accounts", "Acme subscription", "● Work key"])
    for (const _ of [1, 2, 3]) fixture.app.mockInput.pressArrow("down")
    await Bun.sleep(100)
    fixture.app.mockInput.pressEnter()
    await fixture.app.waitFor(() => fixture.credentialRequests.length > 0)
    expect(fixture.credentialRequests).toEqual(["POST /api/credential/cred_new/activate"])
  } finally {
    fixture.app.renderer.destroy()
  }

  const active = await renderConnect(pool())
  try {
    await active.app.waitForFrame(accountScreen)
    await active.focus()
    for (const _ of [1, 2, 3]) active.app.mockInput.pressArrow("down")
    await Bun.sleep(100)
    active.app.mockInput.pressEnter()
    await Bun.sleep(200)
    expect(active.credentialRequests).toEqual([])
    expect(accountScreen(active.frame())).toBe(true)
  } finally {
    active.app.renderer.destroy()
  }
})

test("a grouped entry whose row needs sign-in says so and opens the sign-in methods", async () => {
  const fixture = await renderConnect(
    pool({
      connections: [
        saved("cred_one", "Claude one@example.com", { status: { status: "needs_auth", message: "expired" } }),
      ],
    }),
  )
  try {
    await fixture.app.waitForFrame((frame) => accountScreen(frame) && frame.includes("Sign in required"))
    await fixture.focus()
    for (const _ of [1, 2, 3]) fixture.app.mockInput.pressArrow("down")
    await Bun.sleep(100)
    fixture.app.mockInput.pressEnter()
    await fixture.app.waitForFrame((frame) => frame.includes("Connect Acme") && frame.includes("Sign in with Acme"))
    expect(fixture.credentialRequests).toEqual([])
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("without an action, a grouped method's rows are listed one by one with rename and remove", async () => {
  // A plugin that stopped offering its action still leaves a cleanup route in Connect (confirmation review MUST-2).
  const fixture = await renderConnect(pool({ actions: undefined }))
  try {
    await fixture.app.waitForFrame(accountScreen)
    await fixture.focus()
    expect(
      screenLines(fixture.frame())
        .slice(0, 5)
        .map((line) => line.replace(/^●\s*/, "")),
    ).toEqual(["Add account", "Connected accounts", "Claude one@example.com", "Claude one@example.com", "Work key"])
    expect(fixture.frame()).not.toContain("Acme subscription")
    fixture.app.mockInput.pressArrow("down")
    await fixture.app.waitForFrame((frame) => frame.includes("rename"))
    fixture.app.mockInput.pressKey("d", { ctrl: true })
    fixture.app.mockInput.pressKey("d", { ctrl: true })
    await fixture.app.waitFor(() => fixture.credentialRequests.length > 0)
    expect(fixture.credentialRequests[0]).toMatch(/^DELETE \/api\/credential\/cred_(one|again)$/)
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("an open screen ungroups the rows when the integration stops offering its action", async () => {
  const fixture = await renderConnect(pool())
  try {
    await fixture.app.waitForFrame((frame) => accountScreen(frame) && frame.includes("Acme subscription"))
    await fixture.update(pool({ actions: undefined }))
    await fixture.app.waitForFrame(
      (frame) => !frame.includes("Acme subscription") && frame.includes("Claude one@example.com"),
    )
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("a focused row folded into a group by an update can no longer be renamed or removed", async () => {
  const fixture = await renderConnect(pool({ actions: undefined }))
  try {
    await fixture.app.waitForFrame(accountScreen)
    await fixture.focus()
    fixture.app.mockInput.pressArrow("down")
    await fixture.app.waitForFrame((frame) => frame.includes("rename"))
    await fixture.update(pool())
    await fixture.app.waitForFrame((frame) => frame.includes("Acme subscription"))
    await Bun.sleep(100)
    expect(fixture.frame()).not.toContain("rename")
    fixture.app.mockInput.pressKey("r", { ctrl: true })
    fixture.app.mockInput.pressKey("d", { ctrl: true })
    fixture.app.mockInput.pressKey("d", { ctrl: true })
    await Bun.sleep(150)
    expect(fixture.frame()).not.toContain("Rename account")
    expect(fixture.credentialRequests.filter((request) => !request.endsWith("cred_key"))).toEqual([])
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("each grouped method is its own entry, even when two share a label", async () => {
  const personal = { ...subscription, id: "personal", group: { label: "Subscription" } }
  const work = { ...subscription, id: "work", label: "Sign in for work", group: { label: "Subscription" } }
  const plain = { id: "plain", type: "oauth" as const, label: "Other sign-in" }
  const fixture = await renderConnect(
    pool({
      methods: [personal, work, plain, key],
      connections: [
        saved("cred_personal", "Claude personal@example.com", { methodID: "personal" }),
        saved("cred_work_new", "Claude work@example.com", { methodID: "work" }),
        saved("cred_work_old", "Claude work@example.com", { methodID: "work" }),
        saved("cred_plain", "Plain row", { methodID: "plain" }),
        keyRow,
      ],
    }),
  )
  try {
    await fixture.app.waitForFrame(accountScreen)
    await fixture.focus()
    expect(screenLines(fixture.frame()).slice(3, 8)).toEqual([
      "Connected accounts",
      "● Subscription",
      "Subscription",
      "Plain row",
      "Work key",
    ])
    // The second entry is the work method's: selecting it activates that method's newest row, though the personal
    // method's row is active.
    for (const _ of [1, 2, 3, 4]) fixture.app.mockInput.pressArrow("down")
    await Bun.sleep(100)
    fixture.app.mockInput.pressEnter()
    await fixture.app.waitFor(() => fixture.credentialRequests.length > 0)
    expect(fixture.credentialRequests).toEqual(["POST /api/credential/cred_work_new/activate"])
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("removing the action while the grouped entry is focused gives the newly focused row its rename and remove", async () => {
  // With a key: the focus lands on the key row.
  const keyed = await renderConnect(pool())
  try {
    await keyed.app.waitForFrame((frame) => accountScreen(frame) && frame.includes("Acme subscription"))
    await keyed.focus()
    for (const _ of [1, 2, 3]) keyed.app.mockInput.pressArrow("down")
    await Bun.sleep(100)
    expect(keyed.frame()).not.toContain("rename")
    await keyed.update(pool({ actions: undefined }))
    await keyed.app.waitForFrame((frame) => !frame.includes("Acme subscription") && frame.includes("rename"))
    keyed.app.mockInput.pressKey("r", { ctrl: true })
    await keyed.app.waitForFrame((frame) => frame.includes("Rename account"))
  } finally {
    keyed.app.renderer.destroy()
  }

  // Without a key: the focus lands on one of the method's own rows, which can be removed at once.
  const rows = await renderConnect(
    pool({ connections: [saved("cred_one", "Claude one@example.com"), saved("cred_again", "Claude one@example.com")] }),
  )
  try {
    await rows.app.waitForFrame((frame) => accountScreen(frame) && frame.includes("Acme subscription"))
    await rows.focus()
    for (const _ of [1, 2, 3]) rows.app.mockInput.pressArrow("down")
    await Bun.sleep(100)
    await rows.update(
      pool({
        actions: undefined,
        connections: [saved("cred_one", "Claude one@example.com"), saved("cred_again", "Claude one@example.com")],
      }),
    )
    await rows.app.waitForFrame((frame) => !frame.includes("Acme subscription") && frame.includes("rename"))
    rows.app.mockInput.pressKey("d", { ctrl: true })
    rows.app.mockInput.pressKey("d", { ctrl: true })
    await rows.app.waitFor(() => rows.credentialRequests.length > 0)
    expect(rows.credentialRequests[0]).toMatch(/^DELETE \/api\/credential\/cred_(one|again)$/)
  } finally {
    rows.app.renderer.destroy()
  }
})

test("the integration list counts a grouped method's sign-ins once, as the Anthropic screen shows them", async () => {
  // Three saved sign-ins of the grouped method plus a key: two connections, as the account screen lists them.
  const fixture = await renderConnect(
    pool({
      connections: [
        saved("cred_one", "Claude one@example.com"),
        saved("cred_again", "Claude one@example.com"),
        saved("cred_two", "Claude two@example.com"),
        keyRow,
      ],
    }),
    { autoConnect: false },
  )
  try {
    await fixture.app.waitForFrame((frame) => frame.includes("Connect an integration") && frame.includes("Acme"))
    const line = fixture
      .frame()
      .split("\n")
      .find((item) => item.includes("Acme"))
    expect(line).toContain("2 connections")
    expect(fixture.frame()).not.toContain("4 connections")
  } finally {
    fixture.app.renderer.destroy()
  }
})
