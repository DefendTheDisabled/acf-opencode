import { expect, spyOn, test } from "bun:test"
import { planReveal, platform } from "../../../src/ui/reveal"
import { stringWidth } from "../../../src/util/string-width"
import { createAppFixture } from "../../fixture/app"
import { fakeFiles, fixturePath } from "../../fixture/fake-files"
import { waitForHighlightedFrame } from "../../fixture/frame"
import { interlinkIDs, interlinkWindowFixture } from "../../fixture/interlink-transcript"
import { directory, json, worktree } from "../../fixture/tui-client"

type App = Awaited<ReturnType<typeof createAppFixture>>
const config = { animations: false, tabs: { mode: "off" as const }, session: { sidebar: "hide" as const } }

async function click(app: App, text: string) {
  const rows = app.captureCharFrame().split("\n")
  const y = rows.findIndex((row) => row.includes(text))
  expect(y).toBeGreaterThanOrEqual(0)
  const before = rows[y]!.slice(0, rows[y]!.indexOf(text))
  await app.mockMouse.click(stringWidth(before) + 1, y)
}

// ACF: leave the public verbosity unset. The activity summary can hide an ordinary peer send, but its detail must
// still use the native receipt and open that exact recipient when the group is disclosed.
test("default low: an Interlink sent row retains its verified counterparty and link after disclosure", async () => {
  const fake = interlinkWindowFixture()
  await using app = await createAppFixture({
    width: 140,
    height: 44,
    config,
    args: { sessionID: interlinkIDs.root },
    fetch: fake.handler,
  })
  await app.ready
  const folded = await app.waitForFrame(
    (frame) => frame.includes("+ 1 tool") && frame.includes("Interlink: message from"),
  )
  expect(folded).not.toContain("Interlink: message to")
  expect(folded).not.toContain("MODEL-WRITTEN-DO-NOT-USE")
  await click(app, "+ 1 tool")
  const opened = await app.waitForFrame((frame) => frame.includes("Interlink: message to"))
  const rows = opened.split("\n").filter((row) => row.includes("Interlink: message to"))
  expect(rows).toHaveLength(1)
  expect(rows[0]).toContain('"Running review"')
  expect(opened).not.toContain("MODEL-WRITTEN-DO-NOT-USE")
  await click(app, '"Running review"')
  await app.waitForFrame((frame) => frame.includes("Recipient's own transcript"))
  expect(fake.state.requests).toContain(`/api/session/${interlinkIDs.running}/message`)
})

const root = "ses_lowaudit0000AAAAAA"
const child = "ses_lowaudit0001BBBBBB"
const location = { directory, project: { id: "proj_test", directory: worktree, canonical: worktree } }
const model = { providerID: "fixture", id: "selected-model" }
const emptyInbox = (pathname: string) =>
  /^\/api\/session\/[^/]+\/inbox$/.test(pathname) ? json({ data: [] }) : undefined
const info = (id: string, title: string, parentID?: string) => ({
  id,
  title,
  parentID,
  projectID: location.project.id,
  location,
  agent: parentID ? "associate" : "build",
  model,
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 1 },
})
const assistant = (id: string, content: unknown[], at: number, completed?: number) => ({
  id,
  type: "assistant",
  agent: "build",
  model,
  time: { created: at, completed },
  finish: completed === undefined ? undefined : "stop",
  content,
})

test("default low: the Ctrl+B hint survives folding and disclosure restores the live subagent card's selected identity", async () => {
  const at = Date.now() - 10_000
  const reads: string[] = []
  const rootInfo = info(root, "Grouped subagent")
  const childInfo = info(child, "Inspect the cache", root)
  const delegation = {
    type: "tool",
    id: "call_low_subagent",
    name: "subagent",
    time: { created: at },
    state: {
      status: "running",
      input: { description: "Inspect the cache", agent: "associate" },
      metadata: { sessionID: child, agent: "partner", model: { ...model, id: "launch-only" } },
    },
  }
  const firstRead = {
    type: "tool",
    id: "call_low_read",
    name: "read",
    time: { created: at + 1, completed: at + 2 },
    state: { status: "completed", input: { path: "current.md" }, content: [{ type: "text", text: "ok" }] },
  }
  await using app = await createAppFixture({
    width: 120,
    height: 32,
    config,
    args: { sessionID: root },
    fetch: (url) => {
      if (url.pathname === "/api/agent")
        return json({
          location,
          data: [
            { id: "build", mode: "primary", permissions: [], roleProfiles: true },
            { id: "associate", mode: "subagent", permissions: [], roleProfiles: true },
          ],
        })
      if (url.pathname === "/api/session/active")
        return json({ data: { [root]: { type: "running" }, [child]: { type: "running" } } })
      if (url.pathname === `/api/session/${root}`) return json({ data: rootInfo })
      if (url.pathname === `/api/session/${child}`) return json({ data: childInfo })
      if (url.pathname === `/api/session/${root}/message`)
        return json({ data: [assistant("msg_low_root", [delegation], at)], cursor: {} })
      if (url.pathname === `/api/session/${child}/message`) {
        reads.push(url.pathname)
        return json({ data: [assistant("msg_low_child", [firstRead], at + 1)], cursor: {} })
      }
      return emptyInbox(url.pathname)
    },
  })
  await app.ready
  const folded = await app.waitForFrame(
    (frame) =>
      frame.includes("Running subagent…") && frame.includes("Press ctrl+b to let running work continue asynchronously"),
  )
  expect(folded).not.toContain("Inspect the cache")
  expect(reads).toEqual([])
  await click(app, "Running subagent…")
  const opened = await app.waitForFrame((frame) => frame.includes("↳ Read current.md"))
  expect(opened).toContain("associate:selected-model — Inspect the cache")
  expect(opened).not.toContain("launch-only")
  const emit = (type: string, seq: number, data: Record<string, unknown>) =>
    app.events.emit({
      type,
      id: `evt_low_${seq}`,
      created: at + seq,
      durable: { aggregateID: child, seq, version: 1 },
      data: { sessionID: child, assistantMessageID: "msg_low_child", id: "call_low_next", ...data },
    } as never)
  emit("session.tool.input.started", 10, { name: "grep" })
  emit("session.tool.called", 11, { input: { pattern: "live-witness" }, executed: true })
  const updated = await app.waitForFrame((frame) => frame.includes("↳ Grep live-witness"))
  const row = (frame: string) => frame.split("\n").findIndex((line) => line.includes("Inspect the cache"))
  expect(row(updated)).toBe(row(opened))
  expect(reads).toHaveLength(1)
})

test("default low: disclosing activity preserves compact tool arguments and a path click inside reasoning", async () => {
  const log = fixturePath("low-audit", "_trace.log")
  using _files = fakeFiles({ files: [log] })
  const reveals: string[][] = []
  const launch = /(?:^|[\\/])(?:explorer\.exe|powershell\.exe|dbus-send|xdg-open|open)$/i
  const spawn = Bun.spawn
  using _spawn = spyOn(Bun, "spawn").mockImplementation(((cmd: string[], options?: object) => {
    if (!Array.isArray(cmd) || !launch.test(String(cmd[0]))) return spawn(cmd as never, options as never)
    reveals.push(cmd)
    return { exited: Promise.resolve(0) } as never
  }) as never)
  const words = Array.from({ length: 50 }, (_, index) => `w${String(index + 1).padStart(2, "0")}`)
  const content = [
    {
      type: "tool",
      id: "call_low_tool",
      name: "execute-management",
      time: { created: 2, completed: 3 },
      state: { status: "completed", input: { continuity: words.join(" ") }, content: [{ type: "text", text: "ok" }] },
    },
    { type: "reasoning", text: `**Checked the run**\n\nThe log is at ${log} now.`, time: { created: 3, completed: 4 } },
    { type: "text", text: "After the grouped work" },
  ]
  const messages = [assistant("msg_low_combined", content, 2, 5)]
  await using app = await createAppFixture({
    width: 78,
    height: 40,
    config,
    args: { sessionID: root },
    fetch: (url) => {
      if (url.pathname === `/api/session/${root}`) return json({ data: info(root, "Grouped tool and reasoning") })
      if (url.pathname === `/api/session/${root}/message`) return json({ data: messages, cursor: {} })
      return emptyInbox(url.pathname)
    },
  })
  await app.ready
  const folded = await app.waitForFrame((frame) => frame.includes("+ 1 thought, 1 tool"))
  expect(folded).not.toContain("execute-management")
  expect(folded).not.toContain("_trace.log")
  await click(app, "+ 1 thought, 1 tool")
  const disclosed = await app.waitForFrame(
    (frame) => frame.includes("execute-management") && frame.includes("Checked the run"),
  )
  const summary = disclosed.split("\n").filter((line) => /w\d\d/.test(line))
  expect(summary).toHaveLength(1)
  expect(summary[0]!.trimEnd().endsWith("…")).toBe(true)
  await click(app, "execute-management")
  const full = await app.waitForFrame((frame) => frame.includes("w50"))
  expect(full).toContain("w01")
  await click(app, "Checked the run")
  await waitForHighlightedFrame(app, (frame) => frame.includes(log))
  await click(app, "_trace.log")
  await app.waitFor(() => reveals.length > 0)
  expect(reveals).toEqual([planReveal(log, platform())!.cmd])
})
