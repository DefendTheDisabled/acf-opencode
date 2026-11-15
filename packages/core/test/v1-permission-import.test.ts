import { describe, expect, test } from "bun:test"
import { Cause, Effect } from "effect"
import { sql } from "drizzle-orm"
import path from "node:path"
import { Database } from "../src/database/database"
import { V1Fidelity } from "../src/database/v1-fidelity"
import { V1Migration } from "../src/database/v1-migration"
import { Permission } from "../src/permission"
import { Project } from "../src/project"
import { Session } from "../src/session"
import { SessionSchema } from "../src/session/schema"
import { SessionTable } from "../src/session/sql"
import { V1Database } from "./fixture/v1-database"
import { V1History } from "./fixture/v1-history"
import { tmpdir } from "./fixture/tmpdir"

const source = (id: string, parent?: string): V1Database.Source => ({
  session: V1History.session({
    id: SessionSchema.ID.make(id),
    project_id: Project.ID.make("fixture"),
    parent_id: parent ? SessionSchema.ID.make(parent) : null,
  }),
  messages: [V1History.user(`msg_${id}`, 1)],
  parts: [V1History.part(`part_${id}`, `msg_${id}`, { type: "text", text: "Synthetic prompt" })],
})
const legacy = (names: readonly string[]) => names.map((permission) => ({ permission, pattern: "*", action: "deny" }))
const allowed: Permission.Ruleset = [{ action: "*", resource: "*", effect: "allow" }]
const migrate = (directory: string) => V1Migration.run({ nextDatabasePath: path.join(directory, "absent-next.sqlite") })

describe("CP092 native import permission binding", () => {
  test("imports both sampled shapes and a task-denied child, and keeps decisions after reopening", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "legacy.sqlite")
    const cases = [
      { id: "ses_root", names: ["question", "plan_enter", "plan_exit"] },
      { id: "ses_dcp_child", names: ["todowrite", "todoread", "discard", "extract"] },
      { id: "ses_task_child", names: ["task", "todowrite", "todoread"] },
    ]
    await V1Database.build(
      file,
      tmp.path,
      cases.map((item) => source(item.id, item.id === "ses_root" ? undefined : "ses_root")),
    )
    await V1Database.run(
      file,
      tmp.path,
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        for (const item of cases)
          yield* db.run(
            sql`UPDATE session SET permission = ${JSON.stringify(legacy(item.names))} WHERE id = ${item.id}`,
          )
        const original = yield* db.all(sql`SELECT id, permission FROM session ORDER BY id`)
        expect(yield* migrate(tmp.path)).toEqual({ status: "completed" })
        expect(yield* db.all(sql`SELECT id, permission FROM session ORDER BY id`)).toEqual(original)
        const sessions = yield* Session.Service
        for (const item of cases) {
          const info = yield* sessions.get(SessionSchema.ID.make(item.id))
          expect(info.permissions?.length).toBe(item.names.length + (item.id === "ses_task_child" ? 1 : 0))
          if (item.id !== "ses_root") expect(info.parentID).toBe(SessionSchema.ID.make("ses_root"))
          for (const action of item.names)
            expect(
              Permission.evaluate(action === "task" ? "subagent" : action, "fixture", allowed, info.permissions ?? [])
                .effect,
            ).toBe("deny")
          expect(Permission.evaluate("edit", "fixture", allowed, info.permissions ?? []).effect).toBe("allow")
          const report = yield* db.get<{ value: string }>(
            sql`SELECT value FROM kv WHERE key = ${V1Fidelity.reportKey(item.id)}`,
          )
          expect(JSON.parse(report!.value).counts["session-permission-rule-translated"]).toBe(item.names.length)
        }
        const dcp = yield* sessions.get(SessionSchema.ID.make("ses_dcp_child"))
        expect(Permission.evaluate("subagent", "general", allowed, dcp.permissions ?? []).effect).toBe("allow")
        expect(Permission.evaluate("todowrite", "fixture", allowed).effect).toBe("allow")
        expect(yield* db.all(sql`PRAGMA foreign_key_check`)).toEqual([])
      }),
    )
    await V1Database.run(
      file,
      tmp.path,
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const child = yield* sessions.get(SessionSchema.ID.make("ses_task_child"))
        expect(Permission.evaluate("subagent", "general", allowed, child.permissions ?? []).effect).toBe("deny")
        expect(Permission.evaluate("todowrite", "fixture", allowed, child.permissions ?? []).effect).toBe("deny")
        const root = yield* sessions.get(SessionSchema.ID.make("ses_root"))
        expect(Permission.evaluate("question", "fixture", allowed, root.permissions ?? []).effect).toBe("deny")
      }),
    )
  })

  test("a malformed whole value still refuses the batch before any mutation", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "legacy.sqlite")
    await V1Database.build(file, tmp.path, [source("ses_a"), source("ses_b"), source("ses_c")])
    await V1Database.run(
      file,
      tmp.path,
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        yield* db.run(
          sql`UPDATE session SET permission = '[{"permission":"read","pattern":"SYNTHETIC_PRIVATE_CANARY","action":"deny"}]' WHERE id = 'ses_b'`,
        )
        yield* db.run(sql`UPDATE session SET permission = 'SYNTHETIC_PRIVATE_CANARY' WHERE id = 'ses_a'`)
        yield* db.run(
          sql`UPDATE session SET permission = '[{"permission":"edit","pattern":"pkg/SYNTHETIC_PRIVATE_CANARY/*","action":"deny"}]' WHERE id = 'ses_c'`,
        )
        yield* db.run(sql`INSERT INTO event_sequence (aggregate_id, seq) VALUES ('ses_b', 1)`)
        yield* db.run(
          sql`INSERT INTO event (id, aggregate_id, seq, created, type, data) VALUES ('saved', 'ses_b', 1, 1, 'session.renamed.1', '{}')`,
        )
        const projects = yield* db.all(sql`SELECT id FROM project ORDER BY id`)
        const result = yield* migrate(tmp.path).pipe(Effect.exit)
        expect(result._tag).toBe("Failure")
        if (result._tag === "Failure") {
          const message = String(Cause.squash(result.cause))
          expect(message).toContain("1 refusal(s) in 1 session(s)")
          expect(message).toContain("ses_a:malformed-json")
          expect(message).not.toContain("read-pattern")
          expect(message).not.toContain("edit-pattern")
          expect(message).not.toContain("SYNTHETIC_PRIVATE_CANARY")
        }
        expect(yield* db.all(sql`SELECT id FROM project ORDER BY id`)).toEqual(projects)
        expect(yield* db.all(sql`SELECT id FROM event`)).toEqual([{ id: "saved" }])
        expect(yield* db.all(sql`SELECT id FROM session_v2`)).toEqual([])
        expect(yield* db.all(sql`SELECT id FROM session_message`)).toEqual([])
        expect(yield* db.all(sql`SELECT key FROM kv WHERE key LIKE 'migration.v1-v2%'`)).toEqual([])
      }),
    )
  })

  test("narrowed rules import beside an ordinary session, preserve source bytes and account without content", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "legacy.sqlite")
    await V1Database.build(file, tmp.path, [source("ses_narrow"), source("ses_ordinary")])
    const policy = JSON.stringify([
      { permission: "ta*", pattern: "SECRET_CANARY", action: "deny" },
      { permission: "read", pattern: "SECRET_CANARY", action: "allow" },
      { permission: "read", pattern: "SECRET_CANARY", action: "ask" },
      { permission: "edit", pattern: "SECRET_CANARY", action: "deny" },
      { permission: "external_directory", pattern: "SECRET_CANARY", action: "deny" },
      { permission: "skill", pattern: "SECRET_CANARY", action: "ask" },
      { permission: "shell", pattern: "*", action: "deny" },
      { permission: "external_directory", pattern: "*", action: "allow" },
      { permission: "webfetch", pattern: "*", action: "allow" },
    ])
    await V1Database.run(
      file,
      tmp.path,
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        yield* db.run(sql`UPDATE session SET permission = ${policy} WHERE id = 'ses_narrow'`)
        const original = yield* db.all(sql`SELECT id, permission FROM session ORDER BY id`)
        expect(yield* migrate(tmp.path)).toEqual({ status: "completed" })
        expect(yield* db.all(sql`SELECT id, permission FROM session ORDER BY id`)).toEqual(original)
        expect(yield* db.all(sql`SELECT id FROM session_v2 ORDER BY id`)).toEqual([
          { id: "ses_narrow" },
          { id: "ses_ordinary" },
        ])
        const sessions = yield* Session.Service
        const info = yield* sessions.get(SessionSchema.ID.make("ses_narrow"))
        expect(Permission.evaluate("subagent", "general", allowed, info.permissions ?? []).effect).toBe("deny")
        expect(Permission.evaluate("read", "public.txt", allowed, info.permissions ?? []).effect).toBe("deny")
        expect(Permission.evaluate("webfetch", "fixture", allowed, info.permissions ?? []).effect).toBe("allow")
        const row = yield* db.get<{ value: string }>(
          sql`SELECT value FROM kv WHERE key = ${V1Fidelity.reportKey("ses_narrow")}`,
        )
        expect(row!.value).not.toContain("SECRET_CANARY")
        expect(JSON.parse(row!.value).counts["session-permission-rule-translated"]).toBe(1)
        expect(JSON.parse(row!.value).counts).toMatchObject({
          "session-permission-action-glob-widened": 1,
          "session-permission-read-pattern-dropped": 1,
          "session-permission-read-pattern-widened": 1,
          "session-permission-edit-pattern-widened": 1,
          "session-permission-external-directory-pattern-widened": 1,
          "session-permission-skill-pattern-widened": 1,
          "session-permission-native-reserved-dropped": 1,
          "session-permission-external-directory-allow-dropped": 1,
          "session-permission-alias-expanded": 3,
        })
        expect(yield* db.all(sql`PRAGMA foreign_key_check`)).toEqual([])
      }),
    )
  })

  test.each(["metadata", "model", "summary_diffs"])(
    "stop census: copied session %s JSON is a batch stop, not a skipped message",
    async (column) => {
      await using tmp = await tmpdir()
      const file = path.join(tmp.path, "legacy.sqlite")
      await V1Database.build(file, tmp.path, [source("ses_json")])
      await V1Database.run(
        file,
        tmp.path,
        Effect.gen(function* () {
          const db = (yield* Database.Service).db
          yield* db.run(`UPDATE session SET ${column} = 'INVALID_SYNTHETIC_JSON'`)
          expect((yield* migrate(tmp.path).pipe(Effect.exit))._tag).toBe("Failure")
          expect(yield* db.all(sql`SELECT id FROM session_v2`)).toEqual([])
          expect(yield* db.all(sql`SELECT id FROM session_message`)).toEqual([])
          expect(yield* db.get(sql`SELECT key FROM kv WHERE key = ${V1Fidelity.reportKey("ses_json")}`)).toBeUndefined()
        }),
      )
    },
  )

  test.each(["INVALID_SYNTHETIC_JSON", "42", '{"phase":"sessions"}'])(
    "stop census: migration KV JSON %s is decoded before state-shape fallback",
    async (value) => {
      await using tmp = await tmpdir()
      const file = path.join(tmp.path, "legacy.sqlite")
      await V1Database.build(file, tmp.path, [source("ses_state")])
      await V1Database.run(
        file,
        tmp.path,
        Effect.gen(function* () {
          const db = (yield* Database.Service).db
          yield* db.run(
            sql`INSERT OR REPLACE INTO kv (key, value, time_created, time_updated) VALUES ('migration.v1-v2', ${value}, 1, 1)`,
          )
          const result = yield* migrate(tmp.path).pipe(Effect.exit)
          const recognized = value === '{"phase":"sessions"}'
          expect(result._tag).toBe(recognized ? "Success" : "Failure")
          if (value === "42" && result._tag === "Failure") expect(String(Cause.squash(result.cause))).toContain("kv")
          expect(yield* db.all(sql`SELECT id FROM session_v2`)).toHaveLength(recognized ? 1 : 0)
        }),
      )
    },
  )

  test("permission, history, report and cursor roll back together, then retry once", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "legacy.sqlite")
    await V1Database.build(file, tmp.path, [source("ses_child")])
    await V1Database.run(
      file,
      tmp.path,
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        const original = JSON.stringify(legacy(["task", "todowrite", "todoread"]))
        yield* db.run(sql`UPDATE session SET permission = ${original} WHERE id = 'ses_child'`)
        yield* db.run(
          "CREATE TRIGGER fail_permission_report BEFORE INSERT ON kv WHEN NEW.key = 'migration.v1-v2.report:ses_child' BEGIN SELECT RAISE(ABORT, 'synthetic report refusal'); END",
        )
        expect((yield* migrate(tmp.path).pipe(Effect.exit))._tag).toBe("Failure")
        expect(yield* db.all(sql`SELECT id FROM session_v2`)).toEqual([])
        expect(yield* db.all(sql`SELECT id FROM session_message`)).toEqual([])
        expect(yield* db.get(sql`SELECT key FROM kv WHERE key = ${V1Fidelity.reportKey("ses_child")}`)).toBeUndefined()
        expect(
          JSON.parse(
            (yield* db.get<{ value: string }>(sql`SELECT value FROM kv WHERE key = 'migration.v1-v2'`))!.value,
          ),
        ).toEqual({ phase: "sessions" })
        expect(yield* db.get(sql`SELECT permission FROM session WHERE id = 'ses_child'`)).toEqual({
          permission: original,
        })
        yield* db.run(sql`DROP TRIGGER fail_permission_report`)
        expect(yield* migrate(tmp.path)).toEqual({ status: "completed" })
        const sessions = yield* Session.Service
        const child = yield* sessions.get(SessionSchema.ID.make("ses_child"))
        expect(Permission.evaluate("subagent", "general", allowed, child.permissions ?? []).effect).toBe("deny")
        expect(yield* db.all(sql`SELECT id FROM session_message`)).toHaveLength(1)
        expect(yield* migrate(tmp.path)).toEqual({ status: "completed" })
        expect(yield* db.all(sql`SELECT id FROM session_message`)).toHaveLength(1)
      }),
    )
  })

  test("refuses a conflicting pre-existing native policy instead of overwriting either policy", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "legacy.sqlite")
    const item = source("ses_existing")
    await V1Database.build(file, tmp.path, [item])
    await V1Database.run(
      file,
      tmp.path,
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        const native: Permission.Ruleset = [{ action: "question", resource: "*", effect: "deny" }]
        const original = JSON.stringify(legacy(["task"]))
        yield* db.run(sql`UPDATE session SET permission = ${original} WHERE id = 'ses_existing'`)
        yield* db
          .insert(SessionTable)
          .values({ ...item.session, permission: native })
          .run()
        const result = yield* migrate(tmp.path).pipe(Effect.exit)
        expect(result._tag).toBe("Failure")
        if (result._tag === "Failure")
          expect(String(Cause.squash(result.cause))).toContain(
            "Conflicting native permissions for legacy session: ses_existing",
          )
        expect(yield* db.get(sql`SELECT permission FROM session_v2 WHERE id = 'ses_existing'`)).toEqual({
          permission: JSON.stringify(native),
        })
        expect(yield* db.get(sql`SELECT permission FROM session WHERE id = 'ses_existing'`)).toEqual({
          permission: original,
        })
        expect(yield* db.all(sql`SELECT id FROM session_message`)).toEqual([])
        expect(
          yield* db.get(sql`SELECT key FROM kv WHERE key = ${V1Fidelity.reportKey("ses_existing")}`),
        ).toBeUndefined()
      }),
    )
  })

  test("retains an existing empty native policy when the legacy policy is NULL", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "legacy.sqlite")
    const item = source("ses_empty_policy")
    await V1Database.build(file, tmp.path, [item])
    await V1Database.run(
      file,
      tmp.path,
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        yield* db.run(sql`UPDATE session SET permission = NULL WHERE id = 'ses_empty_policy'`)
        yield* db
          .insert(SessionTable)
          .values({ ...item.session, permission: [] })
          .run()
        expect(yield* migrate(tmp.path)).toEqual({ status: "completed" })
        const sessions = yield* Session.Service
        const info = yield* sessions.get(SessionSchema.ID.make("ses_empty_policy"))
        expect(info.permissions).toEqual([])
        expect(Permission.evaluate("edit", "fixture", allowed, info.permissions ?? []).effect).toBe("allow")
        expect(yield* db.get(sql`SELECT permission FROM session WHERE id = 'ses_empty_policy'`)).toEqual({
          permission: null,
        })
        expect(yield* db.get(sql`SELECT permission FROM session_v2 WHERE id = 'ses_empty_policy'`)).toEqual({
          permission: "[]",
        })
      }),
    )
  })
})
