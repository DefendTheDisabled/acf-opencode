import { describe, expect, test } from "bun:test"
import { Predicate } from "effect"
import type { SessionMessageInfo } from "@opencode/client/promise"
import { Timeline, TimelineRow } from "./projection"
import { closure, importedHistory, interrupted, prompt } from "./v1-import.fixture"

// The shared projection feeds both the App and this package's timeline, so these are its actual rows for imported data.
const project = (messages: SessionMessageInfo[]) =>
  Timeline.constructSessionMessageRows(messages, true, { type: "idle" }).rows
const notices = (messages: SessionMessageInfo[]) =>
  project(messages).flatMap((row) => (Predicate.isTagged(row, "Notice") ? [row.messageID] : []))

describe("imported v1 history in the shared timeline projection", () => {
  test("shows the closure and the command as notices; only the typed prompt is a user turn", () => {
    const users = project(importedHistory).filter((row) => Predicate.isTagged(row, "UserMessage"))

    expect(users.map(TimelineRow.key)).toEqual(["user-message:msg_prompt"])
    expect(notices(importedHistory)).toEqual(["msg_command", "msg_closure"])
  })

  test("the description decides visibility: the same closure record without one is hidden", () => {
    expect(notices([prompt, closure])).toEqual(["msg_closure"])
    expect(notices([prompt, { ...closure, description: undefined }])).toEqual([])
  })

  test("an imported interruption adds no error row, while a real failure does", () => {
    const failed = { ...interrupted, id: "msg_failed", error: { type: "unknown", message: "Provider exploded" } }
    const tags = (messages: SessionMessageInfo[]) => project(messages).map((row) => row._tag)

    expect(tags([prompt, interrupted])).not.toContain("Error")
    expect(tags([prompt, failed])).toContain("Error")
  })
})
