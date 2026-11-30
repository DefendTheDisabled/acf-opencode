/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import type { OpenCodeEvent } from "@opencode/client"
import type { ProgramStatus } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { mkdirSync, watch } from "fs"
import { createComputed, createRoot, on } from "solid-js"
import path from "path"
import { ConfigProvider, useConfig } from "../../src/config"
import { ClientProvider, useClient } from "../../src/context/client"
import { DataProvider, useData } from "../../src/context/data"
import { LocationProvider } from "../../src/context/location"
import { RouteProvider, useRoute, type PluginRoute, type Route } from "../../src/context/route"
import { TuiAppProvider } from "../../src/context/runtime"
import { SessionTabsProvider, useSessionTabs } from "../../src/context/session-tabs"
import { NEW_SESSION_TAB_TITLE } from "../../src/context/session-tabs-model"
import { createStorage, StorageProvider, useStorage } from "../../src/context/storage"
import { createApi, createEventStream, createFetch, directory, json } from "../fixture/tui-client"
import { TestTuiContexts } from "../fixture/tui-environment"
import { tmpdir } from "../fixture/fixture"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

async function wait(fn: () => boolean | Promise<boolean>, timeout = 2_000, label = "condition") {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > timeout) throw new Error(`timed out waiting for ${label}`)
    await Bun.sleep(10)
  }
}

async function renderSessionTabs(
  initialSessionID: string,
  options?: {
    state?: string
    title?: string
    home?: boolean
    persisted?: string[]
    sessionGate?: Promise<void>
    sessionDirectories?: Record<string, string>
    sessionParents?: Record<string, string>
    sessionTimes?: Record<string, { idle?: number; viewed?: number }>
    sessionOutcomes?: Record<string, "succeeded" | "failed" | "interrupted">
    newLocation?: "launch" | "inherit"
    launchDirectory?: string
    tabsEnabled?: boolean
    viewFailures?: number
    experimental?: Record<string, boolean>
  },
) {
  const temporary = options?.state ? undefined : await tmpdir()
  const state = options?.state ?? temporary!.path
  if (options?.persisted) {
    const file = path.join(state, "test", "tui", "tabs.json")
    mkdirSync(path.dirname(file), { recursive: true })
    await Bun.write(
      file,
      JSON.stringify({
        global: { tabs: [], unread: { ses_legacy: "error" } },
        cwd: {
          [directory]: {
            tabs: options.persisted.map((sessionID) => ({ sessionID })),
            unread: { ses_legacy: "activity" },
          },
        },
      }),
    )
  }
  const events = createEventStream()
  const sessions: string[] = []
  // Every request the client made, to see which IDs reached the server at all.
  const requests: string[] = []
  const views: string[] = []
  const viewWatermarks: number[] = []
  const locations: string[] = []
  const vcsLocations: string[] = []
  const sessionTimes = Object.fromEntries(
    Object.entries(options?.sessionTimes ?? {}).map(([sessionID, time]) => [sessionID, { ...time }]),
  )
  const calls = createFetch(async (url, request) => {
    requests.push(`${request.method} ${url.pathname}${url.search}`)
    if (url.pathname === "/api/location") {
      const requested = url.searchParams.get("location[directory]") ?? directory
      locations.push(requested)
      return json({
        directory: requested,
        project: { id: "project", directory: requested, canonical: directory },
      })
    }
    if (url.pathname === "/api/vcs") {
      const requested = url.searchParams.get("location[directory]") ?? directory
      vcsLocations.push(requested)
      return json({
        location: { directory: requested },
        data: { branch: { current: "main", default: "main" } },
      })
    }
    if (url.pathname === "/api/session" && url.searchParams.has("parentID")) {
      const parentID = url.searchParams.get("parentID")
      const children = Object.entries(options?.sessionParents ?? {})
        .filter(([, parent]) => parent === parentID)
        .map(([sessionID]) => sessionInfo(sessionID))
      return json({ data: children, cursor: {} })
    }
    const viewed = url.pathname.match(/^\/api\/session\/([^/]+)\/view$/)?.[1]
    if (viewed && request.method === "POST") {
      views.push(viewed)
      const payload: unknown = await request.json()
      if (typeof payload !== "object" || payload === null || !("idle" in payload) || typeof payload.idle !== "number")
        throw new Error("Expected an idle watermark")
      viewWatermarks.push(payload.idle)
      if (views.length <= (options?.viewFailures ?? 0)) return new Response(null, { status: 503 })
      const time = (sessionTimes[viewed] ??= {})
      time.viewed = Math.min(payload.idle, time.idle ?? payload.idle)
      return new Response(null, { status: 204 })
    }
    const sessionID = url.pathname.match(/^\/api\/session\/([^/]+)$/)?.[1]
    if (!sessionID) return undefined
    sessions.push(sessionID)
    await options?.sessionGate
    return json({ data: sessionInfo(sessionID) })
  }, events)

  function sessionInfo(sessionID: string) {
    return {
      id: sessionID,
      parentID: options?.sessionParents?.[sessionID],
      title: sessionID === initialSessionID ? options?.title : undefined,
      projectID: "project",
      location: { directory: options?.sessionDirectories?.[sessionID] ?? directory },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      outcome: options?.sessionOutcomes?.[sessionID],
      time: { created: 0, updated: 0, ...sessionTimes[sessionID] },
    }
  }
  let tabs!: ReturnType<typeof useSessionTabs>
  let route!: ReturnType<typeof useRoute>
  let client!: ReturnType<typeof useClient>
  let data!: ReturnType<typeof useData>
  let storage!: ReturnType<typeof useStorage>
  let config!: ReturnType<typeof useConfig>
  let configuration = {
    tabs: { mode: options?.tabsEnabled === false ? ("off" as const) : ("on" as const) },
    experimental: options?.experimental,
    session: { new_location: options?.newLocation ?? "launch" },
  }

  function Probe() {
    tabs = useSessionTabs()
    route = useRoute()
    client = useClient()
    data = useData()
    storage = useStorage()
    config = useConfig()
    return <box />
  }

  const app = await testRender(() => (
    <TestTuiContexts paths={{ state }}>
      <TuiAppProvider value={{ name: "test", version: "test", channel: "test" }}>
        <StorageProvider>
          <ConfigProvider
            config={createTuiResolvedConfig(configuration)}
            service={{
              get: async () => configuration,
              update: async (update) => {
                configuration = structuredClone(configuration)
                update(configuration)
                return configuration
              },
            }}
          >
            <RouteProvider
              initialRoute={options?.home ? { type: "home" } : { type: "session", sessionID: initialSessionID }}
            >
              <ClientProvider api={createApi(calls.fetch)}>
                <DataProvider directory={options?.launchDirectory ?? directory}>
                  <LocationProvider>
                    <SessionTabsProvider>
                      <Probe />
                    </SessionTabsProvider>
                  </LocationProvider>
                </DataProvider>
              </ClientProvider>
            </RouteProvider>
          </ConfigProvider>
        </StorageProvider>
      </TuiAppProvider>
    </TestTuiContexts>
  ))

  await wait(() => client.connection.status() === "connected")
  return {
    tabs,
    route,
    data,
    renderer: app.renderer,
    sessions,
    requests,
    views,
    viewWatermarks,
    locations,
    vcsLocations,
    state,
    setSessionTime(sessionID: string, time: { idle?: number; viewed?: number }) {
      sessionTimes[sessionID] = time
    },
    emit: (event: OpenCodeEvent) => events.emit({ ...event, location: { directory } }),
    focus: () => app.renderer.emit("focus"),
    blur: () => app.renderer.emit("blur"),
    flush: () => storage.flush(),
    setTabsEnabled: (enabled: boolean) =>
      config.update((draft) => {
        draft.tabs ??= {}
        draft.tabs.mode = enabled ? "on" : "off"
      }),
    async destroy() {
      app.renderer.destroy()
      await storage.flush()
      await temporary?.[Symbol.asyncDispose]()
    },
  }
}

function admitted(sessionID: string, inboxID: string): OpenCodeEvent {
  return {
    id: `evt_${inboxID}`,
    created: Date.now(),
    type: "session.inbox.enqueued",
    durable: { aggregateID: sessionID, seq: Number(inboxID.replace(/\D/g, "")), version: 1 },
    data: {
      sessionID,
      inboxID,
      item: { type: "user", payload: { text: inboxID }, delivery: "steer" },
    },
  }
}

test("loads persisted tab metadata concurrently on connect", async () => {
  let release!: () => void
  const sessionGate = new Promise<void>((resolve) => (release = resolve))
  const setup = await renderSessionTabs("first", {
    home: true,
    persisted: ["first", "second"],
    sessionGate,
  })

  try {
    await wait(() => setup.sessions.length === 2)
    expect(setup.sessions.toSorted()).toEqual(["first", "second"])
    release()
    await wait(() => setup.data.session.get("first") !== undefined && setup.data.session.get("second") !== undefined)
  } finally {
    release()
    await setup.destroy()
  }
})

test("loads VCS metadata for each persisted tab location", async () => {
  const other = `${directory}/other-worktree`
  const setup = await renderSessionTabs("first", {
    home: true,
    persisted: ["first", "second"],
    sessionDirectories: { second: other },
  })

  try {
    await wait(() => setup.locations.includes(other))
    await wait(() => setup.vcsLocations.includes(other))
  } finally {
    await setup.destroy()
  }
})

test("opens a background tab without changing the current session", async () => {
  const setup = await renderSessionTabs("first")

  try {
    await wait(() => setup.tabs.current() === "first" && setup.tabs.tabs().some((tab) => tab.sessionID === "first"))
    setup.tabs.open("background")
    await wait(() => setup.tabs.tabs().some((tab) => tab.sessionID === "background"))

    expect(setup.tabs.current()).toBe("first")
    setup.tabs.move("background", 0)
    await wait(() => setup.tabs.tabs()[0]?.sessionID === "background")
  } finally {
    await setup.destroy()
  }
})

test("loads location metadata when an open session moves", async () => {
  const destination = `${directory}/moved-worktree`
  const setup = await renderSessionTabs("first")

  try {
    // server.connected loads the default location on its own, so also wait for the session and its tab:
    // a move that arrives before either has loaded is dropped.
    await wait(
      () =>
        setup.data.session.get("first") !== undefined &&
        setup.tabs.tabs().some((tab) => tab.sessionID === "first") &&
        setup.locations.includes(directory) &&
        setup.vcsLocations.includes(directory),
    )
    setup.emit({
      id: "evt_moved",
      created: 1,
      type: "session.moved",
      durable: { aggregateID: "first", seq: 1, version: 1 },
      data: {
        sessionID: "first",
        location: { directory: destination },
        projectID: "project",
      },
    })

    await wait(() => setup.data.session.get("first")?.location.directory === destination)
    await wait(() => setup.locations.includes(destination))
    await wait(() => setup.vcsLocations.includes(destination))
  } finally {
    await setup.destroy()
  }
})

test("keeps each visited session open", async () => {
  const setup = await renderSessionTabs("first", { persisted: ["first"] })

  try {
    await wait(() => setup.tabs.tabs().length === 1)
    setup.route.navigate({ type: "session", sessionID: "second" })
    await wait(() => setup.tabs.tabs().some((tab) => tab.sessionID === "second"))
    setup.route.navigate({ type: "session", sessionID: "third" })
    await wait(() => setup.tabs.tabs().some((tab) => tab.sessionID === "third"))

    expect(setup.tabs.tabs().map((tab) => tab.sessionID)).toEqual(["first", "second", "third"])
  } finally {
    await setup.destroy()
  }
})

test("lists closed tabs newest first and reopens a selected entry", async () => {
  const setup = await renderSessionTabs("first", { persisted: ["first", "second", "third"] })
  try {
    await wait(() => setup.tabs.tabs().length === 3)
    setup.tabs.close("second")
    await wait(() => setup.tabs.tabs().length === 2)
    setup.tabs.close("third")
    await wait(() => setup.tabs.tabs().length === 1)
    expect(setup.tabs.recentlyClosed().map((tab) => tab.sessionID)).toEqual(["third", "second"])
    setup.tabs.reopen("second")
    await wait(() => setup.tabs.tabs().some((tab) => tab.sessionID === "second"))
    expect(setup.tabs.current()).toBe("second")
    expect(setup.tabs.recentlyClosed().map((tab) => tab.sessionID)).toEqual(["third"])
    setup.tabs.reopen()
    await wait(() => setup.tabs.tabs().length === 3)
    expect(setup.tabs.current()).toBe("third")
    expect(setup.tabs.recentlyClosed()).toEqual([])
  } finally {
    await setup.destroy()
  }
})

test("keeps scroll anchors for open session tabs", async () => {
  const setup = await renderSessionTabs("first")

  try {
    await wait(() => setup.tabs.current() === "first")
    await wait(() => setup.tabs.tabs().some((tab) => tab.sessionID === "first"))
    const target = { type: "part" as const, ref: { messageID: "msg_1", partID: "text:0" } }
    setup.tabs.setScrollAnchor("first", { target, screenY: -3 })
    expect(setup.tabs.scrollAnchor("first")).toEqual({ target, screenY: -3 })
    const group = { type: "group" as const, groupID: "group-1" }
    setup.tabs.setScrollAnchor("first", { target: group, screenY: -3 })
    expect(setup.tabs.scrollAnchor("first")?.target).toEqual(group)
    setup.tabs.setGroupExpanded("first", group.groupID, true)
    expect(setup.tabs.groupExpanded("first", group.groupID)).toBe(true)
    setup.tabs.setGroupExpanded("first", group.groupID, false)
    expect(setup.tabs.groupExpanded("first", group.groupID)).toBe(false)

    setup.tabs.close("first")
    await wait(() => setup.tabs.tabs().every((tab) => tab.sessionID !== "first"))
    expect(setup.tabs.scrollAnchor("first")).toBeUndefined()
    expect(setup.tabs.groupExpanded("first", group.groupID)).toBeUndefined()
  } finally {
    await setup.destroy()
  }
})

test("keeps parent and subagent scroll anchors independent", async () => {
  const setup = await renderSessionTabs("root", {
    persisted: ["root"],
    sessionParents: { child: "root" },
  })

  try {
    await wait(() => setup.data.session.get("child") !== undefined)
    const parent = {
      target: { type: "part" as const, ref: { messageID: "msg_parent", partID: "message" } },
      screenY: -3,
    }
    const child = { target: { type: "part" as const, ref: { messageID: "msg_child", partID: "message" } }, screenY: -5 }
    setup.tabs.setScrollAnchor("root", parent)

    // A short subagent transcript is at the bottom, so it saves no anchor.
    setup.tabs.setScrollAnchor("child", undefined)
    expect(setup.tabs.scrollAnchor("root")).toEqual(parent)
    expect(setup.tabs.scrollAnchor("child")).toBeUndefined()

    setup.tabs.setScrollAnchor("child", child)
    expect(setup.tabs.scrollAnchor("root")).toEqual(parent)
    expect(setup.tabs.scrollAnchor("child")).toEqual(child)

    setup.tabs.setScrollAnchor("root", undefined)
    expect(setup.tabs.scrollAnchor("child")).toEqual(child)

    setup.tabs.close("root")
    await wait(() => setup.tabs.tabs().length === 0)
    setup.route.navigate({ type: "session", sessionID: "root" })
    await wait(() => setup.tabs.tabs().some((tab) => tab.sessionID === "root"))
    expect(setup.tabs.scrollAnchor("root")).toBeUndefined()
    expect(setup.tabs.scrollAnchor("child")).toBeUndefined()
  } finally {
    await setup.destroy()
  }
})

test("derives unread state from server session times", async () => {
  const setup = await renderSessionTabs("first", {
    home: true,
    persisted: ["first", "second"],
    sessionTimes: { second: { idle: 2 } },
  })
  try {
    await wait(() => setup.tabs.status("second").unread === "activity")
    expect(setup.tabs.status("first").unread).toBeUndefined()
  } finally {
    await setup.destroy()
  }
})

test("marks unread failed sessions with error styling", async () => {
  const setup = await renderSessionTabs("first", {
    home: true,
    persisted: ["first", "second"],
    sessionTimes: { first: { idle: 2 }, second: { idle: 2 } },
    sessionOutcomes: { second: "failed" },
  })
  try {
    await wait(() => setup.tabs.status("second").unread === "error")
    expect(setup.tabs.status("first").unread).toBe("activity")
  } finally {
    await setup.destroy()
  }
})

test("acknowledges viewed sessions even when tabs are disabled", async () => {
  const setup = await renderSessionTabs("first", {
    tabsEnabled: false,
    sessionTimes: { first: { idle: 2 } },
  })
  try {
    setup.focus()
    await setup.data.session.sync("first")
    await wait(() => setup.views.includes("first"))
    expect(setup.tabs.tabs()).toEqual([])
  } finally {
    await setup.destroy()
  }
})

test("empties legacy persisted unread records for rollback compatibility", async () => {
  const setup = await renderSessionTabs("first", { persisted: ["first"] })
  try {
    const file = path.join(setup.state, "test", "tui", "tabs.json")
    // Normalize rewrites the active scope; legacy values must not survive, but older clients require the field.
    await wait(async () => {
      const stored = await Bun.file(file).json()
      return Object.keys(stored.cwd[directory].unread).length === 0
    })
  } finally {
    await setup.destroy()
  }
})

test("refreshes server session times after terminal events", async () => {
  const setup = await renderSessionTabs("first", { home: true, persisted: ["first"] })
  try {
    // Terminal events refresh only already-loaded sessions, so ensure the initial sync landed.
    await wait(() => setup.data.session.get("first") !== undefined)
    setup.setSessionTime("first", { idle: 2 })
    setup.emit({
      id: "evt_done_first",
      created: 2,
      type: "session.execution.succeeded",
      durable: { aggregateID: "first", seq: 1, version: 1 },
      data: { sessionID: "first" },
    })
    await wait(() => setup.tabs.status("first").unread === "activity")
  } finally {
    await setup.destroy()
  }
})

test("views a selected unread session only while focused", async () => {
  const setup = await renderSessionTabs("first", {
    home: true,
    persisted: ["first"],
    sessionTimes: { first: { idle: 2 } },
  })
  try {
    setup.blur()
    setup.route.navigate({ type: "session", sessionID: "first" })
    await wait(() => setup.tabs.current() === "first" && setup.tabs.status("first").unread === "activity")
    await Bun.sleep(20)
    expect(setup.views).toEqual([])

    setup.focus()
    await wait(() => setup.views.includes("first"))
    setup.emit({
      id: "evt_viewed_first",
      created: 3,
      type: "session.viewed",
      durable: { aggregateID: "first", seq: 2, version: 1 },
      data: { sessionID: "first", idle: 2 },
    })
    await wait(() => setup.tabs.status("first").unread === undefined)
    expect(setup.views).toEqual(["first"])
    expect(setup.viewWatermarks).toEqual([2])
  } finally {
    await setup.destroy()
  }
})

test("does not acknowledge an unread session until focus is confirmed", async () => {
  const setup = await renderSessionTabs("first", { sessionTimes: { first: { idle: 2 } } })
  try {
    await wait(() => setup.tabs.status("first").unread === "activity")
    await Bun.sleep(20)
    expect(setup.views).toEqual([])

    setup.focus()
    await wait(() => setup.views.includes("first"))
  } finally {
    await setup.destroy()
  }
})

test("retries a failed view acknowledgement", async () => {
  const setup = await renderSessionTabs("first", {
    sessionTimes: { first: { idle: 2 } },
    viewFailures: 1,
  })
  try {
    setup.focus()
    await wait(() => setup.views.length === 2)
    expect(setup.views).toEqual(["first", "first"])
    expect(setup.viewWatermarks).toEqual([2, 2])
  } finally {
    await setup.destroy()
  }
})

test("ignores subagent unread state on the root tab", async () => {
  const setup = await renderSessionTabs("root", {
    home: true,
    persisted: ["root"],
    sessionParents: { child: "root" },
    sessionTimes: { child: { idle: 2 } },
  })
  try {
    await wait(() => setup.data.session.get("child") !== undefined)
    expect(setup.tabs.status("root").unread).toBeUndefined()

    setup.route.navigate({ type: "session", sessionID: "root" })
    await Bun.sleep(20)
    expect(setup.views).toEqual([])

    // A background subagent completion wakes the parent; the parent's own idle transition
    // then carries the unread signal and is the only state acknowledged.
    setup.focus()
    setup.setSessionTime("root", { idle: 3 })
    setup.emit({
      id: "evt_done_root",
      created: 3,
      type: "session.execution.succeeded",
      durable: { aggregateID: "root", seq: 1, version: 1 },
      data: { sessionID: "root" },
    })
    await wait(() => setup.views.includes("root"))
    expect(setup.views).toEqual(["root"])
  } finally {
    await setup.destroy()
  }
})

test("distinguishes family questions and permissions without clearing them on selection", async () => {
  const setup = await renderSessionTabs("root", {
    home: true,
    persisted: ["root"],
    sessionParents: { child: "root" },
  })
  try {
    await wait(() => setup.data.session.get("child") !== undefined)
    expect(setup.tabs.status("root").attention).toBe(false)

    setup.emit({
      id: "evt_question",
      created: 1,
      type: "form.created",
      data: {
        form: {
          id: "frm_question",
          sessionID: "child",
          title: "Choose an approach",
          fields: [{ key: "approach", type: "string", title: "Approach" }],
        },
      },
    })
    await wait(() => setup.tabs.status("root").attention === "question")

    setup.tabs.select("root")
    await wait(() => setup.tabs.current() === "root")
    expect(setup.tabs.status("root").attention).toBe("question")

    setup.emit({
      id: "evt_permission",
      created: 2,
      type: "permission.asked",
      data: { id: "per_command", sessionID: "root", action: "shell", resources: ["bun run test"] },
    })
    await wait(() => setup.tabs.status("root").attention === "permission")
    expect(setup.tabs.status("child").attention).toBe("permission")

    setup.emit({
      id: "evt_permission_reply",
      created: 3,
      type: "permission.replied",
      data: { sessionID: "root", requestID: "per_command", reply: "once" },
    })
    await wait(() => setup.tabs.status("root").attention === "question")

    setup.emit({
      id: "evt_question_reply",
      created: 4,
      type: "form.replied",
      data: { sessionID: "child", id: "frm_question", answer: {} },
    })
    await wait(() => setup.tabs.status("root").attention === false)
  } finally {
    await setup.destroy()
  }
})

// ACF: tab and terminal-title status test each family's members against the sessions with pending requests or work.
// A deep member's request or work must still show on its root's tab, and in the title, in the same tick.
test("a deep member's request or work flips its root's tab and title at once; quiet replies and other families do not", async () => {
  const setup = await renderSessionTabs("root", {
    home: true,
    persisted: ["root", "other"],
    sessionParents: { child: "root", grand: "child", stranger: "other" },
  })
  const records: ProgramStatus[] = []
  const send = setup.renderer.setProgramStatus.bind(setup.renderer)
  setup.renderer.setProgramStatus = (status: ProgramStatus) => {
    records.push(status)
    send(status)
    // As a terminal that shows these records does, so cleared records are sent too.
    return true
  }
  // The terminal title's record for the root tab: blocked or working while it waits or works, cleared after.
  const title = () => records.findLast((record) => record.id === "root")?.state ?? "clear"
  const dispose: (() => void)[] = []
  // Reads the tab and title status in the tick a store write makes `ready` true: the tab inside that update, the title
  // in a microtask after it, before any timer could run.
  const observe = (ready: () => boolean) => {
    const seen = Promise.withResolvers<{ tab: ReturnType<typeof setup.tabs.status>; title: string }>()
    createRoot((done) => {
      dispose.push(done)
      createComputed(
        on(ready, (value) => {
          if (!value) return
          const tab = { ...setup.tabs.status("root") }
          queueMicrotask(() => seen.resolve({ tab, title: title() }))
        }),
      )
    })
    return seen.promise
  }
  const grand = (type: OpenCodeEvent["type"], data: unknown, seq: number) =>
    setup.emit({
      id: `evt_grand_${seq}`,
      created: seq,
      type,
      durable: { aggregateID: "grand", seq, version: 1 },
      data,
    } as OpenCodeEvent)
  try {
    await wait(() => setup.data.session.get("child") !== undefined && setup.data.session.get("stranger") !== undefined)
    await setup.data.session.sync("child", { children: true })
    expect(setup.data.session.family("root")).toContain("grand")

    // Controls: members whose reads return nothing pending, parked synthetic context on the deep member, and requests
    // and work in another family, none of which is this tab's.
    await Promise.all(
      ["child", "grand"].flatMap((id) => [setup.data.session.permission.sync(id), setup.data.session.form.sync(id)]),
    )
    grand(
      "session.inbox.enqueued",
      {
        sessionID: "grand",
        inboxID: "msg_parked",
        item: { type: "synthetic", payload: { text: "editor context" }, delivery: "steer" },
      },
      1,
    )
    setup.emit({
      id: "evt_stranger_ask",
      created: 2,
      type: "permission.asked",
      data: { id: "per_stranger", sessionID: "stranger", action: "shell", resources: ["ls"] },
    })
    setup.emit({
      id: "evt_stranger_run",
      created: 3,
      type: "session.execution.started",
      durable: { aggregateID: "stranger", seq: 1, version: 1 },
      data: { sessionID: "stranger" },
    } as OpenCodeEvent)
    await wait(() => setup.tabs.status("other").attention === "permission" && setup.tabs.status("other").busy)
    await wait(() => setup.data.session.pending.list("grand").length === 1)
    expect(setup.tabs.status("root")).toMatchObject({ attention: false, busy: false })
    expect(title()).toBe("clear")

    const asked = observe(() => (setup.data.session.permission.list("grand")?.length ?? 0) > 0)
    setup.emit({
      id: "evt_grand_ask",
      created: 4,
      type: "permission.asked",
      data: { id: "per_grand", sessionID: "grand", action: "shell", resources: ["bun test"] },
    })
    expect(await asked).toMatchObject({ tab: { attention: "permission" }, title: "blocked" })

    const answered = observe(() => setup.data.session.permission.list("grand")?.length === 0)
    setup.emit({
      id: "evt_grand_reply",
      created: 5,
      type: "permission.replied",
      data: { sessionID: "grand", requestID: "per_grand", reply: "once" },
    })
    expect(await answered).toMatchObject({ tab: { attention: false }, title: "clear" })

    const questioned = observe(() => (setup.data.session.form.list("grand")?.length ?? 0) > 0)
    setup.emit({
      id: "evt_grand_form",
      created: 6,
      type: "form.created",
      data: {
        form: {
          id: "frm_grand",
          sessionID: "grand",
          title: "Choose",
          fields: [{ key: "choice", type: "string", title: "Choice" }],
        },
      },
    })
    expect(await questioned).toMatchObject({ tab: { attention: "question" }, title: "blocked" })

    const settled = observe(() => setup.data.session.form.list("grand")?.length === 0)
    setup.emit({
      id: "evt_grand_form_reply",
      created: 7,
      type: "form.replied",
      data: { sessionID: "grand", id: "frm_grand", answer: {} },
    })
    expect(await settled).toMatchObject({ tab: { attention: false }, title: "clear" })

    const working = observe(() => setup.data.session.status("grand") === "running")
    grand("session.execution.started", { sessionID: "grand" }, 8)
    expect(await working).toMatchObject({ tab: { busy: true, attention: false }, title: "working" })

    const finished = observe(() => setup.data.session.status("grand") === "idle")
    grand("session.execution.succeeded", { sessionID: "grand" }, 9)
    expect(await finished).toMatchObject({ tab: { busy: false }, title: "clear" })
    expect(setup.tabs.status("other")).toMatchObject({ attention: "permission", busy: true })
  } finally {
    dispose.forEach((done) => done())
    await setup.destroy()
  }
})

// ACF: the members a tab answers for are its family's, as before. A member stays in its root's family when the session
// between them is deleted, though it then resolves to that deleted session as its root.
test("a member left in its root's family after its parent is deleted still flips the root's tab", async () => {
  const setup = await renderSessionTabs("root", {
    home: true,
    persisted: ["root"],
    sessionParents: { middle: "root", leaf: "middle" },
  })
  try {
    await wait(() => setup.data.session.get("middle") !== undefined)
    await setup.data.session.sync("middle", { children: true })
    setup.emit({
      id: "evt_middle_deleted",
      created: 1,
      type: "session.deleted",
      durable: { aggregateID: "middle", seq: 1, version: 2 },
      data: { sessionID: "middle" },
    } as OpenCodeEvent)
    await wait(() => setup.data.session.get("middle") === undefined)
    expect(setup.data.session.family("root")).toContain("leaf")
    expect(setup.tabs.status("root").attention).toBe(false)
    setup.emit({
      id: "evt_leaf_ask",
      created: 2,
      type: "permission.asked",
      data: { id: "per_leaf", sessionID: "leaf", action: "shell", resources: ["ls"] },
    })
    await wait(() => setup.tabs.status("root").attention === "permission")
  } finally {
    await setup.destroy()
  }
})
test("concurrent TUIs do not alternate shared tab titles from divergent session caches", async () => {
  await using temporary = await tmpdir()
  const state = temporary.path
  let titled: Awaited<ReturnType<typeof renderSessionTabs>> | undefined
  let untitled: Awaited<ReturnType<typeof renderSessionTabs>> | undefined

  try {
    titled = await renderSessionTabs("shared", { state, title: "Generated title" })
    untitled = await renderSessionTabs("shared", { state })
    const file = path.join(state, "test", "tui", "tabs.json")
    await titled.data.session.sync("shared")
    await wait(async () => {
      if (!(await Bun.file(file).exists())) return false
      return (await Bun.file(file).json()).cwd[directory]?.tabs[0]?.title === "Generated title"
    })
    const observed = ["Generated title"]
    const pending = new Set<Promise<void>>()
    const watcher = watch(path.dirname(file), (_, name) => {
      if (name !== path.basename(file)) return
      const read = Bun.file(file)
        .json()
        .then((value) => {
          const title = value.cwd[directory]?.tabs[0]?.title
          if (title && observed.at(-1) !== title) observed.push(title)
        })
        .catch(() => undefined)
        .finally(() => pending.delete(read))
      pending.add(read)
    })
    try {
      await untitled.data.session.sync("shared")
      await Bun.sleep(500)
    } finally {
      watcher.close()
      await Promise.allSettled(pending)
    }

    expect(observed).toEqual(["Generated title"])
  } finally {
    if (titled) await titled.destroy()
    if (untitled) await untitled.destroy()
  }
})

test("closing a tab is not undone by another TUI viewing the same session", async () => {
  await using temporary = await tmpdir()
  const clients: Awaited<ReturnType<typeof renderSessionTabs>>[] = []

  try {
    const first = await renderSessionTabs("shared", { state: temporary.path })
    clients.push(first)
    const second = await renderSessionTabs("shared", { state: temporary.path })
    clients.push(second)
    await wait(() => first.tabs.tabs().some((tab) => tab.sessionID === "shared"), 2_000, "first tab to open")
    await wait(() => second.tabs.tabs().some((tab) => tab.sessionID === "shared"), 2_000, "second tab to open")
    await Promise.all([first.flush(), second.flush()])
    first.tabs.close()
    await wait(() => first.route.data.type === "home", 2_000, "first client to navigate home")
    await first.flush()
    await wait(
      () => !second.tabs.tabs().some((tab) => tab.sessionID === "shared"),
      2_000,
      "second client to observe close",
    )
    await second.flush()

    const stored = await Bun.file(path.join(temporary.path, "test", "tui", "tabs.json")).json()
    expect(stored.cwd[directory].tabs).toEqual([])

    second.route.navigate({ type: "home" })
    await wait(() => second.route.data.type === "home", 2_000, "second client to navigate home")
    second.route.navigate({ type: "session", sessionID: "shared" })
    await wait(() => second.tabs.tabs().some((tab) => tab.sessionID === "shared"), 2_000, "second client to reopen tab")
    await second.flush()
    await wait(
      () => first.tabs.tabs().some((tab) => tab.sessionID === "shared"),
      2_000,
      "first client to observe reopen",
    )
  } finally {
    await Promise.allSettled(clients.map((client) => client.destroy()))
  }
})

test("closing a session whose tab another TUI closed selects its former neighbour", async () => {
  await using temporary = await tmpdir()
  const clients: Awaited<ReturnType<typeof renderSessionTabs>>[] = []

  try {
    const first = await renderSessionTabs("one", {
      state: temporary.path,
      persisted: ["one", "two", "three", "four", "five"],
    })
    clients.push(first)
    const second = await renderSessionTabs("three", { state: temporary.path })
    clients.push(second)
    await wait(() => second.tabs.tabs().length === 5, 2_000, "second client to load tabs")

    first.tabs.close("three")
    await first.flush()
    await wait(
      () => !second.tabs.tabs().some((tab) => tab.sessionID === "three"),
      2_000,
      "second client to observe close",
    )
    // The other client's close leaves this view in place rather than switching sessions under the user.
    expect(second.route.data).toEqual({ type: "session", sessionID: "three" })

    second.tabs.close()
    await wait(() => second.route.data.type !== "session" || second.route.data.sessionID !== "three")
    expect(second.route.data).toEqual({ type: "session", sessionID: "four" })
    expect(second.tabs.tabs().map((tab) => tab.sessionID)).toEqual(["one", "two", "four", "five"])
  } finally {
    await Promise.allSettled(clients.map((client) => client.destroy()))
  }
})

test("user prompt admissions pulse an already-busy background tab", async () => {
  const setup = await renderSessionTabs("background", { persisted: ["background"] })

  try {
    await wait(() => setup.tabs.tabs().some((tab) => tab.sessionID === "background"))
    setup.route.navigate({ type: "session", sessionID: "active" })
    await wait(() => setup.tabs.current() === "active" && setup.tabs.tabs().length === 2)

    setup.emit({
      id: "evt_context",
      created: Date.now(),
      type: "session.inbox.enqueued",
      durable: { aggregateID: "background", seq: 0, version: 1 },
      data: {
        sessionID: "background",
        inboxID: "msg_context",
        item: { type: "synthetic", payload: { text: "editor context" }, delivery: "steer" },
      },
    })
    await Bun.sleep(20)
    expect(setup.tabs.status("background").promptPulse).toBe(0)

    setup.emit(admitted("background", "msg_1"))
    await wait(() => setup.tabs.status("background").promptPulse === 1 && setup.tabs.status("background").busy)

    setup.emit(admitted("background", "msg_2"))
    await wait(() => setup.tabs.status("background").promptPulse === 2)

    setup.emit(admitted("active", "msg_3"))
    await Bun.sleep(20)
    expect(setup.tabs.status("active").promptPulse).toBe(0)
    expect(setup.tabs.status("background")).toMatchObject({ promptPulse: 2, busy: true })
  } finally {
    await setup.destroy()
  }
})

test("tracks a temporary new session tab across close and creation", async () => {
  const setup = await renderSessionTabs("first", { persisted: ["first"] })

  try {
    await wait(() => setup.tabs.current() === "first")
    setup.route.navigate({ type: "session", sessionID: "second" })
    await wait(() => setup.tabs.current() === "second" && setup.tabs.tabs().length === 2)
    setup.route.navigate({ type: "session", sessionID: "first" })
    await wait(() => setup.tabs.current() === "first")

    setup.route.navigate({ type: "home" })
    await wait(() => setup.tabs.newTab() && setup.tabs.current() === undefined)
    expect(setup.tabs.tabs().map((tab) => tab.sessionID)).toEqual(["first", "second"])
    setup.tabs.close()
    await wait(() => setup.route.data.type === "session")

    expect(setup.route.data).toEqual({ type: "session", sessionID: "first" })

    setup.route.navigate({ type: "home" })
    await wait(() => setup.tabs.newTab())
    setup.route.navigate({ type: "session", sessionID: "third" })
    expect(setup.tabs.newTab()).toBe(true)
    await wait(() => setup.tabs.current() === "third" && setup.tabs.tabs().some((tab) => tab.sessionID === "third"))

    expect(setup.tabs.newTab()).toBe(false)
    expect(setup.tabs.tabs().find((tab) => tab.sessionID === "third")?.title).toBe(NEW_SESSION_TAB_TITLE)
  } finally {
    await setup.destroy()
  }
})

test("add opens the new session tab in the resolved server launch directory", async () => {
  const launchDirectory = `${directory}/server`
  const setup = await renderSessionTabs("first", {
    launchDirectory,
    sessionDirectories: { first: `${directory}/worktree` },
  })

  try {
    await wait(() => setup.tabs.current() === "first" && setup.data.session.get("first") !== undefined)
    setup.tabs.add()
    expect(setup.route.data).toEqual({ type: "home", location: { directory: launchDirectory } })
    await wait(() => setup.tabs.newTab())
    expect(setup.tabs.tabs().map((tab) => tab.sessionID)).toEqual(["first"])
  } finally {
    await setup.destroy()
  }
})

test("add inherits the current session location when configured", async () => {
  const worktree = `${directory}/worktree`
  const setup = await renderSessionTabs("first", {
    newLocation: "inherit",
    sessionDirectories: { first: worktree },
  })

  try {
    await wait(() => setup.tabs.current() === "first" && setup.data.session.get("first") !== undefined)
    setup.tabs.add()
    expect(setup.route.data).toEqual({ type: "home", location: { directory: worktree } })
  } finally {
    await setup.destroy()
  }
})

// CP-ocp-100: plugin-route tabs live beside the saved session tabs, in this provider's memory. Their keys (plugin:<n>)
// are presentation-only: they appear in the combined strip view and nowhere a session ID is used.
//
// The routes are shaped like ISC's console pages: nested objects without ID keys, which the route store reconciles in
// place instead of replacing, so a tab that kept one of them would see another tab's values written into it.
type Setup = Awaited<ReturnType<typeof renderSessionTabs>>

function jobRoute(job: string, extra: Record<string, unknown> = {}, title = `Job ${job}`): PluginRoute {
  return {
    type: "plugin",
    id: "fixture.owner",
    name: "job",
    title,
    data: { job, ...extra, archive: false, returnRoute: { type: "session", sessionID: "first" } },
  }
}

// The route on screen, as plain data.
function shown(setup: Setup): unknown {
  return JSON.parse(JSON.stringify(setup.route.data))
}

// Opens a plugin tab, which also shows it, and returns its key.
function openJob(setup: Setup, route: PluginRoute) {
  expect(setup.tabs.openPlugin(route)).toBe(true)
  return setup.tabs.strip.current()!
}

// The plugin tabs as the strip holds them, in order: their key, title and the route each one retains.
function pluginTabs(setup: Setup) {
  return setup.tabs.strip
    .tabs()
    .flatMap((tab) =>
      "route" in tab ? [{ key: tab.sessionID, title: tab.title, route: JSON.parse(JSON.stringify(tab.route)) }] : [],
    )
}

const stripKeys = (setup: Setup) => setup.tabs.strip.tabs().map((tab) => tab.sessionID)

type SavedTabs = {
  global: { tabs: { sessionID: string; title?: string }[]; unread: Record<string, unknown> }
  cwd: Record<string, { tabs: { sessionID: string; title?: string }[]; unread: Record<string, unknown> }>
}

// Writes saved layouts before a TUI starts. Titles equal the IDs, so loading a layout changes none of it.
async function seedTabs(state: string, saved: { global: string[]; cwd: Record<string, string[]> }) {
  const file = path.join(state, "test", "tui", "tabs.json")
  const strip = (ids: string[]) => ({ tabs: ids.map((sessionID) => ({ sessionID, title: sessionID })), unread: {} })
  mkdirSync(path.dirname(file), { recursive: true })
  await Bun.write(
    file,
    JSON.stringify({
      global: strip(saved.global),
      cwd: Object.fromEntries(Object.entries(saved.cwd).map(([cwd, ids]) => [cwd, strip(ids)])),
    } satisfies SavedTabs),
  )
  return file
}

test("calibration: the route store rewrites route data it adopted when the next navigation arrives", async () => {
  const setup = await renderSessionTabs("first", { home: true })
  try {
    const kept = jobRoute("A")
    setup.route.navigate(kept)
    setup.route.navigate(jobRoute("B"))
    // The hazard the plugin tabs' three copies prevent. Without it the tests below could pass whatever the tabs do.
    expect(kept.data).toMatchObject({ job: "B" })
  } finally {
    await setup.destroy()
  }
})

test("opening and selecting same-owner plugin tabs never rewrites another tab", async () => {
  const setup = await renderSessionTabs("first", { persisted: ["first"] })
  try {
    const a = openJob(setup, jobRoute("A"))
    expect(shown(setup)).toEqual(jobRoute("A"))
    const b = openJob(setup, jobRoute("B"))
    expect(shown(setup)).toEqual(jobRoute("B"))
    expect(pluginTabs(setup)).toEqual([
      { key: a, title: "Job A", route: jobRoute("A") },
      { key: b, title: "Job B", route: jobRoute("B") },
    ])

    setup.tabs.select(a)
    expect(shown(setup)).toEqual(jobRoute("A"))
    expect(setup.tabs.strip.current()).toBe(a)
    setup.tabs.select(b)
    expect(shown(setup)).toEqual(jobRoute("B"))
    setup.tabs.select(a)
    expect(shown(setup)).toEqual(jobRoute("A"))
    expect(pluginTabs(setup).map((tab) => tab.route)).toEqual([jobRoute("A"), jobRoute("B")])
  } finally {
    await setup.destroy()
  }
})

test("opening a matching JSON destination focuses its tab and ignores a title-only change", async () => {
  const setup = await renderSessionTabs("first", { home: true })
  try {
    const a = openJob(setup, jobRoute("A"))
    openJob(setup, jobRoute("B"))
    expect(openJob(setup, jobRoute("A", {}, "Another title"))).toBe(a)
    expect(stripKeys(setup)).toHaveLength(2)
    expect(shown(setup)).toEqual(jobRoute("A"))
    // A data change, unlike a title change, is a distinct destination.
    expect(openJob(setup, jobRoute("A", { archiveView: true }))).not.toBe(a)
    expect(stripKeys(setup)).toHaveLength(3)
  } finally {
    await setup.destroy()
  }
})

test("opening from a live store proxy keeps a snapshot of it", async () => {
  const setup = await renderSessionTabs("first", { persisted: ["first"] })
  try {
    setup.route.navigate(jobRoute("X"))
    // router.current() hands a plugin the store itself, and a spread of it still holds the store's live nested data.
    const live = { ...setup.route.data, title: "Job X" } as PluginRoute
    const x = openJob(setup, live)
    openJob(setup, jobRoute("Y"))
    setup.tabs.select(x)
    expect(shown(setup)).toEqual(jobRoute("X"))
    expect(pluginTabs(setup).map((tab) => tab.route)).toEqual([jobRoute("X"), jobRoute("Y")])
  } finally {
    await setup.destroy()
  }
})

test("a job its plugin moves in place keeps the new route when the tab is left and shown again", async () => {
  const setup = await renderSessionTabs("first", { persisted: ["first"] })
  try {
    const a = openJob(setup, jobRoute("A"))
    const b = openJob(setup, jobRoute("B"))
    setup.tabs.select(a)
    const plan = () => jobRoute("A", { view: "plan" }, "Plan A")
    // The plugin's own router.navigate: same owner and name, new title and data.
    setup.route.navigate(plan())
    expect(setup.tabs.strip.current()).toBe(a)
    expect(pluginTabs(setup).map((tab) => [tab.key, tab.title])).toEqual([
      [a, "Plan A"],
      [b, "Job B"],
    ])

    setup.tabs.select(b)
    expect(shown(setup)).toEqual(jobRoute("B"))
    setup.tabs.select(a)
    expect(shown(setup)).toEqual(plan())
    expect(pluginTabs(setup).map((tab) => tab.route)).toEqual([plan(), jobRoute("B")])
  } finally {
    await setup.destroy()
  }
})

test.each(["home", "session", "plugin"] as const)(
  "leaving for %s clears the selection, so later in-place navigation rewrites no tab",
  async (leave) => {
    const setup = await renderSessionTabs("first", { persisted: ["first"] })
    try {
      const destinations: Record<typeof leave, Route> = {
        home: { type: "home" },
        session: { type: "session", sessionID: "first" },
        plugin: { type: "plugin", id: "fixture.other", name: "job", title: "Other", data: { job: "O" } },
      }
      const a = openJob(setup, jobRoute("A"))
      expect(setup.tabs.strip.current()).toBe(a)

      setup.route.navigate(destinations[leave])
      // The owner's page, entered in place and not through a tab.
      setup.route.navigate(jobRoute("C", {}, "Ordinary C"))
      expect(setup.tabs.strip.current()).toBeUndefined()
      expect(pluginTabs(setup)).toEqual([{ key: a, title: "Job A", route: jobRoute("A") }])

      setup.tabs.select(a)
      expect(shown(setup)).toEqual(jobRoute("A"))
      expect(setup.tabs.strip.current()).toBe(a)
    } finally {
      await setup.destroy()
    }
  },
)

test("openPlugin opens nothing and navigates nowhere while tabs are off", async () => {
  const setup = await renderSessionTabs("first", { tabsEnabled: false })
  try {
    const before = shown(setup)
    expect(setup.tabs.openPlugin(jobRoute("A"))).toBe(false)
    expect(shown(setup)).toEqual(before)
    expect(setup.tabs.strip.tabs()).toEqual([])

    // Control: the same call opens a tab once tabs are on.
    await setup.setTabsEnabled(true)
    expect(setup.tabs.openPlugin(jobRoute("A"))).toBe(true)
    expect(shown(setup)).toEqual(jobRoute("A"))
    expect(pluginTabs(setup)).toHaveLength(1)
  } finally {
    await setup.destroy()
  }
})

test("native selection, cycling and close treat plugin tabs as the tabs after the sessions", async () => {
  const setup = await renderSessionTabs("first", { persisted: ["first", "second"] })
  try {
    const a = openJob(setup, jobRoute("A"))
    const b = openJob(setup, jobRoute("B"))
    const c = openJob(setup, jobRoute("C"))
    const order = ["first", "second", a, b, c]
    expect(stripKeys(setup)).toEqual(order)

    // The session-only reads stay session-only, and a plugin tab has no session status.
    expect(setup.tabs.tabs().map((tab) => tab.sessionID)).toEqual(["first", "second"])
    expect(setup.tabs.current()).toBeUndefined()
    const idle = { unread: undefined, promptPulse: 0, attention: false, busy: false, renaming: false } as const
    expect(setup.tabs.status(a)).toEqual(idle)
    expect(setup.tabs.strip.status(c)).toEqual(idle)

    // Numbered selection counts across both groups; a number past the last tab selects nothing.
    order.forEach((key, index) => {
      setup.tabs.selectIndex(index)
      expect(setup.tabs.strip.current()).toBe(key)
    })
    setup.tabs.selectIndex(order.length)
    expect(setup.tabs.strip.current()).toBe(c)

    // Cycling walks the same order and wraps at both ends.
    setup.tabs.cycle(1)
    expect(setup.tabs.strip.current()).toBe("first")
    setup.tabs.cycle(-1)
    expect(setup.tabs.strip.current()).toBe(c)
    setup.tabs.cycle(-1)
    expect(setup.tabs.strip.current()).toBe(b)

    // Closing the tab on screen selects its next neighbour; closing one in the background selects nothing.
    setup.tabs.strip.close()
    expect(stripKeys(setup)).toEqual(["first", "second", a, c])
    expect(setup.tabs.strip.current()).toBe(c)
    setup.tabs.strip.close(a)
    expect(stripKeys(setup)).toEqual(["first", "second", c])
    expect(setup.tabs.strip.current()).toBe(c)
    // The last tab has no next neighbour, so the previous one takes over: here the session tab before it.
    setup.tabs.strip.close()
    expect(stripKeys(setup)).toEqual(["first", "second"])
    expect(setup.tabs.strip.current()).toBe("second")
    expect(shown(setup)).toEqual({ type: "session", sessionID: "second" })

    // Plugin tabs are not closed-tab history: nothing to list or reopen, where a session tab is both.
    expect(setup.tabs.recentlyClosed()).toEqual([])
    setup.tabs.reopen()
    expect(shown(setup)).toEqual({ type: "session", sessionID: "second" })
    setup.tabs.close("first")
    await wait(() => setup.tabs.recentlyClosed().length === 1)
    expect(setup.tabs.recentlyClosed().map((tab) => tab.sessionID)).toEqual(["first"])
  } finally {
    await setup.destroy()
  }
})

test("moving keeps session tabs and plugin tabs in their own groups", async () => {
  const setup = await renderSessionTabs("first", { persisted: ["first", "second"] })
  try {
    const a = openJob(setup, jobRoute("A"))
    const b = openJob(setup, jobRoute("B"))
    const c = openJob(setup, jobRoute("C"))

    // Plugin tabs move among themselves: an index inside the session group lands on the first plugin slot.
    setup.tabs.move(c, 0)
    expect(stripKeys(setup)).toEqual(["first", "second", c, a, b])
    setup.tabs.move(c, 99)
    expect(stripKeys(setup)).toEqual(["first", "second", a, b, c])
    setup.tabs.move(a, 3)
    expect(stripKeys(setup)).toEqual(["first", "second", b, a, c])

    // Session tabs move among themselves, in the saved list, and the plugin tabs stay after them.
    setup.tabs.move("first", 99)
    await wait(
      () =>
        setup.tabs
          .tabs()
          .map((tab) => tab.sessionID)
          .join() === "second,first",
    )
    expect(stripKeys(setup)).toEqual(["second", "first", b, a, c])
    await setup.flush()
    const stored = await Bun.file(path.join(setup.state, "test", "tui", "tabs.json")).json()
    expect(stored.cwd[directory].tabs.map((tab: { sessionID: string }) => tab.sessionID)).toEqual(["second", "first"])
    expect(JSON.stringify(stored)).not.toContain("plugin:")

    // What the strips use to keep a drag inside the group of the tab dragged.
    expect(setup.tabs.strip.clamp(b, 0)).toBe(2)
    expect(setup.tabs.strip.clamp(b, 4)).toBe(4)
    expect(setup.tabs.strip.clamp("second", 99)).toBe(1)
    expect(setup.tabs.strip.clamp("second", 0)).toBe(0)
  } finally {
    await setup.destroy()
  }
})

test("plugin tabs never reach session APIs, saved tabs or closed-tab history", async () => {
  const setup = await renderSessionTabs("first", { home: true })
  try {
    const file = path.join(setup.state, "test", "tui", "tabs.json")
    const a = openJob(setup, jobRoute("A"))
    const b = openJob(setup, jobRoute("B"))
    setup.tabs.cycle(1)
    setup.tabs.selectIndex(0)
    setup.tabs.move(b, 0)
    setup.tabs.select(b)
    setup.tabs.status(a)
    setup.tabs.close(a)
    // The last tab, on screen, closes to home.
    setup.tabs.close()
    expect(shown(setup)).toEqual({ type: "home" })
    expect(stripKeys(setup)).toEqual([])
    await setup.flush()
    await Bun.sleep(100)

    expect(await Bun.file(file).exists()).toBe(false)
    // No request carries a plugin tab's key, raw or encoded. (The fixture's own connect-time reads of the active
    // sessions are not about tabs.)
    const named = (request: string) =>
      [a, b].some((key) => request.includes(key) || request.includes(encodeURIComponent(key))) ||
      /plugin(:|%3A)/i.test(request)
    expect(setup.requests.filter(named)).toEqual([])
    expect(setup.tabs.recentlyClosed()).toEqual([])

    // Control: a session route reaches both the saved file and the session API, so the reads above could have seen it.
    setup.route.navigate({ type: "session", sessionID: "first" })
    await wait(async () => await Bun.file(file).exists())
    await wait(() => setup.requests.some((request) => request.includes("/api/session/first")))
    await setup.flush()
    const stored = await Bun.file(file).json()
    expect(stored.cwd[directory].tabs.map((tab: { sessionID: string }) => tab.sessionID)).toEqual(["first"])
    expect(JSON.stringify(stored)).not.toContain("plugin:")
  } finally {
    await setup.destroy()
  }
})

test("plugin tabs live in one provider's memory; another on the same storage never sees them", async () => {
  await using temporary = await tmpdir()
  const clients: Setup[] = []
  try {
    const first = await renderSessionTabs("shared", { state: temporary.path })
    clients.push(first)
    const second = await renderSessionTabs("shared", { state: temporary.path })
    clients.push(second)
    await wait(() => first.tabs.tabs().length === 1 && second.tabs.tabs().length === 1)

    const a = openJob(first, jobRoute("A"))
    expect(stripKeys(first)).toEqual(["shared", a])
    // Control: a session tab the first saved reaches the second through the same storage.
    first.tabs.open("extra")
    await wait(() => second.tabs.tabs().some((tab) => tab.sessionID === "extra"), 2_000, "second client to see the tab")
    expect(pluginTabs(second)).toEqual([])
    expect(stripKeys(second)).toEqual(["shared", "extra"])
    expect(second.route.data.type).toBe("session")

    await first.flush()
    expect(await Bun.file(path.join(temporary.path, "test", "tui", "tabs.json")).text()).not.toContain(a)
  } finally {
    await Promise.allSettled(clients.map((client) => client.destroy()))
  }
})

test("scopes copies every saved strip, follows an external writer and reads without writing", async () => {
  await using temporary = await tmpdir()
  const foreign = "/tmp/opencode/other-worktree"
  const added = "/tmp/opencode/added-worktree"
  const saved = {
    global: ["ses_global_a", "ses_global_b"],
    cwd: { [foreign]: ["ses_foreign"], [directory]: ["first"] },
  }
  const file = await seedTabs(temporary.path, saved)
  const seeded = await Bun.file(file).text()
  const setup = await renderSessionTabs("first", { state: temporary.path, home: true })
  let external: ReturnType<typeof createStorage> | undefined
  try {
    // Every stored strip: the global one, another directory's and the selected scope's own.
    expect(setup.tabs.scopes()).toEqual(saved)
    await wait(() => setup.data.session.get("first") !== undefined)

    // The result is a copy: nothing done to it reaches the store, and every read is a new one.
    const read = setup.tabs.scopes() as { global: string[]; cwd: Record<string, string[]> }
    expect(read.global).not.toBe(setup.tabs.scopes().global)
    read.global.push("mutated")
    read.cwd[foreign]!.push("mutated")
    delete read.cwd[directory]
    read.cwd[added] = ["mutated"]
    expect(setup.tabs.scopes()).toEqual(saved)

    // Reading neither writes the layout nor loads the sessions of scopes this TUI does not show.
    await setup.flush()
    await Bun.sleep(100)
    expect(await Bun.file(file).text()).toBe(seeded)
    expect(setup.requests.filter((request) => /ses_global|ses_foreign/.test(request))).toEqual([])

    // A writer in another process saves through the same storage; the TUI's watcher brings it in.
    external = createStorage(temporary.path, "test")
    const [, update] = external.storage.store<SavedTabs>("tabs", {
      initial: { global: { tabs: [], unread: {} }, cwd: {} },
      key: "sessionID",
    })
    await update((draft) => {
      draft.global.tabs.push({ sessionID: "ses_global_c" })
      draft.cwd[added] = { tabs: [{ sessionID: "ses_added" }], unread: {} }
    })
    const updated = {
      global: [...saved.global, "ses_global_c"],
      cwd: { ...saved.cwd, [added]: ["ses_added"] },
    }
    await wait(() => setup.tabs.scopes().global.includes("ses_global_c"), 2_000, "the external write")
    expect(setup.tabs.scopes()).toEqual(updated)

    // Control: a session route does write, and the file and the read both show it, so they could have shown a write above.
    setup.route.navigate({ type: "session", sessionID: "fresh" })
    await wait(() => setup.tabs.scopes().cwd[directory]?.includes("fresh") === true, 2_000, "the admission")
    await setup.flush()
    expect(await Bun.file(file).text()).not.toBe(seeded)
    const admitted = { ...updated, cwd: { ...updated.cwd, [directory]: ["first", "fresh"] } }
    expect(setup.tabs.scopes()).toEqual(admitted)

    // Saved layout is readable whether or not tabs are shown.
    await setup.setTabsEnabled(false)
    expect(setup.tabs.scopes()).toEqual(admitted)
  } finally {
    external?.close()
    await setup.destroy()
  }
})

// Removal and the neighbour's selection must happen in one batch: CP-ocp-100 review of close.
// The strip is shown only while a tab is selected, so a moment with none would hide it and rebuild it.
test("closing the shown plugin tab hands the selection straight to its next neighbour", async () => {
  const setup = await renderSessionTabs("first", { home: true })
  let stop: (() => void) | undefined
  try {
    const a = openJob(setup, jobRoute("A"))
    const b = openJob(setup, jobRoute("B"))
    setup.tabs.select(a)
    const seen: Array<string | undefined> = []
    createRoot((dispose) => {
      stop = dispose
      // A synchronous observer, as the strip's own bindings are: it sees every value the selection takes.
      createComputed(() => {
        seen.push(setup.tabs.strip.current())
      })
    })
    expect(seen).toEqual([a])

    setup.tabs.close()
    expect(setup.tabs.strip.current()).toBe(b)
    expect(seen).toEqual([a, b])
  } finally {
    stop?.()
    await setup.destroy()
  }
})

// ACF: the user's own close of the last tab still saves an empty layout; the guard only refuses to write over a
// layout file it cannot read.
test("closing the last tab saves an empty layout and keeps the closed layout aside", async () => {
  const setup = await renderSessionTabs("first", { persisted: ["first"] })
  try {
    await wait(() => setup.tabs.tabs().length === 1)
    setup.tabs.close("first")
    await wait(() => setup.tabs.tabs().length === 0)
    await setup.flush()
    const saved = await Bun.file(path.join(setup.state, "test", "tui", "tabs.json")).json()
    expect(saved.cwd[directory].tabs).toEqual([])
    const kept = await Bun.file(path.join(setup.state, "test", "tui", "tabs.last-good.json")).json()
    expect(kept.cwd[directory].tabs.map((tab: { sessionID: string }) => tab.sessionID)).toEqual(["first"])
  } finally {
    await setup.destroy()
  }
})

test.each([
  [
    "that cannot be parsed",
    '{"global": {"tabs": [], "unread": {}}, "cwd": {"/elsewhere": {"tabs": [{"sessionID": "ses_a"',
  ],
  ["with folder scopes in a list", '{"global": {"tabs": [], "unread": {}}, "cwd": [{"tabs": []}]}'],
  ["with an empty tab entry", '{"global": {"tabs": [null], "unread": {}}, "cwd": {}}'],
  ["with a tab naming no session", '{"global": {"tabs": [{"title": "x"}], "unread": {}}, "cwd": {}}'],
])("a saved layout %s is not written over when a tab opens", async (_, bytes) => {
  await using temporary = await tmpdir()
  const file = path.join(temporary.path, "test", "tui", "tabs.json")
  mkdirSync(path.dirname(file), { recursive: true })
  await Bun.write(file, bytes)
  const setup = await renderSessionTabs("first", { state: temporary.path })
  try {
    await wait(() => setup.tabs.tabs().some((tab) => tab.sessionID === "first"))
    await setup.flush().catch(() => undefined)
    expect(await Bun.file(file).text()).toBe(bytes)
  } finally {
    await setup.destroy().catch(() => undefined)
  }
})
