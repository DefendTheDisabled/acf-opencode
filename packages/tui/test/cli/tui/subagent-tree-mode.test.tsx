import { afterEach, expect, spyOn, test } from "bun:test"
import { MouseButton } from "@opentui/core"
import type { Config } from "../../../src/config"
import { createAppFixture } from "../../fixture/app"
import { json } from "../../fixture/tui-client"
import { tmpdir } from "../../fixture/fixture"

// ACF CP-ocp-070 F2: session.subagents "tree" — the session tree, the navigation header inside a subagent and no panel
// there — against upstream's panel mode on the same family.

const ids = {
  root: "ses_root0000AAAAAAAA",
  review: "ses_review00BBBBBBBB",
  draft: "ses_draft000CCCCCCCC",
  find: "ses_find0000DDDDDDDD",
  plan: "ses_plan0000EEEEEEEE",
  other: "ses_other000FFFFFFFF",
  newest: "ses_newest00GGGGGGGG",
}

function info(id: string, title: string, created: number, parentID?: string) {
  return {
    id,
    title,
    parentID,
    agent: parentID ? "general" : undefined,
    projectID: "proj_test",
    location: { directory: "/tmp/opencode" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created, updated: created },
  }
}

const family = [
  info(ids.root, "Root work", 1),
  info(ids.review, "Review caching plan", 10, ids.root),
  info(ids.plan, "Plan rollout", 15, ids.root),
  info(ids.draft, "Draft test plan", 20, ids.root),
  info(ids.find, "Find call sites", 30, ids.review),
]

async function open(
  sessionID: string,
  config: Config.Info,
  active: Record<string, { type: "running" }> = { [ids.draft]: { type: "running" } },
  // Child lists held back until the promise settles, by parent ID.
  delays: Record<string, Promise<void>> = {},
) {
  const interrupted: string[] = []
  // Sessions read by ID, in order.
  const read: string[] = []
  const state = await tmpdir()
  const app = await createAppFixture({
    width: 120,
    height: 30,
    state: state.path,
    config,
    args: { sessionID },
    fetch: (url, request) => {
      if (url.pathname === "/api/session") {
        const parent = url.searchParams.get("parentID")
        const respond = () =>
          json({
            data: family.filter((item) => (item.parentID ?? null) === (parent === "null" ? null : parent)),
            cursor: {},
          })
        const delay = parent ? delays[parent] : undefined
        return delay ? delay.then(respond) : respond()
      }
      if (url.pathname === "/api/session/active") return json({ data: active })
      const interrupt = url.pathname.match(/^\/api\/session\/([^/]+)\/interrupt$/)?.[1]
      if (interrupt && request.method === "POST") {
        interrupted.push(interrupt)
        return json({ interrupted: true })
      }
      const id = url.pathname.match(/^\/api\/session\/([^/]+)$/)?.[1]
      // Another conversation, readable by ID but outside this family.
      const found = [...family, info(ids.other, "Other work", 2), info(ids.newest, "Newest work", 40, ids.root)].find(
        (item) => item.id === id,
      )
      if (found) {
        read.push(found.id)
        return json({ data: found })
      }
      if (/^\/api\/session\/[^/]+\/message$/.test(url.pathname)) return json({ data: [], cursor: {} })
      if (/^\/api\/session\/[^/]+\/(inbox|permission)$/.test(url.pathname)) return json({ data: [] })
      return undefined
    },
  })
  const copy = spyOn(app.renderer, "copyToClipboardOSC52").mockReturnValue(true)
  disposers.push(async () => {
    copy.mockRestore()
    await app[Symbol.asyncDispose]()
    await state[Symbol.asyncDispose]()
  })
  await app.ready
  return { app, copy, interrupted, read }
}

const disposers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
})

const tree: Config.Info = {
  animations: false,
  session: { subagents: "tree" },
  keybinds: { "session.copy.id": "ctrl+y", "session.tree": "<leader>s", "opencode.status": "<leader>v" },
}

const header = (frame: string) => frame.split("\n").find((line) => line.includes(" › ")) ?? ""

test("tree mode: a subagent shows the path header and no panel; keys move, copy and open the tree", async () => {
  const { app, copy, interrupted } = await open(ids.find, tree)
  const first = await app.waitForFrame((frame) =>
    header(frame).includes("Root work › Review caching plan › Find call sites"),
  )
  expect(header(first)).toContain("Root work › Review caching plan › Find call sites")
  expect(header(first)).toContain("ses_…DDDDDDDD")
  expect(first).toContain("General  (1 of 1)")
  expect(first).not.toContain("Subagents")
  // No typing box: the bottom of a subagent stays free (the root shows its prompt and "ctrl+p commands" there).
  expect(first).not.toContain("ctrl+p commands")

  // The copy key copies the session on screen.
  app.mockInput.pressKey("y", { ctrl: true })
  await app.waitFor(() => copy.mock.calls.length === 1)
  expect(copy.mock.calls[0]?.[0]).toBe(ids.find)

  // Down opens the tree: whole family, current selected; the copy key copies the selected row.
  app.mockInput.pressArrow("down")
  const opened = await app.waitForFrame((frame) => frame.includes("Session Tree") && frame.includes("Draft test plan"))
  expect(opened).toContain("Root work")
  expect(opened).toContain("General: Review caching plan")
  // The selected row is the session on screen: its ● is drawn in the row's text colour, not the selection's background.
  const marker = app
    .captureSpans()
    .lines.flatMap((line) => line.spans)
    .find((span) => span.text.trim() === "●")
  expect(marker).toBeDefined()
  expect(marker!.fg.equals(marker!.bg)).toBeFalse()
  app.mockInput.pressArrow("up")
  app.mockInput.pressKey("y", { ctrl: true })
  await app.waitFor(() => copy.mock.calls.length === 2)
  expect(copy.mock.calls[1]?.[0]).toBe(ids.review)
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Session Tree"))

  // Esc goes to the parent; → and ← move among its siblings by creation time (Review, Plan, Draft), wrapping.
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => header(frame).includes("Review caching plan") && !frame.includes("Find call sites"))
  app.mockInput.pressArrow("right")
  await app.waitForFrame((frame) => header(frame).includes("Plan rollout"))
  expect(app.captureCharFrame()).toContain("(2 of 3)")
  app.mockInput.pressArrow("left")
  await app.waitForFrame((frame) => header(frame).includes("Review caching plan"))
  app.mockInput.pressArrow("left")
  await app.waitForFrame((frame) => header(frame).includes("Draft test plan"))

  // Ctrl+P works inside a subagent.
  app.mockInput.pressKey("p", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Commands"))
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Commands"))

  // In the tree, ←/→ belong to the dialog, not sibling navigation; Ctrl+D stops the selected running subagent.
  app.mockInput.pressArrow("down")
  await app.waitForFrame((frame) => frame.includes("Session Tree"))
  app.mockInput.pressArrow("right")
  await app.renderOnce()
  expect(app.captureCharFrame()).toContain("Session Tree")
  app.mockInput.pressKey("d", { ctrl: true })
  await app.waitFor(() => interrupted.length === 1)
  expect(interrupted).toEqual([ids.draft])

  // Clicking a row's short ID copies that session's full ID without opening it.
  const lines = app.captureCharFrame().split("\n")
  const row = lines.findIndex((line) => line.includes("ses_…BBBBBBBB"))
  expect(row).toBeGreaterThanOrEqual(0)
  await app.mockMouse.click(lines[row]!.indexOf("ses_…BBBBBBBB") + 4, row)
  await app.waitFor(() => copy.mock.calls.length === 3)
  expect(copy.mock.calls[2]?.[0]).toBe(ids.review)
  expect(header(app.captureCharFrame())).not.toContain("Review caching plan ses_")
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Session Tree"))

  // An opened Shell panel closes with Esc and stays in this subagent; the next Esc goes to the parent.
  app.mockInput.pressKey("p", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Commands"))
  await app.mockInput.typeText("Shell commands")
  await app.waitForFrame((frame) => /Shell commands\s+Session/.test(frame))
  app.mockInput.pressEnter()
  const shells = await app.waitForFrame((frame) => frame.includes("No shell commands"))
  // Tree mode's panel has Shell and Terminals only.
  expect(shells).not.toContain("Subagents")
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("No shell commands"))
  expect(header(app.captureCharFrame())).toContain("Draft test plan")
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Draft test plan ses_") && !header(frame).includes("Draft"))
})

test("tree mode: the root keeps its prompt; Down opens the tree only from an empty prompt, on the newest subagent", async () => {
  const { app } = await open(ids.root, tree)
  const start = await app.waitForFrame((frame) => frame.includes("1 subagent"))
  expect(header(start)).toBe("")
  // The running-subagent count opens the tree when clicked.
  const lines = start.split("\n")
  const footer = lines.findIndex((line) => line.includes("1 subagent"))
  await app.mockMouse.click(lines[footer]!.indexOf("1 subagent") + 1, footer)
  await app.waitForFrame((frame) => frame.includes("Session Tree"))
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Session Tree"))
  app.mockInput.pressArrow("down")
  await app.waitForFrame((frame) => frame.includes("Session Tree") && frame.includes("General: Find call sites"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => header(frame).includes("Root work › Draft test plan"))
  // Up goes to the parent.
  app.mockInput.pressArrow("up")
  await app.waitForFrame((frame) => header(frame) === "" && frame.includes("1 subagent"))
  await app.mockInput.typeText("draft")
  app.mockInput.pressArrow("down")
  await app.renderOnce()
  await Bun.sleep(200)
  await app.renderOnce()
  expect(app.captureCharFrame()).not.toContain("Session Tree")
})
test("tree mode: the header's ID, keys and path are click targets; the tree never stops the root", async () => {
  const { app, copy, interrupted } = await open(ids.find, tree, {
    [ids.root]: { type: "running" },
    [ids.draft]: { type: "running" },
  })
  const first = await app.waitForFrame((frame) => header(frame).includes("Find call sites") && frame.includes("Parent"))
  const lines = first.split("\n")
  const keys = lines.findIndex((line) => line.includes("Parent"))

  // Tree opens the session tree. On the root row Ctrl+D does nothing; on a running subagent it stops it.
  await app.mockMouse.click(lines[keys]!.indexOf("Tree") + 1, keys)
  await app.waitForFrame((frame) => frame.includes("Session Tree") && frame.includes("General: Plan rollout"))
  // Rows: Root work, Draft, Plan, Review, Find (on screen). Ctrl+D on the running root, then on idle Plan, stops
  // nothing; on running Draft it stops Draft.
  for (const _ of [1, 2, 3, 4]) app.mockInput.pressArrow("up")
  app.mockInput.pressKey("d", { ctrl: true })
  app.mockInput.pressArrow("down")
  app.mockInput.pressArrow("down")
  app.mockInput.pressKey("d", { ctrl: true })
  app.mockInput.pressArrow("up")
  app.mockInput.pressKey("d", { ctrl: true })
  await app.waitFor(() => interrupted.length >= 1)
  await Bun.sleep(100)
  expect(interrupted).toEqual([ids.draft])
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Session Tree"))

  // Parent goes up one level.
  await app.mockMouse.click(lines[keys]!.indexOf("Parent") + 1, keys)
  const parent = await app.waitForFrame(
    (frame) => header(frame).includes("Review caching plan") && !frame.includes("Find call sites"),
  )
  const crumbs = parent.split("\n")
  const row = crumbs.findIndex((line) => line.includes(" › "))

  // The short ID copies the full ID of the session on screen. (Its toast then covers the right of the header for a
  // few seconds; the root's segment, at the left, is clicked next.)
  await app.mockMouse.click(crumbs[row]!.indexOf("ses_…BBBBBBBB") + 4, row)
  await app.waitFor(() => copy.mock.calls.length === 1)
  expect(copy.mock.calls[0]?.[0]).toBe(ids.review)

  // A path segment goes to that session.
  await app.mockMouse.click(crumbs[row]!.indexOf("Root work") + 1, row)
  await app.waitForFrame((frame) => header(frame) === "" && frame.includes("ctrl+p commands"))
})

test("tree mode: ● marks the session on screen even while it runs; a moved selection survives the family loading", async () => {
  const release = Promise.withResolvers<void>()
  const { app, copy } = await open(
    ids.root,
    tree,
    { [ids.root]: { type: "running" }, [ids.draft]: { type: "running" } },
    { [ids.review]: release.promise },
  )
  // Opened from the indicator: the root prompt may hold a draft another test typed, and Down keeps it.
  const start = await app.waitForFrame((frame) => frame.includes("1 subagent"))
  const footer = start.split("\n").findIndex((line) => line.includes("1 subagent"))
  await app.mockMouse.click(start.split("\n")[footer]!.indexOf("1 subagent") + 1, footer)
  const opened = await app.waitForFrame(
    (frame) => frame.includes("Session Tree") && frame.includes("General: Plan rollout"),
  )
  expect(opened).not.toContain("Find call sites")
  const row = (frame: string, title: string) =>
    frame.split("\n").find((line, index) => index > 0 && line.includes(title)) ?? ""
  // The running root is the session on screen: ●, not the running marker (⋯ with animations off); Draft runs.
  expect(row(opened, "Root work")).toContain("●")
  expect(row(opened, "Root work")).not.toContain("⋯")
  expect(row(opened, "General: Draft test plan")).toContain("⋯")
  expect(row(opened, "General: Draft test plan")).not.toContain("●")

  // The tree opened on the newest subagent, Draft; move to Plan, then let Review's children arrive and a newer
  // subagent of the root start (which would otherwise be the start row).
  app.mockInput.pressArrow("down")
  await app.renderOnce()
  release.resolve()
  await app.waitForFrame((frame) => frame.includes("General: Find call sites"))
  app.events.emit({
    id: "evt_newest_created",
    created: 40,
    type: "session.created",
    durable: { aggregateID: ids.newest, seq: 1, version: 1 },
    data: { sessionID: ids.newest },
  } as never)
  await app.waitForFrame((frame) => frame.includes("General: Newest work"))
  await Bun.sleep(100)
  app.mockInput.pressKey("y", { ctrl: true })
  await app.waitFor(() => copy.mock.calls.length === 1)
  expect(copy.mock.calls[0]?.[0]).toBe(ids.plan)
})

test("tree mode: inside a subagent, the tab menu copies that subagent and offers the root", async () => {
  const { app, copy } = await open(ids.find, tree)
  // Once the family has loaded, the tab carries the root' title.
  const first = await app.waitForFrame(
    (frame) => header(frame).includes("Root work") && frame.split("\n")[0]!.includes("Root work"),
  )
  const tab = first.split("\n")[0]!
  await app.mockMouse.click(tab.indexOf("Root work") + 1, 0, MouseButton.RIGHT)
  const menu = await app.waitForFrame((frame) => frame.includes("Copy root session ID"))
  const lines = menu.split("\n")
  const item = lines.findIndex((line) => line.includes("Copy session ID"))
  await app.mockMouse.click(lines[item]!.indexOf("Copy session ID") + 1, item)
  await app.waitFor(() => copy.mock.calls.length === 1)
  expect(copy.mock.calls[0]?.[0]).toBe(ids.find)
})

test("tree mode: a row keeps its click while sessions outside the family arrive", async () => {
  const { app, read } = await open(ids.root, tree)
  const start = await app.waitForFrame((frame) => frame.includes("1 subagent"))
  const footer = start.split("\n").findIndex((line) => line.includes("1 subagent"))
  await app.mockMouse.click(start.split("\n")[footer]!.indexOf("1 subagent") + 1, footer)
  const opened = await app.waitForFrame(
    (frame) => frame.includes("Session Tree") && frame.includes("General: Find call sites"),
  )
  const lines = opened.split("\n")
  const row = lines.findIndex((line) => line.includes("General: Plan rollout"))
  const x = lines[row]!.indexOf("Plan rollout") + 1
  // Mouse down on Plan; another conversation is created and read into the store; mouse up opens Plan. (Events are
  // cast: the store reads a created session by ID, so the payload's other fields do not matter here.)
  await app.mockMouse.pressDown(x, row)
  app.events.emit({
    id: "evt_other_created",
    created: 3,
    type: "session.created",
    durable: { aggregateID: ids.other, seq: 1, version: 1 },
    data: { sessionID: ids.other },
  } as never)
  await app.waitFor(() => read.includes(ids.other))
  await Bun.sleep(50)
  await app.renderOnce()
  await app.mockMouse.release(x, row)
  await app.waitForFrame((frame) => header(frame).includes("Root work › Plan rollout"))
})

test("tree mode: until you move, the start row follows the family as it loads", async () => {
  const { app, copy } = await open(ids.root, tree)
  const start = await app.waitForFrame((frame) => frame.includes("1 subagent"))
  const footer = start.split("\n").findIndex((line) => line.includes("1 subagent"))
  await app.mockMouse.click(start.split("\n")[footer]!.indexOf("1 subagent") + 1, footer)
  await app.waitForFrame((frame) => frame.includes("Session Tree") && frame.includes("General: Find call sites"))
  // Opened on Draft, the newest subagent. A newer one starts before any move: the selection follows it.
  app.events.emit({
    id: "evt_newest_created",
    created: 40,
    type: "session.created",
    durable: { aggregateID: ids.newest, seq: 1, version: 1 },
    data: { sessionID: ids.newest },
  } as never)
  await app.waitForFrame((frame) => frame.includes("General: Newest work"))
  await Bun.sleep(100)
  app.mockInput.pressKey("y", { ctrl: true })
  await app.waitFor(() => copy.mock.calls.length === 1)
  expect(copy.mock.calls[0]?.[0]).toBe(ids.newest)
})

test("panel mode (default): a subagent keeps upstream's forced panel and no header; Ctrl+P and the copy key work", async () => {
  const { app, copy } = await open(ids.find, {
    animations: false,
    keybinds: { "session.copy.id": "ctrl+y" },
  })
  const frame = await app.waitForFrame((frame) => frame.includes("Subagents"))
  expect(header(frame)).toBe("")
  app.mockInput.pressKey("y", { ctrl: true })
  await app.waitFor(() => copy.mock.calls.length === 1)
  expect(copy.mock.calls[0]?.[0]).toBe(ids.find)
  app.mockInput.pressKey("p", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Commands"))
})

// ACF CP-ocp-070 (2026-10-24): ACF's keys move the interrupt to Ctrl+X K and take Ctrl+D off quitting.
const acf: Config.Info = {
  ...tree,
  keybinds: {
    ...tree.keybinds,
    "session.interrupt": "<leader>k",
    "session.tree.interrupt": "<leader>k",
    "app.exit": "ctrl+c,<leader>q",
  },
}

const keyLine = (frame: string) => frame.split("\n").find((line) => line.includes("Parent")) ?? ""

test("ACF keys: Ctrl+X K once stops only the subagent on screen; Esc and Ctrl+C go up; the root stops on its own", async () => {
  const { app, interrupted } = await open(ids.find, acf, {
    [ids.root]: { type: "running" },
    [ids.find]: { type: "running" },
  })
  const leaderK = () => {
    app.mockInput.pressKey("x", { ctrl: true })
    app.mockInput.pressKey("k")
  }
  await app.waitForFrame((frame) => header(frame).includes("Find call sites") && keyLine(frame).includes("Interrupt"))
  expect(keyLine(app.captureCharFrame())).toContain("Interrupt ctrl+x k")
  leaderK()
  await app.waitFor(() => interrupted.length === 1)
  expect(interrupted).toEqual([ids.find])
  await app.renderOnce()
  expect(keyLine(app.captureCharFrame())).not.toContain("again")

  // Esc and Ctrl+C navigate without any additional stop, and Ctrl+C does not quit inside a subagent.
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => header(frame).includes("Review caching plan") && !frame.includes("Find call sites"))
  expect(interrupted).toEqual([ids.find])
  app.mockInput.pressKey("c", { ctrl: true })
  await app.waitForFrame((frame) => header(frame) === "" && frame.includes("ctrl+p commands"))
  expect(app.renderer.isDestroyed).toBeFalse()
  expect(interrupted).toEqual([ids.find])

  // The root's hint names the configured key; Ctrl+X K once stops the root without an armed hint.
  await app.waitForFrame((frame) => frame.includes("ctrl+x k interrupt"))
  leaderK()
  await app.waitFor(() => interrupted.length === 2)
  await Bun.sleep(150)
  expect(interrupted).toEqual([ids.find, ids.root])
  await app.renderOnce()
  expect(app.captureCharFrame()).not.toContain("again to interrupt")

  // Ctrl+D at an empty prompt does not quit. (Another test's draft may sit in the prompt; Ctrl+C clears it.)
  if (app.renderer.currentFocusedEditor?.plainText) app.mockInput.pressKey("c", { ctrl: true })
  await app.waitFor(() => app.renderer.currentFocusedEditor?.plainText === "")
  app.mockInput.pressKey("d", { ctrl: true })
  await Bun.sleep(100)
  await app.renderOnce()
  expect(app.renderer.isDestroyed).toBeFalse()

  // Esc still leaves shell mode: upstream's own shell-mode Esc, which does not depend on session.interrupt's key.
  await app.mockInput.typeText("!")
  await app.waitForFrame((frame) => frame.includes("esc exit shell mode"))
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("exit shell mode"))
  expect(interrupted).toEqual([ids.find, ids.root])
})

test("tree mode, upstream keys: Esc stays navigation in a subagent; Interrupt names no key and works by click", async () => {
  const { app, interrupted } = await open(ids.find, tree, {
    [ids.root]: { type: "running" },
    [ids.find]: { type: "running" },
  })
  const first = await app.waitForFrame(
    (frame) => header(frame).includes("Find call sites") && keyLine(frame).includes("Interrupt"),
  )
  expect(keyLine(first)).not.toContain("Interrupt esc")
  const row = first.split("\n").findIndex((line) => line.includes("Parent"))
  const x = first.split("\n")[row]!.indexOf("Interrupt") + 1
  await app.mockMouse.click(x, row)
  // The stop request is asynchronous; let it reach the fake server.
  await Bun.sleep(300)
  await app.waitFor(() => interrupted.length === 1)
  expect(interrupted).toEqual([ids.find])
  expect(keyLine(app.captureCharFrame())).not.toContain("again")

  // The clicks left no selection (which the next Esc would clear instead). Esc goes to Review, then to the root,
  // stopping nothing; at the root, Esc twice is still upstream's interrupt.
  expect(app.renderer.hasSelection).toBeFalse()
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => header(frame).includes("Review caching plan") && !frame.includes("Find call sites"))
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => header(frame) === "" && frame.includes("esc interrupt"))
  expect(interrupted).toEqual([ids.find])
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => frame.includes("esc again to interrupt"))
  expect(interrupted).toEqual([ids.find])
  app.mockInput.pressEscape()
  await app.waitFor(() => interrupted.length === 2)
  expect(interrupted).toEqual([ids.find, ids.root])
})

test("ACF keys: the Interrupt button appearing during a click on Parent does not change what the click does", async () => {
  // Find starts running mid-click; the new button must not replace Parent's click target.
  const { app, interrupted } = await open(ids.find, acf)
  const first = await app.waitForFrame((frame) => header(frame).includes("Find call sites") && frame.includes("Parent"))
  expect(keyLine(first)).not.toContain("Interrupt")
  const row = first.split("\n").findIndex((line) => line.includes("Parent"))
  const x = first.split("\n")[row]!.indexOf("Parent") + 1
  await app.mockMouse.pressDown(x, row)
  app.events.emit({
    id: "evt_find_running",
    created: 0,
    type: "session.execution.started",
    durable: { aggregateID: ids.find, seq: 1, version: 1 },
    data: { sessionID: ids.find },
  })
  await app.waitForFrame((frame) => keyLine(frame).includes("Interrupt ctrl+x k"))
  await app.mockMouse.release(x, row)
  await app.waitForFrame((frame) => header(frame).includes("Review caching plan") && !frame.includes("Find call sites"))
  expect(interrupted).toEqual([])
})

for (const key of ["<leader>k", "ctrl+i"]) {
  test(`one-press interrupt: ${key} and Esc share a binding list without sharing confirmation hints`, async () => {
    const { app, interrupted } = await open(
      ids.root,
      { ...acf, keybinds: { ...acf.keybinds, "session.interrupt": `${key},escape` } },
      { [ids.root]: { type: "running" } },
    )
    await app.waitForFrame((frame) => frame.includes("interrupt"))
    app.mockInput.pressEscape()
    await app.waitForFrame((frame) => frame.includes("esc again to interrupt"))
    expect(interrupted).toEqual([])
    if (key === "<leader>k") {
      app.mockInput.pressKey("x", { ctrl: true })
      app.mockInput.pressKey("k")
    } else app.mockInput.pressKey("i", { ctrl: true })
    await app.waitFor(() => interrupted.length === 1)
    await Bun.sleep(150)
    expect(interrupted).toEqual([ids.root])
    await app.renderOnce()
    expect(app.captureCharFrame()).not.toContain("again to interrupt")
    // A fresh chord, not just an Esc-armed one, also acts at once.
    if (key === "<leader>k") {
      app.mockInput.pressKey("x", { ctrl: true })
      app.mockInput.pressKey("k")
    } else app.mockInput.pressKey("i", { ctrl: true })
    await app.waitFor(() => interrupted.length === 2)
    await Bun.sleep(150)
    expect(interrupted).toEqual([ids.root, ids.root])
  })
}

for (const viewed of [ids.find, ids.root]) {
  test(`one-press interrupt: the tree opened from ${viewed} owns its chord and ignores Ctrl+D`, async () => {
    const { app, interrupted } = await open(viewed, acf, {
      [ids.root]: { type: "running" },
      [ids.find]: { type: "running" },
      [ids.draft]: { type: "running" },
    })
    const chord = () => {
      app.mockInput.pressKey("x", { ctrl: true })
      app.mockInput.pressKey("k")
    }
    await app.waitForFrame((frame) =>
      viewed === ids.root ? frame.includes("ctrl+x k interrupt") : header(frame).includes("Find call sites"),
    )
    app.mockInput.pressKey("x", { ctrl: true })
    app.mockInput.pressKey("s")
    const frame = await app.waitForFrame((frame) => frame.includes("Session Tree") && frame.includes("stop ctrl+x k"))
    expect(frame).not.toContain("stop ctrl+d")
    if (viewed === ids.find) for (const _ of [1, 2, 3]) app.mockInput.pressArrow("up")
    app.mockInput.pressKey("d", { ctrl: true })
    await Bun.sleep(150)
    expect(interrupted).toEqual([])
    chord()
    await app.waitFor(() => interrupted.length === 1)
    await Bun.sleep(150)
    expect(interrupted).toEqual([ids.draft])
    expect(app.captureCharFrame()).toContain("Session Tree")
    app.mockInput.pressArrow("up")
    chord()
    await Bun.sleep(150)
    expect(interrupted).toEqual([ids.draft])
    app.mockInput.pressEscape()
    await app.waitForFrame((frame) => !frame.includes("Session Tree"))
    // The same chord outside the dialog acts on the viewed session, in one press.
    if (viewed === ids.root) await app.waitFor(() => app.renderer.currentFocusedEditor !== null)
    chord()
    await app.waitFor(() => interrupted.length === 2)
    await Bun.sleep(150)
    expect(interrupted).toEqual([ids.draft, viewed])
  })
}

test("one-press interrupt: a running root in shell-entry mode still stops on one deliberate chord", async () => {
  const { app, interrupted } = await open(ids.root, acf, { [ids.root]: { type: "running" } })
  await app.waitForFrame((frame) => frame.includes("ctrl+x k interrupt"))
  await app.mockInput.typeText("!")
  await app.waitForFrame((frame) => frame.includes("esc exit shell mode"))
  app.mockInput.pressKey("x", { ctrl: true })
  app.mockInput.pressKey("k")
  await app.waitFor(() => interrupted.length === 1)
  await Bun.sleep(150)
  expect(interrupted).toEqual([ids.root])
  expect(app.captureCharFrame()).toContain("esc exit shell mode")
  expect(app.captureCharFrame()).not.toContain("again to interrupt")
})
