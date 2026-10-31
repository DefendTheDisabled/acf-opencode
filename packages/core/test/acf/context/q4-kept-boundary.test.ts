import { expect } from "bun:test"
import { DateTime, Effect } from "effect"
import type { SQL } from "drizzle-orm"
import { SQLiteDialect } from "drizzle-orm/sqlite-core"
import { SessionMessage } from "@opencode/schema/session-message"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import type { StoredRow } from "@opencode/plugin/effect/acf-context"
import { ContextKept } from "@opencode/core/acf/context/kept"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionRecentText } from "@opencode/core/session/recent-text"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { testEffect } from "../../lib/effect"
import { append, graph, observe, project, seed } from "./real-fixture"
import { fixtureRows } from "./suite"

// Q4 acceptance: metadata-only validity, then the actual later kept-reader.
// The pinned checkpoint insertion is not a simulation of a native writer.
const it = testEffect(graph)
const user = (id: string, seq: number, text: string): StoredRow => ({
  seq,
  message: { id: SessionMessage.ID.make(id), type: "user", text, time: { created: DateTime.makeUnsafe(0) } },
})
const anchor = SessionMessage.ID.make("msg_q4_anchor")
const consumer = SessionMessage.ID.make("msg_q4_consumer")
const keep = SessionMessage.ID.make("msg_q4_keep")
const omitted = "Q4 deliberately omitted original"
const dialect = new SQLiteDialect()

for (const mode of ["visible", "hidden", "retired", "consumed", "consumed-crossing"] as const)
  it.effect(`Q4 D26 cut resolves and kept text never revives omitted rows (${mode})`, () =>
    Effect.gen(function* () {
      const raw = fixtureRows()
      const assistant = raw.find((row) => row.message.id === "msg_text")!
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

      const loaded = yield* SessionHistory.loadPresentedEntries(host.db, host.sessionID, "local")
      expect(loaded.entries.some((row) => row.message.id === "msg_q4_omitted")).toBe(false)
      expect(
        (yield* SessionHistory.load(host.db, host.sessionID, "local")).some((row) => row.id === "msg_q4_omitted"),
      ).toBe(true)
      const first = loaded.entries.find((row) => row.message.id === keep)!.message
      const queries: SQL[] = []
      const carried = loaded.entries
        .filter((row) => SessionRecentText.messageToText(row.message))
        .map((row) => row.message.id)
      const cut = yield* ContextKept.cut(
        observe(host.db, queries),
        host.sessionID,
        first,
        carried,
        loaded.presentation?.kept,
      )
      expect(queries).toHaveLength(mode === "retired" ? 1 : 0)
      for (const query of queries) {
        const statement = dialect.sqlToQuery(query).sql
        expect(statement).toMatch(/^select "id" from "session_message"/)
        expect(statement).not.toMatch(/\b(data|body|session_part)\b/)
      }
      expect(cut.candidates).toBe(mode === "consumed-crossing" ? 3 : 2)
      expect(cut.keepID).toBe(mode === "consumed" || mode === "consumed-crossing" ? consumer : anchor)
      expect(cut.cutID).toBe(
        mode === "hidden" || mode === "retired"
          ? keep
          : mode === "consumed" || mode === "consumed-crossing"
            ? "ctx_u"
            : "ctx_p",
      )
      // Visible p is the confusable positive. A hidden product must not create an unresolvable request cut.
      expect(loaded.entries.some((row) => row.message.id === cut.cutID)).toBe(true)
      expect(loaded.entries.some((row) => row.message.id === "msg_q4_notice")).toBe(true)
      const request = toLLMMessages(
        loaded.entries.map((row) => row.message),
        Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("q4") }),
      )
      expect(request.some((message) => message.id === cut.cutID)).toBe(true)
      expect(request.some((message) => message.id === "msg_q4_notice")).toBe(false)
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
