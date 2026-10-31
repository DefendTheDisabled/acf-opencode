import { expect, test } from "bun:test"
import { DateTime } from "effect"
import { SessionMessage } from "@opencode/schema/session-message"
import { ContextKept } from "@opencode/core/acf/context/kept"
import type { PresentedMessage } from "@opencode/plugin/effect/acf-context"

const anchor = SessionMessage.ID.make("msg_anchor")
const carrier: PresentedMessage = {
  id: "ctx_c",
  type: "synthetic",
  text: "summary",
  time: { created: DateTime.makeUnsafe(0) },
}
const facts: ContextKept.Facts = {
  seqs: new Map([
    [carrier.id, 10],
    ["msg_kept", 15],
  ]),
  units: [{ id: "ctx_c", anchor, seq: 10, spans: [{ lo: 10, hi: 20 }] }],
}
test("D26: a carrier is cut by ctx_ but persisted as its omitted raw anchor", () => {
  expect(ContextKept.cut(carrier, facts)).toEqual({ keepID: anchor, cutID: "ctx_c" })
})
test("D26: a stored kept row within a compression span moves to the unit start", () => {
  const kept: PresentedMessage = { ...carrier, id: SessionMessage.ID.make("msg_kept") }
  expect(ContextKept.cut(kept, facts)).toEqual({ keepID: anchor, cutID: "ctx_c" })
  expect(ContextKept.cut(kept)).toEqual({ keepID: kept.id, cutID: kept.id })
  expect(ContextKept.cut(undefined, facts)).toEqual({ keepID: undefined, cutID: undefined })
})
