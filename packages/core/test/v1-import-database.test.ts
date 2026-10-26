import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Agent } from "@opencode/schema/agent"
import { eq, sql } from "drizzle-orm"
import fs from "node:fs/promises"
import path from "node:path"
import { V1Migration } from "../src/database/v1-migration"
import { V1Fidelity } from "../src/database/v1-fidelity"
import { Database } from "../src/database/database"
import { SessionContentFilter } from "../src/session/content-filter"
import { SessionMessageTable } from "../src/session/sql"
import { Session } from "../src/session"
import { SessionSchema } from "../src/session/schema"
import { SessionTransfer } from "../src/session/transfer"
import { SessionMessage } from "../src/session/message"
import { PluginStorageKey } from "../src/plugin/storage-key"
import { DelegationProfile } from "../src/acf/delegation/profile"
import { AbsolutePath, RelativePath } from "../src/schema"
import { V1History } from "./fixture/v1-history"
import { V1Database } from "./fixture/v1-database"
import { tmpdir } from "./fixture/tmpdir"

const id = SessionSchema.ID.make("ses_fixture")
function source(sessionID = id, child = false): V1Database.Source {
  const prompt = `msg_${sessionID}_prompt`
  const first = `msg_${sessionID}_switch1`
  const second = `msg_${sessionID}_switch2`
  return {
    session: V1History.session({
      id: sessionID,
      parent_id: child ? SessionSchema.ID.make("ses_parent") : null,
      agent: child ? Agent.ID.make("worker") : null,
      model: V1History.primary,
      metadata: { untouched: "source" },
    }),
    messages: [
      V1History.user(prompt, 1, { agent: child ? "worker" : "build" }),
      V1History.user(first, 2),
      V1History.user(second, 3),
      V1History.assistant(`msg_${sessionID}_open`, 4, {
        time: { created: 4 },
        snapshotCoverage: { status: "pending" },
      }),
    ],
    parts: [
      V1History.part(`p_${sessionID}_typed`, prompt, { type: "text", text: "Typed" }),
      V1History.part(`p_${sessionID}_switch1`, first, {
        type: "text",
        synthetic: true,
        text: "Continue",
        metadata: { content_filter: { action: "switch" } },
      }),
      V1History.part(`p_${sessionID}_switch2`, second, {
        type: "text",
        synthetic: true,
        text: "Continue",
        metadata: { content_filter: { action: "switch" } },
      }),
    ],
    ...(child ? { profile: { alias: "second", model: V1History.primary } } : {}),
  }
}
const episode = (db: Database.Interface["db"], sessionID = id, child = false) =>
  SessionContentFilter.rows(db, sessionID).pipe(
    Effect.map((rows) => SessionContentFilter.episode({ rows, child, selected: V1History.primary, apiID: "primary" })),
  )
const hash = async (file: string) =>
  new Bun.CryptoHasher("sha256").update(await Bun.file(file).arrayBuffer()).digest("hex")

describe("CP080 real copied v1 database import", () => {
  test("migrates pre-split schema, reopens sticky state, preserves raw data and durable bounded reports", async () => {
    await using tmp = await tmpdir()
    const original = path.join(tmp.path, "v1.sqlite")
    const copied = path.join(tmp.path, "copy.sqlite")
    await V1Database.build(original, tmp.path, [source()])
    const before = await hash(original)
    await fs.copyFile(original, copied)
    const evidence = await V1Database.run(
      copied,
      tmp.path,
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        const source = yield* db.all(sql`SELECT * FROM message ORDER BY id`)
        const parts = yield* db.all(sql`SELECT * FROM part ORDER BY id`)
        yield* V1Migration.run()
        expect(yield* episode(db)).toMatchObject({ phase: "sticky", serving: true })
        expect(yield* db.all(sql`SELECT * FROM message ORDER BY id`)).toEqual(source)
        expect(yield* db.all(sql`SELECT * FROM part ORDER BY id`)).toEqual(parts)
        expect(yield* db.all(sql`SELECT * FROM cache_diagnostic`)).toEqual([
          { id: "fixture", evidence: '{"retained":"all bytes"}' },
        ])
        const report = yield* db.get<{ value: string }>(
          sql`SELECT value FROM kv WHERE key = ${V1Fidelity.reportKey(id)}`,
        )
        expect(JSON.parse(report!.value)).toMatchObject({ version: 1, source: { messages: 4, parts: 3 }, output: 4 })
        const messages = yield* db
          .select()
          .from(SessionMessageTable)
          .where(eq(SessionMessageTable.session_id, id))
          .all()
        expect(messages).toHaveLength(4)
        const sessions = yield* Session.Service
        const history = yield* sessions.messages({ sessionID: id })
        expect(history.some((message) => message.type === "assistant" && message.time.completed === undefined)).toBe(
          true,
        )
        expect((yield* sessions.get(id)).metadata).toEqual({ untouched: "source" })
        yield* V1Migration.run()
        expect(yield* db.get(sql`SELECT value FROM kv WHERE key = ${V1Fidelity.reportKey(id)}`)).toEqual(report)
        expect(yield* db.all(sql`PRAGMA foreign_key_check`)).toEqual([])
        expect(yield* db.all(sql`PRAGMA quick_check`)).toEqual([{ quick_check: "ok" }])
        return { report: JSON.parse(report!.value), rows: messages.length }
      }),
    )
    expect(await hash(original)).toBe(before)
    await V1Database.run(
      copied,
      tmp.path,
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        expect(yield* episode(db)).toMatchObject({ phase: "sticky", serving: true })
        const sessions = yield* Session.Service
        expect((yield* sessions.get(id)).metadata).toEqual({ untouched: "source" })
      }),
    )
    if (process.env.CP080_RECEIPT_ROOT)
      await Bun.write(
        path.join(process.env.CP080_RECEIPT_ROOT, "fixture-import.json"),
        JSON.stringify({ sourceHash: before, unchanged: (await hash(original)) === before, ...evidence }),
      )
  }, 30_000)

  test("report/profile/history/cursor roll back together; a rerun resumes without duplicate rows", async () => {
    await using tmp = await tmpdir()
    const original = path.join(tmp.path, "v1.sqlite")
    const copied = path.join(tmp.path, "copy.sqlite")
    const child = source(SessionSchema.ID.make("ses_child"), true)
    await V1Database.build(original, tmp.path, [child])
    await fs.copyFile(original, copied)
    await V1Database.run(
      copied,
      tmp.path,
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        yield* db.run(
          "CREATE TRIGGER fail_report BEFORE INSERT ON kv WHEN NEW.key = 'migration.v1-v2.report:ses_child' BEGIN SELECT RAISE(ABORT, 'fixture report failure'); END",
        )
        const failed = yield* V1Migration.run().pipe(Effect.exit)
        expect(failed._tag).toBe("Failure")
        expect(yield* db.get(sql`SELECT id FROM session_v2 WHERE id = ${child.session.id}`)).toBeUndefined()
        expect(
          yield* db.get(
            sql`SELECT key FROM kv WHERE key = ${PluginStorageKey.key(DelegationProfile.pluginID, DelegationProfile.key(child.session.id))}`,
          ),
        ).toBeUndefined()
        expect(
          JSON.parse(
            (yield* db.get<{ value: string }>(sql`SELECT value FROM kv WHERE key = 'migration.v1-v2'`))!.value,
          ),
        ).toEqual({ phase: "sessions" })
        yield* db.run(sql`DROP TRIGGER fail_report`)
        yield* V1Migration.run()
        expect(yield* episode(db, child.session.id, true)).toMatchObject({ phase: "child", serving: true })
        const pin = JSON.parse(
          (yield* db.get<{ value: string }>(
            sql`SELECT value FROM kv WHERE key = ${PluginStorageKey.key(DelegationProfile.pluginID, DelegationProfile.key(child.session.id))}`,
          ))!.value,
        )
        expect(pin).toMatchObject({ alias: "second", agent: "worker", parentID: "ses_parent", selectedAt: 100 })
        expect(yield* db.all(sql`PRAGMA foreign_key_check`)).toEqual([])
      }),
    )
  }, 30_000)

  test("unsanitized transfer keeps imported root/child phases and saved marker distinctions; sanitization demotes", async () => {
    await using tmp = await tmpdir()
    const original = path.join(tmp.path, "v1.sqlite")
    const copied = path.join(tmp.path, "copy.sqlite")
    const parent = V1History.session({ id: SessionSchema.ID.make("ses_parent") })
    const child = source(SessionSchema.ID.make("ses_child"), true)
    const root = source()
    const markers = [undefined, [], [RelativePath.make(`${tmp.path.replaceAll("\\", "/")}/file.txt`)]]
    const reverts = markers.map((restoreFiles, index) => ({
      session: V1History.session({
        id: SessionSchema.ID.make(`ses_revert${index}`),
        revert: {
          messageID: SessionMessage.ID.make("msg_prompt"),
          snapshot: "a".repeat(40),
          ...(restoreFiles === undefined ? {} : { restoreFiles }),
        },
      }),
      messages: [],
      parts: [],
    }))
    await V1Database.build(original, tmp.path, [{ session: parent, messages: [], parts: [] }, root, child, ...reverts])
    await fs.copyFile(original, copied)
    const exported = await V1Database.run(
      copied,
      tmp.path,
      Effect.gen(function* () {
        yield* V1Migration.run()
        const transfer = yield* SessionTransfer.Service
        return {
          parent: yield* transfer.export({ sessionID: parent.id }),
          root: yield* transfer.export({ sessionID: id }),
          child: yield* transfer.export({ sessionID: child.session.id }),
          markers: yield* Effect.forEach(reverts, (item) => transfer.export({ sessionID: item.session.id })),
          sanitized: yield* transfer.export({ sessionID: id, sanitize: true }),
        }
      }),
    )
    await V1Database.run(
      path.join(tmp.path, "destination.sqlite"),
      tmp.path,
      Effect.gen(function* () {
        const transfer = yield* SessionTransfer.Service
        const location = { directory: AbsolutePath.make(tmp.path) }
        for (const data of [exported.parent, exported.root, exported.child, ...exported.markers])
          yield* transfer.import({ data, location })
        const db = (yield* Database.Service).db
        expect(yield* episode(db)).toMatchObject({ phase: "sticky", serving: true })
        expect(yield* episode(db, child.session.id, true)).toMatchObject({ phase: "child", serving: true })
        expect(yield* db.get(sql`SELECT key FROM kv WHERE key = ${V1Fidelity.reportKey(id)}`)).toBeUndefined()
        const sessions = yield* Session.Service
        expect((yield* sessions.get(reverts[0].session.id)).revert?.restoreFiles).toBeUndefined()
        expect((yield* sessions.get(reverts[1].session.id)).revert?.restoreFiles).toEqual([])
        expect((yield* sessions.get(reverts[2].session.id)).revert?.restoreFiles).toEqual([
          RelativePath.make("file.txt"),
        ])
        const forked = yield* sessions.fork({ sessionID: id })
        expect(yield* episode(db, forked.id)).toMatchObject({ phase: "sticky", serving: true })
        const forkRows = yield* sessions.messages({ sessionID: forked.id, order: "asc" })
        expect(forkRows.every((row) => /_\d+$/.test(row.id))).toBe(true)
      }),
    )
    await V1Database.run(
      path.join(tmp.path, "sanitized.sqlite"),
      tmp.path,
      Effect.gen(function* () {
        yield* (yield* SessionTransfer.Service).import({
          data: exported.sanitized,
          location: { directory: AbsolutePath.make(tmp.path) },
        })
        expect((yield* episode((yield* Database.Service).db)).phase).toBe("none")
      }),
    )
  }, 30_000)
})
