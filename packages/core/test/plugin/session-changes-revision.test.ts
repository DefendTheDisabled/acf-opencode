import { expect } from "bun:test"
import { Effect } from "effect"
import { define } from "@opencode/plugin/effect/plugin"
import type { SessionDomain } from "@opencode/plugin/effect/session"
import { fromPromise } from "@opencode/plugin/promise/adapter"
import type { SessionDomain as PromiseSessionDomain } from "@opencode/plugin/promise/session"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { Bus } from "@opencode/core/bus"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Instance } from "@opencode/core/instance"
import { Plugin } from "@opencode/core/plugin"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionStore } from "@opencode/core/session/store"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

// Production AppNodeBuilder -> Instance.layer -> plugin/host -> Session -> SessionStore.
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Session.node, SessionStore.node, Instance.node, SdkPlugins.node, Bus.node]), [
    Global.node.replace(tempGlobalLayer),
    offlineModels,
    Watcher.node.replace(Watcher.testLayer),
    SessionExecution.node.replace(SessionExecution.noopLayer),
  ]),
)

it.effect("Q-AO real host exposes matching Effect/Promise captures and preserves optional stock absence", () =>
  Effect.gen(function* () {
    const sdk = yield* SdkPlugins.Service
    const sessions = yield* Session.Service
    const store = yield* SessionStore.Service
    const bus = yield* Bus.Service
    const instances = yield* Instance.Service
    const api: { effect?: SessionDomain; promise?: PromiseSessionDomain } = {}
    const stock = { called: false, available: true }
    yield* sdk.register(
      define({
        id: "qao-effect",
        effect: (context) =>
          Effect.gen(function* () {
            api.effect = context.session
            yield* fromPromise({
              id: "qao-stock",
              setup: (context) => {
                stock.called = true
                stock.available = typeof context.session.changesRevision === "function"
              },
            }).effect({ ...context, session: { ...context.session, changesRevision: undefined } })
          }),
      }),
    )
    yield* sdk.register(
      fromPromise({
        id: "qao-promise",
        setup: (context) => {
          api.promise = context.session
        },
      }),
    )
    const directory = yield* tmpdirScoped()
    const session = yield* sessions.create({ location: { directory: AbsolutePath.make(directory.path) } })
    yield* bus.publish(SessionEvent.Synthetic, { sessionID: session.id, text: "baseline" })
    yield* Plugin.awaitActivation.pipe(instances.provide(session))
    expect(typeof api.effect?.changesRevision).toBe("function")
    expect(typeof api.promise?.changesRevision).toBe("function")
    expect(stock).toEqual({ called: true, available: false })
    const input = { sessionID: session.id }
    const captured = yield* api.effect!.changesRevision!(input)
    expect(captured).toEqual(yield* store.changesRevision(input))
    expect(yield* Effect.promise(() => api.promise!.changesRevision!(input))).toEqual(captured)
    expect((yield* api.effect!.changes!(input)).revision).toBe(captured.revision)
    const inserted = yield* bus.publish(SessionEvent.Synthetic, { sessionID: session.id, text: "after capture" })
    const changed = yield* Effect.promise(() => api.promise!.changes!({ ...input, after: captured.revision }))
    expect(changed.reset).toBe(false)
    expect(changed.entries.map((entry) => entry.message.id)).toEqual([SessionMessage.ID.fromEvent(inserted.id)])
  }),
)
