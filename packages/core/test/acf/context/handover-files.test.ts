import { $ } from "bun"
import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Plugin } from "@opencode/core/plugin"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionHistory } from "@opencode/core/session/history"
import { Snapshot } from "@opencode/core/snapshot"
import { ContextHandover } from "@opencode/core/acf/context/handover"
import { ContextStore } from "@opencode/core/acf/context/store"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { Money } from "@opencode/schema/money"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../../fixture/global"
import { offlineModels } from "../../fixture/models"
import { initRepo } from "../../fixture/git"
import { tmpdirScoped } from "../../fixture/tmpdir"
import { testEffect } from "../../lib/effect"
import { ContextFixture } from "./fixture"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      Session.node,
      LocationServiceMap.node,
      ContextStore.node,
    ]),
    [Global.node.replace(tempGlobalLayer), SessionExecution.node.replace(SessionExecution.noopLayer), offlineModels],
  ),
)

it.live(
  "revert before, at, inside and after handover restores only real post-boundary file authority",
  () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const directory = path.join(tmp.path, "project")
      const beforeFile = path.join(directory, "before.txt")
      const afterFile = path.join(directory, "after.txt")
      yield* Effect.promise(async () => {
        await fs.mkdir(directory)
        await Bun.write(beforeFile, "before original\n")
        await Bun.write(afterFile, "after original\n")
        await initRepo(directory)
        await $`git add .`.cwd(directory).quiet()
      })
      const sessions = yield* Session.Service
      const db = (yield* Database.Service).db
      const bus = yield* Bus.Service
      const created = yield* sessions.create({ location: { directory: AbsolutePath.make(directory) } })
      yield* Effect.gen(function* () {
        yield* (yield* Plugin.Service).awaitActivation
        const snapshot = yield* Snapshot.Service
        const change = Effect.fn(function* (file: string, text: string) {
          const start = yield* snapshot.capture()
          if (!start) throw new Error("missing real snapshot")
          const messageID = SessionMessage.ID.create()
          yield* bus.publish(SessionEvent.Step.Started, {
            sessionID: created.id,
            assistantMessageID: messageID,
            agent: Agent.defaultID,
            model: ContextFixture.model,
            snapshot: start,
            started: 0,
          })
          yield* Effect.promise(() => Bun.write(file, text))
          const end = yield* snapshot.capture()
          if (!end) throw new Error("missing edited real snapshot")
          yield* bus.publish(SessionEvent.Step.Ended, {
            sessionID: created.id,
            assistantMessageID: messageID,
            finish: "stop",
            cost: Money.USD.zero,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            snapshot: end,
            files: yield* snapshot.files({ from: start, to: end }),
            snapshotCoverage: { status: "covered" },
          })
          return messageID
        })
        const first = yield* change(beforeFile, "before changed\n")
        yield* bus.publish(AcfContextEvent.Enrolled, { sessionID: created.id, owner: "icm", api: 1, template: null })
        const shown = yield* SessionHistory.loadPresentedEntries(db, created.id, "local")
        expect(
          yield* ContextHandover.handover(created.id, {
            owner: "icm",
            revision: shown.presentation!.revision,
            newestSeq: shown.presentation!.watermark,
            check: Effect.succeed(true),
          }),
        ).toBe("handed-over")
        const unit = (yield* SessionHistory.loadPresentedEntries(db, created.id, "local")).entries
        const boundary = unit[0]!.message.id as SessionMessage.ID
        const copy = unit.find((row) => row.message.type === "assistant")!.message.id as SessionMessage.ID
        const second = yield* change(afterFile, "after changed\n")
        for (const target of [second, boundary, copy]) {
          const staged = yield* sessions.revert.stage({ sessionID: created.id, messageID: target })
          expect(staged.messageID).toBe(target === copy ? boundary : target)
          expect(yield* Effect.promise(() => Bun.file(beforeFile).text())).toBe("before changed\n")
          expect(yield* Effect.promise(() => Bun.file(afterFile).text())).toBe("after original\n")
          expect(staged.restoreFiles?.map(String)).toEqual(["after.txt"])
          yield* sessions.revert.clear(created.id)
          expect(yield* Effect.promise(() => Bun.file(afterFile).text())).toBe("after changed\n")
        }
        yield* sessions.revert.stage({ sessionID: created.id, messageID: first })
        // Reverting the actual pre-handover execution still has its own genuine file authority.
        expect(yield* Effect.promise(() => Bun.file(beforeFile).text())).toBe("before original\n")
        expect(yield* Effect.promise(() => Bun.file(afterFile).text())).toBe("after original\n")
        yield* sessions.revert.clear(created.id)
        expect(yield* Effect.promise(() => Bun.file(beforeFile).text())).toBe("before changed\n")
      }).pipe(Effect.provide(LocationServiceMap.Service.get(created.location)))
    }),
  { timeout: 30000 },
)
