import { expect, spyOn } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Database } from "@opencode/core/database/database"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { ModelsDev } from "@opencode/core/models-dev"
import { Plugin } from "@opencode/core/plugin"
import { Skill } from "@opencode/core/skill"
import { Location } from "@opencode/schema/location"
import { AbsolutePath } from "@opencode/schema/schema"
import { Global } from "@opencode/util/global"
import { Clock, Context, Effect, Fiber, Layer } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { tempGlobalLayer } from "../../core/test/fixture/global"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { advance } from "../../core/test/lib/clock"
import { it } from "../../core/test/lib/effect"
import { createEmbeddedRoutes } from "../src/routes"

// ACF: the skill list waits for the location's plugins, as the agent list does. Configured skills are registered by
// plugin activation, so without the wait the first request for a location answered an empty list.
const fixture = Effect.fn("SkillListTest.fixture")(function* () {
  const caller = yield* Effect.context()
  const directory = yield* tmpdirScoped()
  const skills = path.join(directory.path, "listed-skills")
  yield* Effect.promise(async () => {
    await fs.mkdir(path.join(skills, "listed-skill"), { recursive: true })
    await fs.writeFile(
      path.join(skills, "listed-skill", "SKILL.md"),
      "---\nname: listed-skill\ndescription: Listed by the location's opencode.json\n---\n# listed-skill\n",
    )
    await fs.writeFile(path.join(directory.path, "opencode.json"), JSON.stringify({ skills: [skills] }))
  })
  const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
  const context = yield* Layer.build(
    createEmbeddedRoutes({ database: { path: ":memory:" } }, [
      Global.node.replace(tempGlobalLayer),
      Database.node.replace(Database.node),
      ModelsDev.node.replace(ModelsDev.configured({ fetch: false })),
      Watcher.node.replace(Watcher.configured({ enabled: false })),
    ]).pipe(Layer.provide(HttpServer.layerServices)),
  )
  const locations = Context.get(context, LocationServiceMap.Service)
  const handler = Context.get(context, HttpRouter.HttpRouter)
    .asHttpEffect()
    // HTTP owns a separate fiber; retain the test clock for the activation deadline.
    .pipe(HttpEffect.toWebHandlerWith(Context.merge(caller, context)))
  const list = () =>
    Effect.promise(() =>
      handler(
        new Request("http://opencode.local/api/skill", {
          headers: { "x-opencode-directory": encodeURIComponent(directory.path) },
        }),
      ),
    )
  const names = (response: Response) =>
    Effect.promise(async () =>
      ((await response.json()) as { data: { name: string }[] }).data.map((skill) => skill.name),
    )
  const inside = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(locations.get(location)))
  return { location, locations, list, names, inside }
})

it.live("the first skill list for a location not yet loaded includes its configured skills", () =>
  Effect.gen(function* () {
    const value = yield* fixture()
    // ACF: upstream #66690 replaced the map's exposed rcMap with `has`; the Location must still be unloaded here.
    expect(yield* value.locations.has(value.location)).toBe(false)
    const first = yield* value.list()
    expect(first.status).toBe(200)
    expect(yield* value.names(first)).toContain("listed-skill")
    const again = yield* value.list()
    expect(again.status).toBe(200)
    expect(yield* value.names(again)).toContain("listed-skill")
  }),
)

it.effect("a settled skill list neither waits nor reactivates plugins", () =>
  Effect.gen(function* () {
    const value = yield* fixture()
    yield* value.inside(Plugin.Service.use((plugins) => plugins.awaitActivation))
    const plugins = yield* value.inside(Plugin.Service)
    const skills = yield* value.inside(Skill.Service)
    const activate = spyOn(plugins, "activate")
    const hold = spyOn(plugins, "hold")
    const list = spyOn(skills, "list")
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        activate.mockRestore()
        hold.mockRestore()
        list.mockRestore()
      }),
    )
    const before = yield* Clock.currentTimeMillis
    for (const count of [1, 2]) {
      const response = yield* value.list()
      expect(response.status).toBe(200)
      expect(yield* value.names(response)).toContain("listed-skill")
      expect(list.mock.calls).toHaveLength(count)
      expect(activate.mock.calls).toHaveLength(0)
      expect(hold.mock.calls).toHaveLength(0)
      expect(yield* Clock.currentTimeMillis).toBe(before)
    }
  }),
)

it.effect("the skill list bounds pending activation with the existing 503 and recovers after release", () =>
  Effect.gen(function* () {
    const value = yield* fixture()
    yield* value.inside(Plugin.Service.use((plugins) => plugins.awaitActivation))
    const plugins = yield* value.inside(Plugin.Service)
    const release = yield* plugins.hold()
    yield* Effect.addFinalizer(() => release)
    const completed: Response[] = []
    const request = yield* value.list().pipe(
      Effect.tap((response) => Effect.sync(() => completed.push(response))),
      Effect.forkChild({ startImmediately: true }),
    )
    yield* advance(() => completed.length > 0)
    const response = yield* Fiber.join(request)
    expect(response.status).toBe(503)
    expect(yield* Effect.promise(() => response.json())).toEqual({
      _tag: "ServiceUnavailableError",
      message: "Location plugins did not finish activating",
      service: "plugin",
    })
    yield* release
    const warm = yield* value.list()
    expect(warm.status).toBe(200)
    expect(yield* value.names(warm)).toContain("listed-skill")
  }),
)
