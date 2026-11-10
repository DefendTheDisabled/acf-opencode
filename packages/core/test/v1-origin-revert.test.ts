import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import path from "node:path"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { Agent } from "@opencode/schema/agent"
import { Money } from "@opencode/schema/money"
import { ContextStore } from "../src/acf/context/store"
import { Bus } from "../src/bus"
import { Database } from "../src/database/database"
import { V1Migration } from "../src/database/v1-migration"
import { Session } from "../src/session"
import { SessionEvent } from "../src/session/event"
import { SessionMessage } from "../src/session/message"
import { SessionSchema } from "../src/session/schema"
import { SessionTransfer } from "../src/session/transfer"
import { SessionV1Origin } from "../src/session/v1-origin"
import { Snapshot } from "../src/snapshot"
import { AbsolutePath, RelativePath } from "../src/schema"
import { V1Database } from "./fixture/v1-database"
import { V1History } from "./fixture/v1-history"
import { tmpdir } from "./fixture/tmpdir"

const id = V1History.session().id
const target = SessionMessage.ID.make("msg_second")
const before = Snapshot.ID.make("a".repeat(40))
const after = Snapshot.ID.make("b".repeat(40))
type Services = Database.Service | Session.Service | SessionTransfer.Service | Bus.Service

async function imported(
  body: (directory: string) => Effect.Effect<void, unknown, Services>,
  revert?: V1Migration.TransformInput["session"]["revert"],
) {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "legacy.sqlite")
  await Bun.write(path.join(tmp.path, "kept.txt"), "Never restored from legacy tuples")
  await V1Database.build(file, tmp.path, [
    {
      session: V1History.session(revert === undefined ? {} : { revert }),
      messages: [
        V1History.user("msg_prompt", 1),
        V1History.assistant("msg_first", 2),
        V1History.user(target, 3),
        V1History.assistant("msg_last", 4),
      ],
      parts: [
        V1History.part("firstprompt", "msg_prompt", { type: "text", text: "First" }),
        V1History.part("secondprompt", target, { type: "text", text: "Second" }),
        ...["msg_first", "msg_last"].flatMap((message) => [
          V1History.part(`${message}1`, message, { type: "step-start", snapshot: before }),
          V1History.part(`${message}2`, message, { type: "text", text: message }),
          V1History.part(`${message}3`, message, { type: "patch", hash: after, files: ["kept.txt"] }),
          V1History.part(`${message}4`, message, {
            type: "step-finish",
            snapshot: after,
            reason: "stop",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          }),
        ]),
      ],
    },
  ])
  await V1Database.run(
    file,
    tmp.path,
    Effect.gen(function* () {
      yield* V1Migration.run()
      yield* body(tmp.path)
    }),
    true,
  )
  expect(await Bun.file(path.join(tmp.path, "kept.txt")).text()).toBe("Never restored from legacy tuples")
}

const append = Effect.fn(function* (sessionID: SessionSchema.ID, unavailable = false) {
  const bus = yield* Bus.Service
  const prompt = yield* bus.publish(SessionEvent.Synthetic, { sessionID, text: "Native continuation" })
  const messageID = SessionMessage.ID.create()
  yield* bus.publish(SessionEvent.Step.Started, {
    sessionID,
    assistantMessageID: messageID,
    agent: Agent.ID.make("build"),
    model: V1History.primary,
    snapshot: before,
    started: 10,
  })
  yield* bus.publish(SessionEvent.Step.Ended, {
    sessionID,
    assistantMessageID: messageID,
    finish: "stop",
    cost: Money.USD.zero,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    snapshot: after,
    files: [],
    snapshotCoverage: { status: unavailable ? "unavailable" : "covered" },
  })
  return { prompt: SessionMessage.ID.fromEvent(prompt.id), messageID }
})

describe("CP106 v0.8 import provenance and revert", () => {
  test("literal origin survives metadata merge; strings/numbers/arrays are not provenance", () => {
    const marked: Record<string, unknown> = SessionV1Origin.mark({
      retained: 1,
      acf: { userOnly: true, retained: "sibling", importedV1: false },
    })
    expect(marked).toEqual({ retained: 1, acf: { userOnly: true, retained: "sibling", importedV1: true } })
    expect(SessionV1Origin.marked({ metadata: marked })).toBe(true)
    for (const value of [undefined, null, false, "true", 1, [], { importedV1: true }])
      expect(SessionV1Origin.marked({ metadata: { acf: { importedV1: value } } })).toBe(false)
  })

  test("pure and mixed imported ranges require explicit false, retain diagnostics and stage without touching files", () =>
    imported(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const db = (yield* Database.Service).db
        const messages = yield* sessions.messages({ sessionID: id, order: "asc" })
        expect(messages.every(SessionV1Origin.marked)).toBe(true)
        expect(
          messages.filter((message) => message.type === "assistant").map((message) => message.snapshotCoverage),
        ).toEqual([{ status: "unavailable" }, { status: "unavailable" }])
        expect(messages[1]).toMatchObject({ snapshot: { start: before, end: after, files: ["kept.txt"] } })
        for (const mixed of [false, true]) {
          if (mixed) yield* append(id)
          const saved = yield* db.all(sql`SELECT * FROM session_message WHERE session_id = ${id} ORDER BY seq`)
          for (const files of [true, undefined]) {
            const error = yield* sessions.revert.stage({ sessionID: id, messageID: target, files }).pipe(Effect.flip)
            expect(error).toMatchObject({ _tag: "Snapshot.Error", refusal: { reason: "imported_history_files" } })
            expect(error.message).toContain("messages-only")
            expect(error.message).toContain("files: false")
            expect((yield* sessions.get(id)).revert).toBeUndefined()
            expect(yield* db.all(sql`SELECT * FROM session_message WHERE session_id = ${id} ORDER BY seq`)).toEqual(
              saved,
            )
          }
          const staged = yield* sessions.revert.stage({ sessionID: id, messageID: target, files: false })
          expect(staged).toEqual({
            messageID: target,
            snapshot: undefined,
            files: [],
            restoreFiles: [],
            messagesOnly: true,
          })
          expect(yield* db.all(sql`SELECT * FROM session_message WHERE session_id = ${id} ORDER BY seq`)).toEqual(saved)
          yield* sessions.revert.clear(id)
        }
      }),
    ))

  test("actual native-only ranges preserve their covered result and unknown/unavailable prefix refusal", () =>
    imported((directory) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const db = (yield* Database.Service).db
        const native = yield* sessions.create({
          location: { directory: AbsolutePath.make(directory) },
          title: "Native control",
        })
        const covered = yield* append(native.id)
        for (const files of [false, true, undefined]) {
          expect(yield* sessions.revert.stage({ sessionID: native.id, messageID: covered.prompt, files })).toEqual({
            messageID: covered.prompt,
            snapshot: undefined,
            files: [],
            restoreFiles: [],
            messagesOnly: false,
          })
          yield* sessions.revert.clear(native.id)
        }
        expect((yield* sessions.messages({ sessionID: native.id })).some(SessionV1Origin.marked)).toBe(false)
        const suffix = yield* append(id)
        expect((yield* sessions.revert.stage({ sessionID: id, messageID: suffix.prompt })).messagesOnly).toBe(false)
        yield* sessions.revert.clear(id)
        yield* db.run(
          sql`UPDATE session_message SET data = json_remove(data, '$.snapshotCoverage') WHERE id = ${covered.messageID}`,
        )
        expect(
          yield* sessions.revert
            .stage({ sessionID: native.id, messageID: covered.prompt, files: false })
            .pipe(Effect.flip),
        ).toMatchObject({ refusal: { reason: "incomplete_coverage" } })
        const unavailable = yield* append(id, true)
        expect(
          yield* sessions.revert
            .stage({ sessionID: id, messageID: unavailable.prompt, files: false })
            .pipe(Effect.flip),
        ).toMatchObject({ refusal: { reason: "incomplete_coverage" } })
      }),
    ))

  test("a native unavailable tail directly after imported history retains the prefix barrier", () =>
    imported(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const tail = yield* append(id, true)
        expect(
          yield* sessions.revert.stage({ sessionID: id, messageID: tail.prompt, files: false }).pipe(Effect.flip),
        ).toMatchObject({ refusal: { reason: "incomplete_coverage" } })
      }),
    ))

  test("an invalid imported pending marker gives new-prompt guidance for stage and Redo", () =>
    imported(
      () =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          expect(
            yield* sessions.revert
              .stage({ sessionID: id, messageID: SessionMessage.ID.make("msg_prompt") })
              .pipe(Effect.flip),
          ).toMatchObject({ refusal: { reason: "staged_resume" } })
          expect((yield* sessions.get(id)).revert?.messageID).toBe(target)
          expect(yield* sessions.revert.clear(id).pipe(Effect.flip)).toMatchObject({
            message: "staged_resume",
            refusal: { reason: "staged_resume" },
          })
          expect((yield* sessions.get(id)).revert?.messageID).toBe(target)
        }),
      { messageID: target, snapshot: before },
    ))

  test("a confusable native invalid marker keeps its original Redo error after the failure-path lookup", () =>
    imported(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const native = yield* append(id)
        const db = (yield* Database.Service).db
        yield* db.run(
          sql`UPDATE session_v2 SET revert = ${JSON.stringify({ messageID: native.prompt, snapshot: before })} WHERE id = ${id}`,
        )
        expect(yield* sessions.revert.clear(id).pipe(Effect.flip)).toMatchObject({
          message: "saved_authority_unavailable",
          refusal: { reason: "saved_authority_unavailable" },
        })
        expect((yield* sessions.get(id)).revert?.messageID).toBe(native.prompt)
      }),
    ))

  test("a new message confirms imported pending undo without requiring its old file authority", async () => {
    for (const restoreFiles of [undefined, [RelativePath.make("kept.txt")]])
      await imported(
        () =>
          Effect.gen(function* () {
            const sessions = yield* Session.Service
            const db = (yield* Database.Service).db
            expect((yield* sessions.get(id)).revert?.messageID).toBe(target)
            const admitted = yield* sessions.prompt({ sessionID: id, text: "Confirm pending undo", resume: false })
            expect((yield* sessions.get(id)).revert).toBeUndefined()
            expect((yield* sessions.messages({ sessionID: id, order: "asc" })).map((row) => row.id)).toEqual([
              SessionMessage.ID.make("msg_prompt"),
              SessionMessage.ID.make("msg_first"),
            ])
            expect(yield* db.get(sql`SELECT id FROM session_inbox WHERE id = ${admitted.id}`)).toEqual({
              id: admitted.id,
            })
            expect(yield* db.all(sql`PRAGMA foreign_key_check`)).toEqual([])
          }),
        { messageID: target, snapshot: before, ...(restoreFiles === undefined ? {} : { restoreFiles }) },
      )
  })

  test("native pending undo still commits normally or refuses missing saved authority", () =>
    imported((directory) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const bus = yield* Bus.Service
        const native = yield* sessions.create({ location: { directory: AbsolutePath.make(directory) } })
        const step = yield* append(native.id)
        yield* sessions.revert.stage({ sessionID: native.id, messageID: step.prompt })
        yield* sessions.prompt({ sessionID: native.id, text: "Native commit", resume: false })
        expect((yield* sessions.get(native.id)).revert).toBeUndefined()
        expect(yield* sessions.messages({ sessionID: native.id })).toEqual([])
        const later = yield* append(native.id)
        yield* bus.publish(SessionEvent.RevertEvent.Staged, {
          sessionID: native.id,
          revert: { messageID: later.prompt },
        })
        expect(
          yield* sessions.prompt({ sessionID: native.id, text: "Must not commit", resume: false }).pipe(Effect.flip),
        ).toMatchObject({ refusal: { reason: "unresolved_marker" } })
        expect((yield* sessions.get(native.id)).revert?.messageID).toBe(later.prompt)
      }),
    ))

  test("an idle stale native pending step stays refused alone but can be removed in the explicit imported mixed range", () =>
    imported(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const db = (yield* Database.Service).db
        const stale = yield* append(id)
        yield* db.run(
          sql`UPDATE session_message SET data = json_set(json_remove(data, '$.time.completed'), '$.snapshotCoverage', json('{"status":"pending"}')) WHERE id = ${stale.messageID}`,
        )
        expect(
          yield* sessions.revert.stage({ sessionID: id, messageID: stale.prompt, files: false }).pipe(Effect.flip),
        ).toMatchObject({ refusal: { reason: "incomplete_coverage" } })
        expect((yield* sessions.revert.stage({ sessionID: id, messageID: target, files: false })).messagesOnly).toBe(
          true,
        )
        yield* sessions.revert.commit(id)
        expect(yield* db.get(sql`SELECT id FROM session_message WHERE id = ${stale.messageID}`)).toBeUndefined()
      }),
    ))

  test("SQL provenance is literal boolean; missing coverage is not an origin fact", () =>
    imported((directory) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const db = (yield* Database.Service).db
        const native = yield* sessions.create({
          location: { directory: AbsolutePath.make(directory) },
          title: "Confusable controls",
        })
        const row = yield* append(native.id)
        for (const value of [false, "true", 1, null]) {
          yield* db.run(
            sql`UPDATE session_message SET data = json_set(data, '$.metadata', json(${JSON.stringify({ acf: { importedV1: value } })})) WHERE id = ${row.messageID}`,
          )
          expect((yield* sessions.revert.stage({ sessionID: native.id, messageID: row.prompt })).messagesOnly).toBe(
            false,
          )
          yield* sessions.revert.clear(native.id)
        }
        yield* db.run(
          sql`UPDATE session_message SET data = json_set(data, '$.metadata', json(${JSON.stringify(SessionV1Origin.mark(undefined))})) WHERE id = ${row.messageID}`,
        )
        expect(
          yield* sessions.revert.stage({ sessionID: native.id, messageID: row.prompt }).pipe(Effect.flip),
        ).toMatchObject({ refusal: { reason: "imported_history_files" } })
        yield* db.run(
          sql`UPDATE session_message SET data = json_remove(data, '$.metadata', '$.snapshotCoverage') WHERE id = ${row.messageID}`,
        )
        expect(
          yield* sessions.revert.stage({ sessionID: native.id, messageID: row.prompt, files: false }).pipe(Effect.flip),
        ).toMatchObject({ refusal: { reason: "incomplete_coverage" } })
      }),
    ))

  test("fork and sanitized transfer retain origin; actual committed revert applies native ICM author lifetimes", () =>
    imported(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const db = (yield* Database.Service).db
        const bus = yield* Bus.Service
        const native = yield* append(id)
        yield* bus.publish(AcfContextEvent.Enrolled, { sessionID: id, owner: "icm", api: 1, template: null })
        for (const author of [
          SessionMessage.ID.make("msg_first"),
          SessionMessage.ID.make("msg_last"),
          native.messageID,
        ]) {
          const row = (yield* db.get<{ seq: number }>(sql`SELECT seq FROM session_message WHERE id = ${author}`))!
          const state = (yield* ContextStore.session(db, id))!
          const records = [
            {
              id: `ordinary_${author}`,
              kind: "omit" as const,
              targets: [author],
              body: { id: `ordinary_${author}`, kind: "omit", intervals: [{ lo: row.seq, hi: row.seq }] },
              authorMessageID: author,
              authorSeq: row.seq,
              omission: { intervals: [{ lo: row.seq, hi: row.seq }], keep: [] },
            },
            ...(author === "msg_last"
              ? [
                  {
                    id: "withholding_prefix",
                    kind: "replace" as const,
                    targets: [SessionMessage.ID.make("msg_first")],
                    body: {
                      id: "withholding_prefix",
                      kind: "replace",
                      recoverable: true,
                      target: { messageID: "msg_first" },
                      field: "text",
                      value: "Withheld prefix",
                    },
                    authorMessageID: author,
                    authorSeq: row.seq,
                  },
                  {
                    id: "withholding_suffix",
                    kind: "replace" as const,
                    targets: [author],
                    body: {
                      id: "withholding_suffix",
                      kind: "replace",
                      recoverable: true,
                      target: { messageID: author },
                      field: "text",
                      value: "Withheld suffix",
                    },
                    authorMessageID: author,
                    authorSeq: row.seq,
                  },
                ]
              : []),
          ]
          // Exercise the real event projector/FKs/lifecycle, not a second converter or a C0 policy oracle.
          yield* bus.publish(AcfContextEvent.Committed, {
            sessionID: id,
            owner: "icm",
            base: state.revision,
            author: { kind: "import", messageID: author, seq: row.seq },
            records,
            retire: [],
            closure: [],
            supersede: [],
            normalized: [],
          })
        }
        const fork = yield* sessions.fork({ sessionID: id })
        const copied = yield* sessions.messages({ sessionID: fork.id, order: "asc" })
        expect(copied.filter(SessionV1Origin.marked)).toHaveLength(4)
        const forkTarget = copied.find(SessionV1Origin.marked)!
        expect(
          yield* sessions.revert.stage({ sessionID: fork.id, messageID: forkTarget.id }).pipe(Effect.flip),
        ).toMatchObject({ refusal: { reason: "imported_history_files" } })
        const transfer = yield* SessionTransfer.Service
        const sanitized = yield* transfer.export({ sessionID: id, sanitize: true })
        expect(sanitized.messages.filter(SessionV1Origin.marked)).toHaveLength(4)
        expect(JSON.stringify(sanitized)).not.toContain("Withheld prefix")
        yield* sessions.revert.stage({ sessionID: id, messageID: target, files: false })
        yield* sessions.revert.commit(id)
        expect((yield* sessions.messages({ sessionID: id, order: "asc" })).map((row) => row.id)).toEqual([
          SessionMessage.ID.make("msg_prompt"),
          SessionMessage.ID.make("msg_first"),
        ])
        expect((yield* ContextStore.records(db, id)).map((record) => record.id).sort()).toEqual([
          "ordinary_msg_first",
          "withholding_prefix",
        ])
        expect(yield* db.all(sql`PRAGMA foreign_key_check`)).toEqual([])
      }),
    ))
})
