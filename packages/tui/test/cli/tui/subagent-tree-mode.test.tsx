import { afterEach, expect, spyOn, test } from "bun:test"
import { InputRenderable, MouseButton, type Renderable, ScrollBoxRenderable, TextRenderable } from "@opentui/core"
import type { Config } from "../../../src/config"
import { createAppFixture } from "../../fixture/app"
import { json } from "../../fixture/tui-client"
import { tmpdir } from "../../fixture/fixture"
import { Locale } from "../../../src/util/locale"
import { treeStamp } from "../../../src/routes/session/dialog-session-tree"

// ACF CP-ocp-070 F2 / CP-ocp-101: the Session Tree window, the navigation header inside a subagent and no panel there.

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
  options: { width?: number; records?: typeof family } = {},
) {
  const interrupted: string[] = []
  // Sessions read by ID, in order.
  const read: string[] = []
  const records = structuredClone(options.records ?? family)
  const failed = new Set<string>()
  const listed: string[] = []
  const state = await tmpdir()
  const app = await createAppFixture({
    width: options.width ?? 120,
    height: 30,
    state: state.path,
    config,
    args: { sessionID },
    fetch: (url, request) => {
      if (url.pathname === "/api/session") {
        const parent = url.searchParams.get("parentID")
        if (parent) listed.push(parent)
        const respond = () =>
          json({
            data: records.filter((item) => (item.parentID ?? null) === (parent === "null" ? null : parent)),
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
      const found = [...records, info(ids.other, "Other work", 2), info(ids.newest, "Newest work", 40, ids.root)].find(
        (item) => item.id === id,
      )
      if (found) {
        read.push(found.id)
        if (failed.has(found.id)) return json({ message: "fixture read failed" }, { status: 503 })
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
  return { app, copy, interrupted, read, records, failed, listed }
}

const disposers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
  Locale.setClock(undefined)
})

// ACF CP-ocp-101: the tree is the only interface, so no setting selects it.
const tree: Config.Info = {
  animations: false,
  keybinds: { "session.copy.id": "ctrl+y", "session.tree": "<leader>s", "opencode.status": "<leader>v" },
}

const header = (frame: string) => frame.split("\n").find((line) => line.includes(" › ")) ?? ""

const order = (frame: string) =>
  frame
    .split("\n")
    .filter((line) => /ses_…[A-G]{8}/.test(line))
    .map((line) => line.match(/ses_…([A-G]{8})/)![1])
const descendants = (node: Renderable): Renderable[] =>
  node.getChildren().flatMap((child) => [child, ...descendants(child)])
// Only the dialog deadline is controlled: replacing native renderer timers breaks its scene pump.
function settleClock() {
  const native = globalThis.setTimeout
  const pending = new Map<ReturnType<typeof setTimeout>, { due: number; call: () => void }>()
  const requested: number[] = []
  let now = 0
  const controlled = (callback: TimerHandler, delay?: number, ...args: unknown[]) => {
    if (delay !== 400 || typeof callback !== "function") return native(callback, delay, ...args)
    requested.push(delay)
    const id = native(() => {}, 60_000)
    pending.set(id, { due: now + delay, call: () => callback(...args) })
    return id
  }
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(
    Object.assign(controlled, { __promisify__: native.__promisify__ }) as typeof setTimeout,
  )
  return {
    requested,
    advance(ms: number) {
      now += ms
      for (const [id, item] of pending) {
        if (item.due > now) continue
        clearTimeout(id)
        pending.delete(id)
        item.call()
      }
    },
    [Symbol.dispose]() {
      timer.mockRestore()
      for (const id of pending.keys()) clearTimeout(id)
    },
  }
}
// CP-ocp-095 folds the root's idle branches (Review, Find, Plan) into one row; a click on it shows them again and
// leaves that row selected.
async function unfold(app: Awaited<ReturnType<typeof createAppFixture>>) {
  const lines = (await app.waitForFrame((frame) => frame.includes("inactive sessions"))).split("\n")
  const row = lines.findIndex((line) => line.includes("▸"))
  await app.mockMouse.click(lines[row]!.indexOf("▸") + 2, row)
  return app.waitForFrame((frame) => frame.includes("▾") && frame.includes("ses_…EEEEEEEE"))
}
async function showTree(app: Awaited<ReturnType<typeof createAppFixture>>) {
  app.mockInput.pressKey("x", { ctrl: true })
  app.mockInput.pressKey("s")
  await app.waitForFrame((frame) => frame.includes("Sessions   User Activity   Shell"))
  return unfold(app)
}
async function clickAction(app: Awaited<ReturnType<typeof createAppFixture>>, title: string) {
  await app.renderOnce()
  const lines = app.captureCharFrame().split("\n")
  const row = lines.findLastIndex((line) => line.includes(title))
  await app.mockMouse.click(lines[row]!.indexOf(title) + 1, row)
}

test("CP-ocp-095 idle branches fold into one row; Right, Left and Enter open and close it; its row has no ID actions", async () => {
  const { app, copy, interrupted } = await open(ids.root, { ...tree, clock: "24h" })
  await app.waitForFrame((frame) => frame.includes("1 session"))
  app.mockInput.pressKey("x", { ctrl: true })
  app.mockInput.pressKey("s")
  const folded = await app.waitForFrame(
    (frame) => frame.includes("Sessions   User Activity   Shell") && frame.includes("inactive"),
  )
  const line = (frame: string, text: string) => frame.split("\n").find((row) => row.includes(text)) ?? ""
  // Running Draft stays; idle Review (with Find) and Plan fold, stamped with their latest update (Find's, 30).
  expect(line(folded, "General: Draft test plan")).toContain("├─ ")
  expect(line(folded, "inactive")).toContain("└─ ▸ 3 inactive sessions")
  expect(line(folded, "inactive")).toContain(treeStamp(30))
  expect(folded).not.toContain("Plan rollout")
  // On the fold row, copy and stop do nothing, by key or by the footer's copy action.
  app.mockInput.pressArrow("down")
  app.mockInput.pressKey("y", { ctrl: true })
  app.mockInput.pressKey("d", { ctrl: true })
  await clickAction(app, "copy ID")
  app.mockInput.pressArrow("right")
  const open1 = await app.waitForFrame((frame) => frame.includes("▾ 3 inactive sessions"))
  expect(copy.mock.calls).toHaveLength(0)
  expect(interrupted).toEqual([])
  // Opened, the branches keep their own depth and connectors: they line up with Draft, after the fold row.
  const column = (frame: string, text: string) => line(frame, text).indexOf(text)
  const draft = column(open1, "├─ General: Draft test plan")
  expect(draft).toBeGreaterThan(0)
  expect(column(open1, "├─ ▾ 3 inactive sessions")).toBe(draft)
  expect(column(open1, "├─ General: Review caching plan")).toBe(draft)
  expect(column(open1, "│  └─ General: Find call sites")).toBe(draft)
  expect(column(open1, "└─ General: Plan rollout")).toBe(draft)
  // The same action on a session row copies its ID.
  app.mockInput.pressArrow("up")
  await clickAction(app, "copy ID")
  await app.waitFor(() => copy.mock.calls.length === 1)
  expect(copy.mock.calls[0]?.[0]).toBe(ids.draft)
  app.mockInput.pressArrow("down")
  // Left on Find closes its fold and selects the fold row, so Enter opens it again rather than a session.
  app.mockInput.pressArrow("down")
  app.mockInput.pressArrow("down")
  app.mockInput.pressArrow("left")
  await app.waitForFrame((frame) => frame.includes("▸ 3 inactive sessions") && !frame.includes("Plan rollout"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("▾ 3 inactive sessions"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("▸ 3 inactive sessions"))
  app.mockInput.pressArrow("right")
  await app.waitForFrame((frame) => frame.includes("▾ 3 inactive sessions"))
  app.mockInput.pressArrow("left")
  await app.waitForFrame((frame) => frame.includes("▸ 3 inactive sessions"))
  expect(header(app.captureCharFrame())).toBe("")
  // Folds are not kept: the tree reopens folded.
  app.mockInput.pressArrow("right")
  await app.waitForFrame((frame) => frame.includes("▾ 3 inactive sessions"))
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Sessions   User Activity   Shell"))
  app.mockInput.pressKey("x", { ctrl: true })
  app.mockInput.pressKey("s")
  await app.waitForFrame((frame) => frame.includes("▸ 3 inactive sessions"))
})

test("CP-ocp-095 ctrl+a shows every branch or folds them all again, for this window; the footer names it", async () => {
  // Draft runs with two idle subagents of its own: a fold under Draft above the root's fold of Review, Find and Plan.
  const records = [
    ...structuredClone(family),
    info("ses_drafta00IIIIIIII", "Draft step one", 21, ids.draft),
    info("ses_draftb00JJJJJJJJ", "Draft step two", 22, ids.draft),
  ]
  const { app } = await open(ids.root, tree, undefined, {}, { records })
  await app.waitForFrame((frame) => frame.includes("ctrl+p commands"))
  app.mockInput.pressKey("x", { ctrl: true })
  app.mockInput.pressKey("s")
  const folded = (frame: string) =>
    frame.includes("▸ 2 inactive sessions") && frame.includes("▸ 3 inactive sessions") && !frame.includes("▾")
  await app.waitForFrame((frame) => folded(frame) && frame.includes("show all ctrl+a"))
  // Rows: Root, Draft (the start), Draft's fold, the root's fold. On the root's fold, ctrl+a shows every branch and
  // selects the fold's first session, Review; Up from there is Draft step one.
  app.mockInput.pressArrow("down")
  app.mockInput.pressArrow("down")
  app.mockInput.pressKey("a", { ctrl: true })
  const all = await app.waitForFrame(
    (frame) => frame.includes("Plan rollout") && frame.includes("fold inactive ctrl+a"),
  )
  expect(all).not.toContain("inactive sessions")
  app.mockInput.pressArrow("up")
  // Folding hides Draft step one, so its fold's row is selected, not the root's fold that takes its place: Enter
  // opens Draft's fold.
  app.mockInput.pressKey("a", { ctrl: true })
  await app.waitForFrame((frame) => folded(frame) && frame.includes("show all ctrl+a"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("▾ 2 inactive sessions") && frame.includes("Draft step one"))
  // Shown and folded again, every fold is closed.
  app.mockInput.pressKey("a", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("fold inactive ctrl+a"))
  app.mockInput.pressKey("a", { ctrl: true })
  await app.waitForFrame(folded)
  // From the root's fold once more, Enter opens Review.
  app.mockInput.pressArrow("down")
  app.mockInput.pressKey("a", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("fold inactive ctrl+a"))
  app.mockInput.pressEnter()
  await app.waitForFrame(
    (frame) => !frame.includes("Sessions   User Activity   Shell") && header(frame).includes("Review caching plan"),
  )
  // The choice lasts for the window: the tree reopens showing every branch.
  app.mockInput.pressKey("x", { ctrl: true })
  app.mockInput.pressKey("s")
  const again = await app.waitForFrame(
    (frame) => frame.includes("Sessions   User Activity   Shell") && frame.includes("Plan rollout"),
  )
  expect(again).toContain("fold inactive ctrl+a")
  expect(again).not.toContain("inactive sessions")
})

test("CP-ocp-095 a folded session that starts leaves the fold; the idle rest stays folded", async () => {
  const { app } = await open(ids.root, tree)
  await app.waitForFrame((frame) => frame.includes("1 session"))
  app.mockInput.pressKey("x", { ctrl: true })
  app.mockInput.pressKey("s")
  await app.waitForFrame((frame) => frame.includes("▸ 3 inactive sessions"))
  app.events.emit({
    id: "evt_plan_started",
    created: 100,
    type: "session.execution.started",
    durable: { aggregateID: ids.plan, seq: 1, version: 1 },
    data: { sessionID: ids.plan },
  })
  const frame = await app.waitForFrame((frame) => frame.includes("▸ 2 inactive sessions"))
  expect(frame.split("\n").some((line) => line.includes("⋯") && line.includes("General: Plan rollout"))).toBeTrue()
  expect(frame).not.toContain("Review caching plan")
})

test("CP-ocp-095 Left in a nested fold selects that fold, not the row that takes its place", async () => {
  const records = [...structuredClone(family), info("ses_check000HHHHHHHH", "Check flags", 25, ids.review)]
  const { app } = await open(
    ids.root,
    tree,
    { [ids.draft]: { type: "running" }, [ids.review]: { type: "running" } },
    {},
    {
      records,
    },
  )
  await app.waitForFrame((frame) => frame.includes("ctrl+p commands"))
  app.mockInput.pressKey("x", { ctrl: true })
  app.mockInput.pressKey("s")
  // Root, Draft (the start), Review, Review's fold of Find and Check, then Plan, idle but alone.
  await app.waitForFrame((frame) => frame.includes("▸ 2 inactive sessions") && frame.includes("Plan rollout"))
  app.mockInput.pressArrow("down")
  app.mockInput.pressArrow("down")
  app.mockInput.pressArrow("right")
  await app.waitForFrame((frame) => frame.includes("▾ 2 inactive sessions"))
  app.mockInput.pressArrow("down")
  app.mockInput.pressArrow("left")
  await app.waitForFrame((frame) => frame.includes("▸ 2 inactive sessions"))
  // Plan now sits where the selection was; Enter must reopen the fold.
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("▾ 2 inactive sessions"))
  expect(app.captureCharFrame()).toContain("Sessions   User Activity   Shell")
})

test("CP-ocp-077 tall family centers the held subagent at settle", async () => {
  const records = [
    info(ids.root, "Tall root", 1),
    ...Array.from({ length: 24 }, (_, index) =>
      info(
        `ses_tall_${String(index).padStart(8, "0")}`,
        `Tall child ${String(index).padStart(2, "0")}`,
        index + 2,
        ids.root,
      ),
    ),
  ]
  const { app } = await open(records[1]!.id, tree, {}, {}, { records })
  await app.waitForFrame((frame) => header(frame).includes("Tall child 00"))
  app.mockInput.pressKey("x", { ctrl: true })
  app.mockInput.pressKey("s")
  await app.waitForFrame(
    (frame) => frame.includes("Sessions   User Activity   Shell") && !frame.includes("Loading the family…"),
  )
  await app.renderOnce()
  expect(
    app
      .captureCharFrame()
      .split("\n")
      .some((line) => line.includes("●") && line.includes("General: Tall child 00")),
  ).toBeTrue()
})

test("CP-ocp-077 arrival ABOVE the pointer opens the originally pressed Plan, not its replacement", async () => {
  const release = Promise.withResolvers<void>()
  const records = [...structuredClone(family), info("ses_arrive00HHHHHHHH", "Arrived above pointer", 50, ids.draft)]
  const { app } = await open(ids.root, tree, {}, { [ids.draft]: release.promise }, { records })
  try {
    await app.waitForFrame((frame) => frame.includes("ctrl+p commands"))
    const first = await showTree(app)
    const lines = first.split("\n")
    const row = lines.findIndex((line) => line.includes("General: Plan rollout"))
    const x = lines[row]!.indexOf("Plan rollout") + 1
    await app.mockMouse.pressDown(x, row)
    release.resolve()
    await app.waitForFrame((frame) => frame.includes("General: Arrived above pointer"))
    expect(app.captureCharFrame().split("\n")[row]).toContain("Arrived above pointer")
    await app.mockMouse.release(x, row)
    await app.waitForFrame((frame) => !frame.includes("Sessions   User Activity   Shell"))
    expect(header(app.captureCharFrame())).toContain("Root work › Plan rollout")
  } finally {
    release.resolve()
  }
})

test.each(["heading", "ID footer"])(
  "CP-ocp-077 release on %s clears the press before keyboard Enter",
  async (where) => {
    const { app, copy } = await open(ids.root, tree)
    await app.waitForFrame((frame) => frame.includes("1 session"))
    const first = await showTree(app)
    const lines = first.split("\n")
    const plan = lines.findIndex((line) => line.includes("General: Plan rollout"))
    await app.mockMouse.pressDown(lines[plan]!.indexOf("Plan rollout") + 1, plan)
    const row =
      where === "heading" ? lines.findIndex((line) => line.includes("Sessions   User Activity   Shell")) : plan
    const x = where === "heading" ? lines[row]!.indexOf("Sessions") + 1 : lines[row]!.indexOf("ses_…EEEEEEEE") + 4
    await app.mockMouse.release(x, row)
    if (where === "ID footer") {
      await app.waitFor(() => copy.mock.calls.length === 1)
      expect(copy.mock.calls[0]?.[0]).toBe(ids.plan)
    }
    expect(app.captureCharFrame()).toContain("Sessions   User Activity   Shell")
    app.mockInput.pressArrow("up")
    app.mockInput.pressEnter()
    await app.waitForFrame((frame) => !frame.includes("Sessions   User Activity   Shell"))
    expect(header(app.captureCharFrame())).toContain("Root work › Review caching plan › Find call sites")
  },
)

test("CP-ocp-077 settled activity order survives starts, finishes and refreshed timestamps", async () => {
  const { app, records, read, copy } = await open(ids.root, { ...tree, clock: "24h" })
  await app.waitForFrame((frame) => frame.includes("1 session"))
  const first = await showTree(app)
  // Back from the fold row to Draft, the settled start.
  app.mockInput.pressArrow("up")
  expect(order(first)).toEqual(["AAAAAAAA", "CCCCCCCC", "BBBBBBBB", "DDDDDDDD", "EEEEEEEE"])
  const plan = records.find((item) => item.id === ids.plan)!
  plan.time.updated = new Date(2026, 9, 25, 15, 2).getTime()
  app.events.emit({
    id: "evt_plan_started",
    created: 100,
    type: "session.execution.started",
    durable: { aggregateID: ids.plan, seq: 1, version: 1 },
    data: { sessionID: ids.plan },
  })
  await app.waitForFrame((frame) =>
    frame.split("\n").some((line) => line.includes("⋯") && line.includes("ses_…EEEEEEEE")),
  )
  expect(order(app.captureCharFrame())).toEqual(order(first))
  const count = read.filter((id) => id === ids.plan).length
  app.events.emit({
    id: "evt_plan_succeeded",
    created: 101,
    type: "session.execution.succeeded",
    durable: { aggregateID: ids.plan, seq: 2, version: 1 },
    data: { sessionID: ids.plan },
  } as never)
  await app.waitFor(() => read.filter((id) => id === ids.plan).length > count)
  await app.waitForFrame((frame) => frame.includes("10-25T15:02"))
  expect(order(app.captureCharFrame())).toEqual(order(first))
  records.find((item) => item.id === ids.root)!.time.updated = new Date(2026, 9, 25, 16, 4).getTime()
  app.events.emit({
    id: "evt_root_viewed",
    created: 102,
    type: "session.viewed",
    durable: { aggregateID: ids.root, seq: 1, version: 1 },
    data: { sessionID: ids.root },
  } as never)
  await app.waitForFrame((frame) => frame.includes("10-25T16:04"))
  app.mockInput.pressKey("y", { ctrl: true })
  await app.waitFor(() => copy.mock.calls.length >= 1)
  await app.renderOnce()
  expect(copy.mock.calls).toHaveLength(1)
  expect(copy.mock.calls[0]?.[0]).toBe(ids.draft)
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => header(frame).includes("Root work › Draft test plan"))
})

test.each([false, true])(
  "CP-ocp-077 held running re-read (failure=%s), idle not re-read on reopen",
  async (failure) => {
    const { app, records, read, failed } = await open(ids.root, { ...tree, clock: "24h" })
    await app.waitForFrame((frame) => frame.includes("1 session"))
    const first = await showTree(app)
    app.mockInput.pressEscape()
    await app.waitForFrame((frame) => !frame.includes("Sessions   User Activity   Shell"))
    const running = read.filter((id) => id === ids.draft).length
    const idle = read.filter((id) => id === ids.plan).length
    const draft = records.find((item) => item.id === ids.draft)!
    draft.time.updated = new Date(2026, 9, 25, 15, 4).getTime()
    if (failure) failed.add(ids.draft)
    await showTree(app)
    await app.waitFor(() => read.filter((id) => id === ids.draft).length === running + 1)
    expect(read.filter((id) => id === ids.plan).length).toBe(idle)
    if (!failure) await app.waitForFrame((frame) => frame.includes("10-25T15:04"))
    if (failure) {
      await app.renderOnce()
      const fresh = app.captureCharFrame()
      expect(fresh).not.toContain("10-25T15:04")
      expect(order(fresh)).toEqual(order(first))
      expect(fresh).toContain(treeStamp(20))
    }
  },
)

test("CP-ocp-077 clicked start keeps selection on insertion; Copy and Enter use that session", async () => {
  const { app, copy } = await open(ids.root, tree)
  await app.waitForFrame((frame) => frame.includes("1 session"))
  const first = await showTree(app)
  const lines = first.split("\n")
  const row = lines.findIndex((line) => line.includes("General: Draft test plan"))
  // Mouse-down chooses the start row without mouse-up (which would navigate immediately).
  await app.mockMouse.pressDown(lines[row]!.indexOf("Draft test plan") + 1, row)
  app.events.emit({
    id: "evt_clicked_new",
    created: 40,
    type: "session.created",
    durable: { aggregateID: ids.newest, seq: 1, version: 1 },
    data: { sessionID: ids.newest },
  } as never)
  await app.waitForFrame((frame) => frame.includes("General: Newest work"))
  app.mockInput.pressKey("y", { ctrl: true })
  await app.waitFor(() => copy.mock.calls.length === 1)
  expect(copy.mock.calls[0]?.[0]).toBe(ids.draft)
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => header(frame).includes("Root work › Draft test plan"))
})

test("CP-ocp-077 slow settle: no rows at 399 ms; rows at 400; late branch activity and clicks stay stable", async () => {
  const release = Promise.withResolvers<void>()
  const records = structuredClone(family)
  records.find((item) => item.id === ids.find)!.time.updated = 1000
  const { app, listed } = await open(ids.root, tree, {}, { [ids.review]: release.promise }, { records })
  await app.waitForFrame((frame) => frame.includes("ctrl+p commands"))
  using clock = settleClock()
  try {
    app.mockInput.pressKey("x", { ctrl: true })
    app.mockInput.pressKey("s")
    await app.renderOnce()
    // Let the real fixture reads reach the blocked child list before moving only the dialog's clock.
    await app.waitFor(() => listed.includes(ids.review))
    expect(app.captureCharFrame()).toContain("Loading the family…")
    expect(app.captureCharFrame()).not.toContain("No items available")
    expect(app.captureCharFrame()).not.toContain("ses_…CCCCCCCC")
    expect(clock.requested).toEqual([400])
    clock.advance(399)
    await app.renderOnce()
    expect(app.captureCharFrame()).not.toContain("ses_…CCCCCCCC")
    clock.advance(1)
    await app.renderOnce()
    // Nothing runs, so the three subagents fold and the start row is the fold; Right shows them.
    expect(app.captureCharFrame()).toContain("▸ 3 inactive sessions")
    app.mockInput.pressArrow("right")
    await app.renderOnce()
    const first = app.captureCharFrame()
    expect(order(first)).toEqual(["AAAAAAAA", "CCCCCCCC", "EEEEEEEE", "BBBBBBBB"])
    const lines = first.split("\n")
    const row = lines.findIndex((line) => line.includes("General: Plan rollout"))
    const x = lines[row]!.indexOf("Plan rollout") + 1
    await app.mockMouse.pressDown(x, row)
    release.resolve()
    await app.waitForFrame((frame) => frame.includes("General: Find call sites"))
    expect(order(app.captureCharFrame())).toEqual(["AAAAAAAA", "CCCCCCCC", "EEEEEEEE", "BBBBBBBB", "DDDDDDDD"])
    await app.mockMouse.release(x, row)
    await app.waitForFrame((frame) => header(frame).includes("Root work › Plan rollout"))
  } finally {
    release.resolve()
  }
})

test("CP-ocp-077 loaded family settles without waiting for the deadline or showing the loading note", async () => {
  const { app } = await open(ids.root, tree)
  await app.waitForFrame((frame) => frame.includes("1 session"))
  await showTree(app)
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Sessions   User Activity   Shell"))
  using clock = settleClock()
  const frame = await showTree(app)
  expect(clock.requested).toEqual([400])
  expect(frame).toContain("ses_…CCCCCCCC")
  expect(frame).not.toContain("Loading the family…")
})

test.each(["24h", "12h"] as const)("CP-ocp-077 xlarge width and title budget at 140/100/60/50 (%s)", async (clock) => {
  const records = structuredClone(family)
  records[0]!.title = "R".repeat(140)
  const { app } = await open(ids.root, { ...tree, clock }, {}, {}, { width: 140, records })
  await app.waitForFrame((frame) => frame.includes("ctrl+p commands"))
  await showTree(app)
  const stamp = Math.max(
    ...Array.from({ length: 24 }, (_, hour) => Bun.stringWidth(treeStamp(new Date(2026, 11, 28, hour, 58).getTime()))),
  )
  for (const width of [140, 100, 60, 50]) {
    app.resize(width, 30)
    await app.renderOnce()
    const texts = descendants(app.renderer.root).filter(
      (node): node is TextRenderable => node instanceof TextRenderable,
    )
    const heading = texts.find((node) => node.plainText === "Sessions")!
    let panel = heading.parent!
    while (!descendants(panel).some((node) => node instanceof ScrollBoxRenderable)) panel = panel.parent!
    const title = descendants(panel).find(
      (node): node is TextRenderable => node instanceof TextRenderable && node.plainText.startsWith("RRRR"),
    )!
    const expected = Math.max(16, Math.min(116, width - 2) - 12 - 1 - 13 - stamp)
    expect(title.plainText).toBe("R".repeat(expected - 1) + "…")
    expect(panel.width).toBe(Math.min(116, width - 2))
    // At 50 the 16-cell title floor competes with the footer; the frame is intentionally recorded, not full-fit proof.
    // CP-ocp-125: the four view names keep three cells between them where they fit, else fewer, before one is cut.
    expect(app.captureCharFrame()).toMatch(width >= 60 ? /Sessions {2,3}User Activity {2,3}Shell/ : /Sessions/)
  }
})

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
  const opened = await app.waitForFrame(
    (frame) => frame.includes("Sessions   User Activity   Shell") && frame.includes("Draft test plan"),
  )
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
  await app.waitForFrame((frame) => !frame.includes("Sessions   User Activity   Shell"))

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
  await app.waitForFrame((frame) => frame.includes("Sessions   User Activity   Shell"))
  app.mockInput.pressArrow("right")
  await app.renderOnce()
  expect(app.captureCharFrame()).toContain("Sessions   User Activity   Shell")
  app.mockInput.pressKey("d", { ctrl: true })
  await app.waitFor(() => interrupted.length === 1)
  expect(interrupted).toEqual([ids.draft])

  // Clicking a row's short ID copies that session's full ID without opening it. Review is in the fold below Draft
  // (CP-ocp-095); Down and Right show it.
  app.mockInput.pressArrow("down")
  app.mockInput.pressArrow("right")
  const lines = (await app.waitForFrame((frame) => frame.includes("ses_…BBBBBBBB"))).split("\n")
  const row = lines.findIndex((line) => line.includes("ses_…BBBBBBBB"))
  expect(row).toBeGreaterThanOrEqual(0)
  await app.mockMouse.click(lines[row]!.indexOf("ses_…BBBBBBBB") + 4, row)
  await app.waitFor(() => copy.mock.calls.length === 3)
  expect(copy.mock.calls[2]?.[0]).toBe(ids.review)
  expect(header(app.captureCharFrame())).not.toContain("Review caching plan ses_")
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Sessions   User Activity   Shell"))

  // CP-ocp-101: "Shell commands" opens the window on its Shell view; Esc closes it and stays in this subagent; the next
  // Esc goes to the parent.
  app.mockInput.pressKey("p", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Commands"))
  await app.mockInput.typeText("Shell commands")
  await app.waitForFrame((frame) => /Shell commands\s+Session/.test(frame))
  app.mockInput.pressEnter()
  const shells = await app.waitForFrame((frame) => frame.includes("No running shell commands"))
  expect(shells).toContain("Sessions   User Activity   Shell")
  expect(shells).not.toContain("Subagents")
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("No running shell commands"))
  expect(header(app.captureCharFrame())).toContain("Draft test plan")
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Draft test plan ses_") && !header(frame).includes("Draft"))
})

test("tree mode: the root keeps its prompt; Down opens the tree only from an empty prompt, on the most active branch", async () => {
  const { app } = await open(ids.root, tree)
  const start = await app.waitForFrame((frame) => frame.includes("1 session"))
  expect(header(start)).toBe("")
  // The running-subagent count opens the tree when clicked.
  const lines = start.split("\n")
  const footer = lines.findIndex((line) => line.includes("1 session"))
  await app.mockMouse.click(lines[footer]!.indexOf("1 session") + 1, footer)
  await app.waitForFrame((frame) => frame.includes("Sessions   User Activity   Shell"))
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Sessions   User Activity   Shell"))
  app.mockInput.pressArrow("down")
  await app.waitForFrame(
    (frame) => frame.includes("Sessions   User Activity   Shell") && frame.includes("▸ 3 inactive sessions"),
  )
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => header(frame).includes("Root work › Draft test plan"))
  // Up goes to the parent.
  app.mockInput.pressArrow("up")
  await app.waitForFrame((frame) => header(frame) === "" && frame.includes("1 session"))
  await app.mockInput.typeText("draft")
  app.mockInput.pressArrow("down")
  await app.renderOnce()
  await Bun.sleep(200)
  await app.renderOnce()
  expect(app.captureCharFrame()).not.toContain("Sessions   User Activity   Shell")
})
test("tree mode: the header's ID and path are click targets; Ctrl+X S and Up navigate; the tree never stops the root", async () => {
  const { app, copy, interrupted } = await open(ids.find, tree, {
    [ids.root]: { type: "running" },
    [ids.draft]: { type: "running" },
  })
  await app.waitForFrame((frame) => header(frame).includes("Find call sites"))

  // Ctrl+X S opens the session tree. On the root row Ctrl+D does nothing; on a running subagent it stops it.
  app.mockInput.pressKey("x", { ctrl: true })
  app.mockInput.pressKey("s")
  await app.waitForFrame(
    (frame) => frame.includes("Sessions   User Activity   Shell") && frame.includes("General: Plan rollout"),
  )
  // Rows: Root work, Draft, Review, Find (on screen), Plan. Ctrl+D on the running root, then on idle Review, stops
  // nothing; on running Draft it stops Draft.
  for (const _ of [1, 2, 3]) app.mockInput.pressArrow("up")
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
  await app.waitForFrame((frame) => !frame.includes("Sessions   User Activity   Shell"))

  // Up goes to the parent, one level.
  app.mockInput.pressArrow("up")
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
  // The shortcut opens independently of prompt drafts and keeps the pointer from hovering a newly exposed row.
  await app.waitForFrame((frame) => frame.includes("1 session"))
  await app.waitFor(() => app.renderer.currentFocusedEditor !== null)
  app.mockInput.pressKey("x", { ctrl: true })
  app.mockInput.pressKey("s")
  const opened = await app.waitForFrame(
    (frame) => frame.includes("Sessions   User Activity   Shell") && frame.includes("▸ 2 inactive sessions"),
  )
  expect(opened).not.toContain("Find call sites")
  const row = (frame: string, title: string) =>
    frame.split("\n").find((line, index) => index > 0 && line.includes(title)) ?? ""
  // The running root is the session on screen: ●, not the running marker (⋯ with animations off); Draft runs.
  expect(row(opened, "Root work")).toContain("●")
  expect(row(opened, "Root work")).not.toContain("⋯")
  expect(row(opened, "General: Draft test plan")).toContain("⋯")
  expect(row(opened, "General: Draft test plan")).not.toContain("●")

  // The tree settled after 400 ms on running Draft; move to Plan, then let Review's children arrive and a newer
  // subagent of the root start (which would otherwise be the start row).
  app.mockInput.pressKey("y", { ctrl: true })
  await app.waitFor(() => copy.mock.calls.length >= 1)
  await app.renderOnce()
  expect(copy.mock.calls).toHaveLength(1)
  expect(copy.mock.calls[0]?.[0]).toBe(ids.draft)
  // Down reaches the fold of idle Plan and Review (CP-ocp-095); Right shows them, Plan first.
  app.mockInput.pressArrow("down")
  app.mockInput.pressArrow("right")
  app.mockInput.pressArrow("down")
  await app.renderOnce()
  app.mockInput.pressKey("y", { ctrl: true })
  await app.waitFor(() => copy.mock.calls.length >= 2)
  await app.renderOnce()
  expect(copy.mock.calls).toHaveLength(2)
  expect(copy.mock.calls[1]?.[0]).toBe(ids.plan)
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
  await app.waitFor(() => copy.mock.calls.length >= 3)
  await app.renderOnce()
  expect(copy.mock.calls).toHaveLength(3)
  expect(copy.mock.calls[2]?.[0]).toBe(ids.plan)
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
  const start = await app.waitForFrame((frame) => frame.includes("1 session"))
  const footer = start.split("\n").findIndex((line) => line.includes("1 session"))
  await app.mockMouse.click(start.split("\n")[footer]!.indexOf("1 session") + 1, footer)
  const opened = await unfold(app)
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

test("CP-ocp-077 tree mode: without moving, the settled start survives a later subagent", async () => {
  const { app, copy } = await open(ids.root, tree)
  const start = await app.waitForFrame((frame) => frame.includes("1 session"))
  const footer = start.split("\n").findIndex((line) => line.includes("1 session"))
  await app.mockMouse.click(start.split("\n")[footer]!.indexOf("1 session") + 1, footer)
  await app.waitForFrame(
    (frame) => frame.includes("Sessions   User Activity   Shell") && frame.includes("▸ 3 inactive sessions"),
  )
  // Opened on running Draft. A newer subagent must not take the selection, even before any move. (It is idle, so it
  // joins the fold, CP-ocp-095.)
  app.events.emit({
    id: "evt_newest_created",
    created: 40,
    type: "session.created",
    durable: { aggregateID: ids.newest, seq: 1, version: 1 },
    data: { sessionID: ids.newest },
  } as never)
  await app.waitForFrame((frame) => frame.includes("▸ 4 inactive sessions"))
  await Bun.sleep(100)
  app.mockInput.pressKey("y", { ctrl: true })
  await app.waitFor(() => copy.mock.calls.length === 1)
  expect(copy.mock.calls[0]?.[0]).toBe(ids.draft)
})

// ACF CP-ocp-101: a cli.json that still selects upstream's panel gets the one interface: header, no panel, no prompt.
test("a stale session.subagents panel setting is ignored: a subagent shows the header and no panel", async () => {
  const { app, copy } = await open(ids.find, {
    animations: false,
    keybinds: { "session.copy.id": "ctrl+y" },
    session: { subagents: "panel" },
  } as unknown as Config.Info)
  const frame = await app.waitForFrame((frame) => header(frame).includes("Find call sites"))
  expect(frame).not.toContain("Subagents")
  expect(frame).not.toContain("ctrl+p commands")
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

// Line 2 of a subagent's header is the agent, its position, usage and cost, with nothing to click. Moving is by key and
// the Session Tree; the path above it is the only click target besides the short ID. Line 1 is found by that short ID,
// which the path keeps at every width (a narrow one elides the path to its last segment, without separators).
const second = (frame: string) => {
  const lines = frame.split("\n")
  const path = lines.findIndex((line) => /ses_…[A-G]{8}/.test(line))
  return path < 0 ? "" : (lines[path + 1] ?? "")
}

for (const running of [false, true]) {
  test(`a subagent's header line 2 shows no navigation or interrupt hints (${running ? "running" : "idle"})`, async () => {
    const { app } = await open(ids.find, acf, running ? { [ids.find]: { type: "running" } } : {})
    await app.waitForFrame((frame) => header(frame).includes("Find call sites") && second(frame).includes("General"))
    await app.waitForVisualIdle({ quietFrames: 3 })
    const line = second(app.captureCharFrame())
    // The agent and its position, then nothing: no usage or cost yet, and no hint or button.
    expect(line).toContain("General  (1 of 1)")
    expect(line.slice(line.indexOf("(1 of 1)") + "(1 of 1)".length).trim()).toBe("")
  })
}

test("a subagent's header line 2 keeps the cost while it fits and drops it first when it does not", async () => {
  const costly = family.map((item) => (item.id === ids.find ? { ...item, agent: "associate-fresh", cost: 0.18 } : item))
  for (const width of [120, 40]) {
    const { app } = await open(ids.find, acf, {}, {}, { width, records: costly })
    await app.waitForFrame((frame) => second(frame).includes("Associate-Fresh  (1 of 1)"))
    await app.waitForVisualIdle({ quietFrames: 3 })
    expect(second(app.captureCharFrame()).includes("· $0.18")).toBe(width === 120)
  }
})

test("Right and Left move between sibling subagents and Up goes to the parent, with no header buttons", async () => {
  const { app } = await open(ids.plan, acf)
  // The position appears once the siblings are loaded; a key before that has no sibling to go to.
  await app.waitForFrame((frame) => second(frame).includes("(2 of 3)"))
  app.mockInput.pressArrow("right")
  await app.waitForFrame((frame) => header(frame).includes("Draft test plan") && second(frame).includes("(3 of 3)"))
  app.mockInput.pressArrow("left")
  await app.waitForFrame((frame) => header(frame).includes("Plan rollout"))
  app.mockInput.pressArrow("left")
  await app.waitForFrame((frame) => header(frame).includes("Review caching plan"))
  app.mockInput.pressArrow("up")
  await app.waitForFrame((frame) => header(frame) === "" && frame.includes("ctrl+p commands"))
})

test("ACF keys: Ctrl+X K once stops only the subagent on screen; Esc and Ctrl+C go up; the root stops on its own", async () => {
  const { app, interrupted } = await open(ids.find, acf, {
    [ids.root]: { type: "running" },
    [ids.find]: { type: "running" },
  })
  const leaderK = () => {
    app.mockInput.pressKey("x", { ctrl: true })
    app.mockInput.pressKey("k")
  }
  await app.waitForFrame((frame) => header(frame).includes("Find call sites"))
  leaderK()
  await app.waitFor(() => interrupted.length === 1)
  expect(interrupted).toEqual([ids.find])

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

test("tree mode, upstream keys: Esc stays navigation in a subagent and stops nothing; at the root Esc twice interrupts", async () => {
  const { app, interrupted } = await open(ids.find, tree, {
    [ids.root]: { type: "running" },
    [ids.find]: { type: "running" },
  })
  await app.waitForFrame((frame) => header(frame).includes("Find call sites"))

  // Esc goes to Review, then to the root, stopping nothing; at the root, Esc twice is still upstream's interrupt.
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => header(frame).includes("Review caching plan") && !frame.includes("Find call sites"))
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => header(frame) === "" && frame.includes("esc interrupt"))
  expect(interrupted).toEqual([])
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => frame.includes("esc again to interrupt"))
  expect(interrupted).toEqual([])
  app.mockInput.pressEscape()
  await app.waitFor(() => interrupted.length === 1)
  expect(interrupted).toEqual([ids.root])
})

test("upstream keys: the command palette lists Interrupt session inside a subagent, and running it stops that subagent", async () => {
  // Esc is the only interrupt key here and goes to the parent in a subagent, so the palette is the way to stop it.
  const { app, interrupted } = await open(ids.find, tree, { [ids.find]: { type: "running" } })
  await app.waitForFrame((frame) => header(frame).includes("Find call sites"))
  app.mockInput.pressKey("p", { ctrl: true })
  // The filter takes focus on a timer; keys typed earlier are dropped.
  await app.waitFor(() => app.renderer.currentFocusedRenderable instanceof InputRenderable)
  await app.mockInput.typeText("interrupt")
  // The list shows the title capitalised, the typed filter is lower case: this is the entry, not the echo.
  await app.waitForFrame((frame) => frame.includes("Interrupt session"))
  app.mockInput.pressEnter()
  await app.waitFor(() => interrupted.length === 1)
  expect(interrupted).toEqual([ids.find])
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
    const frame = await app.waitForFrame(
      (frame) => frame.includes("Sessions   User Activity   Shell") && frame.includes("interrupt ctrl+x k"),
    )
    expect(frame).not.toContain("interrupt ctrl+d")
    if (viewed === ids.find) for (const _ of [1, 2]) app.mockInput.pressArrow("up")
    app.mockInput.pressKey("d", { ctrl: true })
    await Bun.sleep(150)
    expect(interrupted).toEqual([])
    chord()
    await app.waitFor(() => interrupted.length === 1)
    await Bun.sleep(150)
    expect(interrupted).toEqual([ids.draft])
    expect(app.captureCharFrame()).toContain("Sessions   User Activity   Shell")
    app.mockInput.pressArrow("up")
    chord()
    await Bun.sleep(150)
    expect(interrupted).toEqual([ids.draft])
    app.mockInput.pressEscape()
    await app.waitForFrame((frame) => !frame.includes("Sessions   User Activity   Shell"))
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
