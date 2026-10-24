import { describe, expect, test } from "bun:test"
import type { SessionInfo } from "@opencode/client"
import { sessionTreeRows, sessionTreeTitle } from "../../src/routes/session/dialog-session-tree"
import {
  breadcrumbLabel,
  fitHeaderLeft,
  headerLineLayout,
  sessionPath,
  siblingPosition,
} from "../../src/routes/session/header"
import { stringWidth } from "../../src/util/string-width"

// ACF CP-ocp-070 C6/C8: the Session Tree's rows and the navigation header's pure parts.
function session(id: string, title: string, parentID?: string, created = 0, agent?: string) {
  return { id, title, parentID, agent, time: { created, updated: created } } as unknown as SessionInfo
}

// IDs after the 2026-08-14 rollover sort low; creation time, not the ID, must order them.
const sessions = [
  session("ses_root", "Root", undefined, 1),
  session("ses_zzz_old", "Old child (@general subagent)", "ses_root", 10, "general"),
  session("ses_aaa_new", "New child", "ses_root", 20, "explore"),
  session("ses_grand", "Grandchild", "ses_zzz_old", 30, "general"),
  session("ses_great", "Great-grandchild", "ses_grand", 40, "general"),
  session("ses_other", "Unrelated root", undefined, 5),
]

describe("sessionTreeRows", () => {
  test("lists the root and every descendant, children newest first, with connectors", () => {
    const rows = sessionTreeRows(sessions, "ses_root")
    expect(rows.map((row) => [row.prefix, row.session.id])).toEqual([
      ["", "ses_root"],
      ["├─ ", "ses_aaa_new"],
      ["└─ ", "ses_zzz_old"],
      ["   └─ ", "ses_grand"],
      ["      └─ ", "ses_great"],
    ])
  })

  test("a middle child's descendants keep the vertical connector", () => {
    const rows = sessionTreeRows([...sessions, session("ses_kid", "Kid", "ses_aaa_new", 25, "general")], "ses_root")
    expect(rows.find((row) => row.session.id === "ses_kid")?.prefix).toBe("│  └─ ")
  })

  test("an unknown root gives no rows, and a cycle does not loop", () => {
    expect(sessionTreeRows(sessions, "ses_missing")).toEqual([])
    const cyclic = [session("a", "A", "b", 1), session("b", "B", "a", 2)]
    expect(sessionTreeRows(cyclic, "a").map((row) => row.session.id)).toEqual(["a", "b"])
  })
})

describe("sessionTreeTitle", () => {
  test("root keeps its title; descendants read Agent: title without the generated suffix", () => {
    expect(sessionTreeTitle(sessions[0]!, 0)).toBe("Root")
    expect(sessionTreeTitle(sessions[1]!, 1)).toBe("General: Old child")
    expect(sessionTreeTitle(sessions[2]!, 1)).toBe("Explore: New child")
  })
})

describe("navigation header", () => {
  const get = (id: string) => sessions.find((item) => item.id === id)

  test("path runs from the root to the session on screen", () => {
    expect(sessionPath(get, "ses_great").map((item) => item.id)).toEqual([
      "ses_root",
      "ses_zzz_old",
      "ses_grand",
      "ses_great",
    ])
    const cyclic = [session("a", "A", "b"), session("b", "B", "a")]
    expect(sessionPath((id) => cyclic.find((item) => item.id === id), "a").length).toBe(2)
  })

  test("labels are titles, without the generated suffix", () => {
    expect(breadcrumbLabel(sessions[1]!)).toBe("Old child")
    expect(breadcrumbLabel(sessions[0]!)).toBe("Root")
  })

  test("position counts siblings by creation time", () => {
    expect(siblingPosition(sessions, sessions[1]!)).toEqual({ index: 1, total: 2 })
    expect(siblingPosition(sessions, sessions[2]!)).toEqual({ index: 2, total: 2 })
    expect(siblingPosition(sessions, sessions[0]!)).toEqual({ index: 0, total: 0 })
  })

  test("line 2 drops cost, then Tree, then keys, then the right-hand group", () => {
    const items = [
      { id: "session.parent", label: "Parent", key: "↑" },
      { id: "session.child.previous", label: "Prev", key: "←" },
      { id: "session.child.next", label: "Next", key: "→" },
      { id: "session.tree", label: "Tree", key: "ctrl+x s" },
    ]
    const left = "General  (1 of 2)  232.0K (85%)"
    const full = headerLineLayout({ left, cost: "$0.12", items, width: 120 })
    expect(full.cost).toBe(true)
    expect(full.items.map((item) => item.text)).toEqual(["Parent ↑", "Prev ←", "Next →", "Tree ctrl+x s"])
    const noCost = headerLineLayout({ left, cost: "$0.12", items, width: 75 })
    expect(noCost.cost).toBe(false)
    expect(noCost.items).toHaveLength(4)
    const noTree = headerLineLayout({ left, cost: "$0.12", items, width: 60 })
    expect(noTree.items.map((item) => item.id)).not.toContain("session.tree")
    const noKeys = headerLineLayout({ left, items, width: 52 })
    expect(noKeys.items.map((item) => item.text)).toEqual(["Parent", "Prev", "Next"])
    const bare = headerLineLayout({ left, items, width: 40 })
    expect(bare.items).toEqual([])
  })

  test("line 2 keeps the interrupt after the navigation buttons go, so its armed hint stays (CP-ocp-070)", () => {
    const items = [
      { id: "session.interrupt", label: "Interrupt again", key: "ctrl+x k" },
      { id: "session.parent", label: "Parent", key: "" },
      { id: "session.child.previous", label: "Prev", key: "" },
      { id: "session.child.next", label: "Next", key: "" },
      { id: "session.tree", label: "Tree", key: "ctrl+x s" },
    ]
    // An 80-column window: 72 columns for the header, a long agent name with its position and usage.
    const left = "Associate-gpt  (2 of 3)  232.0K (85%)"
    const narrow = headerLineLayout({ left, items, width: 72 })
    expect(narrow.items.map((item) => item.text)).toEqual(["Interrupt again ctrl+x k"])
    const tighter = headerLineLayout({ left, items, width: 56 })
    expect(tighter.items.map((item) => item.text)).toEqual(["Interrupt again"])
  })

  test("line 2's left part drops the position, then shortens the agent, keeping the usage; never over the width", () => {
    const input = { agent: "General", position: "(1 of 2)", usage: "232.0K (85%)" }
    expect(fitHeaderLeft(input, 40)).toEqual({ agent: "General", rest: "  (1 of 2)  232.0K (85%)" })
    expect(fitHeaderLeft(input, 25)).toEqual({ agent: "General", rest: "  232.0K (85%)" })
    const short = fitHeaderLeft(input, 18)
    expect(short.rest).toBe("  232.0K (85%)")
    expect(short.agent.length).toBeLessThan("General".length)
    for (let columns = 1; columns <= 40; columns++) {
      const fit = fitHeaderLeft(input, columns)
      expect(stringWidth(fit.agent + fit.rest)).toBeLessThanOrEqual(columns)
    }
  })
})
