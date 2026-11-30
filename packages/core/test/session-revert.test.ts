import { $ } from "bun"
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer, Stream } from "effect"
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
import { initRepo } from "./fixture/git"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, SessionProjector.node, SessionInbox.node, Session.node, LocationServiceMap.node]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      Global.node.replace(tempGlobalLayer),
      SessionExecution.node.replace(SessionExecution.noopLayer),
      offlineModels,
    ],
  ),
)

// Counts wakes, so a refused redo can be shown not to resume the session.
const wakes = { count: 0 }
const counted = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, SessionProjector.node, Session.node, LocationServiceMap.node]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      Global.node.replace(tempGlobalLayer),
      SessionExecution.node.replace(
        Layer.succeed(
          SessionExecution.Service,
          SessionExecution.Service.of({
            active: Effect.succeed(new Set()),
            isActive: () => Effect.succeed(false),
            isStopping: () => Effect.succeed(false),
            closing: () => Effect.succeed(Effect.void),
            resume: () => Effect.void,
            wake: () =>
              Effect.sync(() => {
                wakes.count++
              }),
            interrupt: () => Effect.succeed(false),
            awaitIdle: () => Effect.void,
          }),
        ),
      ),
      offlineModels,
    ],
  ),
)

describe("Session.revert files", () => {
  counted.live("moving a marker validates the combined restore before changing old reverted bytes", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const directory = path.join(tmp.path, "project")
      const a = path.join(directory, "a.txt")
      const nested = path.join(directory, "sub")
      const b = path.join(nested, "b.txt")
      yield* Effect.promise(async () => {
        await fs.mkdir(nested, { recursive: true })
        await Bun.write(a, "original a\n")
        await Bun.write(b, "original b\n")
        await initRepo(directory)
        await $`git add .`.cwd(directory).quiet()
      })
      const session = yield* Session.Service
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const created = yield* session.create({ location: { directory: AbsolutePath.make(directory) } })
      yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        yield* plugins.awaitActivation
        const snapshot = yield* Snapshot.Service
        const prompts: SessionMessage.ID[] = []
        for (const file of [b, a]) {
          const prompt = yield* session.prompt({ sessionID: created.id, text: "Edit fixture file", resume: false })
          prompts.push(prompt.id)
          yield* SessionInbox.promote(database.db, bus, created.id, "steer")
          const before = yield* snapshot.capture()
          if (!before) throw new Error("Initial snapshot missing")
          const assistantMessageID = SessionMessage.ID.create()
          yield* bus.publish(SessionEvent.Step.Started, {
            sessionID: created.id,
            assistantMessageID,
            agent: Agent.defaultID,
            model: { id: Model.ID.make("test-model"), providerID: Provider.ID.make("test-provider") },
            snapshot: before,
            started: 0,
          })
          yield* Effect.promise(() => Bun.write(file, "changed\n"))
          const after = yield* snapshot.capture()
          if (!after) throw new Error("Edited snapshot missing")
          yield* bus.publish(SessionEvent.Step.Ended, {
            sessionID: created.id,
            assistantMessageID,
            finish: "stop",
            cost: Money.USD.zero,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            snapshot: after,
            files: yield* snapshot.files({ from: before, to: after }),
            snapshotCoverage: { status: "covered" },
          })
        }
        const staged = yield* session.revert.stage({ sessionID: created.id, messageID: prompts[1] })
        expect(yield* Effect.promise(() => Bun.file(a).text())).toBe("original a\n")
        // This formerly ordinary directory becomes an independent, NON-unborn repository after staging.
        yield* Effect.promise(() => initRepo(nested))
        const head = yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(nested).text())
        const history = yield* session.messages({ sessionID: created.id })
        wakes.count = 0
        const moved = yield* session.revert.stage({ sessionID: created.id, messageID: prompts[0] }).pipe(Effect.exit)
        // First assert the safety property: the old two-call code changes this file before refusing.
        expect(yield* Effect.promise(() => Bun.file(a).text())).toBe("original a\n")
        const error = yield* Effect.flip(moved)
        expect(error._tag === "Snapshot.Error" ? error.refusal : error).toEqual({
          reason: "nested_repository_boundary",
          path: "sub/",
        })
        expect(yield* Effect.promise(() => Bun.file(b).text())).toBe("changed\n")
        expect(yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(nested).text())).toBe(head)
        expect((yield* session.get(created.id)).revert).toEqual(staged)
        expect(yield* session.messages({ sessionID: created.id })).toEqual(history)
        expect(wakes.count).toBe(0)
      }).pipe(Effect.provide(LocationServiceMap.Service.get(created.location)))
    }),
  )

  it.live(
    "undoes and restores a file rename without losing either path",
    () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const directory = path.join(tmp.path, "project")
        const original = path.join(directory, "old name.txt")
        const renamed = path.join(directory, "new name.txt")
        yield* Effect.promise(async () => {
          await fs.mkdir(directory)
          await Bun.write(original, "Preserve this content.\n")
          await Bun.write(path.join(directory, "unrelated.txt"), "Unrelated content.\n")
          await $`git init -q`.cwd(directory).quiet()
          await $`git -c core.fsmonitor=false add .`.cwd(directory).quiet()
        })

        const session = yield* Session.Service
        const database = yield* Database.Service
        const bus = yield* Bus.Service
        const created = yield* session.create({ location: { directory: AbsolutePath.make(directory) } })
        const prompt = yield* session.prompt({ sessionID: created.id, text: "Rename the file", resume: false })
        yield* SessionInbox.promote(database.db, bus, created.id, "steer")

        yield* Effect.gen(function* () {
          const plugins = yield* Plugin.Service
          yield* plugins.awaitActivation
          const snapshot = yield* Snapshot.Service
          const before = yield* snapshot.capture()
          if (!before) throw new Error("Initial snapshot missing")
          const assistantMessageID = SessionMessage.ID.create()
          yield* bus.publish(SessionEvent.Step.Started, {
            sessionID: created.id,
            assistantMessageID,
            agent: Agent.defaultID,
            model: { id: Model.ID.make("test-model"), providerID: Provider.ID.make("test-provider") },
            snapshot: before,
            started: 0,
          })
          yield* Effect.promise(() => fs.rename(original, renamed))
          const after = yield* snapshot.capture()
          if (!after) throw new Error("Renamed snapshot missing")
          yield* bus.publish(SessionEvent.Step.Ended, {
            sessionID: created.id,
            assistantMessageID,
            finish: "stop",
            cost: Money.USD.zero,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            snapshot: after,
            files: yield* snapshot.files({ from: before, to: after }),
            snapshotCoverage: { status: "covered" },
          })

          yield* Effect.promise(() => Bun.write(path.join(directory, "unrelated.txt"), "Keep this later edit.\n"))
          const reverted = yield* session.revert.stage({ sessionID: created.id, messageID: prompt.id })
          expect({
            original: yield* Effect.promise(() => Bun.file(original).exists()),
            renamed: yield* Effect.promise(() => Bun.file(renamed).exists()),
          }).toEqual({ original: true, renamed: false })
          expect(yield* Effect.promise(() => Bun.file(original).text())).toBe("Preserve this content.\n")
          expect(reverted.files?.map((file) => [file.file, file.status])).toEqual([
            ["new name.txt", "deleted"],
            ["old name.txt", "added"],
          ])
          expect(yield* Effect.promise(() => Bun.file(path.join(directory, "unrelated.txt")).text())).toBe(
            "Keep this later edit.\n",
          )

          yield* session.revert.clear(created.id)
          expect(yield* Effect.promise(() => Bun.file(original).exists())).toBe(false)
          expect(yield* Effect.promise(() => Bun.file(renamed).text())).toBe("Preserve this content.\n")
          expect(yield* Effect.promise(() => Bun.file(path.join(directory, "unrelated.txt")).text())).toBe(
            "Keep this later edit.\n",
          )
          expect((yield* session.get(created.id)).revert).toBeUndefined()
        }).pipe(Effect.provide(LocationServiceMap.Service.get(created.location)))
      }),
    // Real Location/plugin startup and Git snapshots can exceed five seconds under CI load.
    { timeout: 15_000 },
  )

  counted.live(
    "refuses an undo or redo that would cross a repository boundary or replace a directory, changing nothing",
    () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const directory = path.join(tmp.path, "project")
        const peer = path.join(directory, "peer.txt")
        const nested = path.join(directory, "sub")
        yield* Effect.promise(async () => {
          await fs.mkdir(directory)
          await Bun.write(peer, "before\n")
          await $`git init -q`.cwd(directory).quiet()
          await $`git -c core.fsmonitor=false add .`.cwd(directory).quiet()
        })

        const session = yield* Session.Service
        const database = yield* Database.Service
        const bus = yield* Bus.Service
        const created = yield* session.create({ location: { directory: AbsolutePath.make(directory) } })
        const prompt = yield* session.prompt({ sessionID: created.id, text: "Clone a library", resume: false })
        yield* SessionInbox.promote(database.db, bus, created.id, "steer")

        yield* Effect.gen(function* () {
          const plugins = yield* Plugin.Service
          yield* plugins.awaitActivation
          const seen: string[] = []
          yield* bus.subscribe([SessionEvent.RevertEvent.Staged, SessionEvent.RevertEvent.Cleared]).pipe(
            Stream.runForEach((event) => Effect.sync(() => seen.push(event.type))),
            Effect.forkScoped({ startImmediately: true }),
          )
          const snapshot = yield* Snapshot.Service
          const before = yield* snapshot.capture()
          if (!before) throw new Error("Initial snapshot missing")
          const assistantMessageID = SessionMessage.ID.create()
          yield* bus.publish(SessionEvent.Step.Started, {
            sessionID: created.id,
            assistantMessageID,
            agent: Agent.defaultID,
            model: { id: Model.ID.make("test-model"), providerID: Provider.ID.make("test-provider") },
            snapshot: before,
            started: 0,
          })
          // The turn edits a file and creates an independent repository with its own history.
          yield* Effect.promise(async () => {
            await Bun.write(peer, "turn\n")
            await fs.mkdir(nested)
            await Bun.write(path.join(nested, "inner.txt"), "inner\n")
            await $`git init -q`.cwd(nested).quiet()
            await $`git -c core.fsmonitor=false add .`.cwd(nested).quiet()
            await $`git -c user.email=test@opencode.test -c user.name=Test commit -q --no-gpg-sign -m inner`
              .cwd(nested)
              .quiet()
          })
          const after = yield* snapshot.capture()
          if (!after) throw new Error("Turn snapshot missing")
          const changed = yield* snapshot.files({ from: before, to: after })
          expect([...changed]).toEqual<string[]>(["peer.txt", "sub"])
          yield* bus.publish(SessionEvent.Step.Ended, {
            sessionID: created.id,
            assistantMessageID,
            finish: "stop",
            cost: Money.USD.zero,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            snapshot: after,
            files: changed,
            snapshotCoverage: { status: "covered" },
          })
          const head = () => Effect.promise(() => $`git rev-parse HEAD`.cwd(nested).text())
          const history = yield* head()

          // Undo would delete the nested repository: refused before the peer is touched.
          const undo = yield* session.revert.stage({ sessionID: created.id, messageID: prompt.id }).pipe(Effect.flip)
          expect(undo._tag === "Snapshot.Error" ? undo.refusal : undo).toEqual({
            reason: "nested_repository_boundary",
            path: "sub/",
          })
          expect(yield* Effect.promise(() => Bun.file(peer).text())).toBe("turn\n")
          expect(yield* Effect.promise(() => Bun.file(path.join(nested, "inner.txt")).text())).toBe("inner\n")
          expect(yield* head()).toBe(history)
          expect((yield* session.get(created.id)).revert).toBeUndefined()

          // Once the user removes that repository, the same undo succeeds and publishes its event.
          yield* Effect.promise(() => fs.rm(nested, { recursive: true, force: true }))
          yield* session.revert.stage({ sessionID: created.id, messageID: prompt.id })
          expect(yield* Effect.promise(() => Bun.file(peer).text())).toBe("before\n")
          const staged = (yield* session.get(created.id)).revert
          expect(staged?.messageID).toBe(prompt.id)

          // Redo would replace a directory the user created at the peer's path: refused, the revert stays staged.
          yield* Effect.promise(async () => {
            await fs.rm(peer)
            await Bun.write(path.join(peer, "sentinel.txt"), "kept\n")
          })
          wakes.count = 0
          const redo = yield* session.revert.clear(created.id).pipe(Effect.flip)
          expect(redo._tag === "Snapshot.Error" ? redo.refusal : redo).toEqual({
            reason: "invalid_restore_target",
            path: "peer.txt",
          })
          expect(yield* Effect.promise(() => Bun.file(path.join(peer, "sentinel.txt")).text())).toBe("kept\n")
          expect((yield* session.get(created.id)).revert).toEqual(staged)
          expect(wakes.count).toBe(0)

          // With the directory gone, redo restores the turn's file and wakes the session.
          yield* Effect.promise(() => fs.rm(peer, { recursive: true }))
          yield* session.revert.clear(created.id)
          expect(yield* Effect.promise(() => Bun.file(peer).text())).toBe("turn\n")
          expect((yield* session.get(created.id)).revert).toBeUndefined()
          expect(wakes.count).toBe(1)
          yield* Effect.sleep("50 millis")
          expect(seen).toEqual([SessionEvent.RevertEvent.Staged.type, SessionEvent.RevertEvent.Cleared.type])
        }).pipe(Effect.provide(LocationServiceMap.Service.get(created.location)))
      }),
    { timeout: 30_000 },
  )
})
