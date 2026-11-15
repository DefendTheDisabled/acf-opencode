import { describe, expect, test } from "bun:test"
import { Cause, Effect, Schema } from "effect"
import { sql } from "drizzle-orm"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { FSUtil } from "@opencode/util/fs-util"
import { Project } from "../src/project"
import { Database } from "../src/database/database"
import { V1Fidelity } from "../src/database/v1-fidelity"
import { V1Attachment } from "../src/database/v1-attachment"
import { V1Migration } from "../src/database/v1-migration"
import { SessionMessage } from "../src/session/message"
import { SessionSchema } from "../src/session/schema"
import { SessionContentFilter } from "../src/session/content-filter"
import { toLLMMessagesWithSources } from "../src/session/runner/to-llm-message"
import { V1History } from "./fixture/v1-history"
import { V1Database } from "./fixture/v1-database"
import { tmpdir } from "./fixture/tmpdir"

describe("CP092 saved-marker preflight", () => {
  test("SQL null and JSON null are absent; parsed and stored valid markers are accepted", () => {
    expect(
      V1Fidelity.validateReverts([
        { id: "ses_sql_null", revert: null },
        { id: "ses_json_null", revert: "null" },
        { id: "ses_plain", revert: '{"messageID":"msg_plain"}' },
        { id: "ses_parsed", revert: { messageID: "msg_parsed", restoreFiles: [] } },
      ]),
    ).toBe(2)
  })

  test("reports every malformed session without including marker values", () => {
    expect(() =>
      V1Fidelity.validateReverts([
        { id: "ses_good", revert: '{"messageID":"msg_good"}' },
        { id: "ses_json", revert: "SYNTHETIC_PRIVATE_CANARY" },
        { id: "ses_shape", revert: { messageID: 5, diff: "SYNTHETIC_PRIVATE_CANARY" } },
        { id: "ses_double", revert: JSON.stringify(JSON.stringify({ messageID: "msg_good" })) },
      ]),
    ).toThrow(/^Invalid legacy revert markers in 3 session\(s\): ses_json, ses_shape, ses_double$/)
  })

  test("counts a saved boundary absent from the projected history without rewriting the marker", () => {
    const messages = [V1History.user("msg_kept", 1)]
    const parts = [V1History.part("text", "msg_kept", { type: "text", text: "Kept" })]
    const missing = V1History.transform(
      messages,
      parts,
      V1History.session({ revert: { messageID: SessionMessage.ID.make("msg_absent"), restoreFiles: [] } }),
    )
    const present = V1History.transform(
      messages,
      parts,
      V1History.session({ revert: { messageID: SessionMessage.ID.make("msg_kept"), restoreFiles: [] } }),
    )
    expect(missing.session.revert).toEqual({ messageID: SessionMessage.ID.make("msg_absent"), restoreFiles: [] })
    expect(missing.report.counts["revert-boundary-not-projected"]).toBe(1)
    expect(missing.report.attention).toBe(1)
    expect(present.report.counts["revert-boundary-not-projected"]).toBeUndefined()
    expect(present.report.attention).toBe(0)
  })

  test("a bad middle marker refuses before event, project, cursor, report or history mutation", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "legacy.sqlite")
    const sources = ["ses_a", "ses_b", "ses_c"].map((id) => ({
      session: V1History.session({ id: SessionSchema.ID.make(id), project_id: Project.ID.make("fixture") }),
      messages: [V1History.user(`msg_${id}`, 1)],
      parts: [],
    }))
    await V1Database.build(file, tmp.path, sources)
    await V1Database.run(
      file,
      tmp.path,
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        yield* db.run(sql`UPDATE session SET revert = '{"messageID":5}' WHERE id = 'ses_b'`)
        yield* db.run(sql`INSERT INTO event_sequence (aggregate_id, seq) VALUES ('ses_b', 1)`)
        yield* db.run(
          sql`INSERT INTO event (id, aggregate_id, seq, created, type, data) VALUES ('event_saved', 'ses_b', 1, 1, 'session.renamed.1', '{}')`,
        )
        const projects = yield* db.all(sql`SELECT id FROM project ORDER BY id`)
        const failed = yield* V1Migration.run({ nextDatabasePath: path.join(tmp.path, "absent-next.sqlite") }).pipe(
          Effect.exit,
        )
        expect(failed._tag).toBe("Failure")
        if (failed._tag === "Failure") expect(String(Cause.squash(failed.cause))).toContain("ses_b")
        expect(yield* db.all(sql`SELECT id FROM project ORDER BY id`)).toEqual(projects)
        expect(yield* db.all(sql`SELECT id FROM event`)).toEqual([{ id: "event_saved" }])
        expect(yield* db.all(sql`SELECT aggregate_id, seq FROM event_sequence`)).toEqual([
          { aggregate_id: "ses_b", seq: 1 },
        ])
        expect(yield* db.all(sql`SELECT id FROM session_v2`)).toEqual([])
        expect(yield* db.all(sql`SELECT id FROM session_message`)).toEqual([])
        expect(yield* db.all(sql`SELECT key FROM kv WHERE key LIKE 'migration.v1-v2%'`)).toEqual([])
        yield* db.run(sql`UPDATE session SET revert = '{"messageID":"msg_ses_b"}' WHERE id = 'ses_b'`)
        expect(yield* V1Migration.run({ nextDatabasePath: path.join(tmp.path, "absent-next.sqlite") })).toEqual({
          status: "completed",
        })
        expect(yield* db.all(sql`SELECT id FROM session_v2 ORDER BY id`)).toEqual([
          { id: "ses_a" },
          { id: "ses_b" },
          { id: "ses_c" },
        ])
      }),
    )
  })
})

describe("CP092 ignored-only source users", () => {
  test("keeps identity without creating a human row or model-visible empty prompt", () => {
    const result = V1History.transform(
      [V1History.user("msg_typed", 1), V1History.user("msg_ignored", 2)],
      [
        V1History.part("typed", "msg_typed", { type: "text", text: "Typed" }),
        V1History.part("ignored", "msg_ignored", { type: "text", text: "Ignored source content", ignored: true }),
      ],
    )
    expect(result.messages.map((message) => [message.id, message.type])).toEqual([
      ["msg_typed", "user"],
      ["msg_ignored", "synthetic"],
    ])
    expect(result.messages[1].data).toEqual({
      text: "Ignored source content",
      description: "Ignored source content",
      metadata: { acf: { userOnly: true, importedV1: true } },
      time: { created: 2 },
    })
    const lowered = toLLMMessagesWithSources(result.decoded, V1History.primary)
    expect(lowered.sources).not.toContain("msg_ignored")
    expect(result.report.counts["ignored-only-user-converted"]).toBe(1)
    expect(result.report.attention).toBe(0)
  })

  test("an ignored child-selection carrier retains the CP080 fold fact", () => {
    const result = V1History.transform(
      [V1History.user("msg_typed", 1), V1History.user("msg_switch", 2), V1History.user("msg_selection", 3)],
      [
        V1History.part("typed", "msg_typed", { type: "text", text: "Typed" }),
        V1History.part("switch", "msg_switch", {
          type: "text",
          text: "Continue",
          synthetic: true,
          metadata: { content_filter: { action: "switch" } },
        }),
        V1History.part("selection", "msg_selection", {
          type: "text",
          text: "Internal selection",
          ignored: true,
          metadata: { task_model_selection: { alias: "worker" } },
        }),
      ],
    )
    const rows: SessionContentFilter.Row[] = result.messages.map((row) => ({
      id: row.id,
      seq: row.seq,
      type: row.type,
      created: row.time_created,
      metadata: row.data.metadata as SessionContentFilter.Row["metadata"],
    }))
    const fold = (list: SessionContentFilter.Row[]) =>
      SessionContentFilter.episode({ rows: list, child: true, selected: V1History.primary, apiID: "primary" })
    expect(fold(rows).phase).toBe("none")
    expect(fold(rows.filter((row) => row.id !== "msg_selection")).phase).toBe("child")
    expect(result.messages.at(-1)).toMatchObject({
      id: "msg_selection",
      type: "synthetic",
      data: { text: "Internal selection", metadata: { acf: { userOnly: true } } },
    })
  })

  test("empty synthetic control rows stay in storage but whitespace and nonempty synthetic text still lower", () => {
    const messages = ["", " ", "Continue"].map((text, index) =>
      Schema.decodeUnknownSync(SessionMessage.Info)({
        id: `msg_synthetic_${index}`,
        type: "synthetic",
        text,
        description: "Display-only description",
        time: { created: index + 1 },
      }),
    )
    expect(toLLMMessagesWithSources(messages, V1History.primary).sources).toEqual([
      SessionMessage.ID.make("msg_synthetic_1"),
      SessionMessage.ID.make("msg_synthetic_2"),
    ])
    expect(messages).toHaveLength(3)
  })

  test("does not reclassify an ordinary empty input or file/agent input", () => {
    const result = V1History.transform(
      [V1History.user("msg_empty", 1), V1History.user("msg_agent", 2), V1History.user("msg_file", 3)],
      [
        V1History.part("agent", "msg_agent", { type: "agent", name: "worker" }),
        V1History.part("file", "msg_file", { type: "file", mime: "text/plain", url: "data:text/plain;base64,QQ==" }),
      ],
    )
    expect(result.messages.map((message) => message.type)).toEqual(["user", "user", "user"])
  })
})

describe("CP092 compaction omission counters", () => {
  test("counts each absorbed summary reasoning part and compacted tool attachment, without restoring payloads", () => {
    const attachment = (id: string) => ({
      id,
      sessionID: "ses_fixture",
      messageID: "msg_tool",
      type: "file",
      mime: "image/png",
      url: "data:image/png;base64,QQ==",
    })
    const result = V1History.transform(
      [
        V1History.user("msg_compact", 1),
        V1History.assistant("msg_summary", 2, { parentID: "msg_compact", summary: true }),
        V1History.assistant("msg_tool", 3),
      ],
      [
        V1History.part("compact", "msg_compact", { type: "compaction", auto: false }),
        V1History.part("summary", "msg_summary", { type: "text", text: "Summary" }),
        V1History.part("reason1", "msg_summary", {
          type: "reasoning",
          text: "OMITTED_REASON_ONE",
          time: { start: 2, end: 3 },
        }),
        V1History.part("reason2", "msg_summary", {
          type: "reasoning",
          text: "OMITTED_REASON_TWO",
          time: { start: 2, end: 3 },
        }),
        V1History.part("tool", "msg_tool", {
          type: "tool",
          tool: "read",
          callID: "call_fixture",
          state: {
            status: "completed",
            input: {},
            output: "OMITTED_TOOL_OUTPUT",
            title: "Read",
            metadata: {},
            time: { start: 3, end: 4, compacted: 5 },
            attachments: [attachment("prt_a"), attachment("prt_b")],
          },
        }),
      ],
    )
    expect(result.report.counts["compaction-summary-reasoning-not-projected"]).toBe(2)
    expect(result.report.counts["compacted-tool-attachment-not-projected"]).toBe(2)
    expect(result.report.attention).toBe(4)
    expect(JSON.stringify(result.messages)).not.toContain("OMITTED_")
    expect(JSON.stringify(result.messages)).toContain("[Old tool result content cleared]")
  })
})

describe("CP092 captured local-file references", () => {
  const call = 'Called the Read tool with the following input: {"filePath":"C:\\\\history\\\\old.txt"}'
  const output = "Historical Read output, not today's bytes"
  const file = { type: "file", mime: "text/plain", filename: "old.txt", url: "file:///C:/history/old.txt" }
  const parts = [
    V1History.part("01_text", "msg_read", { type: "text", text: "Inspect this reference" }),
    V1History.part("02_file", "msg_read", file),
    V1History.part("03_call", "msg_read", { type: "text", synthetic: true, text: call }),
    V1History.part("04_output", "msg_read", { type: "text", synthetic: true, text: output }),
  ]

  test("file-before-receipt order keeps the exact Read text and a path-named reference, without adding file bytes", () => {
    const result = V1History.transform([V1History.user("msg_read", 1)], parts)
    expect(result.messages).toHaveLength(2)
    expect(result.messages[0].data.files).toBeUndefined()
    expect(result.messages[0].data.text).toContain(file.url)
    expect(result.messages[0].data.text).toContain("Historical Read output is retained")
    expect(result.messages[0].data.text).not.toContain("unavailable")
    expect(result.messages[1].data.text).toBe(`${call}\n\n${output}`)
    expect(result.report.counts["captured-file-reference-retained"]).toBe(1)
    expect(result.report.counts["external-attachment-unavailable"]).toBeUndefined()
    expect(result.report.attention).toBe(0)
  })

  test("a receipt for another path and an ignored output do not prove capture", () => {
    const unrelated = V1History.transform(
      [V1History.user("msg_read", 1)],
      [
        ...parts.slice(0, 2),
        V1History.part("03_call", "msg_read", {
          type: "text",
          synthetic: true,
          text: call.replace("old.txt", "other.txt"),
        }),
        parts[3],
      ],
    )
    const ignored = V1History.transform(
      [V1History.user("msg_read", 1)],
      [
        ...parts.slice(0, 3),
        V1History.part("04_output", "msg_read", { type: "text", synthetic: true, ignored: true, text: output }),
      ],
    )
    for (const result of [unrelated, ignored]) {
      expect(result.report.counts["captured-file-reference-retained"]).toBeUndefined()
      expect(result.report.counts["external-attachment-unavailable"]).toBe(1)
      expect(result.messages[0].data.text).toContain(file.url)
    }
  })

  test("a malformed Read receipt remains explicitly ambiguous, never a claim of recovered content", () => {
    const result = V1History.transform(
      [V1History.user("msg_read", 1)],
      [
        ...parts.slice(0, 2),
        V1History.part("03_call", "msg_read", {
          type: "text",
          synthetic: true,
          text: "Called the Read tool with the following input: malformed",
        }),
        parts[3],
      ],
    )
    expect(result.report.counts["local-attachment-capture-ambiguous"]).toBe(1)
    expect(result.messages[0].data.text).toContain("Attachment unavailable")
    expect(result.messages[1].data.text).toContain(output)
  })

  test("native import never examines a captured target, even when its current bytes have changed", async () => {
    await using tmp = await tmpdir()
    const target = path.join(tmp.path, "changed.txt")
    await Bun.write(target, "CURRENT_BYTES_MUST_NOT_ENTER_HISTORY")
    const uri = pathToFileURL(target).href
    const receipt = `Called the Read tool with the following input: ${JSON.stringify({ filePath: target })}`
    const file = path.join(tmp.path, "legacy.sqlite")
    await V1Database.build(file, tmp.path, [
      {
        session: V1History.session(),
        messages: [V1History.user("msg_read", 1)],
        parts: [
          V1History.part("01_text", "msg_read", { type: "text", text: "Read this reference" }),
          V1History.part("02_file", "msg_read", {
            type: "file",
            mime: "text/plain",
            url: uri,
            filename: "changed.txt",
          }),
          V1History.part("03_call", "msg_read", { type: "text", synthetic: true, text: receipt }),
          V1History.part("04_output", "msg_read", { type: "text", synthetic: true, text: output }),
        ],
      },
    ])
    await V1Database.run(
      file,
      tmp.path,
      Effect.gen(function* () {
        const fs = yield* FSUtil.Service
        const accesses: string[] = []
        const refused = () => {
          accesses.push("unexpected-target-io")
          return Effect.die(new Error("Captured reference must not use current-file I/O"))
        }
        const targeted = (value: string) => path.resolve(value).toLowerCase() === path.resolve(target).toLowerCase()
        const guarded: FSUtil.Interface = {
          ...fs,
          stat: (value) => (targeted(value) ? refused() : fs.stat(value)),
          realPath: (value) => (targeted(value) ? refused() : fs.realPath(value)),
          open: (value, options) => (targeted(value) ? refused() : fs.open(value, options)),
          readLink: (value) => (targeted(value) ? refused() : fs.readLink(value)),
        }
        const probe = yield* Effect.gen(function* () {
          const current = yield* FSUtil.Service
          return yield* current.realPath(target)
        }).pipe(Effect.provideService(FSUtil.Service, guarded), Effect.exit)
        expect(probe._tag).toBe("Failure")
        expect(accesses).toHaveLength(1)
        accesses.length = 0
        yield* V1Migration.run({ nextDatabasePath: path.join(tmp.path, "absent-next.sqlite") }).pipe(
          Effect.provideService(FSUtil.Service, guarded),
        )
        expect(accesses).toEqual([])
        const db = (yield* Database.Service).db
        const rows = yield* db.all<{ type: string; data: string }>(
          sql`SELECT type, data FROM session_message ORDER BY seq`,
        )
        expect(rows.map((row) => row.type)).toEqual(["user", "synthetic"])
        expect(JSON.parse(rows[0].data).text).toContain(uri)
        expect(JSON.parse(rows[0].data).files).toBeUndefined()
        expect(JSON.parse(rows[1].data).text).toBe(`${receipt}\n\n${output}`)
        expect(JSON.stringify(rows)).not.toContain("CURRENT_BYTES_MUST_NOT_ENTER_HISTORY")
      }),
    )
  })

  test("native import acquires only eligible uncaptured bytes and counts path-named refusals", async () => {
    await using tmp = await tmpdir()
    const target = path.join(tmp.path, "current.txt")
    const large = path.join(tmp.path, "large.txt")
    await Bun.write(target, "one\ntwo\nthree\nfour")
    await Bun.write(large, Buffer.alloc(V1Attachment.MAX_BYTES + 1, 65))
    const uri = `${pathToFileURL(target).href}?start=2&end=3`
    const missing = pathToFileURL(path.join(tmp.path, "missing.txt")).href
    const protectedURI = pathToFileURL(path.join(tmp.path, ".env-prod")).href
    const outside = pathToFileURL(path.join(path.dirname(tmp.path), "outside-current.txt")).href
    const file = path.join(tmp.path, "legacy.sqlite")
    await V1Database.build(file, tmp.path, [
      {
        session: V1History.session(),
        messages: [V1History.user("msg_current", 1)],
        parts: [
          V1History.part("01_text", "msg_current", { type: "text", text: "References without stored Read receipts" }),
          V1History.part("02_current", "msg_current", {
            type: "file",
            mime: "text/plain",
            filename: "current.txt",
            url: uri,
            source: { type: "file", path: target, text: { value: "@current", start: 0, end: 8 } },
          }),
          V1History.part("03_missing", "msg_current", {
            type: "file",
            mime: "text/plain",
            filename: "missing.txt",
            url: missing,
          }),
          V1History.part("04_large", "msg_current", {
            type: "file",
            mime: "text/plain",
            url: pathToFileURL(large).href,
          }),
          V1History.part("05_protected", "msg_current", { type: "file", mime: "text/plain", url: protectedURI }),
          V1History.part("06_outside", "msg_current", { type: "file", mime: "text/plain", url: outside }),
        ],
      },
    ])
    await V1Database.run(
      file,
      tmp.path,
      Effect.gen(function* () {
        yield* V1Migration.run({
          nextDatabasePath: path.join(tmp.path, "absent-next.sqlite"),
          attachmentRoots: [tmp.path],
        })
        const db = (yield* Database.Service).db
        const row = yield* db.get<{ id: string; type: string; data: string }>(
          sql`SELECT id, type, data FROM session_message`,
        )
        expect(row).toBeDefined()
        const message = Schema.decodeUnknownSync(SessionMessage.Info)({
          id: row!.id,
          type: row!.type,
          ...JSON.parse(row!.data),
        })
        expect(message.type).toBe("user")
        if (message.type !== "user") throw new Error("Expected imported user")
        expect(message.files).toHaveLength(1)
        expect(Buffer.from(message.files![0].data, "base64").toString()).toBe("two\nthree")
        expect(message.files![0]).toMatchObject({
          mime: "text/plain",
          name: "current.txt",
          source: { type: "uri", uri },
          mention: { text: "@current", start: 0, end: 8 },
        })
        expect(message.files![0].description).toContain("read from disk when this conversation was migrated")
        expect(message.text).toContain(uri)
        expect(message.text).toContain("read from disk when this conversation was migrated")
        expect(message.text).toContain(missing)
        expect(message.text).toContain(protectedURI)
        expect(message.text).toContain(outside)
        const report = yield* db.get<{ value: string }>(
          sql`SELECT value FROM kv WHERE key = ${V1Fidelity.reportKey("ses_fixture")}`,
        )
        expect(JSON.parse(report!.value).counts).toMatchObject({
          "local-attachment-ingested": 1,
          "local-attachment-missing": 1,
          "local-attachment-oversize": 1,
          "local-attachment-protected": 1,
          "local-attachment-outside-roots": 1,
        })
        const before = yield* db.all(sql`SELECT id, data FROM session_message ORDER BY seq`)
        expect(yield* V1Migration.run({ attachmentRoots: [] })).toEqual({ status: "completed" })
        expect(yield* db.all(sql`SELECT id, data FROM session_message ORDER BY seq`)).toEqual(before)
      }),
    )
    expect(await Bun.file(target).text()).toBe("one\ntwo\nthree\nfour")
    expect(await Bun.file(large).size).toBe(V1Attachment.MAX_BYTES + 1)
  })

  test("an acquired type not lowered by native readers still keeps a model-visible path and copy provenance", async () => {
    await using tmp = await tmpdir()
    const target = path.join(tmp.path, "archive.zip")
    await Bun.write(target, Buffer.from([80, 75, 3, 4, 0, 1, 2, 3]))
    const uri = pathToFileURL(target).href
    const file = path.join(tmp.path, "legacy.sqlite")
    await V1Database.build(file, tmp.path, [
      {
        session: V1History.session(),
        messages: [V1History.user("msg_archive", 1)],
        parts: [V1History.part("archive", "msg_archive", { type: "file", mime: "application/zip", url: uri })],
      },
    ])
    await V1Database.run(
      file,
      tmp.path,
      Effect.gen(function* () {
        yield* V1Migration.run({
          nextDatabasePath: path.join(tmp.path, "absent-next.sqlite"),
          attachmentRoots: [tmp.path],
        })
        const db = (yield* Database.Service).db
        const row = yield* db.get<{ id: string; type: string; data: string }>(
          sql`SELECT id, type, data FROM session_message`,
        )
        const message = Schema.decodeUnknownSync(SessionMessage.Info)({
          id: row!.id,
          type: row!.type,
          ...JSON.parse(row!.data),
        })
        expect(message.type).toBe("user")
        if (message.type !== "user") throw new Error("Expected imported archive reference")
        const lowered = toLLMMessagesWithSources([message], V1History.primary)
        expect(message.files).toHaveLength(1)
        expect(JSON.stringify(lowered.messages)).toContain(uri)
        expect(JSON.stringify(lowered.messages)).toContain("read from disk when this conversation was migrated")
        const report = yield* db.get<{ value: string }>(
          sql`SELECT value FROM kv WHERE key = ${V1Fidelity.reportKey("ses_fixture")}`,
        )
        expect(JSON.parse(report!.value).counts["local-attachment-ingested"]).toBe(1)
      }),
    )
  })
})
