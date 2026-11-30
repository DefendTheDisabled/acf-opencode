import { expect, mock, setSystemTime, test } from "bun:test"
import type { SessionMessageUser } from "@opencode/client/promise"
import { Identifier } from "@opencode/schema/identifier"
import { createRoot, createSignal } from "solid-js"

mock.module("@solidjs/router", () => ({
  useLocation: () => ({ pathname: "/session", search: "", hash: "" }),
  useNavigate: () => () => undefined,
}))

const { createTimelineCursor } = await import("@/session/timeline/cursor")

test("ACF: the timeline cursor notices a new prompt across the native ID rollover", () => {
  const span = 2 ** 36
  const wrap = Math.ceil(Date.UTC(2026, 7, 1) / span) * span

  const prompt = (created: number): SessionMessageUser => ({
    type: "user",
    id: `msg_${Identifier.create(false, created)}`,
    text: "Prompt",
    time: { created },
  })

  const earlier = prompt(wrap - 1)
  const later = prompt(wrap + 1)
  // The new native ID sorts before the old one as a string, although its prompt is later.
  expect(later.id < earlier.id).toBe(true)
  setSystemTime(new Date(wrap + 2))
  const [messages, setMessages] = createSignal([earlier])

  const fixture = createRoot((dispose) => ({
    dispose,
    cursor: createTimelineCursor({
      sessionKey: () => "same-session",
      viewReady: () => false,
      following: () => false,
      messages,
      visibleUserMessages: messages,
      syncing: () => false,
      revertMessageID: () => undefined,
      historyStatus: () => "exhausted",
      scroller: () => undefined,
      anchor: (id) => `message-${id}`,
      revealMessage: () => undefined,
      detach: () => undefined,
      toEnd: () => undefined,
      seekHistory: () => undefined,
      readTarget: async () => earlier,
      revealing: () => false,
    }),
  }))

  try {
    fixture.cursor.dispatch({ type: "message.select", messageID: earlier.id, following: false })
    expect(fixture.cursor.state()).toMatchObject({ status: "selected", messageID: earlier.id })
    setMessages([later]) // A refreshed newest window no longer holds the old row.
    expect(fixture.cursor.state().status).toBe("none")

    fixture.cursor.dispatch({ type: "message.select", messageID: later.id, following: false })
    setMessages([earlier]) // A move to earlier history is not a new latest prompt.
    expect(fixture.cursor.state()).toMatchObject({ status: "selected", messageID: later.id })
  } finally {
    fixture.dispose()
    setSystemTime()
  }
})
