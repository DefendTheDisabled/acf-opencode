import { describe, expect, test } from "bun:test"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionSnapshot } from "@opencode/core/session/snapshot-coverage"
import { SessionNotice } from "@opencode/core/session/notice"
import { toLLMMessages, toLLMMessagesWithSources } from "@opencode/core/session/runner/to-llm-message"
import { DateTime } from "effect"

const time = { created: DateTime.makeUnsafe(0) }
const model = Model.Ref.make({ providerID: Provider.ID.make("anthropic"), id: Model.ID.make("claude-opus-5-5") })
const assistant = (id: string, fingerprint = "capture:prepare", resumed = false): SessionMessage.Assistant => ({
  id: SessionMessage.ID.make(`msg_${id}`),
  type: "assistant",
  agent: Agent.ID.make("build"),
  model,
  time,
  content: [
    {
      type: "tool",
      id: "call_1",
      name: "read",
      time,
      state: { status: "completed", input: { path: "a" }, content: [{ type: "text", text: "result" }] },
    },
  ],
  snapshotCoverage: { status: "uncovered" },
  snapshotNotice: { scope: "same-scope", episode: "episode", fingerprint, condition: fingerprint, resumed },
})
const warning = (id: string, key = `snapshot:msg_${id}`): SessionMessage.Synthetic => ({
  id: SessionMessage.ID.make(`msg_warning_${id}`),
  type: "synthetic",
  text: "stored warning",
  time,
  metadata: { stored_notice: { producer: "opencode", key, kind: "event" } },
})

describe("CP-075 source-row conversion", () => {
  test("T-11/T-24 source mapping covers an ID-less local result AND snapshot-recovered user line", () => {
    const row = assistant("recovered", "capture:prepare", true)
    const result = toLLMMessagesWithSources([row], model)
    expect(result.messages.map((message) => message.role)).toEqual(["assistant", "tool", "user"])
    expect(result.messages.map((message) => message.id)).toEqual([row.id, undefined, undefined])
    expect(result.sources).toEqual([row.id, row.id, row.id])
    expect(result.messages).toEqual(toLLMMessages([row], model))
    expect(result.messages[2]!.content).toEqual([{ type: "text", text: SessionSnapshot.RECOVERED }])
  })
})

describe("CP-075 durable snapshot cadence", () => {
  test("T-5 own covered recovery without resumed warns on the next same-condition failure", () => {
    const covered = {
      ...assistant("covered"),
      snapshotCoverage: { status: "covered" as const },
      snapshotNotice: undefined,
    }
    const rows = [assistant("failed"), warning("failed"), covered, assistant("failed-again")]
    expect(covered.snapshotNotice).toBeUndefined()
    expect(SessionSnapshot.due(rows)?.key).toBe("snapshot:msg_failed-again")
    expect(SessionSnapshot.due([assistant("failed"), warning("failed"), assistant("no-recovery")])).toBeUndefined()
    expect(
      SessionSnapshot.due([covered, assistant("failed"), warning("failed"), assistant("still-failed")]),
    ).toBeUndefined()
    // An interrupted turn can carry resumed without final covered coverage; retain this independent recovery fact.
    const resumed = { ...assistant("resumed", "capture:prepare", true), snapshotCoverage: undefined }
    expect(
      SessionSnapshot.due([assistant("failed"), warning("failed"), resumed, assistant("after-resumed")])?.key,
    ).toBe("snapshot:msg_after-resumed")
    expect(SessionSnapshot.due([assistant("failed"), warning("failed"), covered])).toBeUndefined()
  })

  test("T-5 first/change/N6/recovery and returning A→B→A conditions have distinct occurrence keys", () => {
    const rows: SessionMessage.Info[] = [assistant("a")]
    expect(SessionSnapshot.due(rows)?.key).toBe("snapshot:msg_a")
    rows.push(warning("a"))
    expect(SessionSnapshot.due(rows)).toBeUndefined()
    for (let index = 1; index <= 5; index++) rows.push(assistant(`a${index}`))
    expect(SessionSnapshot.due(rows)).toBeUndefined()
    rows.push(assistant("a6"))
    expect(SessionSnapshot.due(rows)?.key).toBe("snapshot:msg_a6")
    rows.push(warning("a6"), assistant("b", "capture:refresh"))
    expect(SessionSnapshot.due(rows)?.key).toBe("snapshot:msg_b")
    rows.push(warning("b"), assistant("again-a"))
    expect(SessionSnapshot.due(rows)?.key).toBe("snapshot:msg_again-a")
    rows.push(
      warning("again-a"),
      { ...assistant("recovered", "capture:prepare", true), snapshotCoverage: { status: "covered" } },
      assistant("after-recovery"),
    )
    expect(SessionSnapshot.due(rows)?.key).toBe("snapshot:msg_after-recovery")
  })

  test("T-5 unit: cloned fork-shaped rows use position, not a parent row ID copied in the warning key", () => {
    const rows = [assistant("child-a"), warning("child-a", "snapshot:msg_parent_a"), assistant("child-b")]
    expect(SessionSnapshot.due(rows)).toBeUndefined()
    const cloned = rows.map((row) => ({ ...row }))
    expect(SessionSnapshot.due(cloned)).toEqual(SessionSnapshot.due(rows))
    cloned.push(assistant("child-change", "capture:refresh"))
    expect(SessionSnapshot.due(cloned)?.key).toBe("snapshot:msg_child-change")
    // The warning's key remains opaque. It does not need to identify any row in this child.
    expect(rows.some((row) => row.id === "msg_parent_a")).toBe(false)
  })

  test("T-5 unit purity: selecting a separate row array does not change this input's result", () => {
    const rows = [assistant("a"), warning("a"), assistant("b")]
    const before = SessionSnapshot.due(rows)
    const other = [assistant("other")]
    expect(SessionSnapshot.due(other)).toBeDefined()
    expect(SessionSnapshot.due(rows)).toEqual(before)
    expect(before).toBeUndefined()
  })
})

test("T-1 / CP-ocp-108 policy precedence is user → refuse; a plugin default can only tighten", () => {
  expect(SessionNotice.policy({ notices: { requestOnly: "allow", default: "refuse" } })).toEqual({
    requestOnly: "allow",
    source: "user",
  })
  expect(SessionNotice.policy({ notices: { requestOnly: "refuse", default: "allow" } })).toEqual({
    requestOnly: "refuse",
    source: "user",
  })
  expect(SessionNotice.policy({ notices: { default: "refuse" } })).toEqual({ requestOnly: "refuse", source: "plugin" })
  // A plugin cannot opt a model in: its "allow" leaves the ACF default in place.
  expect(SessionNotice.policy({ notices: { default: "allow" } })).toEqual({ requestOnly: "refuse", source: "default" })
  // Always explicit: readers such as SAMS treat an absent policy as allow.
  expect(SessionNotice.policy({})).toEqual({ requestOnly: "refuse", source: "default" })
  expect(SessionNotice.policy({ notices: {} })).toEqual({ requestOnly: "refuse", source: "default" })
})
