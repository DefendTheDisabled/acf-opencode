import { afterEach, expect, spyOn, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { Effect, FileSystem } from "effect"
import { EmbeddedTerminalRenderable, InputRenderable, TextareaRenderable, type Renderable } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import { Global } from "@opencode/util/global"
import type { Config } from "../../../src/config"
import { createAppFixture } from "../../fixture/app"
import { createEventStream, createFetch, json, type FetchHandler } from "../../fixture/tui-client"
import { tmpdir } from "../../fixture/fixture"

// ACF CP-ocp-101: the Session Tree window is the one place for subagents, shell commands and terminals. It replaces
// upstream's bottom panel; Shell and Terminals are its views beside the tree.

const ids = {
  root: "ses_root0000AAAAAAAA",
  review: "ses_review00BBBBBBBB",
  draft: "ses_draft000CCCCCCCC",
  other: "ses_other000FFFFFFFF",
  lone: "ses_lone0000GGGGGGGG",
}
// The family's location. The session view's own location load reads its commands too.
const home = "/tmp/opencode"
// Another location: a command there arrives as a live event, or, when a family session works there (`remote`), is read
// only by the window's (and the footer's) load of the family's locations.
const elsewhere = "/tmp/opencode/elsewhere"

function info(id: string, title: string, created: number, parentID?: string) {
  return {
    id,
    title,
    parentID,
    agent: parentID ? "general" : undefined,
    projectID: "proj_test",
    location: { directory: home },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created, updated: created },
  }
}

const family = [
  info(ids.root, "Root work", 1),
  info(ids.review, "Review caching plan", 10, ids.root),
  info(ids.draft, "Draft test plan", 20, ids.root),
]
const others = [info(ids.other, "Other work", 2), info(ids.lone, "Lone work", 3)]

function shell(id: string, command: string, sessionID: string, started: number, directory = home) {
  return {
    id,
    status: "running",
    command,
    cwd: directory,
    shell: "/bin/sh",
    file: `/tmp/${id}`,
    metadata: { sessionID },
    time: { started },
  }
}

function pty(id: string, sessionID: string, title: string) {
  return {
    id,
    sessionID,
    title,
    command: "/bin/sh",
    args: [],
    cwd: home,
    status: "running",
    pid: 1,
    foregroundProcess: title,
    size: { cols: 48, rows: 24 },
    output: { head: 0, tail: 0 },
  }
}

const form = {
  id: "frm_window_fixture",
  sessionID: ids.root,
  title: "Window form fixture",
  fields: [
    {
      key: "target",
      type: "string",
      title: "Target",
      options: [{ value: "staging", label: "Staging" }],
      custom: true,
      default: "answer",
    },
  ],
}

/** A fake backend for the family: subagents, running commands in two locations, and terminals per session. */
function backend(
  options: {
    terminals?: boolean
    refuse?: () => boolean
    remote?: boolean
    unreadable?: boolean
    exited?: boolean
  } = {},
) {
  const sessions = family.map((item) =>
    options.remote && item.id === ids.review ? { ...item, location: { directory: elsewhere } } : item,
  )
  const lint = shell("sh_lint", "pnpm lint", ids.review, 3, elsewhere)
  const requests = {
    removed: [] as URL[],
    output: [] as string[],
    created: [] as string[],
    shown: [] as string[],
    form: [] as unknown[],
    permission: [] as unknown[],
    interrupted: [] as string[],
  }
  const shells = [shell("sh_dev", "bun run dev", ids.root, 1), shell("sh_watch", "bun test --watch", ids.draft, 2)]
  const terminals: Record<string, ReturnType<typeof pty>[]> = {
    [ids.root]: [
      { ...pty("pty_root", ids.root, "pwsh"), ...(options.exited ? { status: "exited", exitCode: 0 } : {}) },
    ],
    [ids.lone]: [pty("pty_lone", ids.lone, "htop")],
  }
  const handler: FetchHandler = async (url, request) => {
    if (url.pathname === "/api/info" && options.terminals === false)
      return json({ version: "test", pid: 0, urls: [], paths: { tmp: "/tmp" }, capabilities: { persistentPty: false } })
    if (url.pathname === "/api/session") {
      const parent = url.searchParams.get("parentID")
      return json({
        data: sessions.filter((item) => (item.parentID ?? null) === (parent === "null" ? null : parent)),
        cursor: {},
      })
    }
    if (url.pathname === "/api/session/active") return json({ data: { [ids.draft]: { type: "running" } } })
    if (url.pathname === "/api/shell") {
      const at = url.searchParams.get("location[directory]")
      if (options.unreadable && at === elsewhere) return json({ message: "unavailable" }, { status: 500 })
      return json({
        location: { directory: at ?? "/tmp/opencode/packages/tui", project: { id: "proj_test", directory: home } },
        data: at === home ? shells : options.remote && at === elsewhere ? [lint] : [],
      })
    }
    const command = url.pathname.match(/^\/api\/shell\/([^/]+)(\/output)?$/)
    if (command) {
      const found = [...shells, lint].find((item) => item.id === command[1])
      if (request.method === "DELETE") {
        requests.removed.push(url)
        if (options.refuse?.()) return json({ message: "refused" }, { status: 500 })
        return new Response(null, { status: 204 })
      }
      if (!found) return json({ message: "missing" }, { status: 404 })
      if (!command[2]) return json({ data: found })
      requests.output.push(found.id)
      const text = `output of ${found.command}`
      const cursor = Number(url.searchParams.get("cursor") ?? 0)
      return json({ data: { output: cursor >= text.length ? "" : text, cursor: text.length, size: text.length } })
    }
    // A shown terminal's pane reads its screen (recorded in `shown`); there is no socket here, so its connection is
    // refused and it shows no live output, which is not tested.
    const screen = url.pathname.match(
      /^\/api\/experimental\/persistent-pty\/([^/]+)\/(snapshot|connect-token|connect)$/,
    )
    if (screen) {
      const found = Object.values(terminals)
        .flat()
        .find((item) => item.id === screen[1])
      if (!found || screen[2] === "connect") return json({ message: "missing" }, { status: 404 })
      if (screen[2] === "connect-token") return json({ data: { ticket: "fixture" } })
      requests.shown.push(found.id)
      return json({ data: { info: found, text: "", checkpoint: "", cursor: { x: 0, y: 0 } } })
    }
    const terminal = url.pathname.match(/^\/api\/experimental\/session\/([^/]+)\/terminal$/)?.[1]
    if (terminal) {
      if (request.method === "POST") {
        requests.created.push(terminal)
        const next = pty(`pty_new_${requests.created.length}`, terminal, "zsh")
        terminals[terminal] = [...(terminals[terminal] ?? []), next]
        return json({ data: next })
      }
      return json({ data: terminals[terminal] ?? [] })
    }
    if (url.pathname === `/api/session/${ids.root}/form/${form.id}/reply`) {
      requests.form.push(await request.json())
      return new Response(null, { status: 204 })
    }
    if (url.pathname.startsWith(`/api/session/${ids.root}/permission/`)) {
      requests.permission.push(await request.json())
      return new Response(null, { status: 204 })
    }
    if (/^\/api\/session\/[^/]+\/interrupt$/.test(url.pathname)) {
      requests.interrupted.push(url.pathname)
      return new Response(null, { status: 204 })
    }
    const id = url.pathname.match(/^\/api\/session\/([^/]+)$/)?.[1]
    const found = [...sessions, ...others].find((item) => item.id === id)
    if (found) return json({ data: found })
    if (/^\/api\/session\/[^/]+\/message$/.test(url.pathname)) return json({ data: [], cursor: {} })
    if (/^\/api\/session\/[^/]+\/(inbox|permission|form)$/.test(url.pathname)) return json({ data: [] })
    return undefined
  }
  return { handler, requests }
}

const config: Config.Info = {
  animations: false,
  keybinds: { "session.copy.id": "ctrl+y", "session.tree": "<leader>s", "session.shells": "f5" },
}
// A cli.json written before CP-ocp-101 may still select upstream's panel; it is ignored.
const stale = { ...config, session: { subagents: "panel" } } as unknown as Config.Info

const disposers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
})

async function open(
  sessionID: string,
  options: {
    config?: Config.Info
    terminals?: boolean
    refuse?: () => boolean
    remote?: boolean
    unreadable?: boolean
    exited?: boolean
    width?: number
    height?: number
    tabs?: string[]
  } = {},
) {
  const fake = backend(options)
  const state = await tmpdir()
  if (options.tabs) {
    const file = path.join(state.path, "test", "tui", "tabs.json")
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(
      file,
      JSON.stringify({ global: { tabs: options.tabs.map((id) => ({ sessionID: id })), unread: {} }, cwd: {} }),
    )
  }
  const app = await createAppFixture({
    width: options.width ?? 120,
    height: options.height ?? 40,
    state: state.path,
    config: options.config ?? config,
    args: { sessionID },
    fetch: fake.handler,
  })
  const copy = spyOn(app.renderer, "copyToClipboardOSC52").mockReturnValue(true)
  disposers.push(async () => {
    copy.mockRestore()
    await app[Symbol.asyncDispose]()
    await state[Symbol.asyncDispose]()
  })
  await app.ready
  return { app, copy, requests: fake.requests }
}

type App = Awaited<ReturnType<typeof open>>["app"]

const viewRow = (frame: string) =>
  frame.split("\n").find((line) => line.includes("Sessions   User Activity   Shell")) ?? ""
const closed = (app: App) =>
  app
    .waitForFrame((frame) => !frame.includes("Sessions   User Activity   Shell"))
    .catch((error) => {
      throw new Error(`${error}\n${app.captureCharFrame()}`)
    })
async function clickText(app: App, text: string, line?: (row: string) => boolean) {
  const rows = app.captureCharFrame().split("\n")
  const y = rows.findIndex((row) => row.includes(text) && (line?.(row) ?? true))
  if (y < 0) throw new Error(`"${text}" is not on screen`)
  await app.mockMouse.click(rows[y]!.indexOf(text) + 1, y)
}
const leader = (app: App, key: () => void) => {
  app.mockInput.pressKey("x", { ctrl: true })
  key()
}

test("each way in opens its view; the root footer counts the family's commands and the session's terminals", async () => {
  const { app } = await open(ids.root, { config: stale })
  // The family's two commands (the root's and a subagent's), not only the root's own; the root's one terminal.
  const footer = await app.waitForFrame((frame) => frame.includes("1 session · 2 shells · 1 terminal"))
  expect(footer).not.toContain("Subagents")

  // The tree's rows end in a short session ID; Shell's rows (which also name sessions) do not.
  const treeRows = (frame: string) => frame.includes("Draft test plan") && frame.includes(ids.draft.slice(-8))
  app.mockInput.pressArrow("down")
  const tree = await app.waitForFrame((frame) => treeRows(frame) && frame.includes("Terminals 1"))
  expect(viewRow(tree)).toMatch(/Sessions {3}User Activity {3}Shell 2 {3}Terminals 1/)
  app.mockInput.pressEscape()
  await closed(app)

  leader(app, () => app.mockInput.pressKey("s"))
  await app.waitForFrame((frame) => treeRows(frame) && frame.includes("Shell 2"))
  app.mockInput.pressEscape()
  await closed(app)

  app.mockInput.pressKey("F5")
  const shells = await app.waitForFrame(
    (frame) => frame.includes("bun test --watch") && frame.includes("Sessions   User Activity   Shell"),
  )
  expect(shells).toContain("bun run dev")
  // Shell rows, not the tree's (which end in a short session ID).
  expect(shells).not.toContain("ses_…")
  app.mockInput.pressEscape()
  await closed(app)

  leader(app, () => app.mockInput.pressArrow("down"))
  const terminals = await app.waitForFrame((frame) => frame.includes("+ New terminal"))
  expect(terminals).toContain("pwsh")
  // No bottom panel: the window is the only list of these, never a tab strip over the prompt.
  expect(terminals).not.toContain("Subagents")
  app.mockInput.pressEscape()
  await closed(app)

  await clickText(app, "2 shells")
  await app.waitForFrame(
    (frame) => frame.includes("bun test --watch") && frame.includes("Sessions   User Activity   Shell"),
  )
  app.mockInput.pressEscape()
  await closed(app)
  await clickText(app, "1 terminal")
  await app.waitForFrame((frame) => frame.includes("+ New terminal"))
  app.mockInput.pressEscape()
  await closed(app)
  await clickText(app, "1 session")
  await app.waitForFrame((frame) => treeRows(frame) && frame.includes("Sessions   User Activity   Shell"))
})

test("Tab and Shift+Tab cycle the views and wrap; a click on a view's name shows it", async () => {
  const { app } = await open(ids.root)
  await app.waitForFrame((frame) => frame.includes("2 shells"))
  app.mockInput.pressArrow("down")
  await app.waitForFrame((frame) => frame.includes("Draft test plan"))
  // CP-ocp-125: User Activity is second; the fixture's service has it off.
  app.mockInput.pressTab()
  await app.waitForFrame((frame) => frame.includes("User Activity is off"))
  app.mockInput.pressTab()
  await app.waitForFrame((frame) => frame.includes("bun run dev"))
  app.mockInput.pressTab()
  await app.waitForFrame((frame) => frame.includes("+ New terminal"))
  app.mockInput.pressTab()
  await app.waitForFrame((frame) => frame.includes("Draft test plan"))
  app.mockInput.pressTab({ shift: true })
  await app.waitForFrame((frame) => frame.includes("+ New terminal"))
  await clickText(app, "Shell 2", (row) => row.includes("Sessions   User Activity   Shell"))
  await app.waitForFrame((frame) => frame.includes("bun run dev"))
  await clickText(app, "Sessions", (row) => row.includes("Shell 2"))
  await app.waitForFrame((frame) => frame.includes("Draft test plan"))
})

test("without persistent terminals the window has no Terminals view and the footer counts none", async () => {
  const { app } = await open(ids.root, { terminals: false })
  const footer = await app.waitForFrame((frame) => frame.includes("2 shells"))
  expect(footer).not.toContain("terminal")
  app.mockInput.pressArrow("down")
  const tree = await app.waitForFrame((frame) => frame.includes("Draft test plan"))
  expect(viewRow(tree)).not.toContain("Terminals")
  app.mockInput.pressTab()
  await app.waitForFrame((frame) => frame.includes("User Activity is off"))
  app.mockInput.pressTab()
  await app.waitForFrame((frame) => frame.includes("bun run dev"))
  // Shell wraps to the tree.
  app.mockInput.pressTab()
  await app.waitForFrame((frame) => frame.includes("Draft test plan"))
})

test("Shell lists the family's commands from every location, newest first, each with the session that started it", async () => {
  const { app } = await open(ids.root)
  await app.waitForFrame((frame) => frame.includes("2 shells"))
  // A subagent's command in a location no family session names, announced only as an event.
  app.events.emit({
    id: "evt_shell_elsewhere",
    created: 0,
    type: "shell.created",
    location: { directory: elsewhere },
    data: { info: shell("sh_lint", "pnpm lint", ids.review, 3, elsewhere) },
  } as never)
  await app.waitForFrame((frame) => frame.includes("3 shells"))
  app.mockInput.pressKey("F5")
  const frame = await app.waitForFrame((frame) => frame.includes("pnpm lint") && frame.includes("bun run dev"))
  const rows = frame.split("\n").filter((line) => /pnpm lint|bun test --watch|bun run dev/.test(line))
  expect(rows.map((line) => line.match(/pnpm lint|bun test --watch|bun run dev/)![0])).toEqual([
    "pnpm lint",
    "bun test --watch",
    "bun run dev",
  ])
  expect(rows[0]).toContain("General: Review caching plan")
  expect(rows[1]).toContain("General: Draft test plan")
  expect(rows[2]).toContain("Root work")
})

test("in a narrow window a command keeps its room; the session's label gives way", async () => {
  const { app } = await open(ids.root, { width: 60 })
  await app.waitForFrame((frame) => frame.includes("2 shells"))
  app.mockInput.pressKey("F5")
  const frame = await app.waitForFrame((frame) => frame.includes("Shell 2") && frame.includes("bun run dev"))
  const row = frame.split("\n").find((line) => line.includes("bun test")) ?? ""
  expect(row).toContain("bun test --watch")
  expect(row).toContain("General: Dra")
  expect(row).not.toContain("General: Draft test plan")
})

test("the Shell selection follows its command when a newer one arrives; Ctrl+D stops the one chosen", async () => {
  const { app, requests } = await open(ids.root)
  await app.waitForFrame((frame) => frame.includes("2 shells"))
  app.mockInput.pressKey("F5")
  await app.waitForFrame((frame) => frame.includes("bun run dev"))
  // The older command, second of two; the newer one arrives above it.
  app.mockInput.pressArrow("down")
  await app.renderOnce()
  app.events.emit({
    id: "evt_shell_newer",
    created: 0,
    type: "shell.created",
    location: { directory: home },
    data: { info: shell("sh_newer", "bun run lint --watch", ids.root, 9) },
  } as never)
  await app.waitForFrame((frame) => frame.includes("bun run lint --watch"))
  app.mockInput.pressKey("d", { ctrl: true })
  await app.waitFor(() => requests.removed.length === 1)
  expect(requests.removed[0]!.pathname).toBe("/api/shell/sh_dev")
})

test("Shell keeps its selected command across a visit to another view", async () => {
  const { app } = await open(ids.root)
  await app.waitForFrame((frame) => frame.includes("2 shells"))
  app.mockInput.pressKey("F5")
  await app.waitForFrame((frame) => frame.includes("bun run dev"))
  app.mockInput.pressArrow("down")
  await app.renderOnce()
  app.mockInput.pressTab()
  await app.waitForFrame((frame) => frame.includes("+ New terminal"))
  app.mockInput.pressTab({ shift: true })
  await app.waitForFrame((frame) => frame.includes("bun run dev") && !frame.includes("+ New terminal"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("output of bun run dev"))
})

test("Shell says when a family location's commands could not be read", async () => {
  const { app } = await open(ids.root, { remote: true, unreadable: true })
  await app.waitForFrame((frame) => frame.includes("2 shells"))
  app.mockInput.pressKey("F5")
  const frame = await app.waitForFrame((frame) => frame.includes("could not be read"))
  expect(frame).toContain("bun run dev")
  expect(frame).not.toContain("pnpm lint")
})

test("a subagent working in another location has its commands read from there", async () => {
  // Review works in `elsewhere`, and nothing announces its command: only the load of the family's locations finds it.
  const { app } = await open(ids.root, { remote: true })
  await app.waitForFrame((frame) => /[23] shells/.test(frame))
  app.mockInput.pressKey("F5")
  const frame = await app.waitForFrame((frame) => frame.includes("pnpm lint") && frame.includes("bun run dev"))
  expect(frame.split("\n").find((line) => line.includes("pnpm lint"))).toContain("General: Review caching plan")
  expect(viewRow(frame)).toContain("Shell 3")
})

test("Enter opens a command's output in the window; Esc, Ctrl+C and the viewer's esc each return to Shell on it", async () => {
  const { app, requests } = await open(ids.root)
  await app.waitForFrame((frame) => frame.includes("2 shells"))
  app.mockInput.pressKey("F5")
  await app.waitForFrame((frame) => frame.includes("bun run dev"))
  // The second row, so a list that forgot its row would reopen the first.
  app.mockInput.pressArrow("down")
  const back = [
    () => app.mockInput.pressEscape(),
    () => app.mockInput.pressKey("c", { ctrl: true }),
    () => clickText(app, "esc", (row) => row.includes("Shell output")),
  ]
  for (const leave of back) {
    app.mockInput.pressEnter()
    await app.waitForFrame((frame) => frame.includes("Shell output") && frame.includes("output of bun run dev"))
    await leave()
    const list = await app.waitForFrame(
      (frame) => !frame.includes("Shell output") && frame.includes("bun test --watch"),
    )
    expect(viewRow(list)).toContain("Shell 2")
  }
  expect(new Set(requests.output)).toEqual(new Set(["sh_dev"]))
})

test("Ctrl+D stops the selected command in its own location; a refused stop says so", async () => {
  let refuse = false
  const { app, requests } = await open(ids.root, { refuse: () => refuse })
  await app.waitForFrame((frame) => frame.includes("2 shells"))
  app.events.emit({
    id: "evt_shell_elsewhere",
    created: 0,
    type: "shell.created",
    location: { directory: elsewhere },
    data: { info: shell("sh_lint", "pnpm lint", ids.review, 3, elsewhere) },
  } as never)
  await app.waitForFrame((frame) => frame.includes("3 shells"))
  app.mockInput.pressKey("F5")
  await app.waitForFrame((frame) => frame.includes("pnpm lint"))
  app.mockInput.pressKey("d", { ctrl: true })
  await app.waitFor(() => requests.removed.length === 1)
  expect(requests.removed[0]!.pathname).toBe("/api/shell/sh_lint")
  expect(requests.removed[0]!.searchParams.get("location[directory]")).toBe(elsewhere)
  refuse = true
  app.mockInput.pressArrow("down")
  app.mockInput.pressKey("d", { ctrl: true })
  await app.waitFor(() => requests.removed.length === 2)
  expect(requests.removed[1]!.searchParams.get("location[directory]")).toBe(home)
  // ACF CP-ocp-122: the action and its failure say "interrupt".
  await app.waitForFrame((frame) => frame.includes("Interrupt failed"))
})

test("under ACF's keys Shell stops a command on the tree's stop key, and upstream's kill key does nothing there", async () => {
  // ACF's cli.json moves the tree's stop (and the prompt's interrupt) to Ctrl+X K; upstream's kill keeps Ctrl+D.
  const acf: Config.Info = {
    ...config,
    keybinds: { ...config.keybinds, "session.interrupt": "<leader>k", "session.tree.interrupt": "<leader>k" },
  }
  const { app, requests } = await open(ids.root, { config: acf })
  await app.waitForFrame((frame) => frame.includes("2 shells"))
  app.mockInput.pressKey("F5")
  const shell = await app.waitForFrame((frame) => frame.includes("bun run dev") && frame.includes("interrupt ctrl+x k"))
  expect(shell).not.toContain("kill")
  app.mockInput.pressKey("d", { ctrl: true })
  await app.renderOnce()
  leader(app, () => app.mockInput.pressKey("k"))
  await app.waitFor(() => requests.removed.length >= 1)
  // The newest command is first. Ctrl+D's request, had it sent one, would have come first.
  expect(requests.removed.map((url) => url.pathname)).toEqual(["/api/shell/sh_watch"])
  expect(requests.interrupted).toEqual([])
  expect(viewRow(app.captureCharFrame())).toContain("Shell 2")
})

test("the tree keeps its selected row across a visit to another view; the copy key copies only in the tree", async () => {
  const { app, copy } = await open(ids.root)
  await app.waitForFrame((frame) => frame.includes("2 shells"))
  app.mockInput.pressArrow("down")
  await app.waitForFrame((frame) => frame.includes("Draft test plan"))
  // It opens on the running branch (Draft). Move to idle Review below it (a lone idle branch is not folded): neither
  // the start row nor the session on screen (which the route's own copy command would copy).
  app.mockInput.pressArrow("down")
  await app.renderOnce()
  app.mockInput.pressKey("y", { ctrl: true })
  await app.waitFor(() => copy.mock.calls.length === 1)
  expect(copy.mock.calls[0]?.[0]).toBe(ids.review)
  // CP-ocp-125: the view after the tree is User Activity, off in this fixture.
  app.mockInput.pressTab()
  await app.waitForFrame((frame) => frame.includes("User Activity is off"))
  app.mockInput.pressKey("y", { ctrl: true })
  await app.renderOnce()
  await Bun.sleep(50)
  expect(copy.mock.calls).toHaveLength(1)
  expect(viewRow(app.captureCharFrame())).toContain("Shell 2")
  app.mockInput.pressTab({ shift: true })
  await app.waitForFrame((frame) => frame.includes("Draft test plan"))
  app.mockInput.pressKey("y", { ctrl: true })
  await app.waitFor(() => copy.mock.calls.length === 2)
  expect(copy.mock.calls[1]?.[0]).toBe(ids.review)
})

test("a question that arrives under the window waits: the window keeps its keys, then the question takes them", async () => {
  const { app, requests } = await open(ids.root)
  await app.waitForFrame((frame) => frame.includes("2 shells"))
  app.mockInput.pressKey("F5")
  await app.waitForFrame((frame) => frame.includes("bun run dev"))
  app.events.emit({
    id: "evt_window_form",
    created: 20,
    type: "form.created",
    location: { directory: home },
    data: { form },
  } as never)
  await app.waitForFrame((frame) => frame.includes(form.title))
  app.mockInput.pressTab()
  await app.waitForFrame((frame) => frame.includes("+ New terminal"))
  app.mockInput.pressTab({ shift: true })
  await app.waitForFrame((frame) => frame.includes("bun run dev"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Shell output"))
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Shell output") && frame.includes("bun run dev"))
  app.mockInput.pressEscape()
  await closed(app)
  expect(requests.form).toHaveLength(0)
  await app.waitForFrame((frame) => frame.includes(form.title))
  app.mockInput.pressKey("x")
  await app.waitFor(() => app.renderer.currentFocusedEditor?.plainText === "answerx")
  app.mockInput.pressEnter()
  await app.waitFor(() => requests.form.length === 1)
  expect(requests.form).toEqual([{ answer: { target: "answerx" } }])
})

// Preservation: a permission's keys are base-mode ones, which wait under any dialog; nothing in CP-ocp-101 carries this.
test("a permission that arrives under the window waits for it to close", async () => {
  const { app, requests } = await open(ids.root)
  await app.waitForFrame((frame) => frame.includes("2 shells"))
  app.mockInput.pressKey("F5")
  await app.waitForFrame((frame) => frame.includes("bun run dev"))
  app.events.emit({
    id: "evt_window_permission",
    created: 20,
    type: "permission.asked",
    location: { directory: home },
    data: { id: "per_window", sessionID: ids.root, action: "bash", resources: ["echo window-permission"] },
  } as never)
  await app.waitForFrame((frame) => frame.includes("Permission required"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Shell output"))
  await Bun.sleep(50)
  expect(requests.permission).toHaveLength(0)
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Shell output"))
  app.mockInput.pressEscape()
  await closed(app)
  expect(requests.permission).toHaveLength(0)
  app.mockInput.pressEnter()
  await app.waitFor(() => requests.permission.length === 1)
})

test("the window closes with the session view that opened it, but never a dialog that replaced it", async () => {
  const { app } = await open(ids.root, {
    config: {
      ...config,
      tabs: { mode: "on", layout: "horizontal", scope: "global" },
      keybinds: { ...config.keybinds, "session.tab.next": "f9" },
    },
    tabs: [ids.root, ids.other],
  })
  await app.waitForFrame((frame) => frame.includes("2 shells") && frame.includes("Other work"))
  for (const view of ["Draft test plan", "+ New terminal"]) {
    if (view === "Draft test plan") app.mockInput.pressArrow("down")
    else leader(app, () => app.mockInput.pressArrow("down"))
    await app.waitForFrame((frame) => frame.includes(view))
    // Next tab, then back: the window went with the root's view and does not return with it.
    app.mockInput.pressKey("F9")
    await closed(app)
    app.mockInput.pressKey("F9")
    await app.waitForFrame((frame) => frame.includes("2 shells"))
    expect(app.captureCharFrame()).not.toContain("Sessions   User Activity   Shell")
  }
  // The output viewer is part of the window, so it goes too.
  app.mockInput.pressKey("F5")
  await app.waitForFrame((frame) => frame.includes("bun run dev"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Shell output"))
  app.mockInput.pressKey("F9")
  await app.waitForFrame((frame) => !frame.includes("Shell output"))
  app.mockInput.pressKey("F9")
  await app.waitForFrame((frame) => frame.includes("2 shells"))

  // Another dialog opened over the window replaces it; leaving the view does not close that one.
  app.mockInput.pressArrow("down")
  await app.waitForFrame((frame) => frame.includes("Draft test plan"))
  leader(app, () => app.mockInput.pressKey("l"))
  await app.waitForFrame((frame) => frame.includes("Sessions") && !frame.includes("Sessions   User Activity   Shell"))
  app.mockInput.pressKey("F9")
  await Bun.sleep(100)
  expect(app.captureCharFrame()).toContain("Sessions")
})

test("a session with only a terminal shows it in the footer, and the count opens Terminals", async () => {
  const { app } = await open(ids.lone)
  const footer = await app.waitForFrame((frame) => frame.includes("1 terminal"))
  expect(footer).not.toContain("shell")
  expect(footer).not.toContain("subagent")
  await clickText(app, "1 terminal")
  const terminals = await app.waitForFrame((frame) => frame.includes("+ New terminal"))
  expect(terminals).toContain("htop")
})

// CP-ocp-101 v0.5 (maintainer): the footer counts a terminal only while it runs out of sight.
const footerRow = (frame: string) => frame.split("\n").find((row) => row.includes("2 shells")) ?? ""
const terminalCount = (frame: string) => /\d terminal/.test(footerRow(frame))

test("a terminal shown in the right pane is not counted; the same terminal is counted once its pane closes", async () => {
  const keys: Config.Info = { ...config, keybinds: { ...config.keybinds, "terminal.toggle": "f7" } }
  const { app, requests } = await open(ids.root, { config: keys })
  await app.waitForFrame((frame) => footerRow(frame).includes("1 session · 2 shells · 1 terminal"))
  app.mockInput.pressKey("F7")
  await app.waitFor(() => requests.shown.includes("pty_root"))
  await app.waitForFrame((frame) => footerRow(frame).includes("1 session · 2 shells") && !terminalCount(frame))
  // The shown terminal holds the keyboard; a click on the transcript gives it back before the pane is closed.
  await app.mockMouse.click(10, 5)
  app.mockInput.pressKey("F7")
  await app.waitForFrame((frame) => footerRow(frame).includes("1 session · 2 shells · 1 terminal"))
})

test("an exited terminal is not counted, and Terminals still lists it", async () => {
  const { app } = await open(ids.root, { exited: true })
  await app.waitForFrame((frame) => footerRow(frame).includes("1 session · 2 shells"))
  // The window's Terminals count shows the terminal list has loaded; the footer still counts none.
  app.mockInput.pressArrow("down")
  await app.waitForFrame((frame) => viewRow(frame).includes("Terminals 1"))
  app.mockInput.pressEscape()
  await closed(app)
  expect(terminalCount(app.captureCharFrame())).toBe(false)
  leader(app, () => app.mockInput.pressArrow("down"))
  const terminals = await app.waitForFrame((frame) => frame.includes("+ New terminal"))
  expect(terminals.split("\n").find((row) => row.includes("pwsh"))).toContain("exited")
})

test("the window's hint reads view tab in each view", async () => {
  const { app } = await open(ids.root)
  await app.waitForFrame((frame) => frame.includes("2 shells"))
  app.mockInput.pressArrow("down")
  // CP-ocp-125: User Activity is second; the fixture's service has it off.
  const marks = ["Draft test plan", "User Activity is off", "bun run dev", "+ New terminal"]
  for (const mark of marks) {
    const frame = await app.waitForFrame((frame) => frame.includes(mark) && frame.includes("view tab"))
    expect(frame).not.toContain("views tab")
    app.mockInput.pressTab()
  }
})

test.each([76, 60])(
  "in a narrow footer (%s columns) the counts keep their room; the hint and location give way",
  async (width) => {
    const { app } = await open(ids.root, { width })
    // Terminal data can arrive before the family's asynchronous shell read. Wait for the row being asserted.
    const frame = await app.waitForFrame((frame) => frame.includes("1 session · 2 shells · 1 terminal"))
    const line = frame.split("\n").find((row) => row.includes("1 terminal")) ?? ""
    expect(line).toContain("1 session · 2 shells · 1 terminal")
    expect(line).not.toContain("commands")
  },
)

// The badge text removed from user-only notes (maintainer, 2026-11-13): no note shows it.
const audience = "User only · not sent to model"
const readable = (frame: string) => frame.replace(/\s+/g, " ")
const textarea = (node: Renderable): boolean => node instanceof TextareaRenderable || node.getChildren().some(textarea)
const post = (app: App, sessionID: string) =>
  app.events.emit({
    id: `evt_qat_window_${sessionID}`,
    type: "session.synthetic",
    created: 100,
    location: { directory: home },
    durable: { aggregateID: sessionID, seq: 100, version: 1 },
    data: {
      sessionID,
      description: "Management receipt",
      text: "Management report\nQAT report end",
      metadata: { acf: { userOnly: true } },
    },
  })

test.each([100, 44, 30])("Q-AT note at %s columns preserves CP-101 footer counts and position", async (width) => {
  const { app } = await open(ids.root, { width: 100 })
  // Load both independent count sources before narrowing; at 30 columns the old row can itself be clipped.
  await app.waitForFrame((frame) => frame.includes("1 session · 2 shells · 1 terminal"))
  app.resize(width, 40)
  await app.renderOnce()
  const before = await app.waitForFrame((frame) => footerRow(frame).includes("2 shells"))
  const footer = footerRow(before)
  const index = before.split("\n").indexOf(footer)
  const column = footer.indexOf("1 session")
  expect(column).toBeGreaterThanOrEqual(0)
  expect(textarea(app.renderer.root)).toBe(true)
  post(app, ids.root)
  const collapsed = await app.waitForFrame((frame) => frame.includes("+ Management receipt"))
  expect(collapsed).not.toContain("QAT report end")
  await clickText(app, "Management receipt")
  const expanded = await app.waitForFrame((frame) => frame.includes("QAT report end"))
  for (const frame of [collapsed, expanded]) {
    expect(frame).toContain("Management receipt")
    expect(readable(frame)).not.toContain(audience)
    const current = footerRow(frame)
    // The independent location label may finish loading; counts keep their cells and text.
    expect(current.indexOf("1 session")).toBe(column)
    expect(current.slice(column)).toBe(footer.slice(column))
    expect(frame.split("\n").indexOf(current)).toBe(index)
  }
})

test.each([100, 44, 30])("Q-AT note at %s columns leaves the subagent bottom reserved", async (width) => {
  const { app } = await open(ids.review, { width })
  const before = await app.waitForFrame((frame) => frame.includes("Review"))
  expect(textarea(app.renderer.root)).toBe(false)
  expect(
    before
      .split("\n")
      .slice(-2)
      .every((line) => line.trim() === ""),
  ).toBe(true)
  post(app, ids.review)
  const collapsed = await app.waitForFrame((frame) => frame.includes("+ Management receipt"))
  expect(textarea(app.renderer.root)).toBe(false)
  await clickText(app, "Management receipt")
  const expanded = await app.waitForFrame((frame) => frame.includes("QAT report end"))
  expect(textarea(app.renderer.root)).toBe(false)
  for (const frame of [collapsed, expanded]) {
    expect(frame).toContain("Management receipt")
    expect(readable(frame)).not.toContain(audience)
    expect(
      frame
        .split("\n")
        .slice(-2)
        .every((line) => line.trim() === ""),
    ).toBe(true)
    expect(frame).not.toContain("Sessions   User Activity   Shell")
    expect(footerRow(frame)).toBe("")
  }
})

test("a footer count that goes to zero mid-click opens nothing", async () => {
  const { app } = await open(ids.root)
  const frame = await app.waitForFrame((frame) => frame.includes("2 shells · 1 terminal"))
  const rows = frame.split("\n")
  const y = rows.findIndex((row) => row.includes("2 shells"))
  const x = rows[y]!.indexOf("2 shells") + 1
  await app.mockMouse.pressDown(x, y)
  // Both commands exit between press and release; "1 terminal" moves into the place that was pressed.
  for (const id of ["sh_dev", "sh_watch"])
    app.events.emit({
      id: `evt_exit_${id}`,
      created: 0,
      type: "shell.exited",
      location: { directory: home },
      data: { id },
    } as never)
  await app.waitForFrame((frame) => !frame.includes("shells") && frame.includes("1 session · 1 terminal"))
  await app.mockMouse.release(x, y)
  await app.renderOnce()
  await Bun.sleep(50)
  const after = app.captureCharFrame()
  expect(after).not.toContain("+ New terminal")
  expect(after).not.toContain("Sessions   User Activity   Shell")
})

test("the home screen shows no window counts", async () => {
  const { app } = await open(undefined as unknown as string)
  const frame = await app.waitForFrame((frame) => frame.includes("commands"))
  expect(frame).not.toContain("shell")
  expect(frame).not.toContain("terminal")
})

test("+ New terminal creates a terminal for the session on screen and shows it", async () => {
  const { app, requests } = await open(ids.root)
  await app.waitForFrame((frame) => frame.includes("1 terminal"))
  leader(app, () => app.mockInput.pressArrow("down"))
  await app.waitForFrame((frame) => frame.includes("+ New terminal"))
  // It opens on the first terminal (none is shown); "+ New terminal" is below it.
  app.mockInput.pressArrow("down")
  app.mockInput.pressEnter()
  await app.waitFor(() => requests.created.length === 1)
  expect(requests.created).toEqual([ids.root])
  await closed(app)
  // Its pane reads the new terminal's screen.
  await app.waitFor(() => requests.shown.includes("pty_new_1"))
})

// The chosen pane keeps the keyboard: the window closes without the dialog's hand-back to what had the keyboard when
// it opened. From the prompt this is also upstream's doing (an inactive pane's prompt is unfocusable); from a
// permission's rejection editor, which stays focusable, only the skipped hand-back keeps it. Unlike upstream's
// terminal-pane walks this one is not skipped on Windows: it passes there (CP-ocp-101 build, Bun 1.4.2).
test("choosing a terminal leaves the keyboard in it, from the prompt and from a rejection editor", async () => {
  await using state = await tmpdir()
  const setup = await createTestRenderer({ width: 120, height: 40, kittyKeyboard: true })
  await setup.renderer.setupTerminal()
  setup.renderer.start()
  const ready = Promise.withResolvers<void>()
  const fake = backend()
  const input: string[] = []
  const events = createEventStream()
  let refuseCreate = false
  // When set, a refused creation waits for it, so another dialog can open first.
  let createGate: Promise<void> | undefined
  let refused = 0
  const calls = createFetch(async (url, request) => {
    if (refuseCreate && request.method === "POST" && url.pathname.endsWith("/terminal")) {
      await createGate
      refused++
      return json({ message: "refused" }, { status: 500 })
    }
    if (url.pathname === "/api/experimental/persistent-pty/pty_root/snapshot")
      return json({
        data: {
          info: pty("pty_root", ids.root, "pwsh"),
          text: "terminal ready",
          checkpoint: Buffer.from("terminal ready").toString("base64"),
          cursor: { x: 14, y: 0 },
        },
      })
    if (url.pathname === "/api/experimental/persistent-pty/pty_root/connect-token")
      return json({ data: { ticket: "fixture" } })
    // With the server's continue_loop_on_deny on, Reject asks for a reason in an editor (CP-ocp-059).
    if (url.pathname === "/api/config") return json([{ type: "document", info: { continue_loop_on_deny: true } }])
    return fake.handler(url, request)
  }, events)
  const server = Bun.serve({
    port: 0,
    fetch(request, server) {
      if (new URL(request.url).pathname.endsWith("/connect") && server.upgrade(request)) return undefined
      return calls.fetch(request)
    },
    websocket: {
      open(socket) {
        const info = pty("pty_root", ids.root, "pwsh")
        socket.send(JSON.stringify({ type: "attached", inputProtocol: 1, role: "controller", info }))
        socket.send(JSON.stringify({ type: "replay_complete" }))
      },
      message(_socket, message) {
        const data = Buffer.from(message)
        if (data[0] === 1) input.push(data.subarray(5).toString())
      },
    },
  })
  try {
    const { run } = await import("../../../src/app")
    const task = Effect.runPromise(
      run({
        app: { name: "test", version: "test", channel: "test" },
        server: { endpoint: { url: server.url.toString() } },
        config: { get: async () => config, update: async () => ({}) },
        packages: { prepare: async () => ({ directory: "" }) },
        args: { sessionID: ids.root },
        terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: ready.resolve }),
        log: () => {},
      }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
    )
    await ready.promise
    await setup.waitForFrame((frame) => frame.includes("1 terminal"))
    setup.mockInput.pressKey("x", { ctrl: true })
    setup.mockInput.pressArrow("down")
    await setup.waitForFrame((frame) => frame.includes("+ New terminal"))
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("terminal ready") && !frame.includes("+ New terminal"))
    // The dialog hands the keyboard back 1 ms after it closes; wait well past that.
    await Bun.sleep(100)
    expect(setup.renderer.currentFocusedRenderable).toBeInstanceOf(EmbeddedTerminalRenderable)
    await setup.mockInput.typeText("z")
    await setup.waitFor(() => input.length > 0)
    expect(input.join("")).toBe("z")

    // Back to the prompt, then choose the terminal the pane already shows: the pane takes the keyboard at once, before
    // the hand-back fires.
    setup.mockInput.pressKey("x", { ctrl: true })
    setup.mockInput.pressArrow("left")
    await setup.waitFor(() => !(setup.renderer.currentFocusedRenderable instanceof EmbeddedTerminalRenderable))
    setup.mockInput.pressKey("x", { ctrl: true })
    setup.mockInput.pressArrow("down")
    await setup.waitForFrame((frame) => frame.includes("+ New terminal"))
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => !frame.includes("+ New terminal"))
    await Bun.sleep(100)
    expect(setup.renderer.currentFocusedRenderable).toBeInstanceOf(EmbeddedTerminalRenderable)
    await setup.mockInput.typeText("y")
    await setup.waitFor(() => input.join("").includes("y"))

    // A permission's rejection editor has the keyboard when the window opens; choosing the shown terminal leaves the
    // keyboard in the terminal, not in that editor.
    events.emit({
      id: "evt_terminal_permission",
      created: 30,
      type: "permission.asked",
      location: { directory: home },
      data: { id: "per_terminal", sessionID: ids.root, action: "bash", resources: ["echo terminal-permission"] },
    } as never)
    await setup.waitForFrame((frame) => frame.includes("Permission required"))
    setup.mockInput.pressKey("x", { ctrl: true })
    setup.mockInput.pressArrow("left")
    await setup.waitFor(() => !(setup.renderer.currentFocusedRenderable instanceof EmbeddedTerminalRenderable))
    setup.mockInput.pressEscape()
    await setup.waitFor(() => setup.renderer.currentFocusedRenderable?.id === "session.permission.reject.message")
    expect(setup.renderer.currentFocusedRenderable).toBeInstanceOf(TextareaRenderable)
    setup.mockInput.pressKey("x", { ctrl: true })
    setup.mockInput.pressArrow("down")
    await setup.waitForFrame((frame) => frame.includes("+ New terminal"))
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => !frame.includes("+ New terminal"))
    await Bun.sleep(100)
    expect(setup.renderer.currentFocusedRenderable).toBeInstanceOf(EmbeddedTerminalRenderable)
    await setup.mockInput.typeText("r")
    await setup.waitFor(() => input.join("").includes("r"))

    // A terminal that cannot be created gives the keyboard back to what had it: the rejection editor again.
    const editor = "session.permission.reject.message"
    setup.mockInput.pressKey("x", { ctrl: true })
    setup.mockInput.pressArrow("left")
    await setup.waitFor(() => setup.renderer.currentFocusedRenderable?.id === editor)
    refuseCreate = true
    setup.mockInput.pressKey("x", { ctrl: true })
    setup.mockInput.pressArrow("down")
    await setup.waitForFrame((frame) => frame.includes("+ New terminal"))
    setup.mockInput.pressArrow("down")
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("Unable to load terminal"))
    await setup.waitFor(() => setup.renderer.currentFocusedRenderable?.id === editor)
    await setup.mockInput.typeText("w")
    await setup.waitFor(() => (setup.renderer.currentFocusedRenderable as TextareaRenderable).plainText.includes("w"))

    // A refusal that arrives after another dialog has opened leaves the keyboard in that dialog.
    const gate = Promise.withResolvers<void>()
    createGate = gate.promise
    setup.mockInput.pressKey("x", { ctrl: true })
    setup.mockInput.pressArrow("down")
    await setup.waitForFrame((frame) => frame.includes("+ New terminal"))
    setup.mockInput.pressArrow("down")
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => !frame.includes("+ New terminal"))
    setup.mockInput.pressKey("p", { ctrl: true })
    await setup.waitFor(() => setup.renderer.currentFocusedRenderable instanceof InputRenderable)
    const before = refused
    gate.resolve()
    await setup.waitFor(() => refused > before)
    await Bun.sleep(50)
    expect(setup.renderer.currentFocusedRenderable).toBeInstanceOf(InputRenderable)
    setup.renderer.destroy()
    await task
  } finally {
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    await server.stop()
  }
})
