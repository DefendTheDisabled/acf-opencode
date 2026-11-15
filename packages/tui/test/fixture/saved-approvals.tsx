/** @jsxImportSource @opentui/solid */
import type { PermissionRequest, PermissionSavedInfo, PermissionTemporary } from "@opencode/client"
import { InputRenderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { createEffect, createSignal, onMount, Show } from "solid-js"
import { DialogSavedApprovals } from "../../src/component/dialog-saved-approvals"
import { ConfigProvider } from "../../src/config"
import { ClientProvider } from "../../src/context/client"
import { DataProvider, useData } from "../../src/context/data"
import { InteractivityProvider } from "../../src/context/interactivity"
import { Keymap } from "../../src/context/keymap"
import { LocationProvider, useLocation } from "../../src/context/location"
import { ThemeProvider } from "../../src/context/theme"
import { PermissionPrompt } from "../../src/routes/session/permission"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { ToastProvider } from "../../src/ui/toast"
import { emptyThemeSource } from "./fixture"
import { createApi, createEventStream, createFetch, json, type FetchHandler } from "./tui-client"
import { TestTuiContexts } from "./tui-environment"
import { createTuiResolvedConfig } from "./tui-runtime"

export const approval: PermissionRequest = {
  id: "per_approval",
  sessionID: "ses_approval",
  action: "external_directory",
  resources: ["C:/requested/current.txt"],
  save: ["C:/named[folder]/*", "C:/named/reports?.txt"],
  metadata: {},
}

export const saved: PermissionSavedInfo[] = [
  {
    id: "psv_first",
    projectID: "proj_viewed",
    action: "external_directory",
    resource: "C:/named[folder]/*",
    time: { created: Date.parse("2026-11-10T03:00:00Z"), updated: Date.parse("2026-11-10T03:00:00Z") },
  },
  {
    id: "psv_second",
    projectID: "proj_viewed",
    action: "mcp__database_query",
    resource: "query:maintenance:ses_example",
    time: { created: Date.parse("2026-11-10T03:05:00Z"), updated: Date.parse("2026-11-10T03:05:00Z") },
  },
]

export const temporary: PermissionTemporary[] = [
  {
    id: "per_temporary_first",
    rootID: approval.sessionID,
    action: "external_directory",
    resource: "C:/admin/job/*",
    time: { created: saved[0].time.created },
  },
  {
    id: "per_temporary_second",
    rootID: approval.sessionID,
    action: "shell",
    resource: "systeminfo *",
    time: { created: saved[1].time.created },
  },
]

export async function mountApprovals(
  root: string,
  options: {
    request?: PermissionRequest
    sessionID?: string
    rows?: PermissionSavedInfo[]
    temporary?: PermissionTemporary[]
    viewed?: string
    fetch?: FetchHandler
    width?: number
    newDesigns?: boolean
  } = {},
) {
  const ready = Promise.withResolvers<void>()
  const requests: { url: URL; method: string; body?: unknown }[] = []
  const [request, setRequest] = createSignal(options.request)
  const state = {
    rows: structuredClone(options.rows ?? saved),
    temporary: structuredClone(options.temporary ?? temporary),
  }
  const transport = createFetch(async (url, input) => {
    requests.push({
      url,
      method: input.method,
      ...(input.method === "POST" ? { body: await input.clone().json() } : {}),
    })
    const response = await options.fetch?.(url, input)
    if (response) return response
    if (url.pathname === "/api/location") {
      const directory = url.searchParams.get("location[directory]") ?? root
      return json({ directory, project: { id: directory === root ? "proj_default" : "proj_viewed", directory } })
    }
    if (url.pathname === `/api/session/${approval.sessionID}`)
      return json({
        data: {
          id: approval.sessionID,
          projectID: "proj_default",
          title: "Approval fixture",
          location: { directory: root },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 0, updated: 0 },
        },
      })
    if (url.pathname === "/api/permission/saved") return json({ data: state.rows })
    if (url.pathname.endsWith("/permission/temporary")) return json({ data: state.temporary })
    if (input.method === "DELETE" && url.pathname.includes("/permission/temporary/")) {
      const id = decodeURIComponent(url.pathname.split("/").at(-1)!)
      const present = state.temporary.some((row) => row.id === id)
      state.temporary = state.temporary.filter((row) => row.id !== id)
      return json({ data: present })
    }
    if (input.method === "DELETE" && url.pathname.startsWith("/api/permission/saved/")) {
      state.rows = state.rows.filter((row) => row.id !== decodeURIComponent(url.pathname.split("/").at(-1)!))
      return new Response(null, { status: 204 })
    }
    if (url.pathname.endsWith("/reply")) return new Response(null, { status: 204 })
  }, createEventStream())

  function Pane() {
    const data = useData()
    const dialog = useDialog()
    const location = useLocation()
    const located = Promise.withResolvers<void>()
    createEffect(() => {
      if (data.location.info({ directory: root })) located.resolve()
    })
    onMount(() => {
      void (async () => {
        await data.session.sync(approval.sessionID)
        await data.location.config.sync({ directory: root })
        await located.promise
        if (options.viewed) location.set({ directory: options.viewed })
        if (!options.request) dialog.replace(() => <DialogSavedApprovals sessionID={options.sessionID} />)
        ready.resolve()
      })().catch(ready.reject)
    })
    return (
      <InteractivityProvider enabled={true}>
        <box width="100%" height="100%" justifyContent="flex-end">
          <Show when={request()}>{(current) => <PermissionPrompt request={current()} />}</Show>
        </box>
      </InteractivityProvider>
    )
  }

  const app = await testRender(
    () => (
      <TestTuiContexts directory={root} paths={{ home: root, state: root, worktree: root }}>
        <ConfigProvider
          config={createTuiResolvedConfig({
            animations: false,
            experimental: { "new-designs": options.newDesigns ?? false },
          })}
        >
          <Keymap.Provider>
            <ClientProvider api={createApi(transport.fetch)}>
              <DataProvider directory={root}>
                <LocationProvider>
                  <ThemeProvider mode="dark" source={emptyThemeSource}>
                    <ToastProvider>
                      <DialogProvider>
                        <Pane />
                      </DialogProvider>
                    </ToastProvider>
                  </ThemeProvider>
                </LocationProvider>
              </DataProvider>
            </ClientProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: options.width ?? 100, height: 40, kittyKeyboard: true },
  )
  app.renderer.start()
  await ready.promise
  await app.waitForFrame((frame) => frame.includes(options.request ? "Permission required" : "Saved approvals"))
  if (!options.request) await app.waitFor(() => app.renderer.currentFocusedRenderable instanceof InputRenderable)
  return {
    app,
    requests,
    setRequest,
    replies: () => requests.filter((item) => item.url.pathname.endsWith("/reply")),
    deletes: () => requests.filter((item) => item.method === "DELETE"),
  }
}

export function flat(frame: string) {
  return frame.replace(/[│┃]/g, " ").replace(/\s+/g, " ")
}
