import { expect, test } from "bun:test"
import type { SessionMessageAssistant, SessionMessageInfo, SessionMessageUser } from "@opencode/client/promise"
import { Identifier } from "@opencode/schema/identifier"
import { selectSessionUserMessages, selectVisibleSessionUserMessages } from "./session-domain"

const user = (id: string): SessionMessageUser => ({
  id,
  type: "user",
  text: id,
  time: { created: 0 },
})

const assistant: SessionMessageAssistant = {
  id: "msg_2",
  type: "assistant",
  time: { created: 0 },
  agent: "build",
  model: { id: "model", providerID: "provider" },
  content: [],
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
}

test("selects user history strictly before the revert boundary", () => {
  const messages: SessionMessageInfo[] = [user("msg_a"), assistant, user("msg_b"), user("msg_c")]
  const users = selectSessionUserMessages(messages)

  expect(users.map((message) => message.id)).toEqual(["msg_a", "msg_b", "msg_c"])
  expect(selectVisibleSessionUserMessages(messages, "msg_b").map((message) => message.id)).toEqual(["msg_a"])
  expect(selectVisibleSessionUserMessages(messages.slice(3), "msg_b")).toEqual([])
  expect(selectVisibleSessionUserMessages(messages)).toEqual(users)
})

test("cuts at an assistant boundary and where IDs disagree with the stored order", () => {
  // The boundary is an assistant message, so the user messages alone never contain it.
  const messages: SessionMessageInfo[] = [user("msg_a"), assistant, user("msg_b")]
  expect(selectVisibleSessionUserMessages(messages, assistant.id).map((message) => message.id)).toEqual(["msg_a"])

  // The second user message has the smaller ID but the later place: it is the boundary, the first one stays.
  const inverted: SessionMessageInfo[] = [user("msg_z"), user("msg_y"), user("msg_x")]
  expect(selectVisibleSessionUserMessages(inverted, "msg_y").map((message) => message.id)).toEqual(["msg_z"])
  expect(selectVisibleSessionUserMessages(inverted, "msg_missing")).toEqual([])
})

test("keeps user history from before the ID rollover when the revert boundary follows it", () => {
  // Message IDs carry milliseconds modulo 2^36; this is the 2026-08-14 wrap.
  const wrap = Math.ceil(Date.UTC(2026, 7, 1) / 2 ** 36) * 2 ** 36
  const [earlier, boundary] = [wrap - 60_000, wrap + 60_000].map((at) => user("msg_" + Identifier.create(false, at)))

  expect(selectVisibleSessionUserMessages([earlier, boundary], boundary.id)).toEqual([earlier])
})
