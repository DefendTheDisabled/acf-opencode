import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import { userOnly } from "@opencode/plugin/effect/acf-context"
import path from "node:path"
import { ContextLabelMap } from "../src/acf/context/label-map"
import { ContextView } from "../src/acf/context/view"
import { Database } from "../src/database/database"
import { V1Migration } from "../src/database/v1-migration"
import { Session } from "../src/session"
import { SessionContentFilter } from "../src/session/content-filter"
import { SessionMessage } from "../src/session/message"
import { SessionMessageTable, SessionMessageUserOnly } from "../src/session/sql"
import { toLLMMessagesWithSources } from "../src/session/runner/to-llm-message"
import { V1Database } from "./fixture/v1-database"
import { V1History } from "./fixture/v1-history"
import { tmpdir } from "./fixture/tmpdir"

const report = "\r\n   ICM management receipt   \r\nOriginal report: αβ\r\n  trailing spaces  \r\n"
const receipt = (text = report) =>
  V1History.transform(
    [V1History.user("msg_before", 1), V1History.user("msg_receipt", 2), V1History.user("msg_after", 3)],
    [
      V1History.part("before", "msg_before", { type: "text", text: "Typed before" }),
      V1History.part("receipt", "msg_receipt", {
        type: "text",
        ignored: true,
        text,
        metadata: { retained: { value: "original metadata" }, acf: { sibling: 7, userOnly: "old value" } },
      }),
      V1History.part("after", "msg_after", { type: "text", text: "Typed after" }),
    ],
  )

describe("CP106 ignored-only receipts", () => {
  test("preserves report bytes, metadata siblings, ID/time and seq geometry", () => {
    const result = receipt()
    expect(result.messages.map((row) => [row.id, row.type, row.seq])).toEqual([
      ["msg_before", "user", 0],
      ["msg_receipt", "synthetic", 1],
      ["msg_after", "user", 2],
    ])
    expect(result.watermark).toBe(2)
    expect(result.messages[1].time_created).toBe(2)
    expect(result.messages[1].data).toEqual({
      text: report,
      description: "ICM management receipt",
      metadata: { retained: { value: "original metadata" }, acf: { sibling: 7, userOnly: true, importedV1: true } },
      time: { created: 2 },
    })
    expect(Buffer.from(String(result.messages[1].data.text))).toEqual(Buffer.from(report))
    expect(result.decoded.map(userOnly)).toEqual([false, true, false])
    expect(result.report.counts["ignored-text-not-projected"]).toBeUndefined()
    expect(result.report.counts["user-part-metadata-not-projected"]).toBeUndefined()
    expect(result.report.attention).toBe(0)
  })

  test.each(["", " \r\n\t\r", "\rFirst line\rSecond line"])("uses a nonblank description for %j", (text) => {
    expect(receipt(text).messages[1].data).toMatchObject({
      text,
      description: text.includes("First") ? "First line" : "ICM receipt",
    })
  })

  test("mixed user/replay-marker messages remain unmarked and ignored text stays omitted", () => {
    const result = V1History.transform(
      [V1History.user("msg_mixed", 1)],
      [
        V1History.part("a", "msg_mixed", { type: "text", text: "Typed" }),
        V1History.part("b", "msg_mixed", {
          type: "text",
          text: "",
          ignored: true,
          metadata: { content_filter_replay: true },
        }),
      ],
    )
    expect(result.messages).toHaveLength(1)
    expect(result.messages[0]).toMatchObject({ type: "user", data: { text: "Typed" } })
    expect(result.messages[0].data.metadata).not.toHaveProperty("acf.userOnly")
    expect(result.report.counts["ignored-text-not-projected"]).toBe(1)
  })

  test("receipt marking keeps legacy content-filter facts and their recovery fold", () => {
    const result = V1History.transform(
      [V1History.user("msg_prompt", 1), V1History.user("msg_switch", 2), V1History.user("msg_selection", 3)],
      [
        V1History.part("typed", "msg_prompt", { type: "text", text: "Typed" }),
        V1History.part("switch", "msg_switch", {
          type: "text",
          text: "Continue",
          synthetic: true,
          metadata: { content_filter: { action: "switch" } },
        }),
        V1History.part("selection", "msg_selection", {
          type: "text",
          text: report,
          ignored: true,
          metadata: { task_model_selection: { alias: "worker" } },
        }),
      ],
    )
    expect(result.messages[2].data.metadata).toMatchObject({
      acf: { userOnly: true },
      [SessionContentFilter.LEGACY_KEY]: { version: 1, returnable: false, ordinary: false, taskSelection: true },
    })
    const rows: SessionContentFilter.Row[] = result.messages.map((row) => ({
      id: row.id,
      type: row.type,
      seq: row.seq,
      created: row.time_created,
      metadata: row.data.metadata as SessionContentFilter.Row["metadata"],
    }))
    const fold = (input: SessionContentFilter.Row[]) =>
      SessionContentFilter.episode({ rows: input, child: true, selected: V1History.primary, apiID: "primary" })
    expect(fold(rows).phase).toBe("none")
    expect(fold(rows.slice(0, 2)).phase).toBe("child")
  })
})

// These consumer gates intentionally fail on pre-Q-AT Core; receipt code must not land there.
describe("CP106 Q-AT-dependent receipt consumers", () => {
  test("request lowering excludes the report but keeps both neighboring prompts", () => {
    const lowered = toLLMMessagesWithSources(receipt().decoded, V1History.primary)
    expect(lowered.sources.map(String)).toEqual(["msg_before", "msg_after"])
    expect(JSON.stringify(lowered.messages)).not.toContain("ICM management receipt")
    expect(JSON.stringify(lowered.messages)).not.toContain("Original report:")
    expect(JSON.stringify(lowered.messages)).toContain("Typed before")
    expect(JSON.stringify(lowered.messages)).toContain("Typed after")
  })

  test("native ordinal readers suppress the receipt without rewriting a frozen v1 map", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "legacy.sqlite")
    const result = receipt()
    const session = V1History.session()
    await V1Database.build(file, tmp.path, [
      {
        session,
        messages: [V1History.user("msg_before", 1), V1History.user("msg_receipt", 2), V1History.user("msg_after", 3)],
        parts: [
          V1History.part("before", "msg_before", { type: "text", text: "Typed before" }),
          V1History.part("receipt", "msg_receipt", { type: "text", ignored: true, text: report }),
          V1History.part("after", "msg_after", { type: "text", text: "Typed after" }),
        ],
      },
    ])
    await V1Database.run(
      file,
      tmp.path,
      Effect.gen(function* () {
        yield* V1Migration.run()
        const db = (yield* Database.Service).db
        const marks = yield* db
          .select({ id: SessionMessageTable.id, note: SessionMessageUserOnly })
          .from(SessionMessageTable)
          .orderBy(SessionMessageTable.seq)
          .all()
        expect(marks.map((row) => [String(row.id), row.note])).toEqual([
          ["msg_before", 0],
          ["msg_receipt", 1],
          ["msg_after", 0],
        ])
        yield* ContextLabelMap.write(db, session.id, [
          { messageID: SessionMessage.ID.make("msg_before"), ordinal: 7 },
          { messageID: SessionMessage.ID.make("msg_receipt"), ordinal: 8 },
          { messageID: SessionMessage.ID.make("msg_after"), ordinal: 9 },
        ])
        const frozen = yield* db.all(sql`SELECT * FROM _acf_context_label ORDER BY ordinal`)
        const view = yield* ContextView.view(db, session.id, { presented: false })
        expect(view.rows.find((row) => row.id === "msg_receipt")?.ordinal).toBeUndefined()
        expect(view.rows.filter((row) => row.id !== "msg_receipt").map((row) => row.ordinal)).toEqual([7, 9])
        expect(yield* db.all(sql`SELECT * FROM _acf_context_label ORDER BY ordinal`)).toEqual(frozen)
        const sessions = yield* Session.Service
        const history = yield* sessions.messages({ sessionID: session.id, order: "asc" })
        expect(history.map((row) => String(row.id))).toEqual(result.messages.map((row) => row.id))
      }),
    )
  })
})
