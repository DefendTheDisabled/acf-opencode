import { afterEach, expect, spyOn, test } from "bun:test"
import type { SessionInfo } from "@opencode/client"
import { rankFamily, sessionTreeRows, treeStamp } from "../../src/routes/session/dialog-session-tree"
import { Locale } from "../../src/util/locale"

const session = (id: string, created: number, updated: number, parentID?: string) =>
  ({ id, parentID, time: { created, updated } }) as SessionInfo
const rows = (family: SessionInfo[], ranks?: Map<string, number>) =>
  sessionTreeRows(family, "root", ranks ? (item) => ranks.get(item.id)! : undefined).map((row) => row.session.id)

afterEach(() => Locale.setClock(undefined))

test("CP-ocp-077 treeStamp: local zero-padded date and effective-clock separator", () => {
  const at = new Date(2026, 0, 5, 15, 2).getTime()
  const native = Date.prototype.toLocaleTimeString
  const fixed = spyOn(Date.prototype, "toLocaleTimeString").mockImplementation(function (
    this: Date,
    _?: Intl.LocalesArgument,
    options?: Intl.DateTimeFormatOptions,
  ) {
    return native.call(this, "en-US", options)
  })
  try {
    Locale.setClock("24h")
    expect(treeStamp(at)).toBe("01-05T15:02")
    Locale.setClock("12h")
    expect(treeStamp(at)).toBe("01-05 3:02 PM")
    Locale.setClock(undefined)
    for (const locale of ["en-US", "en-GB"]) {
      const resolved = spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue(
        new Intl.DateTimeFormat(locale, { timeStyle: "short" }).resolvedOptions(),
      )
      try {
        expect(treeStamp(at)).toBe(`01-05${locale === "en-US" ? " " : "T"}${Locale.time(at)}`)
      } finally {
        resolved.mockRestore()
      }
    }
  } finally {
    fixed.mockRestore()
  }
})

test("CP-ocp-077 ranks a branch by its latest descendant, without changing the default creation order", () => {
  const family = [
    session("root", 1, 1),
    session("old", 10, 15, "root"),
    session("new", 20, 25, "root"),
    session("leaf", 30, 99, "old"),
  ]
  const ranks = new Map<string, number>()
  rankFamily(family, ranks, (item) => item.time.updated)
  expect(rows(family)).toEqual(["root", "new", "old", "leaf"])
  expect(rows(family, ranks)).toEqual(["root", "old", "leaf", "new"])
  expect(ranks.get("root")).toBe(99)
  expect(ranks.get("old")).toBe(99)
})

test("CP-ocp-077 running ranks share one now, then tie by creation and wrap-safe ID", () => {
  const family = [
    session("root", 1, 9999),
    session("z", 10, 100, "root"),
    session("b", 20, 1, "root"),
    session("a", 20, 1, "root"),
  ]
  const ranks = new Map<string, number>()
  const now = 500
  rankFamily(family, ranks, (item) => (item.parentID ? now : item.time.updated))
  expect(rows(family, ranks)).toEqual(["root", "a", "b", "z"])
  expect([ranks.get("z"), ranks.get("b"), ranks.get("a")]).toEqual([now, now, now])
})

test("CP-ocp-077 held ranks survive activity/status changes; late descendants get only their own rank", () => {
  const family = [session("root", 1, 1), session("old", 10, 15, "root"), session("new", 20, 25, "root")]
  const ranks = new Map<string, number>()
  rankFamily(family, ranks, (item) => item.time.updated)
  family[1]!.time.updated = 900
  family.push(session("late", 30, 1000, "old"))
  rankFamily(family, ranks, (item) => (item.id === "old" ? 2000 : item.time.updated))
  expect(ranks.get("old")).toBe(15)
  expect(ranks.get("root")).toBe(25)
  expect(ranks.get("late")).toBe(1000)
  expect(rows(family, ranks)).toEqual(["root", "new", "old", "late"])
  const reopened = new Map<string, number>()
  rankFamily(family, reopened, (item) => item.time.updated)
  expect(rows(family, reopened)).toEqual(["root", "old", "late", "new"])
})

test("CP-ocp-077 malformed cycles terminate", () => {
  const ranks = new Map<string, number>()
  rankFamily([session("a", 1, 10, "b"), session("b", 2, 20, "a")], ranks, (item) => item.time.updated)
  expect([...ranks.keys()].sort()).toEqual(["a", "b"])
})
