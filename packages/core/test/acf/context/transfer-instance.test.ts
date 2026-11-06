import { expect } from "bun:test"
import { Effect } from "effect"
import type { LifecycleEvent } from "@opencode/plugin/effect/acf-context"
import { define } from "@opencode/plugin/effect/plugin"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { SessionEvent } from "@opencode/schema/session-event"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Bus } from "@opencode/core/bus"
import { ContextStore } from "@opencode/core/acf/context/store"
import { ContextTransfer } from "@opencode/core/acf/context/transfer"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Instance } from "@opencode/core/instance"
import { Plugin } from "@opencode/core/plugin"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionTransfer } from "@opencode/core/session/transfer"
import { ContextFixture } from "./fixture"
import { tempGlobalLayer } from "../../fixture/global"
import { offlineModels } from "../../fixture/models"
import { tmpdirScoped } from "../../fixture/tmpdir"
import { advance, drain } from "../../lib/clock"
import { testEffect } from "../../lib/effect"

// AppNodeBuilder's real location map builds Instance.layer(ref). In particular,
// neither ContextHooks nor its owner registry is assembled or supplied by this test.
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Session.node, SessionTransfer.node, ContextStore.node, Instance.node, SdkPlugins.node, Bus.node]),
    [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Watcher.node.replace(Watcher.testLayer),
      SessionExecution.node.replace(SessionExecution.noopLayer),
    ],
  ),
)

const setup = Effect.fn(function* (input: { managed?: boolean; live?: boolean } = {}) {
  const sessions = yield* Session.Service
  const transfer = yield* SessionTransfer.Service
  const instances = yield* Instance.Service
  const store = yield* ContextStore.Service
  const bus = yield* Bus.Service
  const sdk = yield* SdkPlugins.Service
  const events: LifecycleEvent[] = []
  const states: (ContextStore.SessionState | undefined)[] = []
  const activations: string[] = []
  yield* sdk.register(
    define({
      id: "icm",
      effect: (context) => {
        if (!context.context) return Effect.die("Context API unavailable")
        activations.push("icm")
        return context.context
          .register(
            ContextFixture.registration({
              hooks: {
                ...ContextFixture.hooks,
                lifecycle: (event) =>
                  Effect.gen(function* () {
                    states.push(yield* store.session(event.sessionID))
                    events.push(event)
                  }),
              },
            }),
          )
          .pipe(Effect.orDie, Effect.asVoid)
      },
    }),
  )
  const directory = yield* tmpdirScoped()
  const session = yield* sessions.create({ location: { directory: AbsolutePath.make(directory.path) } })
  yield* bus.publish(SessionEvent.Synthetic, { sessionID: session.id, text: "transfer target" })
  if (input.managed !== false)
    yield* bus.publish(AcfContextEvent.Enrolled, { sessionID: session.id, owner: "icm", api: 1, template: null })
  expect(yield* instances.live!(session)).toBe(false)
  if (input.live !== false) {
    yield* Plugin.awaitActivation.pipe(instances.provide(session))
    expect(yield* instances.live!(session)).toBe(true)
    expect(activations).toEqual(["icm"])
  }
  return { sessions, transfer, instances, store, bus, session, events, states, activations }
})

it.effect("R1 real instance graph delivers one import callback after restoring the exported revision", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const restored = yield* f.store.session(f.session.id)
    const data = yield* f.transfer.export({ sessionID: f.session.id })
    expect(data.acfContext!.session.revision).toBe(restored!.revision)
    expect(restored!.revision).toBeGreaterThan(0)
    // The import must report the exported revision, not the newer pre-removal one.
    yield* f.bus.publish(AcfContextEvent.Enrolled, { sessionID: f.session.id, owner: "icm", api: 1, template: null })
    expect((yield* f.store.session(f.session.id))!.revision).toBeGreaterThan(restored!.revision)
    yield* f.sessions.remove(f.session.id)
    const imported = yield* f.transfer.import({ data, location: data.info.location })
    expect(imported.id).toBe(f.session.id)
    expect(yield* f.store.session(imported.id)).toEqual(restored)
    yield* drain
    expect(f.events).toEqual([{ type: "import", sessionID: imported.id, revision: restored!.revision }])
    expect(f.states).toEqual([restored])
    expect(f.activations).toEqual(["icm"])
  }),
)

it.effect("R1 real instance graph delivers one fork lifecycle event, not a second hooks subscription", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const child = yield* f.sessions.fork({ sessionID: f.session.id })
    yield* advance(() => f.events.length > 0)
    yield* drain
    expect(f.events).toHaveLength(1)
    expect(f.events[0]).toMatchObject({ type: "fork", sessionID: child.id, parentID: f.session.id })
    expect(f.states[0]?.sessionID).toBe(child.id)
    expect(f.activations).toEqual(["icm"])
  }),
)

it.effect("R1 real instance graph imports an unenrolled session without an owner callback", () =>
  Effect.gen(function* () {
    const f = yield* setup({ managed: false })
    const data = yield* f.transfer.export({ sessionID: f.session.id })
    expect(data.acfContext).toBeUndefined()
    yield* f.sessions.remove(f.session.id)
    const imported = yield* f.transfer.import({ data, location: data.info.location })
    // Also exercise the loaded graph's lifecycle enrollment guard directly.
    yield* ContextTransfer.notify(f.instances, imported, 0)
    yield* drain
    expect(yield* f.store.session(imported.id)).toBeUndefined()
    expect(f.events).toEqual([])
    expect(f.activations).toEqual(["icm"])
  }),
)

it.effect("R1 managed transfer import does not start a non-live instance or activate its owner", () =>
  Effect.gen(function* () {
    const f = yield* setup({ live: false })
    const data = yield* f.transfer.export({ sessionID: f.session.id })
    expect(data.acfContext).toBeDefined()
    yield* f.sessions.remove(f.session.id)
    const imported = yield* f.transfer.import({ data, location: data.info.location })
    yield* drain
    expect((yield* f.store.session(imported.id))!.revision).toBe(data.acfContext!.session.revision)
    expect(yield* f.instances.live!(imported)).toBe(false)
    expect(f.activations).toEqual([])
    expect(f.events).toEqual([])
  }),
)
