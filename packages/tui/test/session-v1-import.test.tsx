import { describe, expect, test } from "bun:test"
import { Identifier } from "@opencode/schema/identifier"
import { SessionTurn } from "@opencode/util/session-turn"
import { userOnly } from "@opencode/plugin/effect/acf-context"
import { V1History } from "../../core/test/fixture/v1-history"
import type { SessionMessageInfo } from "@opencode/client/promise"
import { Timeline } from "../../session-ui/src/timeline/projection"
import { createSession, sessionHistory } from "../src/mini/session.shared"
import { reduceSessionRows } from "../src/routes/session/rows"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

// Node-side tests of the real full TUI. Every row below is the v1 importer's own output (Core test fixture), served
// through the app's HTTP client as the server would; nothing here copies a TUI predicate.
const wire = (rows: ReadonlyArray<{ id: string; type: string; data: Record<string, unknown> }>) =>
  rows.map((row) => ({ id: row.id, type: row.type, ...row.data }))

// v1 message IDs: `msg_`, the low 48 bits of (milliseconds * 0x1000 + counter) as 12 hex, then 14 base62.
const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
function v1IDs(count: number) {
  let state = 20_260_101
  return Array.from({ length: count }, (_, index) => {
    const time = (BigInt(1_790_000_000_000 + index * 1000) * 0x1000n) & 0xffffffffffffn
    const suffix = Array.from(
      { length: 14 },
      () => alphabet[(state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff) % 62],
    )
    return `msg_${time.toString(16).padStart(12, "0")}${suffix.join("")}`
  })
}

function open(id: string, rows: unknown[], revert?: unknown) {
  const session = {
    id,
    title: "Imported v1 history",
    projectID: "proj_test",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
    ...(revert === undefined ? {} : { revert }),
  }
  return createAppFixture({
    width: 120,
    height: 40,
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
    args: { sessionID: id },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${id}`) return json({ data: session })
      if (url.pathname === `/api/session/${id}/inbox`) return json({ data: [] })
      if (url.pathname === `/api/session/${id}/message`) return json({ data: rows.toReversed(), cursor: {} })
    },
  })
}

describe("imported v1 history in the full TUI", () => {
  test("ignored-only receipts are collapsed user-only rows, expandable without adding a human turn", async () => {
    const report = "Imported management receipt\nOriginal report body\n  Indented report detail"
    const imported = V1History.transform(
      [V1History.user("msg_typed", 1), V1History.user("msg_ignored", 2)],
      [
        V1History.part("typed", "msg_typed", { type: "text", text: "A typed prompt before an internal carrier" }),
        V1History.part("ignored", "msg_ignored", { type: "text", text: report, ignored: true }),
      ],
    )
    // Model the typed HTTP boundary: V1History already schema-decodes every actual importer row.
    const messages = wire(imported.messages) as SessionMessageInfo[]
    expect(messages.map((message) => [message.id, message.type])).toEqual([
      ["msg_typed", "user"],
      ["msg_ignored", "synthetic"],
    ])
    expect(
      Timeline.constructSessionMessageRows(messages, true, { type: "idle" }).rows.filter(
        (row) => row._tag === "UserMessage",
      ),
    ).toHaveLength(1)
    const mini = createSession(messages)
    expect(mini.turns).toHaveLength(1)
    expect(sessionHistory(mini)).toHaveLength(1)
    await using setup = await open(`ses_ignored_${crypto.randomUUID()}`, messages)
    await setup.ready
    const frame = await setup.waitForFrame((value) => value.includes("A typed prompt before an internal carrier"))
    expect(frame).toContain("+ Imported management receipt")
    expect(frame).not.toContain("Original report body")
    const lines = frame.split("\n")
    const at = lines.findIndex((line) => line.includes("+ Imported management receipt"))
    expect(at).toBeGreaterThanOrEqual(0)
    await setup.mockMouse.click(lines[at].indexOf("+ Imported management receipt") + 1, at)
    const expanded = await setup.waitForFrame((value) => value.includes("Original report body"))
    expect(expanded).toContain("Indented report detail")
    // The renderer shows an imported receipt as an ordinary collapsed notice, with no audience label (removed 2026-11-13).
    expect(frame.replace(/\s+/g, " ")).not.toContain("User only · not sent to model")
    expect(expanded.replace(/\s+/g, " ")).not.toContain("User only · not sent to model")
  })

  test.each(["medium", "low"] as const)("a post-import receipt does not finish active work (%s)", (verbosity) => {
    // Q-AV settles historical assistants with later source rows. Keep this assistant genuinely at the source tail,
    // then append a separately imported receipt to exercise Q-AT's live note boundary, not historical settlement.
    const imported = V1History.transform(
      [
        V1History.user("msg_prompt", 1_000),
        V1History.assistant("msg_active", 2_000, { time: { created: 2_000 }, finish: undefined }),
      ],
      [
        V1History.part("prompt", "msg_prompt", { type: "text", text: "Typed prompt" }),
        V1History.part("thinking", "msg_active", {
          type: "reasoning",
          text: "Work in progress",
          time: { start: 2_000 },
        }),
      ],
    )
    const receipt = V1History.transform(
      [V1History.user("msg_receipt", 4_000)],
      [V1History.part("receipt", "msg_receipt", { type: "text", ignored: true, text: "Receipt\nReport" })],
    )
    const messages = wire([...imported.messages, ...receipt.messages]) as SessionMessageInfo[]
    expect(userOnly(messages[2])).toBe(true)
    const groups = (rows: SessionMessageInfo[]) =>
      reduceSessionRows(rows, new Set(), false, verbosity).filter((row) => row.type === "group")
    expect(groups(messages).map((row) => row.completed)).toEqual([false])
    expect(groups(messages.slice(0, 2)).map((row) => row.completed)).toEqual([false])
    // The same row without its mark is an ordinary synthetic input and DOES finish the group.
    const ordinary = [...messages.slice(0, 2), { ...messages[2], metadata: {} }]
    expect(userOnly(ordinary[2])).toBe(false)
    expect(groups(ordinary).map((row) => row.completed)).toEqual([true])
  })

  test("an imported receipt does not restart the legacy display turn", () => {
    const imported = V1History.transform(
      [
        V1History.user("msg_prompt", 1_000),
        V1History.assistant("msg_first", 2_000),
        V1History.user("msg_receipt", 4_000),
        V1History.assistant("msg_final", 7_000),
      ],
      [
        V1History.part("prompt", "msg_prompt", { type: "text", text: "Typed prompt" }),
        V1History.part("receipt", "msg_receipt", { type: "text", ignored: true, text: "Receipt\nReport" }),
      ],
    )
    const messages = wire(imported.messages) as SessionMessageInfo[]
    expect(SessionTurn.duration(messages, messages[3])).toBe(6_001)
    const ordinary = messages.map((message) => (message.id === "msg_receipt" ? { ...message, metadata: {} } : message))
    expect(SessionTurn.duration(ordinary, ordinary[3])).toBe(3_001)
  })

  test("closure and command are quiet notices; the interruption is the native footer, not an error", async () => {
    const imported = V1History.clients()
    // A real failure beside the interruption keeps "no Error line" from passing for a footer that never renders.
    const failed = V1History.transform(
      [
        V1History.user("msg_next", 5),
        V1History.assistant("msg_failed", 6, {
          finish: undefined,
          error: { name: "UnknownError", data: { message: "Provider exploded" } },
        }),
      ],
      [V1History.part("p_next", "msg_next", { type: "text", text: "A second typed prompt" })],
    )
    await using setup = await open(
      `ses_v1_import_${crypto.randomUUID()}`,
      wire([...imported.messages, ...failed.messages]),
    )
    await setup.ready
    const frame = await setup.waitForFrame((value) => value.includes("Provider exploded"))
    const lines = frame.split("\n")
    const row = (text: string) => lines.find((line) => line.includes(text)) ?? ""

    expect(row(imported.closure)).toContain("◈")
    expect(row("inspect")).toContain("◈")
    expect(row("A real typed prompt")).not.toContain("◈")
    // Command boilerplate is model-facing text; shown, it would mean the command became typed input.
    expect(frame).not.toContain("The following tool was executed by the user")

    expect(lines.some((line) => line.includes("Build") && line.includes("interrupted"))).toBe(true)
    expect(frame).not.toContain("The operation was aborted")
    expect(frame.match(/Error:/g)).toHaveLength(1)
    expect(row("Error:")).toContain("Provider exploded")
  })

  const marker = (messageID: string, extra: Record<string, unknown>) => ({
    messageID,
    snapshot: "a".repeat(40),
    ...extra,
  })
  // v1 stores `git diff <snapshot> <tree>` output, which carries git's a/ and b/ prefixes.
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1 +1 @@",
    "-old",
    "+new",
  ].join("\n")

  test.each([
    {
      name: "an exact empty list",
      extra: { restoreFiles: [] },
      has: ["File preview unavailable.", "0 selected files."],
    },
    { name: "a missing list", extra: {}, has: ["File preview unavailable."], lacks: [/selected file/] },
    {
      name: "a nonempty absolute list",
      extra: { restoreFiles: ["/fixture/src/a.ts", "/fixture/b.txt"] },
      has: ["File preview unavailable.", "2 selected files."],
    },
    {
      name: "a parseable git preview",
      extra: { restoreFiles: ["/fixture/src/a.ts"], diff },
      has: ["src/a.ts", "+1", "-1"],
      lacks: [/File preview unavailable/, /b\/src\/a\.ts/],
    },
    {
      name: "an unparseable preview",
      extra: { restoreFiles: ["/fixture/src/a.ts"], diff: "not a unified diff at all" },
      has: ["File preview unavailable.", "1 selected file."],
    },
  ])("shows the saved redo scope for $name without inventing one", async (fixture) => {
    const [prompt, command, answer] = v1IDs(3)
    const history = V1History.transform(
      [V1History.user(prompt, 1), V1History.user(command, 2), V1History.assistant(answer, 3)],
      [
        V1History.part("p_prompt", prompt, { type: "text", text: "A real typed prompt" }),
        V1History.part("p_command", command, {
          type: "subtask",
          prompt: "Inspect fixture",
          description: "Inspect only",
          agent: "worker",
          command: "inspect",
        }),
        V1History.part("p_answer", answer, { type: "text", text: "Done." }),
      ],
      Object.assign(V1History.session(), { revert: marker(prompt, fixture.extra) }),
      "/fixture",
    )
    await using setup = await open(
      `ses_v1_import_${crypto.randomUUID()}`,
      wire(history.messages),
      history.session.revert,
    )
    await setup.ready
    // One typed prompt is reverted; the command after it is a notice, so it would not add to this count.
    const frame = await setup.waitForFrame((value) => value.includes("message reverted"))
    expect(frame).toContain("1 message reverted")
    for (const text of fixture.has) expect(frame).toContain(text)
    for (const pattern of fixture.lacks ?? []) expect(frame).not.toMatch(pattern)
  })
})

describe("imported v1 rows keep the order clients rely on", () => {
  // The TUI (rows.ts), the shared client store and the App cut a saved revert at its message's place in the history, not
  // by ID order. Readers that still compare IDs (the App timeline's newest-user check) need a row the importer derives
  // from a message to sort after that message.
  test("a synthetic sibling sorts after the message it was split from", () => {
    const sources = v1IDs(48)
    const violations = sources.flatMap((source) => {
      const split = V1History.transform(
        [V1History.user(source, 5)],
        [
          V1History.part("p_text", source, { type: "text", text: "typed words" }),
          V1History.part("p_command", source, {
            type: "subtask",
            prompt: "Inspect fixture",
            description: "Inspect only",
            agent: "worker",
            command: "inspect",
          }),
        ],
      )
      const sibling = split.messages.find((message) => message.id !== source)
      return !sibling || Identifier.compare(sibling.id, source) <= 0 ? [{ source, sibling: sibling?.id }] : []
    })
    expect({ checked: sources.length, violations: violations.length, first: violations.slice(0, 2) }).toEqual({
      checked: sources.length,
      violations: 0,
      first: [],
    })
  })
})
