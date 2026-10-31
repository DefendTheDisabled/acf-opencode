import { expect } from "bun:test"
import { DateTime, Effect } from "effect"
import { SessionMessage } from "@opencode/schema/session-message"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import type { StoredRow } from "@opencode/plugin/effect/acf-context"
import { ContextKept } from "@opencode/core/acf/context/kept"
import { SessionHistory } from "@opencode/core/session/history"
import { testEffect } from "../../lib/effect"
import { append, graph, project, seed } from "./real-fixture"
import { fixtureRows } from "./suite"

// Q4 diagnostic: no production change and no simulated commit/compaction policy.
// The pinned checkpoint insertion exercises the actual later kept-reader, not a native writer.
const it = testEffect(graph)
const user = (id: string, seq: number, text: string): StoredRow => ({
  seq,
  message: { id: SessionMessage.ID.make(id), type: "user", text, time: { created: DateTime.makeUnsafe(0) } },
})
const anchor = SessionMessage.ID.make("msg_q4_anchor")
const consumer = SessionMessage.ID.make("msg_q4_consumer")
const keep = SessionMessage.ID.make("msg_q4_keep")
const omitted = "Q4 deliberately omitted original"

for (const mode of ["visible", "hidden", "retired", "consumed"] as const)
  it.effect(`Q4 D26 cut resolves and kept text never revives omitted rows (${mode})`, () =>
    Effect.gen(function* () {
      const raw = fixtureRows()
      const assistant = raw.find((row) => row.message.id === "msg_text")!
      const host = yield* seed([
        user("msg_q4_before", 1, "old prefix"),
        user(anchor, 10, "omitted anchor"),
        user(consumer, 12, "omitted consumer anchor"),
        user(keep, 15, "retained request"),
        user("msg_q4_omitted", 16, omitted),
        { seq: 30, message: { ...assistant.message, id: SessionMessage.ID.make("msg_q4_author") } },
      ])
      yield* host.bus.publish(AcfContextEvent.Enrolled, {
        sessionID: host.sessionID,
        owner: "icm",
        api: 1,
        template: null,
      })
      expect(
        (yield* project(host, {
          author: { kind: "operator" },
          records: [
            { kind: "carrier", id: "p", anchor, text: "unit summary" },
            { kind: "omit", id: "po", intervals: [{ lo: 10, hi: 20 }], keep: [keep], unit: "p" },
          ],
        })).rejected,
      ).toEqual([])
      if (mode === "hidden")
        expect(
          (yield* project(host, {
            author: { kind: "operator" },
            records: [{ kind: "hideCarrier", id: "h", carrier: "p" }],
          })).rejected,
        ).toEqual([])
      if (mode === "retired")
        expect(
          (yield* project(host, {
            author: { kind: "operator" },
            records: [],
            retire: ["p"],
          })).rejected,
        ).toEqual([])
      if (mode === "consumed")
        expect(
          (yield* project(host, {
            author: { kind: "operator" },
            records: [{ kind: "carrier", id: "u", anchor: consumer, text: "consuming summary" }],
            supersede: [{ by: "u", ids: ["p"] }],
          })).rejected,
        ).toEqual([])

      const loaded = yield* SessionHistory.loadPresentedEntries(host.db, host.sessionID, "local")
      expect(loaded.entries.some((row) => row.message.id === "msg_q4_omitted")).toBe(false)
      expect(
        (yield* SessionHistory.load(host.db, host.sessionID, "local")).some((row) => row.id === "msg_q4_omitted"),
      ).toBe(true)
      const first = loaded.entries.find((row) => row.message.id === keep)!.message
      const cut = ContextKept.cut(first, loaded.presentation?.kept)
      // Visible p is the confusable positive. A hidden product must not create an unresolvable request cut.
      expect(loaded.entries.some((row) => row.message.id === cut.cutID)).toBe(true)
      const checkpoint = raw.find((row) => row.message.id === "msg_summary")!.message
      if (checkpoint.type !== "compaction" || checkpoint.status !== "completed") throw new Error("fixture checkpoint")
      yield* append(host, {
        seq: 40,
        message: { ...checkpoint, id: SessionMessage.ID.make("msg_q4_checkpoint"), metadata: { keepID: cut.keepID } },
      })
      const later = yield* SessionHistory.loadPresentedEntries(host.db, host.sessionID, "local")
      const summary = later.entries[0]!.message
      if (summary.type !== "compaction") throw new Error("missing checkpoint")
      expect(summary.metadata?.recent).not.toContain(omitted)
    }),
  )
