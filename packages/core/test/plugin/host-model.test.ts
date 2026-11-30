import { expect } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Provider } from "@opencode/core/provider"
import { Model } from "@opencode/schema/model"
import { Effect } from "effect"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { AbsolutePath } from "@opencode/core/schema"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

it.live("foreign host agent.get resolves inside the target map, not a raw roster search or caller map", () =>
  Effect.gen(function* () {
    const caller = yield* tmpdirScoped()
    const target = yield* tmpdirScoped()
    const locations = yield* LocationServiceMap.Service
    const role = Agent.ID.make("role")
    const old = Agent.ID.make("old")
    for (const [directory, alias] of [
      [caller.path, "one"],
      [target.path, "two"],
    ] as const) {
      yield* Effect.gen(function* () {
        yield* Plugin.awaitActivation
        const agents = yield* Agent.Service
        yield* agents.transform((editor) => {
          Agent.profiles(editor, { enabled: true, resolutions: { old: { superseded_by: `role#${alias}` } } })
          editor.update(role, (entry) => {
            entry.modelProfiles = [
              { alias: "one", model: Model.Ref.parse("test/one") },
              { alias: "two", model: Model.Ref.parse("test/two") },
            ]
          })
        })
      }).pipe(Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory) }))))
    }
    const host = yield* Plugin.Service.use((plugins) => PluginHost.make(plugins, "test")).pipe(
      Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(caller.path) }))),
    )
    const result = yield* host.agent.get({ agentID: old, location: { directory: target.path } })
    expect(result.location.directory).toBe(AbsolutePath.make(target.path))
    expect(result.data.id).toBe(role)
    expect(result.data.agentResolution?.old).toEqual({ agent: role, profile: "two" })
    expect((yield* host.agent.get({ agentID: old })).data.agentResolution?.old).toEqual({ agent: role, profile: "one" })
  }),
)

it.effect("lists other model types for plugins only when they ask for them", () =>
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    const plugins = yield* Plugin.Service
    const catalog = yield* Provider.Service
    yield* agents.transform((editor) => editor.update(Agent.ID.make("build"), () => {}))
    const host = yield* PluginHost.make(plugins, "test")
    const imageID = Model.ID.make("meta/muse-spark-1.1")
    yield* catalog.transform((editor) => {
      editor.models.update(Provider.ID.make("test"), imageID, (model) => {
        model.type = "image"
      })
    })
    const ids = (models: readonly Model.Info[]) => models.map((model) => model.id)

    const chat = ids((yield* host.model.list()).data)
    expect(chat).not.toContain(imageID)
    expect(ids((yield* host.model.list({ types: [] })).data)).toEqual(chat)
    expect(ids((yield* host.model.list({ types: ["image"] })).data)).toEqual([imageID])
    expect(ids((yield* host.model.list({ types: ["chat", "image"] })).data)).toEqual([...chat, imageID])
  }),
)
