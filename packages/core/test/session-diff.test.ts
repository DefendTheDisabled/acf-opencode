import { $ } from "bun"
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer, LayerMap } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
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
    LayerNode.group([Database.node, Bus.node, SessionProjector.node, Session.node, LocationServiceMap.node]),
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
          const failing = yield* LayerMap.make((ref: typeof session.location) =>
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
        }).pipe(Effect.provide(LocationServiceMap.Service.get(created.location)))
      }),
    // Real Location/plugin startup and Git snapshots can exceed five seconds under CI load.
    { timeout: 30_000 },
  )
})
