// CP-ocp-097 audit S-1: real configuration scan, supervisor, registry, resolver and handover writer.
import { expect, setDefaultTimeout } from "bun:test"
import path from "node:path"
import { Duration, Effect, Layer, LayerMap } from "effect"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Npm } from "@opencode/util/npm"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Instance } from "@opencode/core/instance"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Location } from "@opencode/core/location"
import { Plugin } from "@opencode/core/plugin"
import { ContextHandover } from "@opencode/core/acf/context/handover"
import { ContextInventory } from "@opencode/core/acf/context/inventory"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextOwnership } from "@opencode/core/acf/context/ownership"
import { ContextStore } from "@opencode/core/acf/context/store"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/schema/session-event"
import { ContextFixture } from "../acf/context/fixture"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

setDefaultTimeout(30_000)

const npm = Layer.succeed(
  Npm.Service,
  Npm.Service.of({
    add: (name) => Effect.succeed({ directory: "", name }),
    resolve: (name) => Effect.succeed({ directory: "", name }),
    check: () => Effect.succeed(false),
    update: (name) => Effect.succeed({ directory: "", name }),
    which: () => Effect.undefined,
  }),
)
const instances = Layer.effect(
  LocationServiceMap.Service,
  Effect.gen(function* () {
    const watcher = yield* Watcher.Test
    const map = yield* LayerMap.make((ref: Location.Ref) => Instance.layer(ref, { replacements: bindings }), {
      idleTimeToLive: Duration.infinity,
    })
    const bindings: LayerNode.Replacements = [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Npm.node.replace(npm),
      Watcher.node.replace(Layer.succeed(Watcher.Service, watcher)),
      LocationServiceMap.node.replace(Layer.succeed(LocationServiceMap.Service, map)),
      Instance.node.replace(
        Layer.succeed(Instance.Service, { provide: (session) => Effect.provide(map.get(session.location)) }),
      ),
    ]
    return map
  }),
).pipe(Layer.provide(Watcher.testLayer))
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      Session.node,
      ContextStore.node,
      SdkPlugins.node,
      LocationServiceMap.node,
    ]),
    [Global.node.replace(tempGlobalLayer), offlineModels, LocationServiceMap.node.replace(instances)],
  ).pipe(Layer.provideMerge(Watcher.testLayer)),
)

// The inactive module deliberately supplies the positive-ID guard without registering an owner.
const owner = 'export default { id: "icm", async setup() {} }'
const prepare = Effect.fn(function* (source: string | undefined) {
  const sessions = yield* Session.Service
  const location = yield* Location.Service
  const session = yield* sessions.create({ title: "context removal", location })
  const database = yield* Database.Service
  const bus = yield* Bus.Service
  yield* bus.publish(SessionEvent.Synthetic, { sessionID: session.id, text: "managed content" })
  yield* bus.publish(AcfContextEvent.Enrolled, {
    sessionID: session.id,
    owner: "icm",
    api: 1,
    template: null,
    source: source ?? null,
  })
  const plugins = yield* Plugin.Service
  const store = yield* ContextStore.Service
  const resolution = ContextOwnership.make({
    db: database.db,
    owners: yield* ContextOwners.make(),
    store,
    inventory: () => plugins.contextInventory!(),
    handover: (id, input) =>
      ContextHandover.handover(id, input).pipe(
        Effect.provideService(Database.Service, database),
        Effect.provideService(Bus.Service, bus),
      ),
  })
  return {
    session,
    plugins,
    store,
    resolve: () =>
      resolution.resolve({ sessionID: session.id, agent: ContextFixture.agent, model: ContextFixture.model }),
    rows: () => sessions.messages({ sessionID: session.id, order: "asc" }),
  }
})

for (const scenario of [
  {
    name: "-icm deliberately disables the owner",
    entries: (root: string) => [root, "-icm"],
    native: true,
    disabled: true,
  },
  { name: "-* deliberately disables the owner", entries: (root: string) => [root, "-*"], native: true, disabled: true },
  { name: "an absent entry still hands over", entries: (_root: string) => [] as string[], native: true },
  {
    name: "-icm followed by re-addition is not removal",
    entries: (root: string) => [root, "-icm", root],
    native: false,
  },
  { name: "an unrelated -other is not removal", entries: (root: string) => [root, "-other"], native: false },
  { name: "-* followed by re-addition is not removal", entries: (root: string) => [root, "-*", root], native: false },
  {
    name: "an explicit -icm needs no recorded source",
    entries: (root: string) => [root, "-icm"],
    native: true,
    unknown: true,
    disabled: true,
  },
])
  it.live(`configuration removal: ${scenario.name}`, () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const root = path.join(directory.path, "owner")
      yield* Effect.promise(async () => {
        await Bun.write(path.join(root, "index.ts"), owner)
        await Bun.write(
          path.join(directory.path, ".opencode/opencode.json"),
          JSON.stringify({ plugins: scenario.entries(root) }),
        )
      })
      const locations = yield* LocationServiceMap.Service
      yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        yield* plugins.awaitActivation
        const inventory = plugins.contextInventory!()
        expect(inventory.complete).toBe(true)
        expect(inventory.loaded.has("icm")).toBe(!scenario.native)
        const f = yield* prepare(scenario.unknown ? undefined : ContextInventory.source(root))
        expect(yield* f.resolve()).toBe(scenario.native ? "native" : "managed")
        expect(inventory.disabled?.has("icm") ?? false).toBe(scenario.disabled ?? false)
        const first = yield* f.rows()
        const compactions = first.filter((row) => row.type === "compaction")
        expect(compactions).toHaveLength(scenario.native ? 1 : 0)
        if (scenario.native) {
          expect(compactions[0]).toMatchObject({
            status: "completed",
            metadata: { acf: { handover: { owner: "icm" } } },
          })
          expect((yield* f.store.session(f.session.id))?.handoverID).toBe(compactions[0]!.id)
          expect(
            first.find((row) => row.type === "synthetic" && row.text === "managed content" && row.id !== first[0]!.id),
          ).toBeDefined()
        }
        expect(yield* f.resolve()).toBe(scenario.native ? "native" : "managed")
        expect((yield* f.rows()).map((row) => row.id)).toEqual(first.map((row) => row.id))
      }).pipe(
        Effect.scoped,
        Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
      )
    }),
  )

for (const held of [false, true])
  it.live(`incomplete removal evidence cannot hand over (activation held=${held})`, () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const root = path.join(directory.path, "owner")
      yield* Effect.promise(async () => {
        await Bun.write(path.join(root, "index.ts"), owner)
        await Bun.write(
          path.join(directory.path, ".opencode/opencode.json"),
          JSON.stringify({ plugins: [root, "-icm"] }),
        )
      })
      const locations = yield* LocationServiceMap.Service
      yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        yield* plugins.awaitActivation
        const requested = plugins.contextInventory!().requested
        const f = yield* prepare(ContextInventory.source(root))
        const release = held ? yield* plugins.hold() : Effect.void
        yield* plugins.activate([], [], {
          complete: held,
          requested,
          reason: "Incomplete removal scan",
          disabled: new Set(["icm"]),
        })
        expect(plugins.contextInventory!().complete).toBe(false)
        expect(yield* f.resolve()).toBe("managed")
        expect((yield* f.rows()).filter((row) => row.type === "compaction")).toEqual([])
        expect((yield* f.store.session(f.session.id))?.handoverID).toBeUndefined()
        yield* release
        yield* plugins.activate([], [], { complete: true, requested, disabled: new Set(["icm"]) })
        expect(yield* f.resolve()).toBe("native")
        expect((yield* f.rows()).filter((row) => row.type === "compaction")).toHaveLength(1)
      }).pipe(
        Effect.scoped,
        Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
      )
    }),
  )
