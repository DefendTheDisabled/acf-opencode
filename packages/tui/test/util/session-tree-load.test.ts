import { describe, expect, test } from "bun:test"
import type { SessionInfo } from "@opencode/client"
import { loadFamily, type FamilyStore } from "../../src/routes/session/dialog-session-tree"

// ACF CP-ocp-070 C6: the Session Tree reads the parts of a family the store does not hold yet.
function session(id: string, parentID?: string) {
  return { id, title: id, parentID, time: { created: 0, updated: 0 } } as unknown as SessionInfo
}

// A store like the client's: `root` follows parentID even to a session it has not read (resolveRoot), and `sync`
// reads a session, with its child list when asked.
function fake(server: SessionInfo[], options: { known?: string[]; fail?: string[] } = {}) {
  const known = new Map<string, SessionInfo>()
  for (const id of options.known ?? []) known.set(id, server.find((item) => item.id === id)!)
  const reads: string[] = []
  const store = {
    get: (id: string) => known.get(id),
    list: () => [...known.values()],
    root: (id: string) => {
      const seen = new Set([id])
      let current = id
      let parent = known.get(id)?.parentID
      while (parent && !seen.has(parent)) {
        seen.add(parent)
        current = parent
        parent = known.get(parent)?.parentID
      }
      return current
    },
    sync: async (id: string, input?: { children?: boolean }) => {
      reads.push(`${input?.children ? "family" : "session"}:${id}`)
      if (options.fail?.includes(id)) throw new Error("unavailable")
      const found = server.find((item) => item.id === id)
      if (found) known.set(id, found)
      if (input?.children) for (const child of server.filter((item) => item.parentID === id)) known.set(child.id, child)
    },
  } as unknown as FamilyStore
  return { store, reads, known }
}

describe("loadFamily", () => {
  const family = [
    session("root"),
    session("review", "root"),
    session("find", "review"),
    session("draft", "root"),
    session("check", "draft"),
  ]

  test("cold start: reads the session on screen, its ancestors, then the whole family", async () => {
    const { store, known } = fake(family)
    expect(await loadFamily(store, "find")).toEqual({ state: "done", failed: 0, truncated: false })
    expect([...known.keys()].toSorted()).toEqual(["check", "draft", "find", "review", "root"])
  })

  test("a family cut off at the limit is reported, even when the last expanded session is a leaf", async () => {
    // Root, then its first child (a leaf), are expanded; the second child, which has a child, waits in the queue.
    const { store, known } = fake(
      [session("root"), session("leaf", "root"), session("branch", "root"), session("twig", "branch")],
      {
        known: ["root"],
      },
    )
    expect(await loadFamily(store, "root", { limit: 2 })).toEqual({ state: "done", failed: 0, truncated: true })
    expect(known.has("leaf") && known.has("branch")).toBe(true)
    expect(known.has("twig")).toBe(false)
    const whole = fake(family, { known: ["root"] })
    expect(await loadFamily(whole.store, "root", { limit: 5 })).toEqual({ state: "done", failed: 0, truncated: false })
  })

  test("an ancestor that cannot be read counts once, and the family loads from the highest session read", async () => {
    const { store, reads, known } = fake([session("child", "missing"), session("kid", "child")], {
      known: ["child"],
      fail: ["missing"],
    })
    expect(await loadFamily(store, "child")).toEqual({ state: "done", failed: 1, truncated: false })
    expect(reads).toEqual(["session:missing", "family:child", "family:kid"])
    expect(known.has("kid")).toBe(true)
  })

  test("the 200 lookup limit is not a 200-row limit, and a failed read does not hide it", async () => {
    const records = [session("root"), ...Array.from({ length: 201 }, (_, index) => session(`child-${index}`, "root"))]
    for (const fail of [[], ["child-0"]]) {
      const { store, known, reads } = fake(records, { known: ["root"], fail })
      expect(await loadFamily(store, "root")).toEqual({ state: "done", failed: fail.length, truncated: true })
      expect(known.size).toBe(202)
      expect(reads.filter((value) => value.startsWith("family:"))).toHaveLength(200)
    }
  })

  test("stops reading when the dialog closes", async () => {
    const { store, reads } = fake(family, { known: ["root"] })
    await loadFamily(store, "root", { alive: () => reads.length === 0 })
    expect(reads).toEqual(["family:root"])
  })
})
