import { expect, test } from "bun:test"
import type { SessionInfo } from "@opencode/client"
import { createAppFixture } from "../../fixture/app"
import { contactMapFixture } from "../../fixture/interlink-contacts"
import { interlinkIDs } from "../../fixture/interlink-window"
import { tmpdir } from "../../fixture/fixture"
import { formatSessionIdShort } from "../../../src/util/session-id"
import { contactTreeRows, foldTitle, type SessionTreeInfo } from "../../../src/routes/session/dialog-session-tree"

// ACF: the Interlink section shows a contact's running or asking subagents under it, as the main section shows a
// family's, from the sessions the client already holds, and reads none to do so.
const settings = { animations: false, keybinds: { "session.tree": "f6" } }
const subagent = (id: string, title: string, parentID: string, projectID: string, directory: string) =>
  ({
    id,
    title,
    agent: "general",
    parentID,
    projectID,
    location: { directory },
    model: { providerID: "fixture", id: "model" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 50, updated: 50 },
  }) as SessionInfo
const ids = {
  build: "ses_b5buildl0IIIIIIII",
  waiting: "ses_b5waitingJJJJJJJJ",
  helper: "ses_b5helper0KKKKKKKK",
  finished: "ses_b5finishLLLLLLLL",
  asking: "ses_b5asking0MMMMMMMM",
  unheld: "ses_b5unheld0NNNNNNNN",
  orphan: "ses_b5orphan0OOOOOOOO",
}
const lines = (frame: string) => frame.split("\n").filter((line) => !line.includes("Open tasks:"))
const rowOf = (frame: string, needle: string) => lines(frame).find((line) => line.includes(needle))
/** The row's gutter cell: the first character after the dialog's left inset. */
const gutter = (frame: string, needle: string) => rowOf(frame, needle)?.trimStart()[0]
/** Whether `child` is the row just below `parent`, one tree level deeper. */
const under = (frame: string, parent: string, child: string) => {
  const rows = lines(frame)
  const index = rows.findIndex((line) => line.includes(parent))
  const below = rows[index + 1]
  if (index < 0 || !below?.includes(child)) return false
  // The tree connector's column, not the title's: a label before the title would move it.
  return below.indexOf("─ ") > rows[index]!.indexOf("─ ")
}
const folds = (frame: string) => lines(frame).filter((line) => / \d+ inactive sessions?/.test(line))

test("a contact's running or asking subagents are listed under it and make it active; idle ones are not", async () => {
  const fake = contactMapFixture({ inactive: 4 })
  const [first, second, third, fourth] = fake.history
  const reads = (id: string) => fake.calls.metadata.filter((item) => item === id).length
  const idle = formatSessionIdShort(interlinkIDs.idle)
  // The idle contact holds an open task but is missing from the contact read, so only that task names it.
  fake.members.delete(interlinkIDs.idle)
  fake.records.push(
    // It waits on a running subagent, here in another project than its own.
    subagent(ids.build, "Build lead", interlinkIDs.idle, "proj_b5", "/work/review"),
    // A contact without an open task: a held idle subagent waiting on a running one.
    subagent(ids.waiting, "Waiting lead", first!.id, "proj_history", "/cold/history"),
    subagent(ids.helper, "Running helper", ids.waiting, "proj_history", "/cold/history"),
    // The control: a held subagent that neither runs nor asks.
    subagent(ids.finished, "Finished helper", second!.id, "proj_history", "/cold/history"),
    subagent(ids.asking, "Asking helper", third!.id, "proj_history", "/cold/history"),
    // A running subagent under a parent the client does not hold is not placed, and nothing is read to place it.
    subagent(ids.unheld, "Unheld lead", fourth!.id, "proj_history", "/cold/history"),
    subagent(ids.orphan, "Orphan helper", ids.unheld, "proj_history", "/cold/history"),
  )
  for (const id of [ids.build, ids.helper, ids.orphan]) fake.state.active.add(id)
  const state = await tmpdir()
  await using app = await createAppFixture({
    width: 140,
    // Tall enough for every row with show all.
    height: 90,
    state: state.path,
    config: settings,
    args: { sessionID: interlinkIDs.root },
    fetch: fake.handler,
  })
  await app.ready
  await app.waitForFrame((frame) => frame.includes("ctrl+p commands"))
  for (const [index, id] of [ids.waiting, ids.finished, ids.asking].entries())
    app.events.emit({
      id: `evt_subagent_created${index}`,
      created: index + 1,
      type: "session.created",
      location: { directory: "/cold/history" },
      data: { sessionID: id },
    } as never)
  await app.waitForFrame(() => [ids.waiting, ids.finished, ids.asking].every((id) => reads(id) > 0))
  app.mockInput.pressKey("F6")
  const opened = await app.waitForFrame(
    (frame) => frame.includes("Running helper") && frame.includes("Build lead") && !frame.includes("Loading Interlink"),
    { maxPasses: 300 },
  )
  expect(under(opened, idle, "Build lead")).toBe(true)
  expect(gutter(opened, "Build lead")).toBe("⋯")
  expect(gutter(opened, idle)).not.toBe("⋯")
  // Named as the family's subagents are, not as a contact.
  expect(rowOf(opened, "Build lead")).toContain("General: Build lead")
  expect(under(opened, "History 000", "Waiting lead")).toBe(true)
  expect(under(opened, "Waiting lead", "Running helper")).toBe(true)
  expect(gutter(opened, "Running helper")).toBe("⋯")
  expect(gutter(opened, "Waiting lead")).not.toBe("⋯")
  // Counts are of contacts; the contacts with idle or unplaced subagents fold.
  expect(opened).toContain("Interlink · Z history (4)")
  expect(opened).toContain("Interlink · Reviews (2)")
  expect(folds(opened)).toEqual([expect.stringContaining("3 inactive sessions")])
  for (const title of ["History 001", "Finished helper", "Asking helper", "Unheld lead", "Orphan helper"])
    expect(opened).not.toContain(title)

  // A question promotes its subagent and contact at once; the idle subagent still is not listed.
  app.events.emit({
    id: "evt_subagent_ask",
    created: 10,
    type: "permission.asked",
    data: { id: "per_subagent", sessionID: ids.asking, action: "shell", resources: ["git status"] },
  } as never)
  const asked = await app.waitForFrame((frame) => frame.includes("Asking helper"))
  expect(under(asked, "History 002", "Asking helper")).toBe(true)
  expect(gutter(asked, "Asking helper")).toBe("!")
  expect(asked).not.toContain("Finished helper")
  // Answered and finished, shown rows keep their place while the window is open.
  app.events.emit({
    id: "evt_subagent_reply",
    created: 11,
    type: "permission.replied",
    data: { sessionID: ids.asking, requestID: "per_subagent", reply: "once" },
  } as never)
  app.events.emit({
    id: "evt_helper_done",
    created: 12,
    type: "session.execution.succeeded",
    data: { sessionID: ids.helper },
  } as never)
  const settled = await app.waitForFrame(
    (frame) => gutter(frame, "Asking helper") !== "!" && gutter(frame, "Running helper") !== "⋯",
  )
  expect(under(settled, "Waiting lead", "Running helper")).toBe(true)
  expect(under(settled, "History 002", "Asking helper")).toBe(true)

  // Show all keeps each subagent under its contact and leaves no fold behind.
  app.mockInput.pressKey("a", { ctrl: true })
  const all = await app.waitForFrame((frame) => frame.includes("History 001") && frame.includes("History 003"))
  expect(under(all, "History 000", "Waiting lead")).toBe(true)
  expect(under(all, "Waiting lead", "Running helper")).toBe(true)
  expect(under(all, "History 002", "Asking helper")).toBe(true)
  expect(folds(all)).toEqual([])
  expect(all).not.toContain("Finished helper")
  expect(all).not.toContain("Orphan helper")
  app.mockInput.pressKey("a", { ctrl: true })
  await app.waitForFrame((frame) => folds(frame).length === 1 && !frame.includes("History 001"))

  // A deleted subagent takes its parents' rows with it; its contact folds, and no fold is left inside a contact.
  app.events.emit({
    id: "evt_helper_deleted",
    created: 13,
    type: "session.deleted",
    data: { sessionID: ids.helper },
  } as never)
  const deleted = await app.waitForFrame((frame) => !frame.includes("Running helper"))
  expect(deleted).not.toContain("Waiting lead")
  expect(deleted).not.toContain("History 000")
  expect(folds(deleted)).toEqual([expect.stringContaining("3 inactive sessions")])

  // Reopened, the contacts whose subagents stopped fold again; the running one stays under its contact.
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Sessions   User Activity   Shell"))
  app.mockInput.pressKey("F6")
  const reopened = await app.waitForFrame(
    (frame) => frame.includes("Build lead") && frame.includes("4 inactive sessions"),
    { maxPasses: 300 },
  )
  expect(under(reopened, idle, "Build lead")).toBe(true)
  expect(reopened).not.toContain("Asking helper")
  expect(reopened).toContain("Interlink · Z history (4)")
  // Nothing was read to place a subagent: not its unheld parent, not a contact.
  for (const id of [ids.unheld, interlinkIDs.idle, first!.id, second!.id, third!.id, fourth!.id])
    expect(reads(id)).toBe(0)
}, 60_000)

test("a running subagent is placed once its parent arrives; one that finished first is not", async () => {
  const fake = contactMapFixture({ inactive: 3 })
  const [first, second] = fake.history
  const late = { parent: "ses_b5lateprPPPPPPPP", child: "ses_b5latechQQQQQQQQ" }
  const done = { parent: "ses_b5doneprRRRRRRRR", child: "ses_b5donechSSSSSSSS" }
  fake.records.push(
    subagent(late.parent, "Late parent", first!.id, "proj_history", "/cold/history"),
    subagent(late.child, "Late child", late.parent, "proj_history", "/cold/history"),
    subagent(done.parent, "Done parent", second!.id, "proj_history", "/cold/history"),
    subagent(done.child, "Done child", done.parent, "proj_history", "/cold/history"),
  )
  fake.state.active.add(late.child)
  fake.state.active.add(done.child)
  const state = await tmpdir()
  await using app = await createAppFixture({
    width: 140,
    height: 60,
    state: state.path,
    config: settings,
    args: { sessionID: interlinkIDs.root },
    fetch: fake.handler,
  })
  await app.ready
  await app.waitForFrame((frame) => frame.includes("ctrl+p commands"))
  app.mockInput.pressKey("F6")
  const opened = await app.waitForFrame(
    (frame) => frame.includes("Interlink · Z history (3)") && !frame.includes("Loading Interlink"),
    { maxPasses: 300 },
  )
  // Neither parent is held, so neither child can be placed yet.
  expect(folds(opened)).toEqual([expect.stringContaining("3 inactive sessions")])
  expect(opened).not.toContain("Late child")
  // One child finishes before its parent arrives; the other still runs when its parent does.
  app.events.emit({
    id: "evt_done_child",
    created: 20,
    type: "session.execution.succeeded",
    data: { sessionID: done.child },
  } as never)
  for (const [index, id] of [done.parent, late.parent].entries())
    app.events.emit({
      id: `evt_parent_created${index}`,
      created: 21 + index,
      type: "session.created",
      location: { directory: "/cold/history" },
      data: { sessionID: id },
    } as never)
  const placed = await app.waitForFrame((frame) => frame.includes("Late child"), { maxPasses: 300 })
  expect(under(placed, "History 000", "Late parent")).toBe(true)
  expect(under(placed, "Late parent", "Late child")).toBe(true)
  expect(gutter(placed, "Late child")).toBe("⋯")
  expect(placed).not.toContain("Done parent")
  expect(placed).not.toContain("Done child")
  expect(folds(placed)).toEqual([expect.stringContaining("2 inactive sessions")])
}, 60_000)

test("a busy contact's subagents neither count nor take an inactive contact's place on the page", () => {
  const info = (id: string, parentID?: string, updated = 1) => ({
    id,
    parentID,
    projectID: "a",
    title: id,
    time: { created: updated, updated },
  })
  const idle = Array.from({ length: 49 }, (_, index) => info(`idle-${index}`, undefined, index + 1))
  const input = {
    ranks: new Map<string, number>(),
    active: new Map<string, boolean>(),
    live: (session: SessionTreeInfo) => session.id === "leaf",
    activity: (session: SessionTreeInfo) => session.time.updated,
    open: new Set<string>(["interlink:a"]),
    all: false,
    pages: new Map<string, number>(),
    project: (id: string) => id.toUpperCase(),
  }
  const rows = contactTreeRows([...idle, info("busy"), info("parent", "busy"), info("leaf", "parent")], input)
  expect(rows[0]?.category).toBe("Interlink · A (50)")
  expect(rows.slice(0, 3).map((row) => [row.session?.id, row.depth])).toEqual([
    ["busy", 1],
    ["parent", 2],
    ["leaf", 3],
  ])
  const fold = rows.find((row) => row.fold)?.fold
  expect(fold && foldTitle(fold)).toBe("▾ 49 inactive sessions")
  expect(rows.filter((row) => row.session?.id.startsWith("idle-"))).toHaveLength(49)
  expect(rows.some((row) => row.more)).toBe(false)
})
