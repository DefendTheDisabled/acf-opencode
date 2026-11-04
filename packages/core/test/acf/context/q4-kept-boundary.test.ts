import { expect } from "bun:test"
import { DateTime, Effect } from "effect"
import { SessionMessage } from "@opencode/schema/session-message"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import type { StoredRow } from "@opencode/plugin/effect/acf-context"
import { SessionHistory } from "@opencode/core/session/history"
import { testEffect } from "../../lib/effect"
import { graph, project, seed } from "./real-fixture"
import { fixtureRows } from "./suite"

// A pre-enrollment checkpoint still needs kept-slice lineage after D26 cut/carry is gone.
// This seeds stored history, not compaction under an owner.
const it = testEffect(graph)
const user = (id: string, seq: number, text: string): StoredRow => ({
  seq,
  message: { id: SessionMessage.ID.make(id), type: "user", text, time: { created: DateTime.makeUnsafe(0) } },
})
const anchor = SessionMessage.ID.make("msg_q4_anchor")
const consumer = SessionMessage.ID.make("msg_q4_consumer")
const keep = SessionMessage.ID.make("msg_q4_keep")
const omitted = "Q4 deliberately omitted original"

for (const mode of ["visible", "hidden", "retired", "consumed", "consumed-crossing"] as const)
  it.effect(`pre-enrollment kept text honors Q4 lineage and never revives omitted rows (${mode})`, () =>
    Effect.gen(function* () {
      const raw = fixtureRows()
      const assistant = raw.find((row) => row.message.id === "msg_text")!
      const checkpoint = raw.find((row) => row.message.id === "msg_summary")!.message
      if (checkpoint.type !== "compaction" || checkpoint.status !== "completed") throw new Error("fixture checkpoint")
      const host = yield* seed([
        user("msg_q4_before", 1, "old prefix"),
        user(anchor, 10, "omitted anchor"),
        {
          seq: 11,
          message: {
            id: SessionMessage.ID.make("msg_q4_notice"),
            type: "system",
            text: "kept notice has no request ID",
            time: { created: DateTime.makeUnsafe(0) },
          },
        },
        user(consumer, 12, "omitted consumer anchor"),
        user("msg_q4_crossing", 14, "omitted unrelated anchor"),
        user(keep, 15, "retained request"),
        user("msg_q4_omitted", 16, omitted),
        { seq: 30, message: { ...assistant.message, id: SessionMessage.ID.make("msg_q4_author") } },
        {
          seq: 40,
          message: { ...checkpoint, id: SessionMessage.ID.make("msg_q4_checkpoint"), metadata: { keepID: anchor } },
        },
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
      if (mode === "consumed" || mode === "consumed-crossing")
        expect(
          (yield* project(host, {
            author: { kind: "operator" },
            records: [{ kind: "carrier", id: "u", anchor: consumer, text: "consuming summary" }],
            supersede: [{ by: "u", ids: ["p"] }],
          })).rejected,
        ).toEqual([])
      if (mode === "consumed-crossing")
        expect(
          (yield* project(host, {
            author: { kind: "operator" },
            records: [
              {
                kind: "carrier",
                id: "q",
                anchor: SessionMessage.ID.make("msg_q4_crossing"),
                text: "unrelated summary",
              },
            ],
          })).rejected,
        ).toEqual([])

      const later = yield* SessionHistory.loadPresentedEntries(host.db, host.sessionID, "local")
      const summary = later.entries[0]!.message
      if (summary.type !== "compaction") throw new Error("missing checkpoint")
      const recent = summary.metadata?.recent
      if (typeof recent !== "string") throw new Error("missing rebuilt recent text")
      expect(summary.metadata?.recent).not.toContain(omitted)
      expect(summary.metadata?.recent).toContain("retained request")
      expect(later.presentation?.population.kept).toEqual({ from: 10, to: 40 })
      expect(recent.includes("unit summary")).toBe(mode === "visible")
      expect(recent.includes("consuming summary")).toBe(mode.startsWith("consumed"))
      expect((yield* SessionHistory.load(host.db, host.sessionID, "local"))[0]?.metadata?.recent).toContain(omitted)
    }),
  )
