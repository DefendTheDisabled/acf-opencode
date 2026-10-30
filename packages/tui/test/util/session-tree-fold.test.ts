import { expect, test } from "bun:test"
import type { SessionInfo } from "@opencode/client"
import {
  foldTitle,
  foldTreeRows,
  sessionTreeRows,
  type FoldedTreeRow,
} from "../../src/routes/session/dialog-session-tree"

// ACF CP-ocp-095: which branches fold, what a fold row says, and what opening one shows.

function info(id: string, updated: number, parentID?: string): SessionInfo {
  return {
    id,
    title: id,
    parentID,
    projectID: "proj_test",
    location: { directory: "/tmp/opencode" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: updated, updated },
  } as SessionInfo
}

const show = (rows: FoldedTreeRow[]) =>
  rows.map(
    (row) => row.prefix + (row.fold ? foldTitle(row.fold) : row.session.id) + (row.group ? ` [${row.group}]` : ""),
  )

// root ─ busy (running) ─ busy.idle1, busy.idle2 (idle), busy.run (running)
//      ─ quiet (idle) ─ quiet.child (idle)
//      ─ alone (idle)
const family = [
  info("root", 1),
  info("busy", 50, "root"),
  info("busy.idle1", 11, "busy"),
  info("busy.idle2", 12, "busy"),
  info("busy.run", 13, "busy"),
  info("quiet", 40, "root"),
  info("quiet.child", 45, "quiet"),
  info("alone", 30, "root"),
]
const running = new Set(["busy", "busy.run"])
const rank = (session: SessionInfo) => session.time.updated
const rows = (open: string[] = [], keep?: string, active = running) =>
  foldTreeRows(family, "root", rank, (session) => active.has(session.id), new Set(open), keep)

test("idle branches fold after the active ones, at every level, counting every session in them", () => {
  expect(show(rows())).toEqual([
    "root",
    "├─ busy",
    "│  ├─ busy.run",
    "│  └─ ▸ 2 inactive subagents",
    "└─ ▸ 3 inactive subagents",
  ])
  const fold = rows().at(-1)!.fold!
  expect(fold).toEqual({ key: "root", members: ["quiet", "quiet.child", "alone"], last: 45, open: false })
})

test("an open fold shows its branches after it at their own depth, in rank order, each row naming its fold", () => {
  expect(show(rows(["root"]))).toEqual([
    "root",
    "├─ busy",
    "│  ├─ busy.run",
    "│  └─ ▸ 2 inactive subagents",
    "├─ ▾ 3 inactive subagents",
    "├─ quiet [root]",
    "│  └─ quiet.child [root]",
    "└─ alone [root]",
  ])
})

test("a fold is a filter: open folds keep each row's depth, and showing every branch gives the plain tree", () => {
  const line = (row: FoldedTreeRow) => (row.fold ? "fold" : `${row.depth} ${row.prefix}${row.session.id}`)
  const plain = sessionTreeRows(family, "root", rank).map((row) => `${row.depth} ${row.prefix}${row.session.id}`)
  const everyone = new Set(family.map((session) => session.id))
  expect(rows([], undefined, everyone).map(line)).toEqual(plain)
  expect(rows([], "alone", everyone).map(line)).toEqual(plain)
  // Here the active branches already lead the held order, so opening every fold gives the same rows.
  expect(rows(["root", "busy"]).flatMap((row) => (row.fold ? [] : [line(row)]))).toEqual(plain)
  // A low-ranked session kept on screen stays ahead of the open fold; connectors follow the rows as shown.
  expect(show(rows(["root"], "alone"))).toEqual([
    "root",
    "├─ busy",
    "│  ├─ busy.run",
    "│  └─ ▸ 2 inactive subagents",
    "├─ alone",
    "├─ ▾ 2 inactive subagents",
    "└─ quiet [root]",
    "   └─ quiet.child [root]",
  ])
})

test("a running descendant keeps its whole branch, and the session on screen keeps its own", () => {
  expect(show(rows([], undefined, new Set(["quiet.child"])))).toEqual([
    "root",
    "├─ quiet",
    "│  └─ quiet.child",
    "└─ ▸ 5 inactive subagents",
  ])
  // Viewing idle quiet.child keeps quiet; alone is then the only idle branch at the root, so it is shown as itself.
  expect(show(rows([], "quiet.child"))).toEqual([
    "root",
    "├─ busy",
    "│  ├─ busy.run",
    "│  └─ ▸ 2 inactive subagents",
    "├─ quiet",
    "│  └─ quiet.child",
    "└─ alone",
  ])
})

test("a lone idle session is shown as itself, not as a fold of one", () => {
  const two = family.filter((session) => !session.id.startsWith("quiet") && session.id !== "busy.idle2")
  expect(show(foldTreeRows(two, "root", rank, (session) => running.has(session.id), new Set()))).toEqual([
    "root",
    "├─ busy",
    "│  ├─ busy.run",
    "│  └─ busy.idle1",
    "└─ alone",
  ])
  expect(foldTitle({ key: "root", members: ["alone"], last: 0, open: false })).toBe("▸ 1 inactive subagent")
})
