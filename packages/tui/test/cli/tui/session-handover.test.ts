import { expect, test } from "bun:test"
import type { JsonValue, SessionMessageInfo } from "@opencode/client"
import {
  carriedOverLine,
  handoverUnits,
  isCarriedCopy,
  isHandoverBoundary,
  isSentPrompt,
} from "../../../src/acf/handover"
import { messageBoundaryIDs, reduceSessionRows } from "../../../src/routes/session/rows"
import { formatSessionTranscript } from "../../../src/routes/session"
import { boundary, carried, handoverHistory, ids, ordinaryHistory, originals } from "../../fixture/handover"

// CP-ocp-097 17.4: a handover's copies collapse under their boundary, and nothing inside the unit is a target.

const user = (id: string, text = id, created = 0): SessionMessageInfo => ({ type: "user", id, text, time: { created } })
const mark = (message: SessionMessageInfo, acf: JsonValue): SessionMessageInfo => ({ ...message, metadata: { acf } })

test("collapses a handover unit to one line under its boundary and hides its copies", () => {
  const rows = reduceSessionRows(handoverHistory({ after: true }))

  expect(rows).toEqual([
    { type: "message", messageID: "msg_a01" },
    { type: "part", ref: { messageID: "msg_a02", partID: "text:0" } },
    { type: "assistant-footer", messageID: "msg_a02" },
    { type: "message", messageID: "msg_a03" },
    { type: "message", messageID: "msg_a04" },
    { type: "message", messageID: "msg_a05" },
    { type: "part", ref: { messageID: "msg_a06", partID: "text:0" } },
    { type: "assistant-footer", messageID: "msg_a06" },
    { type: "message", messageID: "msg_a07" },
    { type: "message", messageID: "msg_b01" },
    { type: "handover", messageID: "msg_b01", count: 7 },
    { type: "message", messageID: "msg_d01" },
    { type: "part", ref: { messageID: "msg_d02", partID: "text:0" } },
    { type: "assistant-footer", messageID: "msg_d02" },
  ])
  expect(JSON.stringify(rows)).not.toContain("msg_c0")
})

test("a unit at the end of the history, where the newest prompt is a copy, still collapses", () => {
  const rows = reduceSessionRows(handoverHistory())

  expect(rows.slice(-2)).toEqual([
    { type: "message", messageID: "msg_b01" },
    { type: "handover", messageID: "msg_b01", count: 7 },
  ])
})

test("each unit counts its own copies, identified by message metadata alone, copies of copies included", () => {
  const first = { ...boundary(), id: "b1" }
  const second = { ...boundary(), id: "b2" }
  const messages: SessionMessageInfo[] = [
    user("u1"),
    first,
    carried(user("u1"), "b1-c1"),
    carried(user("u2"), "b1-c2"),
    user("u3"),
    second,
    // The second handover copies what the first one copied.
    carried(user("b1-c1"), "b2-c1"),
    carried(user("b1-c2"), "b2-c2"),
    carried(user("u3"), "b2-c3"),
  ]

  expect(handoverUnits(messages)).toEqual(
    new Map([
      ["b1", 2],
      ["b2", 3],
    ]),
  )
  expect(reduceSessionRows(messages)).toEqual([
    { type: "message", messageID: "u1" },
    { type: "message", messageID: "b1" },
    { type: "handover", messageID: "b1", count: 2 },
    { type: "message", messageID: "u3" },
    { type: "message", messageID: "b2" },
    { type: "handover", messageID: "b2", count: 3 },
  ])
})

test("consecutive copies may share one copyOf, as a recovery note after a copied answer does", () => {
  const answer = originals[1]
  const recovered: SessionMessageInfo = {
    type: "synthetic",
    id: "recovered",
    text: "Snapshot capture is working again.",
    metadata: { acf: { copyOf: answer.id } },
    time: { created: 2 },
  }
  const messages: SessionMessageInfo[] = [boundary(), carried(answer, "c1"), recovered, carried(user("u1"), "c2")]

  expect(isCarriedCopy(recovered)).toBe(true)
  // Every marked row in the run belongs to the unit, whether or not its original is the previous row's.
  expect(handoverUnits(messages)).toEqual(new Map([[ids.boundary, 3]]))
  expect(reduceSessionRows(messages)).toEqual([
    { type: "message", messageID: ids.boundary },
    { type: "handover", messageID: ids.boundary, count: 3 },
  ])
})

test("a unit follows the next boundary when a second handover comes straight after the first", () => {
  const messages: SessionMessageInfo[] = [
    { ...boundary(), id: "b1" },
    carried(user("u1"), "b1-c1"),
    { ...boundary(), id: "b2" },
    carried(user("u1"), "b2-c1"),
  ]

  expect(reduceSessionRows(messages)).toEqual([
    { type: "message", messageID: "b1" },
    { type: "handover", messageID: "b1", count: 1 },
    { type: "message", messageID: "b2" },
    { type: "handover", messageID: "b2", count: 1 },
  ])
})

test("copies with no boundary directly before them are hidden and belong to no unit", () => {
  // A history page that starts inside a unit shows its copies without the boundary.
  const cut: SessionMessageInfo[] = [carried(user("u1"), "c1"), carried(user("u2"), "c2"), user("u3")]
  expect(reduceSessionRows(cut)).toEqual([{ type: "message", messageID: "u3" }])
  expect(handoverUnits(cut).size).toBe(0)

  // The run ends at the first message that is not a copy.
  const stray: SessionMessageInfo[] = [boundary(), user("u1"), carried(user("u2"), "c2")]
  expect(reduceSessionRows(stray)).toEqual([
    { type: "message", messageID: ids.boundary },
    { type: "message", messageID: "u1" },
  ])

  // A boundary with nothing copied behind it has nothing to say.
  expect(reduceSessionRows([boundary(), user("u1")])).toEqual([
    { type: "message", messageID: ids.boundary },
    { type: "message", messageID: "u1" },
  ])
})

test("only a completed compaction marked with an owner is a handover boundary", () => {
  const completed = boundary()
  expect(isHandoverBoundary(completed)).toBe(true)
  expect(isHandoverBoundary(mark(completed, {}))).toBe(false)
  expect(isHandoverBoundary(mark(completed, { handover: {} }))).toBe(false)
  expect(isHandoverBoundary(mark(completed, { handover: { owner: 1 } }))).toBe(false)
  expect(isHandoverBoundary(mark(completed, { handover: "icm" }))).toBe(false)
  expect(isHandoverBoundary(mark(user("u1"), { handover: { owner: "icm" } }))).toBe(false)
  const failed = originals.find((message) => message.type === "compaction")!
  expect(isHandoverBoundary(mark(failed, { handover: { owner: "icm" } }))).toBe(false)
  const running: SessionMessageInfo = {
    type: "compaction",
    id: "running",
    status: "running",
    reason: "manual",
    summary: "",
    metadata: { acf: { handover: { owner: "icm" } } },
    time: { created: 1 },
  }
  expect(isHandoverBoundary(running)).toBe(false)
})

test("only a string copyOf under metadata.acf marks a copy", () => {
  expect(isCarriedCopy(mark(user("u1"), { copyOf: "msg_original" }))).toBe(true)
  expect(isCarriedCopy(user("u1"))).toBe(false)
  expect(isCarriedCopy(mark(user("u1"), {}))).toBe(false)
  expect(isCarriedCopy(mark(user("u1"), { copyOf: 5 }))).toBe(false)
  expect(isCarriedCopy(mark(user("u1"), { copyOf: ["msg_original"] }))).toBe(false)
  expect(isCarriedCopy(mark(user("u1"), "msg_original"))).toBe(false)
  expect(isCarriedCopy({ ...user("u1"), metadata: { copyOf: "msg_original" } })).toBe(false)
  expect(isCarriedCopy(boundary())).toBe(false)
})

test("a fork or revert target is a user prompt that is not a copy", () => {
  const sent = user("u1")
  expect(isSentPrompt(sent)).toBe(true)
  expect(isSentPrompt(carried(sent, "c1"))).toBe(false)
  expect(isSentPrompt(mark(sent, { copyOf: 5 }))).toBe(true)
  expect(isSentPrompt(originals[1])).toBe(false)
  expect(isSentPrompt(boundary())).toBe(false)
  expect(isSentPrompt(carried(originals[1], "c2"))).toBe(false)
})

test("histories without a handover reduce as they always did, whatever other metadata they carry", () => {
  const compaction: SessionMessageInfo = {
    type: "compaction",
    id: "compaction",
    status: "completed",
    reason: "manual",
    summary: "Native summary",
    time: { created: 2 },
  }
  const messages: SessionMessageInfo[] = [
    user("u1"),
    compaction,
    mark(user("u2"), { copyOf: 5 }),
    mark(user("u3"), { handover: { owner: "icm" } }),
    { ...user("u4"), metadata: { copyOf: "u1", note: "kept" } },
  ]

  expect(handoverUnits(messages).size).toBe(0)
  expect(reduceSessionRows(messages)).toEqual([
    { type: "message", messageID: "u1" },
    { type: "message", messageID: "compaction" },
    { type: "message", messageID: "u2" },
    { type: "message", messageID: "u3" },
    { type: "message", messageID: "u4" },
  ])
})

test("copies get no navigation boundary, so message navigation never stops on one", () => {
  const history = handoverHistory({ after: true })
  const rows = reduceSessionRows(history)
  const boundaries = messageBoundaryIDs(rows, history)

  expect(boundaries.filter((id) => id !== undefined)).toEqual([
    "msg_a01",
    "msg_a02",
    "msg_a05",
    "msg_a06",
    "msg_d01",
    "msg_d02",
  ])
  expect(boundaries[rows.findIndex((row) => row.type === "handover")]).toBeUndefined()
})

test("names the number of messages carried over", () => {
  expect(carriedOverLine(7)).toBe("7 messages carried over from context management")
  expect(carriedOverLine(2)).toBe("2 messages carried over from context management")
  expect(carriedOverLine(1)).toBe("1 message carried over from context management")
})

const session = {
  id: "ses_handover",
  title: "Handover",
  projectID: "proj_test",
  location: { directory: "/fixture" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}

test("human-readable export keeps genuine turns without unmarked carry copies or changing raw JSON", () => {
  const messages = handoverHistory({ after: true, suffix: " presented-only copy" })
  const raw = JSON.stringify(messages)
  const text = formatSessionTranscript(session, messages, true)

  expect(text.match(/^## User$/gm)?.length).toBe(3)
  expect(text.match(/^## Assistant$/gm)?.length).toBe(3)
  expect(text).toContain("Plan the migration")
  expect(text).toContain("Reply after handover")
  expect(text).not.toContain("presented-only copy")
  expect(JSON.stringify(messages)).toBe(raw)
  expect(raw).toContain('"copyOf":"msg_a01"')
})

test("human-readable export preserves ordinary turns with unrelated or lookalike metadata", () => {
  const messages = [
    ...ordinaryHistory(),
    mark(user("metadata", "Numeric lookalike"), { copyOf: 5 }),
    { ...user("other", "Unrelated metadata"), metadata: { copyOf: "not-an-acf-mark" } },
  ]
  const text = formatSessionTranscript(session, messages, true)

  expect(text.match(/^## User$/gm)?.length).toBe(4)
  expect(text.match(/^## Assistant$/gm)?.length).toBe(2)
  expect(text).toContain("Numeric lookalike")
  expect(text).toContain("Unrelated metadata")
  expect(text).toContain("First answer text")
  expect(text).toContain("Second answer text")
})
