import { expect, spyOn } from "bun:test"
import { sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { define } from "@opencode/plugin/effect/plugin"
import type { SessionDomain } from "@opencode/plugin/effect/session"
import { fromPromise } from "@opencode/plugin/promise/adapter"
import type { SessionDomain as PromiseSessionDomain } from "@opencode/plugin/promise/session"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { Global } from "@opencode/util/global"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { ContextStore } from "@opencode/core/acf/context/store"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { SessionEvent } from "@opencode/schema/session-event"
import { Bus } from "@opencode/core/bus"
import { Job } from "@opencode/core/job"
import { Database } from "@opencode/core/database/database"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Instance } from "@opencode/core/instance"
import { Plugin } from "@opencode/core/plugin"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionStore } from "@opencode/core/session/store"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessage } from "@opencode/schema/session-message"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { agentsLayer, catalog, catalogLayer, measured, model, observation } from "../fixture/cache-hold"
import { ContextFixture } from "../acf/context/fixture"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Session.node,
      SessionStore.node,
      Instance.node,
      SdkPlugins.node,
      ContextStore.node,
      Bus.node,
      Job.node,
      Database.node,
      SessionExecution.node,
      LayerNodePlatform.httpClient,
    ]),
    [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Watcher.node.replace(Watcher.testLayer),
      SessionExecution.node.replace(SessionExecution.noopLayer),
    ],
  ),
)

it.effect("CP124 SDK registration admits a marked notice but cannot own it", () =>
  Effect.gen(function* () {
    const sdk = yield* SdkPlugins.Service
    const sessions = yield* Session.Service
    const instances = yield* Instance.Service
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const api: { session?: SessionDomain } = {}
    yield* sdk.register(
      define({ id: "notice-sdk", effect: (ctx) => Effect.sync(() => void (api.session = ctx.session)) }),
    )
    const directory = yield* tmpdirScoped()
    const session = yield* sessions.create({ location: { directory: AbsolutePath.make(directory.path) } })
    yield* Plugin.awaitActivation.pipe(instances.provide(session))
    const domain = api.session!
    const key = "sdk-key"
    const receipt = yield* domain.synthetic({
      sessionID: session.id,
      text: "SDK notice",
      metadata: { stored_notice: { producer: "notice-sdk", key, kind: "event" } },
    })
    expect(yield* db.get(sql`SELECT name FROM sqlite_master WHERE name = '_acf_notice_writer'`)).toBeUndefined()
    const input = { sessionID: session.id, noticeID: receipt.id, key }
    expect(typeof domain.withdrawNotice).toBe("function")
    expect(yield* domain.withdrawNotice!(input)).toEqual({ status: "not-owner" })
    expect((yield* sessions.inbox(session.id)).map((item) => item.id)).toEqual([receipt.id])
    yield* SessionInbox.promoteNotices(db, bus, session.id)
    expect(yield* domain.withdrawNotice!(input)).toEqual({ status: "delivered" })
  }),
)

it.effect("Q-AT notes never wake or commit a staged revert and follow its ordinary raw visibility and deletion", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const store = yield* SessionStore.Service
    const execution = yield* SessionExecution.Service
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const directory = yield* tmpdirScoped()
    const session = yield* sessions.create({ location: { directory: AbsolutePath.make(directory.path) } })
    const wake = spyOn(execution, "wake").mockImplementation(() => Effect.void)
    yield* Effect.gen(function* () {
      const kept = yield* sessions.note({ sessionID: session.id, title: "Kept receipt", body: "before the boundary" })
      const event = yield* bus.publish(SessionEvent.Synthetic, { sessionID: session.id, text: "ordinary boundary" })
      const boundary = SessionMessage.ID.fromEvent(event.id)
      const revert = { messageID: boundary, messagesOnly: true }
      yield* bus.publish(SessionEvent.RevertEvent.Staged, { sessionID: session.id, revert })
      const hidden = yield* sessions.note({
        sessionID: session.id,
        title: "Hidden receipt",
        body: "after the boundary",
      })
      const ordinary = yield* bus.publish(SessionEvent.Synthetic, {
        sessionID: session.id,
        text: "ordinary after-boundary control",
      })
      expect((yield* sessions.get(session.id)).revert).toEqual(revert)
      expect((yield* store.message(hidden.id))?.message.id).toBe(hidden.id)
      const shown = yield* SessionHistory.loadPresentedEntries(db, session.id, "local")
      expect(shown.entries.map((entry) => entry.message.id)).toContain(kept.id)
      // This raw history reader retains reverted rows until commit; display visibility is a separate consumer.
      expect(shown.entries.map((entry) => entry.message.id)).toContain(hidden.id)
      expect(shown.entries.map((entry) => entry.message.id)).toContain(SessionMessage.ID.fromEvent(ordinary.id))
      expect(wake).not.toHaveBeenCalled()
      yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: session.id, to: boundary })
      expect(yield* store.message(hidden.id)).toBeUndefined()
      expect(yield* store.message(SessionMessage.ID.fromEvent(ordinary.id))).toBeUndefined()
      expect((yield* store.message(kept.id))?.message.id).toBe(kept.id)
      const absent = yield* sessions
        .note({ sessionID: Session.ID.make("ses_qat_missing"), title: "Missing", body: "not stored" })
        .pipe(Effect.flip)
      expect(absent).toHaveProperty("_tag", "Session.NotFoundError")
      yield* execution.wake(session.id)
      expect(wake).toHaveBeenCalledTimes(1)
    }).pipe(Effect.ensuring(Effect.sync(() => wake.mockRestore())))
  }),
)

it.effect(
  "Q-AT real plugin host publishes Effect and Promise notes directly, with raw S14 visibility and no inbox input",
  () =>
    Effect.gen(function* () {
      const sdk = yield* SdkPlugins.Service
      const sessions = yield* Session.Service
      const store = yield* SessionStore.Service
      const instances = yield* Instance.Service
      const api: { effect?: SessionDomain; promise?: PromiseSessionDomain } = {}
      const stock = { available: true }
      yield* sdk.register(
        define({
          id: "qat-effect",
          effect: (context) =>
            Effect.gen(function* () {
              api.effect = context.session
              yield* fromPromise({
                id: "qat-stock",
                setup: (context) => {
                  stock.available = typeof context.session.note === "function"
                },
              }).effect({ ...context, session: { ...context.session, note: undefined } })
            }),
        }),
      )
      yield* sdk.register(
        fromPromise({
          id: "qat-promise",
          setup: (context) => {
            api.promise = context.session
          },
        }),
      )
      const directory = yield* tmpdirScoped()
      const session = yield* sessions.create({ location: { directory: AbsolutePath.make(directory.path) } })
      yield* Plugin.awaitActivation.pipe(instances.provide(session))
      expect(typeof api.effect?.note).toBe("function")
      expect(typeof api.promise?.note).toBe("function")
      expect(stock.available).toBe(false)
      const bus = yield* Bus.Service
      const contexts = yield* ContextStore.Service
      yield* bus.publish(AcfContextEvent.Enrolled, { sessionID: session.id, owner: "icm", api: 1, template: null })
      const state = yield* contexts.session(session.id)
      const holds = yield* CacheHold.make({ ...CacheHold.defaults, enabled: true }).pipe(
        Effect.provide(Layer.merge(catalogLayer(catalog(model("api"))), agentsLayer())),
      )
      const attempt = yield* holds.acquire(session.id)
      if (!attempt) throw new Error("Expected enabled cache attempt")
      attempt.observe(observation())
      expect(yield* attempt.accept(true, measured)).toBe(true)
      const capture = holds.get(session.id)
      const epoch = holds.epoch(session.id)
      expect(capture).toBeDefined()
      const before = yield* store.changesRevision({ sessionID: session.id })
      const input = {
        sessionID: session.id,
        title: "Receipt",
        body: "User-only report",
        metadata: { stored_notice: { producer: "wrong", key: "wrong" }, acf: { userOnly: false } },
      }
      const first = yield* api.effect!.note!(input)
      const second = yield* Effect.promise(() =>
        api.promise!.note!({ sessionID: session.id, title: "Receipt 2", body: "Another report" }),
      )
      expect(first.id).not.toBe(second.id)
      const changed = yield* store.changes({ sessionID: session.id, after: before.revision })
      expect(changed.reset).toBe(false)
      expect(changed.entries.map((entry) => String(entry.message.id))).toEqual([String(first.id), second.id])
      expect(changed.entries.map((entry) => entry.message)).toEqual([
        expect.objectContaining({
          type: "synthetic",
          description: "Receipt",
          text: "User-only report",
          metadata: { acf: { userOnly: true } },
        }),
        expect.objectContaining({
          type: "synthetic",
          description: "Receipt 2",
          text: "Another report",
          metadata: { acf: { userOnly: true } },
        }),
      ])
      expect(yield* sessions.inbox(session.id)).toEqual([])
      expect(yield* sessions.active).toEqual(new Set())
      expect((yield* sessions.get(session.id)).title).toBe(session.title)
      yield* TestClock.adjust(0)
      expect(yield* contexts.session(session.id)).toEqual(state)
      expect(holds.get(session.id)).toBe(capture)
      expect(holds.epoch(session.id)).toBe(epoch)
      for (const title of ["", " \n\t"]) {
        const rejected = yield* api.effect!.note!({ sessionID: session.id, title, body: "not stored" }).pipe(
          Effect.flip,
        )
        expect(rejected).toHaveProperty("_tag", "SchemaError")
        const promise = yield* Effect.promise(() =>
          api.promise!.note!({ sessionID: session.id, title, body: "not stored" }),
        ).pipe(Effect.exit)
        expect(promise._tag).toBe("Failure")
      }
      expect((yield* store.changesRevision({ sessionID: session.id })).revision).toBe(changed.revision)
      yield* bus.publish(SessionEvent.ModelSelected, { sessionID: session.id, model: ContextFixture.model })
      yield* TestClock.adjust(0)
      expect(holds.get(session.id)).toBeUndefined()
    }),
)
