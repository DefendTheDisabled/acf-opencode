import { expect, test } from "bun:test"
import { ScrollBoxRenderable, type Renderable } from "@opentui/core"
import type { SessionMessageInfo } from "@opencode/client"
import { mkdir } from "node:fs/promises"
import { homeDraftKey, takeDraft } from "../src/component/prompt/draft-stash"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { answer, boundary, handoverHistory, ids, ordinaryHistory, prompt } from "./fixture/handover"
import { directory, json } from "./fixture/tui-client"

// CP-ocp-097 17.4 "The handover unit": the TUI shows a handover's copies collapsed under their boundary and offers no
// fork or revert target inside the unit. A copy's text differs from its original's by COPY where a test must tell them
// apart on screen; this fixture's transcript test uses identical presented text in both rows.
const COPY = " (copy)"
const LINE = "7 messages carried over from context management"
// What a test waits for before it acts: the boundary's summary, which code without the collapse shows too, so that
// there a test fails on the behavior it checks and not on the wait.
const SUMMARY = "Checkpoint summary text"

const session = {
  id: "ses_handover",
  title: "Handover",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}
const forked = { ...session, id: "ses_handover_fork", title: "Forked" }

const count = (frame: string, text: string) => frame.split(text).length - 1

/** Opens `messages` (oldest first) on a fake server that records the forks and reverts the TUI asks for. */
async function open(input: {
  messages: SessionMessageInfo[]
  ready: string | ((frame: string) => boolean)
  height?: number
  revert?: { messageID: string }
  keybinds?: Record<string, string>
  /** Serve the history a page at a time, newest first, as the server does. */
  paged?: boolean
}) {
  // Drafts are stashed per tab for the whole process, so an earlier test would prefill this composer.
  for (const id of [homeDraftKey({ directory }), session.id, forked.id]) takeDraft(id)
  const forks: unknown[] = []
  const reverts: unknown[] = []
  const reads: string[] = []
  const info = input.revert ? { ...session, revert: input.revert } : session
  const setup = await createAppFixture({
    width: 112,
    height: input.height ?? 100,
    config: { animations: false, tabs: { enabled: false }, ...(input.keybinds ? { keybinds: input.keybinds } : {}) },
    args: { sessionID: session.id },
    fetch: async (url, request) => {
      if (url.pathname === "/api/session") return json({ data: [info], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: info })
      if (url.pathname === `/api/session/${session.id}/message`) {
        reads.push(url.search)
        const all = input.messages.toReversed()
        if (!input.paged) return json({ data: all, cursor: {} })
        const start = Number(url.searchParams.get("cursor") ?? 0)
        const end = start + Number(url.searchParams.get("limit"))
        return json({ data: all.slice(start, end), cursor: end < all.length ? { next: String(end) } : {} })
      }
      if (url.pathname === `/api/session/${forked.id}/message`) return json({ data: [], cursor: {} })
      if (/^\/api\/session\/[^/]+\/(inbox|permission)$/.test(url.pathname)) return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${session.id}/interrupt`) return json({ data: info })
      if (url.pathname === `/api/experimental/session/${session.id}/wait`) return new Response(null, { status: 204 })
      if (url.pathname === `/api/session/${session.id}/revert/stage`) {
        reverts.push(await request.json())
        return json({ data: info })
      }
      if (url.pathname === `/api/session/${session.id}/fork`) {
        forks.push(await request.json())
        return json({ data: forked })
      }
      return undefined
    },
  })
  const ready = input.ready
  await setup.waitForFrame(typeof ready === "string" ? (frame) => frame.includes(ready) : ready)
  return Object.assign(setup, { forks, reverts, reads })
}

async function until(check: () => boolean, ms = 5000) {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > ms) return false
    await Bun.sleep(20)
  }
  return true
}

async function command(app: Awaited<ReturnType<typeof open>>, text: string) {
  await app.mockInput.typeText(text)
  app.mockInput.pressEnter()
}

test("a handover shows its boundary and one collapsed line, and each carried message once", async () => {
  await using app = await open({ messages: handoverHistory({ after: true }), ready: "Reply after handover" })
  await app.waitForVisualIdle()
  const frame = app.captureCharFrame()

  expect(count(frame, LINE)).toBe(1)
  for (const text of [
    "Plan the migration",
    "First answer text",
    "Loaded project state",
    "Date changed to Wednesday",
    "Ship the fix",
    "Second answer text",
    "Compaction timed out",
  ])
    expect(`${text}: ${count(frame, text)}`).toBe(`${text}: 1`)
  const lines = frame.split("\n")
  const at = (text: string) => lines.findIndex((line) => line.includes(text))
  expect(at("Checkpoint summary text")).toBeGreaterThanOrEqual(0)
  expect(at("Checkpoint summary text")).toBeLessThan(at(LINE))
  expect(at(LINE)).toBeLessThan(at("Continue after handover"))
}, 20000)

test("the timeline offers the original prompts and no copy, and reverts to the original", async () => {
  await using app = await open({ messages: handoverHistory({ suffix: COPY }), ready: SUMMARY })
  await command(app, "/timeline")
  await app.waitForFrame((frame) => frame.includes("Timeline"))
  expect(app.captureCharFrame()).not.toContain(COPY)

  // The newest prompt listed is the original: with copies listed it would be the copy that ends the history.
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Message Actions"))
  await command(app, "Revert")
  await app.waitFor(() => app.reverts.length > 0)
  expect(app.reverts).toEqual([{ messageID: ids.shipIt }])
}, 20000)

test("/fork offers the original prompts and no copy, and forks before the original", async () => {
  await using app = await open({ messages: handoverHistory({ suffix: COPY }), ready: SUMMARY })
  await command(app, "/fork")
  await app.waitForFrame((frame) => frame.includes("Fork session") && frame.includes("Full session"))
  expect(app.captureCharFrame()).not.toContain(COPY)

  // Full session, then the newest prompt: with copies listed it would be the copy that ends the history.
  app.mockInput.pressArrow("down")
  app.mockInput.pressEnter()
  await app.waitFor(() => app.forks.length > 0)
  expect(app.forks).toEqual([{ before: ids.shipIt }])
}, 20000)

test("/undo reverts the last prompt sent, never a copy that ends the history", async () => {
  await using app = await open({ messages: handoverHistory({ suffix: COPY }), ready: SUMMARY })
  await command(app, "/undo")
  await app.waitFor(() => app.reverts.length > 0)

  expect(app.reverts).toEqual([{ messageID: ids.shipIt }])
}, 20000)

test("Jump to last user message lands on the original prompt, never a copy", async () => {
  const summary = Array.from({ length: 30 }, (_, index) => `- checkpoint item ${index + 1}`).join("\n")
  await using app = await open({
    messages: handoverHistory({ suffix: COPY, summary }),
    // The end of the summary shows with the collapse; without it the copies fill the bottom instead.
    ready: (frame) => frame.includes("checkpoint item 30") || frame.includes(COPY),
    height: 16,
    keybinds: { "session.messages_last_user": "f9" },
  })
  await app.waitForVisualIdle()
  // The history ends in the long summary and the collapsed line, so the prompt is out of view.
  expect(app.captureCharFrame()).not.toContain("Ship the fix")

  app.mockInput.pressKey("F9")
  const jumped = await app
    .waitForFrame((frame) => frame.includes("Ship the fix"))
    .then(
      () => true,
      () => false,
    )
  expect(jumped).toBe(true)
  expect(app.captureCharFrame()).not.toContain(COPY)
}, 20000)

test("a staged revert counts the prompts it hides, not their handover copies", async () => {
  await using app = await open({
    messages: handoverHistory({ suffix: COPY }),
    ready: "reverted",
    revert: { messageID: ids.shipIt },
  })
  await app.waitForVisualIdle()
  const frame = app.captureCharFrame()

  // The prompt reverted to, plus the two copies of prompts in the history after it, would make three.
  expect(frame).toContain("1 message reverted")
  expect(frame).not.toContain("3 messages reverted")
}, 20000)

test("a session with no handover keeps its transcript and its undo target", async () => {
  await using app = await open({ messages: ordinaryHistory(), ready: "Second answer text" })
  await app.waitForVisualIdle()
  const frame = app.captureCharFrame()
  expect(frame).toContain("Native checkpoint text")
  expect(frame).not.toContain("carried over from context management")

  await command(app, "/undo")
  await app.waitFor(() => app.reverts.length > 0)
  expect(app.reverts).toEqual([{ messageID: ids.shipIt }])
}, 20000)

test("a session with no handover keeps every prompt as a fork target", async () => {
  await using app = await open({ messages: ordinaryHistory(), ready: "Second answer text" })
  await command(app, "/fork")
  await app.waitForFrame((frame) => frame.includes("Fork session") && frame.includes("Full session"))
  // The dialog lists the older prompt as well as the newest, so the transcript behind it is not what shows it.
  app.mockInput.pressArrow("down")
  app.mockInput.pressArrow("down")
  app.mockInput.pressEnter()
  await app.waitFor(() => app.forks.length > 0)
  expect(app.forks).toEqual([{ before: ids.plan }])
}, 20000)

test("a boundary with no copies behind it shows no line", async () => {
  await using app = await open({ messages: [...ordinaryHistory(), boundary()], ready: "Checkpoint summary text" })
  await app.waitForVisualIdle()

  expect(app.captureCharFrame()).not.toContain("carried over from context management")
}, 20000)

test("a unit longer than the first page is read in to its boundary, so its line shows without paging up", async () => {
  // 32 copies and 2 newer messages: the first page of 20 holds copies and the new messages, and not the boundary.
  await using app = await open({
    messages: handoverHistory({ after: true, filler: 25 }),
    ready: "Reply after handover",
    paged: true,
  })
  const line = "32 messages carried over from context management"
  expect(await until(() => app.captureCharFrame().includes(line))).toBe(true)
  await app.waitForVisualIdle()
  const frame = app.captureCharFrame()

  expect(count(frame, line)).toBe(1)
  expect(frame).toContain("Checkpoint summary text")
  expect(frame).toContain("Continue after handover")
  // The second page reached the boundary, and nothing further was read.
  expect(app.reads.length).toBe(2)
}, 20000)

test("a long history without a handover is read one page, as always", async () => {
  const messages = Array.from({ length: 22 }, (_, index) => [
    prompt(`msg_p${String(index).padStart(2, "0")}`, `Ordinary prompt ${index + 1}`, index * 2),
    answer(`msg_q${String(index).padStart(2, "0")}`, `Ordinary answer ${index + 1}`, index * 2 + 1),
  ]).flat()
  await using app = await open({ messages, ready: "Ordinary answer 22", paged: true })
  await app.waitForVisualIdle()
  await Bun.sleep(400)

  expect(app.reads.length).toBe(1)
}, 20000)

test("a refreshed inactive tab restores its saved handover anchor after delayed prefix read-in", async () => {
  await using state = await tmpdir()
  const other = { ...session, id: "ses_other", title: "Other session" }
  for (const id of [session.id, other.id]) takeDraft(id)
  await mkdir(`${state.path}/test/tui`, { recursive: true })
  await Bun.write(
    `${state.path}/test/tui/tabs.json`,
    JSON.stringify({ global: { tabs: [{ sessionID: session.id }, { sessionID: other.id }], unread: {} }, cwd: {} }),
  )
  const messages = handoverHistory({
    after: true,
    filler: 25,
    summary: `${SUMMARY}\n${Array.from({ length: 35 }, (_, index) => `Checkpoint detail ${index + 1}`).join("\n")}`,
  }).toReversed()
  const gate = Promise.withResolvers<void>()
  const requested = Promise.withResolvers<void>()
  const hold = { active: false }
  const reads: string[] = []
  await using app = await createAppFixture({
    width: 112,
    height: 24,
    state: state.path,
    config: { animations: false, tabs: { enabled: true, scope: "global" } },
    args: { sessionID: session.id },
    fetch: async (url) => {
      if (url.pathname === "/api/session") return json({ data: [session, other], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${other.id}`) return json({ data: other })
      if (url.pathname === `/api/session/${other.id}/message`)
        return json({ data: [prompt("msg_other", "Other session content", 0)], cursor: {} })
      if (/^\/api\/session\/[^/]+\/(inbox|permission)$/.test(url.pathname)) return json({ data: [], cursor: {} })
      if (url.pathname !== `/api/session/${session.id}/message`) return undefined
      const cursor = url.searchParams.get("cursor")
      reads.push(cursor ?? "first")
      if (cursor && hold.active) {
        requested.resolve()
        await gate.promise
      }
      const start = Number(cursor ?? 0)
      const end = start + Number(url.searchParams.get("limit"))
      return json({ data: messages.slice(start, end), cursor: end < messages.length ? { next: String(end) } : {} })
    },
  })
  const viewport = () => {
    const find = (node: Renderable): ScrollBoxRenderable | undefined =>
      node instanceof ScrollBoxRenderable && node.findDescendantById(ids.after)
        ? node
        : node.getChildren().map(find).find(Boolean)
    const scroll = find(app.renderer.root)
    if (!scroll) throw new Error("Missing handover transcript viewport")
    return scroll
  }
  const offset = () =>
    app
      .captureCharFrame()
      .split("\n")
      .findIndex((line) => line.includes(SUMMARY)) - viewport().viewport.y
  try {
    await app.waitForFrame((frame) => frame.includes("Reply after handover"))
    await app.waitFor(() => reads.length >= 2)
    await app.waitForVisualIdle()
    const scroll = viewport()
    scroll.scrollTo(0)
    for (const _ of Array.from({ length: 30 })) {
      await app.waitForVisualIdle()
      if (app.captureCharFrame().includes(SUMMARY)) break
      scroll.scrollBy(1)
    }
    expect(app.captureCharFrame()).toContain(SUMMARY)
    scroll.scrollTo(scroll.scrollTop + offset())
    await app.waitForVisualIdle()
    const saved = offset()
    expect(saved).toBe(0)
    expect(scroll.scrollTop).toBeLessThan(scroll.scrollHeight - scroll.viewport.height)

    app.mockInput.pressKey("2", { ctrl: true })
    await app.waitForFrame((frame) => frame.includes("Other session content"))
    const before = reads.length
    hold.active = true
    // A late post-commit notification refreshes the cached inactive transcript to its newest raw page only.
    app.events.emit({
      id: "evt_handover_refresh",
      type: "session.context.handover",
      created: 100,
      data: { sessionID: session.id },
    })
    await app.waitFor(() => reads.length > before)
    await app.waitForVisualIdle()
    app.mockInput.pressKey("1", { ctrl: true })
    await requested.promise
    await app.waitForVisualIdle({ quietFrames: 3 })
    gate.resolve()
    // Both the correct anchor and the old bottom fallback have a visible marker after the page arrives.
    expect(
      await until(() => {
        const frame = app.captureCharFrame()
        return frame.includes(SUMMARY) || frame.includes("32 messages carried over from context management")
      }),
    ).toBe(true)
    await app.waitForVisualIdle({ quietFrames: 3 })
    expect(offset()).toBe(saved)
    expect(viewport().scrollTop).toBeLessThan(viewport().scrollHeight - viewport().viewport.height)
  } finally {
    gate.resolve()
  }
}, 20000)
