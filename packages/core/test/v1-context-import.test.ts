import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import path from "node:path"
import { ContextStore } from "../src/acf/context/store"
import { Database } from "../src/database/database"
import { V1Fidelity } from "../src/database/v1-fidelity"
import { V1Migration } from "../src/database/v1-migration"
import { SessionSchema } from "../src/session/schema"
import { V1Database } from "./fixture/v1-database"
import { V1History } from "./fixture/v1-history"
import { tmpdir } from "./fixture/tmpdir"

const source = (id: string): V1Database.Source => ({
  session: V1History.session({ id: SessionSchema.ID.make(id), metadata: { preserved: id } }),
  messages: [V1History.user(`msg_${id}_u`, 1, { extra: "fixture omission" }), V1History.assistant(`msg_${id}_a`, 2)],
  parts: [
    V1History.part(`part_${id}_u`, `msg_${id}_u`, { type: "text", text: `original ${id}` }),
    V1History.part(`part_${id}_a`, `msg_${id}_a`, { type: "text", text: `answer ${id}` }),
  ],
})
const reset = (db: Database.Interface["db"]) =>
  db.run(sql`UPDATE kv SET value = '{"phase":"sessions"}' WHERE key = 'migration.v1-v2'`)
const report = (db: Database.Interface["db"], id: string) =>
  db
    .get<{ value: string }>(sql`SELECT value FROM kv WHERE key = ${V1Fidelity.reportKey(id)}`)
    .pipe(Effect.map((row) => JSON.parse(row!.value) as V1Fidelity.Report))
const protectedRows = (db: Database.Interface["db"], id: string) =>
  Effect.all({
    session: db.all(sql`SELECT * FROM session_v2 WHERE id = ${id}`),
    messages: db.all(sql`SELECT * FROM session_message WHERE session_id = ${id} ORDER BY seq`),
    sequence: db.all(sql`SELECT * FROM event_sequence WHERE aggregate_id = ${id}`),
    legacy: db.all(sql`SELECT * FROM session WHERE id = ${id}`),
    source: db.all(sql`SELECT * FROM message WHERE session_id = ${id} ORDER BY id`),
    parts: db.all(sql`SELECT * FROM part WHERE session_id = ${id} ORDER BY id`),
    context: db.all(sql`SELECT * FROM _acf_context_session WHERE session_id = ${id}`),
    commits: db.all(sql`SELECT * FROM _acf_context_commit WHERE session_id = ${id}`),
    records: db.all(sql`SELECT * FROM _acf_context_record WHERE session_id = ${id}`),
    readings: db.all(sql`SELECT * FROM _acf_context_reading WHERE session_id = ${id}`),
    labels: db.all(sql`SELECT * FROM _acf_context_label WHERE session_id = ${id} ORDER BY ordinal`),
  })

describe("CP106 context-session re-import preflight", () => {
  test.each(["icm", null])(
    "refuses and accounts a context row (owner %s), preserving every protected row",
    async (owner) => {
      await using tmp = await tmpdir()
      const file = path.join(tmp.path, "legacy.sqlite")
      await V1Database.build(file, tmp.path, [source("ses_target"), source("ses_other")])
      await V1Database.run(
        file,
        tmp.path,
        Effect.gen(function* () {
          const db = (yield* Database.Service).db
          yield* V1Migration.run()
          yield* ContextStore.ensure(db)
          yield* db.run(sql`UPDATE session_message SET seq = seq + 40 WHERE session_id = 'ses_target'`)
          yield* db.run(
            sql`UPDATE event_sequence SET seq = 90, owner_id = 'preserved' WHERE aggregate_id = 'ses_target'`,
          )
          yield* db.run(sql`INSERT INTO _acf_context_session
          (session_id, owner, owner_source, handover_id, schema_version, api_version, revision, state_version, state, template, enrolled_seq)
          VALUES ('ses_target', ${owner}, 'fixture', 'msg_ses_target_u', 1, 1, 90, 2, '{"saved":true}', '{"emit":false}', 42)`)
          yield* db.run(sql`INSERT INTO _acf_context_commit
          (session_id, revision, author_kind, author_message_id, author_seq, delta, delta_stale, normalized)
          VALUES ('ses_target', 90, 'import', 'msg_ses_target_a', 41, '{"value":"preserve"}', 0, '[]')`)
          yield* db.run(sql`INSERT INTO _acf_context_record
          (session_id, id, owner, kind, targets, body, author_message_id, author_seq, created_seq, commit_rev, ordinal, supersedes, target_message_id)
          VALUES ('ses_target', 'record_saved', 'icm', 'omit', '["msg_ses_target_u"]', '{"record":{"saved":true}}',
            'msg_ses_target_a', 41, 90, 90, 1, '[]', 'msg_ses_target_u')`)
          yield* db.run(sql`INSERT INTO _acf_context_reading VALUES ('ses_target', 'msg_reading', 90, 3)`)
          yield* db.run(sql`INSERT INTO _acf_context_label VALUES ('ses_target', 'msg_ses_target_u', 17, 40)`)
          yield* db.run(
            sql`UPDATE part SET data = json_set(data, '$.text', 'updated source') WHERE session_id IN ('ses_target', 'ses_other')`,
          )
          const before = yield* protectedRows(db, "ses_target")
          const prior = yield* report(db, "ses_target")
          expect(prior.counts["unknown-message-field"]).toBe(1)
          yield* reset(db)
          yield* V1Migration.run()
          expect(yield* protectedRows(db, "ses_target")).toEqual(before)
          expect(yield* report(db, "ses_target")).toEqual({
            version: 1,
            source: { messages: 2, parts: 2 },
            output: prior.output,
            counts: { ...prior.counts, "context-session-reimport-refused": 1 },
            examples: [...prior.examples, { reason: "context-session-reimport-refused" }],
            total: prior.total + 1,
            attention: prior.attention + 1,
            truncated: false,
          })
          expect(
            yield* db.get(
              sql`SELECT json_extract(data, '$.text') AS text FROM session_message WHERE id = 'msg_ses_other_u'`,
            ),
          ).toEqual({ text: "updated source" })
          expect((yield* report(db, "ses_other")).counts["context-session-reimport-refused"]).toBeUndefined()
          expect(yield* db.get(sql`SELECT value FROM kv WHERE key = 'migration.v1-v2'`)).toEqual({
            value: '{"phase":"completed"}',
          })
          expect(yield* db.all(sql`PRAGMA foreign_key_check`)).toEqual([])
          expect(yield* db.all(sql`PRAGMA quick_check`)).toEqual([{ quick_check: "ok" }])
        }),
      )
    },
  )

  test("absent context tables stay absent and ordinary re-import still replaces history", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "legacy.sqlite")
    await V1Database.build(file, tmp.path, [source("ses_plain")])
    await V1Database.run(
      file,
      tmp.path,
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        // This fixture's Session graph eagerly ensures context tables; model a pre-ICM home explicitly.
        for (const table of ["label", "reading", "record", "commit", "session"])
          yield* db.run(sql.raw(`DROP TABLE _acf_context_${table}`))
        expect(yield* db.all(sql`SELECT name FROM sqlite_master WHERE name LIKE '_acf_context_%'`)).toEqual([])
        yield* V1Migration.run()
        expect(yield* db.all(sql`SELECT name FROM sqlite_master WHERE name LIKE '_acf_context_%'`)).toEqual([])
        yield* db.run(
          sql`UPDATE part SET data = json_set(data, '$.text', 'updated plain') WHERE id = 'prt_part_ses_plain_u'`,
        )
        yield* reset(db)
        yield* V1Migration.run()
        expect(
          yield* db.get(
            sql`SELECT json_extract(data, '$.text') AS text FROM session_message WHERE id = 'msg_ses_plain_u'`,
          ),
        ).toEqual({ text: "updated plain" })
        expect(yield* db.all(sql`SELECT name FROM sqlite_master WHERE name LIKE '_acf_context_%'`)).toEqual([])
        expect((yield* report(db, "ses_plain")).counts["context-session-reimport-refused"]).toBeUndefined()
      }),
    )
  })

  test("a context row for a different session does not block this session", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "legacy.sqlite")
    await V1Database.build(file, tmp.path, [source("ses_target"), source("ses_foreign")])
    await V1Database.run(
      file,
      tmp.path,
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        yield* V1Migration.run()
        yield* ContextStore.ensure(db)
        yield* db.run(sql`INSERT INTO _acf_context_session (session_id, owner, schema_version, api_version, revision, enrolled_seq)
          VALUES ('ses_foreign', 'icm', 1, 1, 90, 42)`)
        yield* db.run(
          sql`UPDATE part SET data = json_set(data, '$.text', 'allowed target') WHERE id = 'prt_part_ses_target_u'`,
        )
        yield* reset(db)
        yield* V1Migration.run()
        expect(
          yield* db.get(
            sql`SELECT json_extract(data, '$.text') AS text FROM session_message WHERE id = 'msg_ses_target_u'`,
          ),
        ).toEqual({ text: "allowed target" })
        expect((yield* report(db, "ses_target")).counts["context-session-reimport-refused"]).toBeUndefined()
        expect((yield* report(db, "ses_foreign")).counts["context-session-reimport-refused"]).toBe(1)
      }),
    )
  })

  test.each(["missing", "invalid"])("handles a %s prior diagnostic without rewriting context", async (kind) => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "legacy.sqlite")
    await V1Database.build(file, tmp.path, [source("ses_target")])
    await V1Database.run(
      file,
      tmp.path,
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        yield* V1Migration.run()
        yield* db.run(sql`INSERT INTO _acf_context_session (session_id, owner, schema_version, api_version, revision, enrolled_seq)
          VALUES ('ses_target', 'icm', 1, 1, 90, 42)`)
        if (kind === "missing") yield* db.run(sql`DELETE FROM kv WHERE key = ${V1Fidelity.reportKey("ses_target")}`)
        if (kind === "invalid")
          yield* db.run(
            sql`UPDATE kv SET value = '{"version":2,"retained":"unknown report"}' WHERE key = ${V1Fidelity.reportKey("ses_target")}`,
          )
        const before = yield* protectedRows(db, "ses_target")
        yield* reset(db)
        const result = yield* V1Migration.run().pipe(Effect.exit)
        expect(yield* protectedRows(db, "ses_target")).toEqual(before)
        if (kind === "missing") {
          expect(result._tag).toBe("Success")
          expect(yield* report(db, "ses_target")).toMatchObject({
            source: { messages: 2, parts: 2 },
            output: 0,
            counts: { "context-session-reimport-refused": 1 },
            attention: 1,
          })
        }
        if (kind === "invalid") {
          expect(result._tag).toBe("Success")
          expect(yield* db.get(sql`SELECT value FROM kv WHERE key = ${V1Fidelity.reportKey("ses_target")}`)).toEqual({
            value: '{"version":2,"retained":"unknown report"}',
          })
          expect(yield* db.get(sql`SELECT value FROM kv WHERE key = 'migration.v1-v2'`)).toEqual({
            value: '{"phase":"completed"}',
          })
        }
      }),
    )
  })
})
