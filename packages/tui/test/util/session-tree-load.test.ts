import { describe, expect, test } from "bun:test"
import type { SessionInfo } from "@opencode/client"
import { loadFamily, type FamilyStore } from "../../src/routes/session/dialog-session-tree"

// ACF CP-ocp-070 C6: the Session Tree reads the parts of a family the store does not hold yet.
function session(id: string, parentID?: string) {
  return { id, title: id, parentID, time: { created: 0, updated: 0 } } as unknown as SessionInfo
}

// A store like the client's: `root` follows parentID even to a session it has not read (resolveRoot), `sync` reads a
// session, `children.sync` reads child lists and resolves to those it could not read, and `children.known` says
// whether a session's child list is already held (`held`, or read here).
function fake(server: SessionInfo[], options: { known?: string[]; fail?: string[]; held?: string[] } = {}) {
  const known = new Map<string, SessionInfo>()
  for (const id of options.known ?? []) known.set(id, server.find((item) => item.id === id)!)
  const listed = new Set(options.held ?? [])
  for (const id of listed) for (const child of server.filter((item) => item.parentID === id)) known.set(child.id, child)
  const reads: string[] = []
  const waves: number[] = []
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
    sync: async (id: string) => {
      reads.push(`session:${id}`)
      if (options.fail?.includes(id)) throw new Error("unavailable")
      const found = server.find((item) => item.id === id)
      if (found) known.set(id, found)
    },
    children: {
      sync: async (ids: readonly string[]) => {
        const unread = ids.filter((id) => !listed.has(id))
        if (unread.length) waves.push(unread.length)
        reads.push(...unread.map((id) => `children:${id}`))
        for (const id of ids) {
          if (options.fail?.includes(id)) continue
          listed.add(id)
          for (const child of server.filter((item) => item.parentID === id)) known.set(child.id, child)
        }
        return ids.filter((id) => options.fail?.includes(id))
      },
      known: (id: string) => listed.has(id),
    },
  } as unknown as FamilyStore
  return { store, reads, known, waves }
}

const leaves = (parentID: string, count: number) =>
  Array.from({ length: count }, (_, index) => session(`${parentID}-leaf-${index}`, parentID))

describe("loadFamily", () => {
  const family = [
    session("root"),
    session("review", "root"),
    session("find", "review"),
    session("draft", "root"),
    session("check", "draft"),
  ]

  test("cold start: reads the session on screen, its ancestors, then the whole family", async () => {
    const { store, known, reads } = fake(family)
    expect(await loadFamily(store, "find")).toEqual({ state: "done", failed: 0 })
    expect([...known.keys()].toSorted()).toEqual(["check", "draft", "find", "review", "root"])
    // Each member is one child-list read; no member is read again for its own info.
    expect(reads.filter((value) => !value.startsWith("children:"))).toEqual([
      "session:find",
      "session:review",
      "session:root",
    ])
  })

  test("leaves do not use the limit: a family of 201 leaves is read whole and not reported", async () => {
    const { store, known, reads } = fake([session("root"), ...leaves("root", 201)], { known: ["root"] })
    expect(await loadFamily(store, "root", { limit: 2 })).toEqual({ state: "done", failed: 0 })
    expect(known.size).toBe(202)
    expect(reads).toHaveLength(202)
  })

  test("sessions with subagents use the limit; one the limit leaves unexpanded reports the family", async () => {
    // A chain: each read finds one subagent. The second such read reaches the limit, so the third session waits.
    const chain = [session("root"), session("one", "root"), session("two", "one"), session("three", "two")]
    const { store, known, reads } = fake(chain, { known: ["root"] })
    expect(await loadFamily(store, "root", { limit: 2 })).toEqual({
      state: "done",
      failed: 0,
      stopped: { limit: "family", unchecked: 1 },
    })
    expect(reads).toEqual(["children:root", "children:one"])
    expect(known.has("two")).toBe(true)
    expect(known.has("three")).toBe(false)
    // Three sessions have subagents; with a limit above three, the last session is read too and is a leaf.
    const whole = fake(chain, { known: ["root"] })
    expect(await loadFamily(whole.store, "root", { limit: 4 })).toEqual({ state: "done", failed: 0 })
  })

  test("every read counts against the lookup limit", async () => {
    const { store, reads } = fake([session("root"), ...leaves("root", 5)], { known: ["root"] })
    expect(await loadFamily(store, "root", { lookups: 3 })).toEqual({
      state: "done",
      failed: 0,
      stopped: { limit: "lookups", unchecked: 3 },
    })
    expect(reads).toEqual(["children:root", "children:root-leaf-0", "children:root-leaf-1"])
  })

  test("at most 200 child lists are read at once", async () => {
    const { store, known, waves } = fake([session("root"), ...leaves("root", 450)], { known: ["root"] })
    expect(await loadFamily(store, "root")).toEqual({ state: "done", failed: 0 })
    expect(known.size).toBe(451)
    expect(waves).toEqual([1, 200, 200, 50])
  })

  test("child lists the store holds cost no read and no limit: a warm family loads with no reads", async () => {
    const chain = [session("root"), session("one", "root"), session("two", "one"), session("three", "two")]
    const { store, reads } = fake(chain, { known: ["root"], held: ["root", "one", "two", "three"] })
    expect(await loadFamily(store, "root", { limit: 1, lookups: 1 })).toEqual({ state: "done", failed: 0 })
    expect(reads).toEqual([])
  })

  test("an ancestor that cannot be read counts once, and the family loads from the highest session read", async () => {
    const { store, reads, known } = fake([session("child", "missing"), session("kid", "child")], {
      known: ["child"],
      fail: ["missing"],
    })
    expect(await loadFamily(store, "child")).toEqual({ state: "done", failed: 1 })
    expect(reads).toEqual(["session:missing", "children:child", "children:kid"])
    expect(known.has("kid")).toBe(true)
  })

  test("a child list that cannot be read is reported, and its siblings still load", async () => {
    const { store, known } = fake(
      [session("root"), session("a", "root"), session("b", "root"), session("a1", "a"), session("b1", "b")],
      { known: ["root"], fail: ["a"] },
    )
    expect(await loadFamily(store, "root")).toEqual({ state: "done", failed: 1 })
    expect(known.has("b1")).toBe(true)
    expect(known.has("a1")).toBe(false)
  })

  test("stops reading when the dialog closes", async () => {
    const { store, reads } = fake(family, { known: ["root"] })
    await loadFamily(store, "root", { alive: () => reads.length === 0 })
    expect(reads).toEqual(["children:root"])
  })
})
