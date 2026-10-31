import { expect, test } from "bun:test"
import { DateTime } from "effect"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionStored } from "@opencode/core/session/stored"
import { SessionRecentText } from "@opencode/core/session/recent-text"
import { ContextLoad } from "@opencode/core/acf/context/load"
import { template } from "./suite"

test("kept presentation strips and replaces text without fetching or losing user attachment refs", () => {
  const user = SessionStored.User.make({
    id: SessionMessage.ID.make("msg_recent"),
    type: "user",
    text: "kept <icm-id>msg0001</icm-id>",
    time: { created: DateTime.makeUnsafe(5) },
    files: [{ uri: `media:${"a".repeat(64)}`, mime: "image/png", name: "picture.png", source: { type: "inline" } }],
  })
  const rows = [{ seq: 5, message: user }]
  const index = new Map<string, boolean>() // no units in this attachment/stripping fixture
  const stripped = ContextLoad.recent(rows, [], { lo: 5, hi: 9 }, template, index)
  expect(stripped[0]!.type).toBe("user")
  if (stripped[0]!.type !== "user") throw new Error("wrong fixture")
  expect(stripped[0]!.files).toBe(user.files)
  expect(SessionRecentText.messageToText(stripped[0]!)).toBe("[User]: kept \n[Attached image/png: picture.png]")
  const record = {
    id: "r",
    kind: "replace" as const,
    target: { messageID: user.id },
    field: "text" as const,
    value: "product <icm-id>b1</icm-id>",
  }
  const replaced = ContextLoad.recent(
    rows,
    [
      {
        record,
        effective: record,
        owner: "icm",
        authorMessageID: user.id,
        authorSeq: 10,
        createdSeq: 11,
        supersedes: [],
      },
    ],
    { lo: 5, hi: 9 },
    template,
    index,
  )
  expect(SessionRecentText.messageToText(replaced[0]!)).toBe(
    "[User]: product <icm-id>b1</icm-id>\n[Attached image/png: picture.png]",
  )
  const raw = ContextLoad.recent(rows, [], { lo: 5, hi: 9 }, null, index)
  expect(SessionRecentText.messageToText(raw[0]!)).toContain("<icm-id>msg0001</icm-id>")
})
