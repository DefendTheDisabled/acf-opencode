import { describe, expect, test } from "bun:test"
import { Model } from "@opencode/schema/model"
import { Identifier } from "@opencode/schema/identifier"
import { closureSentence, importedHistory } from "../../session-ui/src/timeline/v1-import.fixture"
import { DelegationProfile } from "../src/acf/delegation/profile"
import { SessionContentFilter } from "../src/session/content-filter"
import { V1Fidelity } from "../src/database/v1-fidelity"
import { PluginStorageKey } from "../src/plugin/storage-key"
import { SessionMessage } from "../src/session/message"
import { RelativePath } from "../src/schema"
import { V1History } from "./fixture/v1-history"

const rows = (result: ReturnType<typeof V1History.transform>): SessionContentFilter.Row[] =>
  result.messages.map((row) => ({
    seq: row.seq,
    id: row.id,
    type: row.type,
    created: row.time_created,
    metadata: row.data.metadata as SessionContentFilter.Row["metadata"],
    model: row.data.model as SessionContentFilter.Row["model"],
    finish: row.data.finish as string | undefined,
    status: row.data.status as string | undefined,
    error: (row.data.error as { message: string } | undefined)?.message,
  }))
const fold = (result: ReturnType<typeof V1History.transform>, child = false) =>
  SessionContentFilter.episode({ rows: rows(result), child, selected: V1History.primary, apiID: "primary" })
const begin = (switches = 2) => {
  const messages = [V1History.user("msg_prompt", 1), V1History.user("msg_switch1", 2)]
  const parts = [
    V1History.part("p_prompt", "msg_prompt", { type: "text", text: "Work" }),
    V1History.part("p_switch1", "msg_switch1", {
      type: "text",
      synthetic: true,
      text: "Continue",
      metadata: { content_filter: { action: "switch" } },
    }),
  ]
  if (switches === 2) {
    messages.push(V1History.user("msg_return", 3), V1History.user("msg_switch2", 4))
    parts.push(
      V1History.part("p_return", "msg_return", { type: "text", text: "Next" }),
      V1History.part("p_switch2", "msg_switch2", {
        type: "text",
        synthetic: true,
        text: "Continue",
        metadata: { content_filter: { action: "switch" } },
      }),
    )
  }
  return { messages, parts }
}

describe("CP080 imported recovery", () => {
  test("two-switch importer phase stays sticky across a native prompt, and explicit selection resets it", () => {
    const input = begin()
    const result = V1History.transform(input.messages, input.parts)
    expect(fold(result)).toMatchObject({ phase: "sticky", serving: true, switches: 2 })
    const native = [...rows(result), { seq: 10, id: "msg_native", type: "user", created: 10 }]
    expect(
      SessionContentFilter.episode({ rows: native, child: false, selected: V1History.primary, apiID: "primary" }).phase,
    ).toBe("sticky")
    native.push({
      seq: 11,
      id: "msg_pick",
      type: "user",
      created: 11,
      metadata: { content_filter_selection: { providerID: "anthropic", modelID: "primary" } },
    })
    expect(
      SessionContentFilter.episode({ rows: native, child: false, selected: V1History.primary, apiID: "primary" }).phase,
    ).toBe("none")
    // Removing imported controls is the pre-CP080 behavior, not a warm-success oracle.
    expect(
      SessionContentFilter.episode({
        rows: rows(result).map((row) => ({ ...row, metadata: undefined })),
        child: false,
        selected: V1History.primary,
        apiID: "primary",
      }).phase,
    ).toBe("none")
  })
  test("one-switch child survives ordinary input; synthetic child selection repairs it", () => {
    const input = begin(1)
    input.messages.push(V1History.user("msg_childpick", 3))
    input.parts.push(
      V1History.part("p_childpick", "msg_childpick", {
        type: "text",
        text: "Select",
        synthetic: true,
        metadata: { task_model_selection: { alias: "second" } },
      }),
    )
    const result = V1History.transform(input.messages.slice(0, 2), input.parts.slice(0, 2))
    expect(fold(result, true).phase).toBe("child")
    expect(fold(V1History.transform(input.messages, input.parts), true).phase).toBe("none")
  })
  test("a matching imported root selection resets sticky state; another model's marker does not", () => {
    for (const modelID of ["primary", "other"]) {
      const input = begin()
      input.messages.push(V1History.user("msg_pick", 5))
      input.parts.push(
        V1History.part("p_pick", "msg_pick", {
          type: "text",
          text: "Select",
          metadata: { content_filter_selection: { providerID: "anthropic", modelID } },
        }),
      )
      expect(fold(V1History.transform(input.messages, input.parts)).phase).toBe(
        modelID === "primary" ? "none" : "sticky",
      )
    }
  })
  test("away floors the old refusal budget; a completed compaction floors count but not phase", () => {
    const input = begin(1)
    input.messages.push(
      V1History.user("msg_away", 3, { model: { providerID: "other", modelID: "other" } }),
      V1History.user("msg_back", 4),
    )
    input.parts.push(
      V1History.part("p_away", "msg_away", { type: "text", text: "Detour" }),
      V1History.part("p_back", "msg_back", { type: "text", text: "Return" }),
    )
    expect(fold(V1History.transform(input.messages, input.parts))).toMatchObject({ phase: "none", floor: 2 })
    const sticky = begin()
    sticky.messages.push(
      V1History.user("msg_compact", 5),
      V1History.assistant("msg_summary", 6, { parentID: "msg_compact", summary: true }),
    )
    sticky.parts.push(
      V1History.part("p_compact", "msg_compact", { type: "compaction", auto: false }),
      V1History.part("p_summary", "msg_summary", { type: "text", text: "Summary" }),
    )
    expect(fold(V1History.transform(sticky.messages, sticky.parts))).toMatchObject({ phase: "sticky", floor: 4 })
  })
  test("host, replay, date, compaction-continue and ignored messages cannot return the first fallback", () => {
    for (const kind of ["notice", "malformed-notice", "closure", "replay", "date", "continue", "ignored", "empty"]) {
      const input = begin(1)
      input.messages.push(
        V1History.user(
          "msg_host",
          3,
          kind === "notice"
            ? { notice: { producer: "icm", key: "fixture", kind: "event" } }
            : kind === "malformed-notice"
              ? { notice: {} }
              : {},
        ),
      )
      if (kind !== "empty")
        input.parts.push(
          V1History.part("p_host", "msg_host", {
            type: "text",
            text: "Host",
            synthetic: kind !== "replay" && kind !== "ignored",
            ignored: kind === "ignored",
            metadata:
              kind === "closure"
                ? { "acf.branch_closure": {} }
                : kind === "replay"
                  ? { content_filter_replay: true }
                  : kind === "date"
                    ? { date_marker: "changed" }
                    : kind === "continue"
                      ? { compaction_continue: true }
                      : {},
          }),
        )
      expect(fold(V1History.transform(input.messages, input.parts)).phase, kind).toBe("first")
    }
    const input = begin(1)
    input.messages.push(V1History.user("msg_seen", 3))
    input.parts.push(
      V1History.part("p_seen", "msg_seen", { type: "text", synthetic: true, text: "A v1 seen synthetic" }),
    )
    expect(fold(V1History.transform(input.messages, input.parts)).phase).toBe("returned")
  })
  test("mixed sources transition once; a command-only detour is not lost", () => {
    const input = begin(1)
    input.messages.push(V1History.user("msg_mixed", 3))
    input.parts.push(
      V1History.part("p_typed", "msg_mixed", { type: "text", text: "Typed" }),
      V1History.part("p_expand", "msg_mixed", { type: "text", synthetic: true, text: "Expansion" }),
    )
    const result = V1History.transform(input.messages, input.parts)
    expect(
      result.messages.filter(
        (row) => (row.data.metadata as Record<string, unknown> | undefined)?.v1_content_filter !== undefined,
      ),
    ).toHaveLength(3)
    input.messages.push(V1History.user("msg_command", 4, { model: { providerID: "other", modelID: "other" } }))
    input.parts.push(
      V1History.part("p_command", "msg_command", {
        type: "subtask",
        prompt: "Inspect",
        agent: "worker",
        description: "Inspect",
        command: "inspect",
      }),
    )
    const command = V1History.transform(input.messages, input.parts)
    expect(fold(command).phase).toBe("none")
    expect(command.messages.find((row) => row.id === "msg_command")).toMatchObject({
      type: "synthetic",
      data: { description: "inspect", text: "The following tool was executed by the user" },
    })
  })
})

describe("CP080 field conversion", () => {
  test("malformed inline attachments become visible placeholders, never a fatal percent decode", () => {
    const result = V1History.transform(
      [V1History.user("msg_file", 1)],
      ["data:text/plain", "data:text/plain,%E0%A4%A", "file:///never-read.txt"].map((url, index) =>
        V1History.part(`p_${index}`, "msg_file", { type: "file", mime: "text/plain", filename: `f${index}`, url }),
      ),
    )
    expect(result.messages[0].data.text).toContain("f0 (text/plain)")
    expect(result.messages[0].data.text).toContain("f1 (text/plain)")
    expect(result.report.counts).toMatchObject({
      "malformed-inline-attachment": 2,
      "external-attachment-unavailable": 1,
    })
  })
  test("report is bounded, content-free and not a transcript or session-metadata archive", () => {
    const fields = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`private-name-${i}`, "do-not-store"]))
    const result = V1History.transform(
      [V1History.user("msg_fields", 1, fields)],
      [],
      V1History.session({ metadata: { untouched: "yes" } }),
    )
    expect(result.report.counts["unknown-message-field"]).toBe(30)
    expect(result.report.examples).toHaveLength(20)
    expect(result.report.truncated).toBe(true)
    expect(JSON.stringify(result.report)).not.toContain("private-name")
    expect(JSON.stringify(result.report)).not.toContain("do-not-store")
    expect(result.messages).toHaveLength(1)
    expect(result.session).not.toHaveProperty("metadata")
  })
  test("routine fields do not fill actionable example slots or trigger the operator warning", () => {
    const messages = Array.from({ length: 25 }, (_, index) => V1History.user(`msg_routine${index}`, index))
    const parts = messages.map((message) =>
      V1History.part(`p_${message.id}`, message.id, { type: "text", text: "Typed", time: { start: 1, end: 2 } }),
    )
    const normal = V1History.transform(messages, parts)
    expect(normal.report.total).toBeGreaterThan(20)
    expect(normal.report.attention).toBe(0)
    expect(normal.report.examples).toEqual([])
    expect(normal.report.truncated).toBe(false)
    parts.push(
      V1History.part("p_bad", messages.at(-1)!.id, {
        type: "file",
        mime: "text/plain",
        url: "data:text/plain,%secret-malformed",
      }),
    )
    const affected = V1History.transform(messages, parts)
    expect(affected.report.attention).toBe(1)
    expect(affected.report.examples).toEqual([
      { reason: "malformed-inline-attachment", messageID: messages.at(-1)!.id, partID: "prt_p_bad" },
    ])
    expect(affected.messages.at(-1)!.data.text).not.toContain("secret-malformed")
  })
  test("closure sentence and assistant interruption use existing client contracts", () => {
    const result = V1History.clients()
    expect(result.messages.find((row) => row.id === "msg_closure")?.data.description).toBe(result.closure)
    expect(result.messages.find((row) => row.id === "msg_abort")?.data).toMatchObject({
      error: { type: "aborted", message: "Step interrupted" },
      metadata: { v1_abort: "The operation was aborted." },
    })
    expect(result.messages.map((row) => ({ id: row.id, type: row.type, ...row.data }))).toEqual(
      importedHistory.map((message) => ({
        ...message,
        ...(message.type === "assistant" ? { snapshotCoverage: { status: "unavailable" } } : {}),
        metadata: { ...message.metadata, acf: { importedV1: true } },
      })),
    )
    expect(closureSentence).toBe(result.closure)
  })
  test("deepest source worktree and whole-list containment, with Windows rules on every OS", () => {
    const root = V1Fidelity.root("c:/repo/sandbox/sub", ["C:/repo", "C:/repo/sandbox"])
    expect(root).toBe("C:/repo/sandbox")
    expect(V1Fidelity.paths(["c:/repo/sandbox/a.txt", "C:/repo/sandbox/sub/b.txt"], root)).toEqual({
      files: ["a.txt", "sub/b.txt"].map((file) => RelativePath.make(file)),
      resolved: true,
    })
    expect(V1Fidelity.paths(["C:/repo/sandbox/a.txt", "C:/repo/out.txt"], root).resolved).toBe(false)
    expect(V1Fidelity.paths(["C:/repo/a.txt"], "/repo").resolved).toBe(false)
    expect(V1Fidelity.paths(["..\\outside"], undefined).resolved).toBe(false)
    expect(V1Fidelity.paths(["//server/share/repo/a"], "//server/share/repo").files).toEqual([RelativePath.make("a")])
    expect(V1Fidelity.paths([], undefined)).toEqual({ files: [], resolved: true })
  })
  test("raw v1 preview survives Current-first decoding; exact, missing and unresolved lists stay distinct", () => {
    const raw = {
      messageID: SessionMessage.ID.make("msg_prompt"),
      snapshot: "a".repeat(40),
      diff: "--- a.txt\n+++ a.txt\n@@ -1 +1 @@\n-old\n+new\n",
      restoreFiles: [RelativePath.make("C:/repo/a.txt")],
    }
    const result = V1History.transform([], [], V1History.session({ revert: raw }), "C:/repo")
    expect(result.session.revert).toMatchObject({
      restoreFiles: ["a.txt"],
      files: [{ file: "a.txt", additions: 1, deletions: 1, status: "modified" }],
    })
    expect(
      V1History.transform([], [], V1History.session({ revert: { ...raw, restoreFiles: [] } })).session.revert
        ?.restoreFiles,
    ).toEqual([])
    expect(
      V1History.transform([], [], V1History.session({ revert: { messageID: raw.messageID } })).session.revert
        ?.restoreFiles,
    ).toBeUndefined()
    const unsafe = V1History.transform([], [], V1History.session({ revert: raw }), "C:/elsewhere")
    expect(unsafe.session.revert?.restoreFiles).toEqual(raw.restoreFiles)
    expect(unsafe.report.counts["unresolved-restore-paths"]).toBe(1)
  })
  test("plugin namespace retains exact UTF-16 keys, including a surrogate pair", () => {
    expect(PluginStorageKey.namespace("a:b")).toBe("plugin:0061003a0062:")
    expect(PluginStorageKey.namespace("😀")).toBe("plugin:d83dde00:")
    expect(PluginStorageKey.key("a", "b:c")).toBe("plugin:0061:b:c")
  })
  test("git preview prefixes and unsupported whole-preview cases do not fabricate paths or partial lists", () => {
    const marker = (diff: string) =>
      V1History.transform(
        [],
        [],
        V1History.session({ revert: { messageID: SessionMessage.ID.make("msg_prompt"), diff } }),
      )
    for (const fixture of [
      { old: "a/src/a.ts", next: "b/src/a.ts", expected: "src/a.ts" },
      { old: "/dev/null", next: "b/new.txt", expected: "new.txt" },
      { old: "a/old.txt", next: "/dev/null", expected: "old.txt" },
      { old: "a/literal.txt", next: "a/literal.txt", expected: "a/literal.txt" },
    ]) {
      const value = marker(`--- ${fixture.old}\n+++ ${fixture.next}\n@@ -1 +1 @@\n-old\n+new\n`)
      expect(value.session.revert?.files?.[0]).toMatchObject({ file: fixture.expected })
    }
    const valid = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n"
    for (const diff of [
      "not a unified diff at all",
      "\n",
      "diff --git a/a b/b\nsimilarity index 100%\nrename from a\nrename to b\n",
      "diff --git a/a b/a\nBinary files a/a and b/a differ\n",
      `${valid}diff --git a/b b/b\nBinary files a/b and b/b differ\n`,
      `${valid}diff --git a/image b/image\nBinary files a/image and b/image differ\n${valid}`,
      `diff --git a/mode b/mode\nold mode 100644\nnew mode 100755\n${valid}`,
    ]) {
      const value = marker(diff)
      expect(value.session.revert?.files).toBeUndefined()
      expect(value.report.counts["unavailable-revert-preview"]).toBe(1)
    }
  })
  test("generated siblings retain mixed January/current chronology and append notices after their own sibling", () => {
    const now = Date.UTC(2026, 9, 26)
    const sources = Array.from({ length: 16 }, (_, index) => {
      const at = Date.UTC(2026, 0, 1) + index * 1000
      return `msg_${at.toString(16).padStart(11, "0")}${"A".repeat(8 + (index % 5))}`
    }).concat(
      Array.from({ length: 16 }, (_, index) => {
        const at = (BigInt(Date.UTC(2026, 9, 1) + index * 1000) * 0x1000n) & 0xffffffffffffn
        return `msg_${at.toString(16).padStart(12, "0")}${"Z".repeat(14)}`
      }),
    )
    for (const source of sources) {
      const value = V1History.transform(
        [V1History.user(source, 1)],
        [
          V1History.part("p_typed", source, { type: "text", text: "Typed" }),
          V1History.part("p_context", source, { type: "text", text: "Context", synthetic: true }),
        ],
      )
      const sibling = value.messages[1].id
      expect(sibling).toBe(`${source}_1`)
      expect(Identifier.compare(source, sibling, now)).toBeLessThan(0)
      for (const other of sources.filter((id) => id !== source))
        expect(Math.sign(Identifier.compare(sibling, other, now))).toBe(
          Math.sign(Identifier.compare(source, other, now)),
        )
    }
    const last = sources[0]
    const value = V1History.transform(
      [V1History.assistant("msg_tool", 0), V1History.user(last, 1)],
      [
        V1History.part("p_tool", "msg_tool", {
          type: "tool",
          tool: "task",
          callID: "call",
          state: { status: "pending", input: {}, raw: "{}" },
        }),
        V1History.part("p_typed", last, { type: "text", text: "Typed" }),
        V1History.part("p_context", last, { type: "text", text: "Context", synthetic: true }),
      ],
    )
    expect(value.messages.slice(-3).map((row) => row.id)).toEqual([last, `${last}_1`, `${last}_2`])
  })
  test("valid alias pin preserves ambiguous choice and v1 drift refusal; explicit same-provider repair works", () => {
    const account = V1Fidelity.accounting(0, 0)
    const pin = V1Fidelity.pin(
      { alias: "second", model: V1History.primary },
      { agent: "worker", parent_id: "ses_parent", time_updated: 42 },
      V1History.primary,
      account,
    )!
    expect(pin).toMatchObject({ alias: "second", agent: "worker", parentID: "ses_parent", selectedAt: 42 })
    const profiles = ["first", "second"].map((alias) => ({ alias, model: Model.Ref.make(V1History.primary) }))
    const existing = {
      id: "ses_child",
      model: Model.Ref.make(V1History.primary),
      running: false,
      bound: true,
      stored: { type: "record" as const, record: pin },
    }
    expect(DelegationProfile.resolve({ target: { id: "worker", profiles }, existing })).toMatchObject({
      type: "select",
      alias: "second",
    })
    expect(
      DelegationProfile.resolve({
        target: { id: "worker", profiles },
        existing: { ...existing, stored: { type: "absent" } },
      }).type,
    ).toBe("refuse")
    const drift = V1Fidelity.pin(
      { alias: "second", model: V1History.primary },
      { agent: "worker", parent_id: "ses_parent", time_updated: 42 },
      V1History.fallback,
      account,
    )!
    const moved = {
      ...existing,
      model: Model.Ref.make(V1History.fallback),
      stored: { type: "record" as const, record: drift },
    }
    expect(DelegationProfile.resolve({ target: { id: "worker", profiles }, existing: moved }).type).toBe("refuse")
    expect(
      DelegationProfile.resolve({ target: { id: "worker", profiles }, existing: moved, named: "first" }),
    ).toMatchObject({ type: "select", alias: "first", explicit: true })
    expect(account.finish(0).counts["profile-model-drift"]).toBe(1)
    const defaults = V1Fidelity.accounting(0, 0)
    V1Fidelity.pin(
      { alias: "default", model: { ...V1History.primary, variant: "default" } },
      { agent: "worker", parent_id: "ses_parent", time_updated: 42 },
      null,
      defaults,
    )
    expect(defaults.finish(0).counts["profile-model-drift"]).toBe(1)
  })
})
