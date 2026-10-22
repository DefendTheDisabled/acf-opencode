import { describe, expect, test } from "bun:test"
import { DateTime } from "effect"
import { SessionNotice } from "@opencode/core/session/notice"
import { SessionInbox } from "@opencode/schema/session-inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { Session } from "@opencode/core/session"

// CP-ocp-060 T-1: only a synthetic row with a valid `stored_notice` marker is a stored notice.
describe("SessionNotice", () => {
  const marker = { producer: "sams", key: "start:1:abc", kind: "context" } as const
  const row = (type: string, metadata?: Record<string, unknown>) => ({ type, metadata })

  test("recognizes a valid marker on a synthetic row", () => {
    expect(SessionNotice.is(row("synthetic", { stored_notice: marker }))).toBe(true)
    expect(SessionNotice.marker({ stored_notice: marker })).toEqual(marker)
  })

  test("upstream's display labels and malformed markers are not notices", () => {
    expect(SessionNotice.is(row("synthetic", { notice: "restart" }))).toBe(false)
    expect(SessionNotice.is(row("system", { notice: "instructions" }))).toBe(false)
    expect(SessionNotice.is(row("synthetic", { stored_notice: { producer: "sams", kind: "event" } }))).toBe(false)
    expect(SessionNotice.is(row("synthetic", { stored_notice: { producer: "", key: "k", kind: "event" } }))).toBe(false)
    expect(SessionNotice.is(row("synthetic", { stored_notice: { producer: "p", key: "k" } }))).toBe(false)
    expect(SessionNotice.is(row("synthetic", { stored_notice: { producer: "p", key: "k", kind: "other" } }))).toBe(
      false,
    )
    expect(SessionNotice.is(row("user", { stored_notice: marker }))).toBe(false)
    expect(SessionNotice.is(row("synthetic"))).toBe(false)
  })

  test("the write decoder defaults kind to event and returns the canonical marker", () => {
    expect(SessionNotice.input({ producer: "p", key: "k" })).toEqual({ producer: "p", key: "k", kind: "event" })
    expect(SessionNotice.input({ producer: "p", key: "k", kind: "context", extra: 1 })).toEqual({
      producer: "p",
      key: "k",
      kind: "context",
    })
    expect(SessionNotice.input({ producer: "p", key: "k", kind: "bogus" })).toBeUndefined()
    expect(SessionNotice.input({ producer: "p" })).toBeUndefined()
    expect(SessionNotice.input("p:k")).toBeUndefined()
  })

  test("recognizes a waiting notice in the inbox", () => {
    const base = {
      id: SessionMessage.ID.create(),
      sessionID: Session.ID.make("ses_notice_unit"),
      time: { created: DateTime.makeUnsafe(0) },
      delivery: "steer" as const,
    }
    const waiting = SessionInbox.Synthetic.make({
      ...base,
      type: "synthetic",
      payload: { text: "N", metadata: { stored_notice: marker } },
    })
    const user = SessionInbox.User.make({
      ...base,
      type: "user",
      payload: { text: "U", metadata: { stored_notice: marker } },
    })
    expect(SessionNotice.pending(waiting)).toBe(true)
    expect(SessionNotice.pending(user)).toBe(false)
  })

  test("admission entries keep valid ones in order and count the dropped", () => {
    const result = SessionNotice.admissions([
      { text: "A", stored_notice: { producer: "p", key: "a" } },
      { text: "B", stored_notice: { producer: "", key: "b" } },
      { stored_notice: { producer: "p", key: "c" } },
      "junk",
      { text: "D", stored_notice: { producer: "p", key: "d", kind: "context" } },
    ])
    expect(result.valid).toEqual([
      { text: "A", stored_notice: { producer: "p", key: "a", kind: "event" } },
      { text: "D", stored_notice: { producer: "p", key: "d", kind: "context" } },
    ])
    expect(result.dropped).toBe(3)
    expect(SessionNotice.admissions(undefined)).toEqual({ valid: [], dropped: 0 })
  })

  test("the reserved admission key is removed and nothing else", () => {
    expect(SessionNotice.withoutAdmissions({ admission_notices: [], other: 1 })).toEqual({ other: 1 })
    const untouched = { other: 1 }
    expect(SessionNotice.withoutAdmissions(untouched)).toBe(untouched)
    expect(SessionNotice.withoutAdmissions(undefined)).toBeUndefined()
  })
})
