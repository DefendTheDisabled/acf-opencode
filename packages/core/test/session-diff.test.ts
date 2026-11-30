import { $ } from "bun"
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer, Schema } from "effect"
import { eq, sql } from "drizzle-orm"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { V1Migration } from "@opencode/core/database/v1-migration"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionDiff } from "@opencode/core/session/diff"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { Snapshot } from "@opencode/core/snapshot"
import { Money } from "@opencode/schema/money"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, SessionProjector.node, SessionInbox.node, Session.node, LocationServiceMap.node]),
    [Global.node.replace(tempGlobalLayer), SessionExecution.node.replace(SessionExecution.noopLayer), offlineModels],
  ),
)

const summarize = (file: { file: string; status: string; additions: number; deletions: number }) => [
  file.file,
  file.status,
  file.additions,
  file.deletions,
]

describe("Session.diff", () => {
  it.live("refuses migrated boundary holes without borrowing but previews exact imported endpoints", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const directory = path.join(tmp.path, "project")
      yield* Effect.promise(async () => {
        await fs.mkdir(directory)
        await Bun.write(path.join(directory, "tracked.txt"), "before\n")
        await $`git init -q`.cwd(directory).quiet()
        await $`git -c core.fsmonitor=false add .`.cwd(directory).quiet()
      })
      const sessions = yield* Session.Service
      const database = yield* Database.Service
      const locations = yield* LocationServiceMap.Service
      const seed = yield* sessions.create({ location: { directory: AbsolutePath.make(directory) } })
      yield* Effect.gen(function* () {
        const snapshot = yield* Snapshot.Service
        const before = yield* snapshot.capture()
        yield* Effect.promise(() => Bun.write(path.join(directory, "tracked.txt"), "after\n"))
        const after = yield* snapshot.capture()
        if (!before || !after) throw new Error("Synthetic Snapshot endpoints missing")
        const start = (snapshot?: string) => ({ type: "step-start", snapshot })
        const finish = (snapshot?: string) => ({
          type: "step-finish",
          snapshot,
          reason: "stop",
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        })
        for (const input of [
          { parts: [start(), finish(before), start(before), finish(after)], complete: false },
          { parts: [start(before), finish(before), start(after)], complete: false },
          { parts: [start(before), finish(before), start(after), finish()], complete: false },
          { parts: [{ type: "snapshot", snapshot: before }, start(), finish(after)], complete: false },
          { parts: [start(before), finish(before), start(before), finish(after)], complete: true },
        ]) {
          const created = yield* sessions.create({ location: seed.location })
          const row = yield* database.db
            .select()
            .from(SessionTable)
            .where(eq(SessionTable.id, created.id))
            .get()
            .pipe(Effect.orDie)
          if (!row) throw new Error("Synthetic Session missing")
          const parent = SessionMessage.ID.create()
          const id = SessionMessage.ID.create()
          const converted = V1Migration.transformSession({
            session: row,
            messages: [
              {
                id: parent,
                session_id: created.id,
                time_created: 10,
                time_updated: 11,
                data: JSON.stringify({
                  role: "user",
                  time: { created: 10 },
                  agent: "build",
                  model: { providerID: "test", modelID: "test" },
                }),
              },
              {
                id,
                session_id: created.id,
                time_created: 20,
                time_updated: 21,
                data: JSON.stringify({
                  role: "assistant",
                  parentID: parent,
                  time: { created: 20, completed: 21 },
                  agent: "build",
                  mode: "build",
                  providerID: "test",
                  modelID: "test",
                  path: { cwd: directory, root: directory },
                  cost: 0,
                  tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                }),
              },
            ],
            parts: input.parts.map((value, index) => ({
              id: `prt_${String(index).padStart(2, "0")}`,
              message_id: id,
              session_id: created.id,
              time_created: 1,
              time_updated: 2,
              data: JSON.stringify(value),
            })),
          })
          for (const message of converted.messages) {
            Schema.decodeUnknownSync(SessionMessage.Info)({ id: message.id, type: message.type, ...message.data })
            yield* database.db
              .insert(SessionMessageTable)
              .values({
                ...message,
                id: SessionMessage.ID.make(message.id),
                session_id: created.id,
                data: sql`${JSON.stringify(message.data)}`,
              })
              .pipe(Effect.orDie)
          }
          expect(converted.messages[1].data).toHaveProperty("snapshotCoverage", { status: "unavailable" })
          const result = SessionDiff.turn(database.db, locations, { session: created, active: false, context: 0 })
          if (input.complete) expect((yield* result).map(summarize)).toEqual([["tracked.txt", "modified", 1, 1]])
          if (!input.complete)
            expect(yield* result.pipe(Effect.flip)).toMatchObject({ refusal: { reason: "incomplete_coverage" } })
          for (const files of [undefined, true])
            expect(
              yield* sessions.revert.stage({ sessionID: created.id, messageID: parent, files }).pipe(Effect.flip),
            ).toMatchObject({ refusal: { reason: "imported_history_files" } })
          expect((yield* sessions.get(created.id)).revert).toBeUndefined()
          expect(yield* sessions.revert.stage({ sessionID: created.id, messageID: id, files: false })).toMatchObject({
            messageID: id,
            messagesOnly: true,
            restoreFiles: [],
            files: [],
          })
          // The old messages-only marker passes preflight before the earlier imported target offers its option.
          expect(
            yield* sessions.revert.stage({ sessionID: created.id, messageID: parent }).pipe(Effect.flip),
          ).toMatchObject({
            refusal: { reason: "imported_history_files" },
          })
          expect(
            yield* sessions.revert.stage({ sessionID: created.id, messageID: parent, files: false }),
          ).toMatchObject({
            messageID: parent,
            messagesOnly: true,
            restoreFiles: [],
            files: [],
          })
        }
      }).pipe(Effect.provide(locations.get(seed.location)))
    }),
  )

  it.live("closed ranges never capture later active work across prompt or idle boundaries", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const sessions = yield* Session.Service
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const locations = yield* LocationServiceMap.Service
      const usage = {
        cost: Money.USD.zero,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      }
      for (const boundary of ["prompt", "idle"])
        for (const recorded of [true, false]) {
          const session = yield* sessions.create({ location: { directory: AbsolutePath.make(tmp.path) } })
          const earlier = yield* sessions.prompt({ sessionID: session.id, text: "Earlier work", resume: false })
          yield* SessionInbox.promote(database.db, bus, session.id, "steer")
          const id = SessionMessage.ID.create()
          const model = { id: Model.ID.make("test-model"), providerID: Provider.ID.make("test-provider") }
          yield* bus.publish(SessionEvent.Step.Started, {
            sessionID: session.id,
            assistantMessageID: id,
            agent: Agent.defaultID,
            model,
            snapshot: Snapshot.ID.make("first"),
            started: 0,
          })
          if (recorded)
            yield* bus.publish(SessionEvent.Step.Ended, {
              sessionID: session.id,
              assistantMessageID: id,
              finish: "stop",
              ...usage,
              snapshot: Snapshot.ID.make("recorded"),
              files: [],
            })
          if (boundary === "idle") yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: session.id })
          yield* sessions.prompt({ sessionID: session.id, text: "Later active work", resume: false })
          yield* SessionInbox.promote(database.db, bus, session.id, "steer")
          yield* bus.publish(SessionEvent.Step.Started, {
            sessionID: session.id,
            assistantMessageID: SessionMessage.ID.create(),
            agent: Agent.defaultID,
            model,
            snapshot: Snapshot.ID.make("later"),
            started: 1,
          })
          // Retain an unfinished imported/crash row after constructing the later active work.
          yield* database.db
            .update(SessionMessageTable)
            .set({ data: sql`json_remove(${SessionMessageTable.data}, '$.time.completed')` })
            .where(eq(SessionMessageTable.id, id))
            .pipe(Effect.orDie)
          const old = yield* database.db
            .select({ completed: sql<number | null>`json_extract(${SessionMessageTable.data}, '$.time.completed')` })
            .from(SessionMessageTable)
            .where(eq(SessionMessageTable.id, id))
            .get()
            .pipe(Effect.orDie)
          expect(old?.completed).toBeNull()
          yield* Effect.gen(function* () {
            const snapshot = yield* Snapshot.Service
            const calls: string[] = []
            const scoped = yield* LocationServiceMap.make((ref: typeof session.location) =>
              Layer.mergeAll(
                locations.get(ref),
                Layer.succeed(Snapshot.Service, {
                  ...snapshot,
                  capture: () =>
                    Effect.sync(() => {
                      calls.push("capture")
                      return Snapshot.ID.make("live")
                    }),
                  diff: (input) =>
                    Effect.sync(() => {
                      calls.push(`diff:${input.from}:${input.to}`)
                      return []
                    }),
                }),
              ),
            )
            const result = yield* SessionDiff.turn(database.db, scoped, {
              session,
              active: true,
              from: earlier.id,
            }).pipe(Effect.exit)
            // Inspect the actual capture effect before any generic failure/result assertion.
            expect(calls.filter((call) => call === "capture")).toEqual([])
            if (recorded) {
              expect(yield* result).toEqual([])
              expect(calls).toEqual(["diff:first:recorded"])
            }
            if (!recorded) {
              expect(yield* Effect.flip(result)).toMatchObject({ refusal: { reason: "incomplete_coverage" } })
              expect(calls).toEqual([])
            }
          }).pipe(Effect.provide(locations.get(session.location)))
        }
    }),
  )

  it.live(
    "diffs the busy period containing a user message and ranges across later turns",
    () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const directory = path.join(tmp.path, "project")
        const write = (name: string, content: string) => () => Bun.write(path.join(directory, name), content)
        yield* Effect.promise(async () => {
          await fs.mkdir(directory)
          await write("first.txt", "first\n")()
          await write("second.txt", "second\n")()
          await write("manual.txt", "manual\n")()
          await $`git init -q`.cwd(directory).quiet()
          await $`git -c core.fsmonitor=false add .`.cwd(directory).quiet()
        })
        const sessions = yield* Session.Service
        const database = yield* Database.Service
        const bus = yield* Bus.Service
        const locations = yield* LocationServiceMap.Service
        const created = yield* sessions.create({ location: { directory: AbsolutePath.make(directory) } })
        const diff = (input?: { from?: SessionMessage.ID; to?: SessionMessage.ID }) =>
          sessions
            .diff({ sessionID: created.id, context: 0, ...input })
            .pipe(Effect.map((files) => files.map(summarize)))
        expect(yield* diff()).toEqual([])

        yield* Effect.gen(function* () {
          const plugins = yield* Plugin.Service
          yield* plugins.awaitActivation
          const snapshot = yield* Snapshot.Service
          const usage = {
            cost: Money.USD.zero,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          }
          const prompt = Effect.fn(function* (text: string) {
            const admitted = yield* sessions.prompt({ sessionID: created.id, text, resume: false })
            yield* SessionInbox.promote(database.db, bus, created.id, "steer")
            return admitted.id
          })
          const step = Effect.fn(function* (
            edit: () => Promise<unknown>,
            end: "recorded" | "unrecorded" | "running",
            options: { readonly stamped?: boolean; readonly start?: boolean } = {},
          ) {
            const before = yield* snapshot.capture()
            if (!before) throw new Error("Start snapshot missing")
            const assistantMessageID = SessionMessage.ID.create()
            yield* bus.publish(SessionEvent.Step.Started, {
              sessionID: created.id,
              assistantMessageID,
              agent: Agent.defaultID,
              model: { id: Model.ID.make("test-model"), providerID: Provider.ID.make("test-provider") },
              snapshot: options.start === false ? undefined : before,
              started: 0,
            })
            yield* Effect.promise(edit)
            if (end === "running") return assistantMessageID
            const after = end === "recorded" ? yield* snapshot.capture() : undefined
            yield* bus.publish(SessionEvent.Step.Ended, {
              sessionID: created.id,
              assistantMessageID,
              finish: "stop",
              ...usage,
              snapshot: after,
              files: after && before ? yield* snapshot.files({ from: before, to: after }) : undefined,
              snapshotCoverage: options.stamped === false ? undefined : { status: after ? "covered" : "uncovered" },
            })
            return assistantMessageID
          })

          const idle = (outcome: "succeeded" | "failed") =>
            outcome === "succeeded"
              ? bus.publish(SessionEvent.Execution.Succeeded, { sessionID: created.id })
              : bus.publish(SessionEvent.Execution.Failed, {
                  sessionID: created.id,
                  error: { type: "unknown", message: "failed" },
                })

          // Before any idle marker exists, a prompt's turn ends at the next prompt.
          const first = yield* prompt("Edit the first file")
          const firstStep = yield* step(write("first.txt", "first edited\n"), "recorded")
          // Edits made while idle are not a turn's work, but a range spanning them still sees them.
          yield* Effect.promise(write("manual.txt", "manual edited\n"))
          const second = yield* prompt("Edit the second file")
          yield* step(write("second.txt", "second edited\n"), "recorded")
          expect(yield* diff()).toEqual([["second.txt", "modified", 1, 1]])
          expect(yield* diff({ from: first })).toEqual([["first.txt", "modified", 1, 1]])

          // Once markers exist, a turn spans a whole busy period, steers included; earlier history merges into the first one.
          yield* idle("succeeded")
          const third = yield* prompt("Add a third file")
          yield* step(write("third.txt", "third\n"), "recorded")
          const steer = yield* prompt("Also add a fourth file")
          yield* step(write("fourth.txt", "fourth\n"), "recorded")
          yield* idle("failed")
          const busy = [
            ["fourth.txt", "added", 1, 0],
            ["third.txt", "added", 1, 0],
          ]
          expect(yield* diff()).toEqual(busy)
          expect(yield* diff({ from: steer })).toEqual(busy)
          expect(yield* diff({ from: second })).toEqual([
            ["first.txt", "modified", 1, 1],
            ["manual.txt", "modified", 1, 1],
            ["second.txt", "modified", 1, 1],
          ])
          expect(yield* diff({ from: first, to: third })).toEqual([
            ["first.txt", "modified", 1, 1],
            ["fourth.txt", "added", 1, 0],
            ["manual.txt", "modified", 1, 1],
            ["second.txt", "modified", 1, 1],
            ["third.txt", "added", 1, 0],
          ])
          const full = yield* sessions.diff({ sessionID: created.id, from: first })
          expect(full[0]?.patch).toContain("-first\n+first edited\n")
          expect(yield* diff({ from: steer, to: second }).pipe(Effect.flip)).toMatchObject({
            _tag: "Session.TurnRangeError",
            field: "to",
          })
          expect(yield* diff({ from: firstStep }).pipe(Effect.flip)).toMatchObject({
            _tag: "Session.TurnRangeError",
            field: "from",
          })
          expect(yield* diff({ from: first, to: firstStep }).pipe(Effect.flip)).toMatchObject({
            _tag: "Session.TurnRangeError",
            field: "to",
          })
          expect(yield* diff({ from: SessionMessage.ID.create() }).pipe(Effect.flip)).toMatchObject({
            _tag: "Session.MessageNotFoundError",
          })

          // Reverting removes later covered history, markers included; a fork keeps the copied authority.
          yield* sessions.revert.stage({ sessionID: created.id, messageID: steer, files: false })
          yield* sessions.revert.commit(created.id)
          expect(yield* diff()).toEqual([["third.txt", "added", 1, 0]])
          expect(yield* diff({ from: steer }).pipe(Effect.flip)).toMatchObject({ _tag: "Session.MessageNotFoundError" })
          const forked = yield* sessions.fork({ sessionID: created.id })
          expect((yield* sessions.diff({ sessionID: forked.id, context: 0 })).map(summarize)).toEqual([
            ["third.txt", "added", 1, 0],
          ])
          // Messages are scoped to their own Session.
          expect(yield* sessions.diff({ sessionID: forked.id, from: first }).pipe(Effect.flip)).toMatchObject({
            _tag: "Session.MessageNotFoundError",
          })
          // Committed deletion removed the old idle marker; close that busy period before the new range.
          yield* idle("succeeded")

          // A read-only range compares real endpoints, not changes attributed to its individual steps.
          const net = yield* prompt("Show net change across unknown and uncovered steps")
          yield* step(write("net.txt", "first\n"), "recorded", { stamped: false })
          yield* step(write("net.txt", "middle\n"), "unrecorded")
          yield* step(write("net.txt", "final\n"), "recorded", { stamped: false })
          yield* idle("succeeded")
          const preview = yield* sessions.diff({ sessionID: created.id, from: net, context: 0 })
          expect(preview.map(summarize)).toEqual([["net.txt", "added", 1, 0]])
          expect(preview[0]?.patch).toContain("+final\n")
          expect(preview[0]?.patch).not.toContain("+first\n")
          expect(preview[0]?.patch).not.toContain("+middle\n")
          expect(
            yield* sessions.revert.stage({ sessionID: created.id, messageID: net, files: false }).pipe(Effect.flip),
          ).toMatchObject({ refusal: { reason: "incomplete_coverage" } })
          expect((yield* sessions.get(created.id)).revert).toBeUndefined()
          expect(yield* Effect.promise(() => Bun.file(path.join(directory, "net.txt")).text())).toBe("final\n")

          // A later valid start must not substitute for the range's missing first start.
          yield* prompt("Missing first endpoint")
          yield* step(write("missing-first.txt", "first\n"), "recorded", { start: false })
          yield* step(write("missing-first.txt", "last\n"), "recorded")
          yield* idle("succeeded")
          expect(yield* diff().pipe(Effect.flip)).toMatchObject({ refusal: { reason: "incomplete_coverage" } })

          // A missing completed end is not a partial successful preview of an earlier recorded end.
          yield* prompt("Edit both files again")
          yield* step(write("first.txt", "first edited twice\n"), "recorded")
          yield* step(write("second.txt", "second edited twice\n"), "unrecorded")
          yield* idle("succeeded")
          expect(yield* diff().pipe(Effect.flip)).toMatchObject({ refusal: { reason: "incomplete_coverage" } })

          // Only a step still running in the active session compares against the working copy.
          yield* prompt("Delete the manual file")
          yield* step(() => fs.rm(path.join(directory, "manual.txt")), "running")
          expect(yield* diff().pipe(Effect.flip)).toMatchObject({ refusal: { reason: "incomplete_coverage" } })
          const session = yield* sessions.get(created.id)
          const live = yield* SessionDiff.turn(database.db, locations, { session, active: true, context: 0 })
          expect(live.map(summarize)).toEqual([["manual.txt", "deleted", 0, 1]])
          const failure = new Snapshot.Error({ operation: "capture", code: "prepare", message: "Live capture failed" })
          const calls: string[] = []
          // Keep the actual Location services; replace only Snapshot's two observed operations.
          const failing = yield* LocationServiceMap.make((ref: typeof session.location) =>
            Layer.mergeAll(
              locations.get(ref),
              Layer.succeed(Snapshot.Service, {
                ...snapshot,
                capture: () => Effect.sync(() => calls.push("capture")).pipe(Effect.andThen(Effect.fail(failure))),
                diff: (input) => Effect.sync(() => calls.push("diff")).pipe(Effect.andThen(snapshot.diff(input))),
              }),
            ),
          )
          expect(yield* SessionDiff.turn(database.db, failing, { session, active: true }).pipe(Effect.flip)).toBe(
            failure,
          )
          expect(calls).toEqual(["capture"])
          const unavailable = yield* LocationServiceMap.make((ref: typeof session.location) =>
            Layer.mergeAll(
              locations.get(ref),
              Layer.succeed(Snapshot.Service, {
                ...snapshot,
                capture: () => Effect.sync(() => calls.push("unavailable")).pipe(Effect.andThen(Effect.undefined)),
                diff: (input) => Effect.sync(() => calls.push("diff")).pipe(Effect.andThen(snapshot.diff(input))),
              }),
            ),
          )
          expect(
            yield* SessionDiff.turn(database.db, unavailable, { session, active: true }).pipe(Effect.flip),
          ).toMatchObject({ _tag: "Snapshot.Error", refusal: { reason: "baseline_unavailable" } })
          expect(calls).toEqual(["capture", "unavailable"])
        }).pipe(Effect.provide(LocationServiceMap.Service.get(created.location)))
      }),
    // Real Location/plugin startup and Git snapshots can exceed five seconds under CI load.
    { timeout: 30_000 },
  )
})
