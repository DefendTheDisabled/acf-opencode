import { afterEach, expect, test } from "bun:test"
import { ScrollBoxRenderable, type Renderable } from "@opentui/core"
import type { Config } from "../../../src/config"
import { resetSubagentSummaries } from "../../../src/routes/session/subagent-history"
import { createAppFixture } from "../../fixture/app"
import { json } from "../../fixture/tui-client"
import { tmpdir } from "../../fixture/fixture"

// ACF CP-ocp-072 route walks, frame by frame: a visible subagent card changing status, a row appearing above the view
// while the reader is scrolled up, and paging into older history.

const root = "ses_root0000AAAAAAAA"
const child = "ses_child000BBBBBBBB"
const model = { providerID: "provider", id: "model" }

const info = (id: string, title: string, parentID?: string) => ({
  id,
  title,
  parentID,
  agent: parentID ? "general" : undefined,
  projectID: "proj_test",
  location: { directory: "/tmp/opencode" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 1 },
})
const user = (index: number) => ({
  id: `msg_u${String(index).padStart(4, "0")}`,
  type: "user",
  text: `History message ${String(index).padStart(4, "0")}`,
  time: { created: index },
})
const subagentCall = (index: number) => ({
  id: "msg_root_card",
  type: "assistant",
  agent: "build",
  model,
  content: [
    {
      type: "tool",
      id: "call_1",
      name: "subagent",
      time: { created: index },
      state: {
        status: "completed",
        input: { description: "Inspect the cache", subagent_type: "general", prompt: "Look", async: true },
        content: [{ type: "text", text: "started" }],
        metadata: { sessionID: child, status: "running" },
      },
    },
  ],
  time: { created: index, completed: index },
})

async function open(input: {
  config: Config.Info
  messages: unknown[]
  /** Newest-first page size for the root transcript, and a gate the older pages wait on. */
  page?: number
  older?: Promise<void>
  /** Answer the first read with every message, whatever page size the client asks for (all loaded at once). */
  whole?: boolean
  height?: number
}) {
  const state = await tmpdir()
  const page = input.page ?? 500
  const messages = input.messages
  const pages: string[] = []
  const app = await createAppFixture({
    width: 80,
    height: input.height ?? 20,
    state: state.path,
    config: input.config,
    args: { sessionID: root },
    fetch: async (url) => {
      if (url.pathname === "/api/session") {
        const parent = url.searchParams.get("parentID")
        const all = [info(root, "Root work"), info(child, "Inspect the cache", root)]
        return json({
          data: all.filter((item) => (item.parentID ?? null) === (parent === "null" ? null : parent)),
          cursor: {},
        })
      }
      if (url.pathname === "/api/session/active") return json({ data: { [child]: { type: "running" } } })
      if (url.pathname === `/api/session/${root}`) return json({ data: info(root, "Root work") })
      if (url.pathname === `/api/session/${child}`) return json({ data: info(child, "Inspect the cache", root) })
      if (url.pathname === `/api/session/${root}/message`) {
        const cursor = url.searchParams.get("cursor")
        pages.push(cursor ?? "first")
        if (cursor) await input.older
        const end = cursor ? Number(cursor) : messages.length
        const limit = input.whole ? end : Number(url.searchParams.get("limit") ?? page)
        const start = Math.max(0, end - Math.min(limit, page))
        return json({ data: messages.slice(start, end).toReversed(), cursor: start > 0 ? { next: String(start) } : {} })
      }
      if (url.pathname === `/api/session/${child}/message`) {
        const data = [
          { id: "msg_child_u", type: "user", text: "Look", time: { created: 3 } },
          { id: "msg_child_a", type: "assistant", agent: "general", model, content: [], time: { created: 4 } },
        ]
        if (url.searchParams.get("order") === "desc") return json({ data: data.toReversed(), cursor: {} })
        return json({ data, cursor: {} })
      }
      if (/^\/api\/session\/[^/]+\/(inbox|permission)$/.test(url.pathname)) return json({ data: [] })
      return undefined
    },
  })
  disposers.push(async () => {
    await app[Symbol.asyncDispose]()
    await state[Symbol.asyncDispose]()
  })
  await app.ready
  const transcript = () => {
    const find = (node: Renderable): ScrollBoxRenderable | undefined =>
      node instanceof ScrollBoxRenderable && node.findDescendantById(String((messages.at(-1) as { id: string }).id))
        ? node
        : node.getChildren().map(find).find(Boolean)
    const found = find(app.renderer.root)
    if (!found) throw new Error("transcript scrollbox not found")
    return found
  }
  /** Every frame from now on, as its lines. */
  const record = () => {
    const frames: string[][] = []
    const capture = () => frames.push(app.captureCharFrame().split("\n"))
    app.renderer.on("frame", capture)
    return { frames, stop: () => app.renderer.off("frame", capture) }
  }
  const emit = (event: Record<string, unknown>) => app.events.emit(event as never)
  return { app, pages, transcript, record, emit }
}

const disposers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
  resetSubagentSummaries()
})

const config: Config.Info = {
  animations: false,
  // ACF: the frame anchor is the individual subagent card, not its low-verbosity activity summary (#63207).
  session: { verbosity: "medium" },
  keybinds: { "session.page.up": "f8", "session.last": "f9" },
}

const rowOf = (lines: string[], text: string) => lines.findIndex((line) => line.includes(text))
const topMessage = (lines: string[]) => lines.map((line) => line.match(/History message (\d{4})/)?.[1]).find(Boolean)

async function frames(app: { renderer: { requestRender(): void } }, count = 6) {
  for (let index = 0; index < count; index++) {
    app.renderer.requestRender()
    await Bun.sleep(30)
  }
}

test("walk 1: a visible card changing status leaves the rows below it in place", async () => {
  const t = await open({ config, messages: [user(0), subagentCall(1), user(2), user(3)] })
  await t.app.waitForFrame((frame) => frame.includes("↳ 0 toolcalls") && frame.includes("History message 0003"))
  const recording = t.record()
  const step = (id: string, created: number, type: string, data: Record<string, unknown>) =>
    t.emit({
      id,
      created,
      type,
      durable: { aggregateID: child, seq: created, version: 1 },
      data: { sessionID: child, ...data },
    })

  step("evt_w1_1", 10, "session.tool.input.started", { assistantMessageID: "msg_child_a", id: "t1", name: "shell" })
  step("evt_w1_2", 11, "session.tool.called", {
    assistantMessageID: "msg_child_a",
    id: "t1",
    input: { command: "bun test --timeout 30000 ./test/cli/tui/scroll-anchor-walk.test.tsx --only-failures" },
    executed: true,
  })
  await t.app.waitForFrame((frame) => frame.includes("↳ Shell"))
  step("evt_w1_3", 12, "session.retry.scheduled", {
    assistantMessageID: "msg_child_a",
    attempt: 2,
    at: 99_999_999_999,
    error: { type: "provider", message: "Rate limited by the provider, retrying shortly with a longer wait" },
  })
  await t.app.waitForFrame((frame) => frame.includes("↳ Retrying"))
  step("evt_w1_4", 13, "session.execution.succeeded", {})
  // Finished: the total comes from the server read (this fixture's server has no tool calls), on the same row.
  await t.app.waitForFrame((frame) => !frame.includes("Retrying") && frame.includes("↳ 0ms"))
  await frames(t.app)
  recording.stop()

  const rows = recording.frames.map((lines) => [
    rowOf(lines, "History message 0002"),
    rowOf(lines, "History message 0003"),
  ])
  expect(recording.frames.length).toBeGreaterThan(3)
  for (const row of rows) expect(row).toEqual(rows[0]!)
})

test("walk 2: scrolled up, older rows mounting above the view leave the read text in place (#58666)", async () => {
  // Every message is loaded, but v2 mounts only the newest rows; paging up mounts older ones above the view.
  const messages = Array.from({ length: 80 }, (_, index) => user(index))
  const t = await open({ config, messages: [...messages, subagentCall(80)], whole: true })
  await t.app.waitForFrame((frame) => frame.includes("History message 0079"))
  const scroll = t.transcript()
  scroll.scrollTo(0)
  await frames(t.app, 3)
  const start = topMessage(t.app.captureCharFrame().split("\n"))!
  // The top of the mounted rows, with older loaded rows not yet mounted above it.
  expect(Number(start)).toBeGreaterThan(20)
  expect(t.pages).toEqual(["first"])
  const recording = t.record()

  t.app.mockInput.pressKey("F8")
  await frames(t.app)
  recording.stop()

  // From where the reader was straight to a page above it; without anchoring a frame shows the first mounted older row.
  // OpenTUI 0.8 mounts the rows, holds the anchor and applies the page movement in one layout before painting, so the
  // first frame may already be the page above; any frame before it still shows where the reader was.
  const tops = [...new Set(recording.frames.map(topMessage).filter(Boolean))]
  expect(tops.slice(0, -1).every((top) => top === start)).toBe(true)
  expect(tops.length).toBeLessThanOrEqual(2)
  expect(Number(tops.at(-1))).toBeLessThan(Number(start))
  expect(Number(tops.at(-1))).toBeGreaterThan(Number(start) - 6)
})
for (const variant of ["page", "two page keys", "End while loading"] as const) {
  test(`walk 3: paging into older history (${variant}) shows no frame at a wrong place`, async () => {
    const gate = Promise.withResolvers<void>()
    const messages = Array.from({ length: 80 }, (_, index) => user(index))
    // The card is the newest row so the transcript finds its scrollbox by it.
    const t = await open({ config, messages: [...messages, subagentCall(80)], page: 20, older: gate.promise })
    await t.app.waitForFrame((frame) => frame.includes("History message 0079"))
    const scroll = t.transcript()
    scroll.scrollTo(0)
    await frames(t.app, 3)
    const start = topMessage(t.app.captureCharFrame().split("\n"))!
    const recording = t.record()

    t.app.mockInput.pressKey("F8")
    await t.app.waitFor(() => t.pages.length === 2)
    if (variant === "two page keys") t.app.mockInput.pressKey("F8")
    if (variant === "End while loading") t.app.mockInput.pressKey("F9")
    await frames(t.app, 2)
    gate.resolve()
    // End waits for the newest row, the card: index 80 is the card, so "History message 0080" never shows.
    await t.app.waitForFrame((frame) =>
      variant === "End while loading" ? frame.includes("Inspect the cache") : frame.includes("History message 0061"),
    )
    await frames(t.app)
    recording.stop()

    const tops = [...new Set(recording.frames.map(topMessage).filter(Boolean))]
    if (variant === "End while loading") {
      // End wins: the view is at the newest rows, and no older page movement follows it.
      const last = recording.frames.at(-1)!
      expect(last.some((line) => line.includes("Inspect the cache"))).toBe(true)
      return
    }
    // The top line moves from where the reader was straight to an older line, never to the new page's first row first.
    expect(tops[0]).toBe(start)
    expect(tops.length).toBeLessThanOrEqual(variant === "page" ? 2 : 3)
    expect(Number(tops.at(-1))).toBeLessThan(Number(start))
    // Without anchoring, the publication frame shows the new page's oldest row (0040) at the top.
    expect(tops).not.toContain("0040")
    expect(Number(tops.at(-1))).toBeGreaterThan(Number(start) - 6)
  })
}
