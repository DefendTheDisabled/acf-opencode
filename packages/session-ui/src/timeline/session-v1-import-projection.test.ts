import { expect, test } from "bun:test"
import type { SessionMessageInfo } from "@opencode/client/promise"
import { Timeline } from "./projection"

// ACF: exercise the importer's output at the current client boundary. The TUI import test runs the actual transform.
test("an imported management receipt does not add a typed user row to the App timeline", () => {
  const messages: SessionMessageInfo[] = [
    {
      id: "msg_typed",
      type: "user",
      text: "A typed prompt before an internal carrier",
      metadata: { acf: { importedV1: true } },
      time: { created: 1 },
    },
    {
      id: "msg_ignored",
      type: "synthetic",
      text: "Imported management receipt\nOriginal report body\n  Indented report detail",
      description: "Imported management receipt",
      metadata: { acf: { importedV1: true, userOnly: true } },
      time: { created: 2 },
    },
  ]
  const rows = Timeline.constructSessionMessageRows(messages, true, { type: "idle" }).rows
  expect(rows.filter((row) => row._tag === "UserMessage").map((row) => row.userMessageID)).toEqual(["msg_typed"])
})
