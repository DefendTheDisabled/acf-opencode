import { expect, test } from "bun:test"
import { contactTreeRows, foldTitle, type SessionTreeInfo } from "../../src/routes/session/dialog-session-tree"

const info = (id: string, projectID = "a", updated = 1) => ({
  id,
  projectID,
  title: id,
  time: { created: updated, updated },
})
const input = () => ({
  ranks: new Map<string, number>(),
  active: new Map<string, boolean>(),
  live: (_: SessionTreeInfo) => false,
  activity: (session: SessionTreeInfo) => session.time.updated,
  open: new Set<string>(),
  all: false,
  pages: new Map<string, number>(),
  project: (id: string) => id.toUpperCase(),
})

test("project counts remain when every contact folds; a lone inactive contact stays visible", () => {
  const rows = contactTreeRows([info("a1"), info("a2"), info("b1", "b")], input())
  expect(rows.map((row) => row.category)).toEqual(["Interlink · A (2)", "Interlink · B (1)"])
  expect(rows[0]?.fold && foldTitle(rows[0].fold)).toBe("▸ 2 inactive sessions")
  expect(rows[1]?.session?.id).toBe("b1")
})

test("active contacts precede native inactive folds, including bilateral work supplied by the caller", () => {
  const options = input()
  options.live = (session) => session.id === "open-incoming" || session.id === "open-outgoing"
  const rows = contactTreeRows(
    [
      info("closed-new", "a", 100),
      info("closed-old", "a", 1),
      info("open-incoming", "a", 3),
      info("open-outgoing", "a", 2),
    ],
    options,
  )
  expect(rows.flatMap((row) => (row.session ? [row.session.id] : []))).toEqual(["open-incoming", "open-outgoing"])
  expect(rows[2]?.fold?.members).toEqual(["closed-new", "closed-old"])
})

test("expansion and show-all request 50 inactive rows, then an explicit more action advances the page", () => {
  const sessions = Array.from({ length: 121 }, (_, index) => info(`old-${index}`, "a", index + 1))
  const options = input()
  expect(contactTreeRows(sessions, options).flatMap((row) => (row.session ? [row.session] : []))).toHaveLength(0)
  options.open.add("interlink:a")
  const first = contactTreeRows(sessions, options)
  expect(first.flatMap((row) => (row.session ? [row.session] : []))).toHaveLength(50)
  expect(first.at(-1)?.more?.count).toBe(71)
  options.pages.set("interlink:a", 100)
  expect(contactTreeRows(sessions, options).at(-1)?.more?.count).toBe(21)
  options.pages.set("interlink:a", 150)
  expect(contactTreeRows(sessions, options).some((row) => row.more)).toBe(false)
  options.pages.clear()
  options.all = true
  const all = contactTreeRows(sessions, options)
  expect(all.some((row) => row.fold)).toBe(false)
  expect(all.flatMap((row) => (row.session ? [row.session] : []))).toHaveLength(50)
  expect(all.at(-1)?.more?.count).toBe(71)
})

test("a contact beyond the page that wakes is promoted and latched without changing held ranks", () => {
  const sessions = Array.from({ length: 121 }, (_, index) => info(`old-${index}`, "a", index + 1))
  const options = input()
  options.open.add("interlink:a")
  contactTreeRows(sessions, options)
  const rank = options.ranks.get("old-0")
  options.live = (session) => session.id === "old-0"
  const awake = contactTreeRows(sessions, options)
  expect(awake[0]?.session?.id).toBe("old-0")
  options.live = () => false
  expect(contactTreeRows(sessions, options)[0]?.session?.id).toBe("old-0")
  expect(options.ranks.get("old-0")).toBe(rank)
})

test("show-all keeps active first and never folds a project of one", () => {
  const options = input()
  options.all = true
  options.live = (session) => session.id === "active"
  const rows = contactTreeRows(
    [info("recent", "a", 20), info("older", "a", 10), info("active"), info("lone", "b")],
    options,
  )
  expect(rows.flatMap((row) => (row.session ? [row.session.id] : []))).toEqual(["active", "recent", "older", "lone"])
  expect(rows.some((row) => row.fold || row.more)).toBe(false)
})
