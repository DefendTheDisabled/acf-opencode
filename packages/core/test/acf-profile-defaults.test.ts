import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Context, Effect, Layer } from "effect"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Plugin } from "@opencode/core/plugin"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStore } from "@opencode/core/session/store"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { model } from "./fixture/cache-hold"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

class Calls extends Context.Service<Calls, Model.Ref[]>()("test/profile-default-binding") {}
const layer = Layer.unwrap(
  Effect.sync(() => {
    const calls: Model.Ref[] = []
    return AppNodeBuilder.build(
      LayerNode.group([Database.node, Session.node, SessionStore.node, LocationServiceMap.node]),
      [
        Global.node.replace(tempGlobalLayer),
        offlineModels,
        ModelResolver.node.replace(
          Layer.mock(ModelResolver.Service, {
            resolve: () => Effect.die("An available configured agent default must not fall through to another model"),
            resolveModel: (info, variant) =>
              Effect.sync(() => {
                const resolved = model("plugin", info.id)
                const ref = Model.Ref.make({
                  providerID: info.providerID,
                  id: info.id,
                  ...(variant === undefined ? {} : { variant }),
                })
                calls.push(ref)
                return { ...resolved, ref }
              }),
          }),
        ),
      ],
    ).pipe(Layer.provideMerge(Layer.succeed(Calls, calls)))
  }),
)
const it = testEffect(layer)
for (const enabled of [false, true])
  it.live(
    `Core ${enabled ? "enabled" : "native off"} omitted-model binding uses the configured full default; explicit refs remain exact`,
    () =>
      Effect.gen(function* () {
        const directory = yield* tmpdirScoped()
        yield* Effect.promise(() =>
          fs.writeFile(
            path.join(directory.path, "opencode.json"),
            JSON.stringify({
              // ACF: CP-ocp-117. Role features are on where the configuration declares one (a retired agent ID).
              agents: {
                ...(enabled ? { retired: { unavailable: "Retired." } } : {}),
                actor: {
                  mode: "all",
                  model_profiles: [
                    { alias: "m", model: { providerID: "anthropic", model: "m", variant: "high" } },
                    { alias: "n", model: { providerID: "anthropic", model: "n", variant: "max" } },
                  ],
                },
              },
            }),
          ),
        )
        const target = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
        const locations = yield* LocationServiceMap.Service
        yield* Effect.gen(function* () {
          yield* Plugin.awaitActivation
          const agents = yield* Agent.Service
          const actor = Agent.ID.make("actor")
          const configured = yield* agents.select(actor)
          expect(configured.info?.model).toEqual(Model.Ref.parse("anthropic/m#high"))
          expect(configured.info?.roleProfiles).toBe(enabled ? true : undefined)
          const sessions = yield* Session.Service
          const session = yield* sessions.create({ location: target, agent: actor })
          expect(session.model).toBeUndefined()
          const runner = yield* SessionRunnerModel.Service
          const available = () =>
            Effect.succeed([
              Model.Info.default(Provider.ID.make("anthropic"), Model.ID.make("m")),
              Model.Info.default(Provider.ID.make("anthropic"), Model.ID.make("n")),
            ])
          expect((yield* runner.resolve(session, available, { kind: "primary", agent: actor })).ref).toEqual(
            Model.Ref.parse("anthropic/m#high"),
          )
          for (const ref of [
            Model.Ref.parse("anthropic/m#low"),
            Model.Ref.parse("anthropic/m"),
            Model.Ref.parse("anthropic/n"),
          ]) {
            const resolved = yield* runner.resolve({ ...session, model: ref }, available, { kind: "primary", agent: actor })
            expect(resolved.ref).toEqual(ref)
          }
          // This tests Core's native default/reference forwarding, not provider SDK or effort availability.
          expect(yield* Calls).toEqual([
            Model.Ref.parse("anthropic/m#high"),
            Model.Ref.parse("anthropic/m#low"),
            Model.Ref.parse("anthropic/m"),
            Model.Ref.parse("anthropic/n"),
          ])
          expect((yield* sessions.get(session.id)).model).toBeUndefined()
          expect((yield* agents.resolve(actor, { unfiltered: true }))?.model).toEqual(
            Model.Ref.parse("anthropic/m#high"),
          )
        }).pipe(Effect.provide(locations.get(target)))
      }),
  )
