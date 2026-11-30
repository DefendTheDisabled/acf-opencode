import { expect, spyOn } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Instance } from "@opencode/core/instance"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { ModelsDev } from "@opencode/core/models-dev"
import { Plugin } from "@opencode/core/plugin"
import { Session } from "@opencode/core/session"
import { ProfileAgent } from "@opencode/core/acf/profiles/agent"
import { Model } from "@opencode/schema/model"
import { Location } from "@opencode/schema/location"
import { AbsolutePath } from "@opencode/schema/schema"
import { Global } from "@opencode/util/global"
import { Cause, Clock, Context, Effect, Exit, Fiber, Layer } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { tempGlobalLayer } from "../../core/test/fixture/global"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { advance } from "../../core/test/lib/clock"
import { it } from "../../core/test/lib/effect"
import { createEmbeddedRoutes } from "../src/routes"

const fixture = Effect.fn("RoleProfileSelectorTest.fixture")(function* (config: unknown) {
  const caller = yield* Effect.context()
  const directory = yield* tmpdirScoped()
  yield* Effect.promise(() => fs.writeFile(path.join(directory.path, "opencode.json"), JSON.stringify(config)))
  const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
  const context = yield* Layer.build(
    createEmbeddedRoutes({ database: { path: ":memory:" } }, [
      Global.node.replace(tempGlobalLayer),
      Database.node.replace(Database.node),
      ModelsDev.node.replace(ModelsDev.configured({ fetch: false })),
      Watcher.node.replace(Watcher.configured({ enabled: false })),
    ]).pipe(Layer.provide(HttpServer.layerServices)),
  )
  const sessions = Context.get(context, Session.Service)
  const instances = Context.get(context, Instance.Service)
  const locations = Context.get(context, LocationServiceMap.Service)
  const info = yield* sessions.create({ location, agent: Agent.ID.make("held"), model: Model.Ref.parse("test/m") })
  const exits: Exit.Exit<unknown, unknown>[] = []
  const handler = Context.get(context, HttpRouter.HttpRouter)
    .asHttpEffect()
    .pipe(
      Effect.onExit((exit) => Effect.sync(() => exits.push(exit))),
      // HTTP owns a separate fiber; retain the test clock for the activation deadline.
      HttpEffect.toWebHandlerWith(Context.merge(caller, context)),
    )
  const post = (kind: "agent" | "model", body: unknown) =>
    Effect.promise(() =>
      handler(
        new Request(`http://opencode.local/api/session/${info.id}/${kind}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      ),
    )
  const get = (id: string) =>
    Effect.promise(() =>
      handler(
        new Request(`http://opencode.local/api/agent/${encodeURIComponent(id)}`, {
          headers: { "x-opencode-directory": encodeURIComponent(directory.path) },
        }),
      ),
    )
  const warm = Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(instances.provide(info))
  return { info, sessions, instances, locations, location, post, get, warm, exits }
})
const tagged = 'Common role.\n<acf-model ids="test/m">\nModel text.\n</acf-model>\n'
// ACF: CP-ocp-117. A declared role feature turns role features on, so an incompatible generation now comes from an
// unusable declaration (a section that names no model), not from a declaration with the old switch off.
const broken = 'Common role.\n<acf-model ids="">\nModel text.\n</acf-model>\n'

// ACF: CP-ocp-117. Role features are on when the configuration declares one; here a retired agent ID declares it, and
// the published agent carries the catalog signal only then.
const declared = (roles: boolean) => ({
  agents: {
    held: { system: "Real role" },
    ...(roles ? { "principal-gemini": { unavailable: "Its model is no longer available." } } : {}),
  },
})

for (const roles of [false, true])
  it.live(`cold first HTTP lookup returns the configured real agent (roles=${roles})`, () =>
    Effect.gen(function* () {
      const value = yield* fixture(declared(roles))
      expect(yield* value.locations.has(value.location)).toBe(false)
      const first = yield* value.get("held")
      const body = (yield* Effect.promise(() => first.json())) as { data: { roleProfiles?: boolean } }
      expect({ status: first.status, body }).toMatchObject({
        status: 200,
        body: { data: { id: "held", system: "Real role" } },
      })
      expect(body.data.roleProfiles).toBe(roles ? true : undefined)
    }),
  )

for (const id of ["principal-gemini", "associate-gemini"])
  it.live(`cold first HTTP agent lookup waits for the exact Gemini retirement reason (${id})`, () =>
    Effect.gen(function* () {
      const reason = "Cannot resume this session: its Gemini model is no longer available. Start a new session."
      const value = yield* fixture({
        experimental: { acf_role_profiles: true },
        agents: {
          held: { system: "Real role" },
          "principal-gemini": { unavailable: reason },
          "associate-gemini": { unavailable: reason },
        },
      })
      expect(yield* value.locations.has(value.location)).toBe(false)
      const first = yield* value.get(id)
      expect(first.status).toBe(404)
      expect(yield* Effect.promise(() => first.json())).toEqual({
        _tag: "AgentNotFoundError",
        agentID: id,
        message: reason,
      })
      const warm = yield* value.get(id)
      expect(warm.status).toBe(404)
      expect(yield* Effect.promise(() => warm.json())).toEqual({
        _tag: "AgentNotFoundError",
        agentID: id,
        message: reason,
      })
      const real = yield* value.get("held")
      expect(real.status).toBe(200)
      expect(yield* Effect.promise(() => real.json())).toMatchObject({ data: { id: "held", system: "Real role" } })
    }),
  )

for (const roles of [false, true])
  it.effect(`warm HTTP agent lookup neither waits nor rereads or reactivates plugins (roles=${roles})`, () =>
    Effect.gen(function* () {
      const value = yield* fixture(declared(roles))
      yield* value.warm
      const agents = yield* Agent.Service.pipe(value.instances.provide(value.info))
      const plugins = yield* Plugin.Service.pipe(value.instances.provide(value.info))
      const get = spyOn(agents, "get")
      const select = spyOn(agents, "select")
      const activate = spyOn(plugins, "activate")
      const hold = spyOn(plugins, "hold")
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          get.mockRestore()
          select.mockRestore()
          activate.mockRestore()
          hold.mockRestore()
        }),
      )
      const before = yield* Clock.currentTimeMillis
      for (const count of [1, 2]) {
        const real = yield* value.get("held")
        expect(real.status).toBe(200)
        const body = (yield* Effect.promise(() => real.json())) as { data: { roleProfiles?: boolean } }
        expect(body).toMatchObject({ data: { id: "held", system: "Real role" } })
        expect(body.data.roleProfiles).toBe(roles ? true : undefined)
        expect(get.mock.calls).toHaveLength(count)
        expect(select.mock.calls).toHaveLength(0)
        expect(activate.mock.calls).toHaveLength(0)
        expect(hold.mock.calls).toHaveLength(0)
        expect(yield* Clock.currentTimeMillis).toBe(before)
      }
    }),
  )

it.effect("HTTP agent lookup bounds pending activation with the existing 503 and recovers after release", () =>
  Effect.gen(function* () {
    const value = yield* fixture({ agents: { held: { system: "Real role" } } })
    yield* value.warm
    const plugins = yield* Plugin.Service.pipe(value.instances.provide(value.info))
    const release = yield* plugins.hold()
    yield* Effect.addFinalizer(() => release)
    const completed: Response[] = []
    const request = yield* value.get("held").pipe(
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
    const warm = yield* value.get("held")
    expect(warm.status).toBe(200)
    expect(yield* Effect.promise(() => warm.json())).toMatchObject({ data: { id: "held", system: "Real role" } })
  }),
)

it.effect("HTTP agent lookup during a plugin's own activation fails boundedly while native host get stays usable", () =>
  Effect.gen(function* () {
    const value = yield* fixture({ agents: { held: { system: "Real role" } } })
    yield* value.warm
    const plugins = yield* Plugin.Service.pipe(value.instances.provide(value.info))
    const native: boolean[] = []
    const completed: Response[] = []
    const source: Plugin.Generation = {
      id: "self-http-reader",
      revision: "1",
      effect: (host) =>
        Effect.gen(function* () {
          const direct = yield* host.agent.get({ agentID: Agent.ID.make("missing-self-role") }).pipe(Effect.exit)
          native.push(Exit.isFailure(direct))
          completed.push(yield* value.get("held"))
        }),
    }
    const activating = yield* plugins.activate([source]).pipe(Effect.forkChild({ startImmediately: true }))
    yield* advance(() => completed.length > 0)
    yield* Fiber.join(activating)
    expect(native).toEqual([true])
    expect(completed[0].status).toBe(503)
    expect(yield* Effect.promise(() => completed[0].json())).toEqual({
      _tag: "ServiceUnavailableError",
      message: "Location plugins did not finish activating",
      service: "plugin",
    })
    const warm = yield* value.get("missing-self-role")
    expect(warm.status).toBe(404)
    expect(yield* Effect.promise(() => warm.json())).toEqual({
      _tag: "AgentNotFoundError",
      agentID: "missing-self-role",
      message: "Agent not found: missing-self-role",
    })
  }),
)

it.live("HTTP agent lookup returns the exact retirement reason without hiding the real role", () =>
  Effect.gen(function* () {
    const reason = "Cannot resume this session: its Gemini model is no longer available. Start a new session."
    const value = yield* fixture({
      experimental: { acf_role_profiles: true },
      agents: { held: { system: "Real role" }, "principal-gemini": { unavailable: reason } },
    })
    yield* value.warm
    const retired = yield* value.get("principal-gemini")
    expect(retired.status).toBe(404)
    expect(yield* Effect.promise(() => retired.json())).toMatchObject({
      _tag: "AgentNotFoundError",
      agentID: "principal-gemini",
      message: reason,
    })
    const real = yield* value.get("held")
    expect(real.status).toBe(200)
    expect(yield* Effect.promise(() => real.json())).toMatchObject({ data: { id: "held", system: "Real role" } })
  }),
)

it.live("HTTP missing-agent lookup keeps its native 404 even when the generation refuses execution", () =>
  Effect.gen(function* () {
    const value = yield* fixture({
      experimental: { acf_role_profiles: true },
      agents: { held: { system: tagged.replace("</acf-model>", "") } },
    })
    yield* value.warm
    const missing = yield* value.get("missing")
    expect(missing.status).toBe(404)
    expect(yield* Effect.promise(() => missing.json())).toMatchObject({
      _tag: "AgentNotFoundError",
      agentID: "missing",
      message: "Agent not found: missing",
    })
  }),
)

it.live("HTTP missing-agent lookup does not turn an unrelated defect into a 404", () =>
  Effect.gen(function* () {
    const value = yield* fixture({ agents: { held: { system: "Ordinary role" } } })
    yield* value.warm
    const agents = yield* Agent.Service.pipe(value.instances.provide(value.info))
    const select = spyOn(agents, "select").mockImplementation(() => Effect.die(new Error("unrelated lookup defect")))
    yield* Effect.addFinalizer(() => Effect.sync(() => select.mockRestore()))
    expect((yield* value.get("missing")).status).toBe(500)
    expect(select.mock.calls).toHaveLength(1)
  }),
)

it.live("only a warm ON alias to the stored role bypasses native selection; broken saved IDs can escape", () =>
  Effect.gen(function* () {
    const value = yield* fixture({
      experimental: { acf_role_profiles: true },
      agents: {
        held: { system: "Role", model_profiles: [{ alias: "first", model: "test/m" }] },
        old: { superseded_by: "held#first" },
        broken: { superseded_by: "missing#first" },
      },
    })
    const rows = () =>
      value.sessions
        .context(value.info.id)
        .pipe(Effect.map((all) => all.filter((row) => row.type === "agent-switched")))
    // Cold stays raw and does not load even when the supplied ID is declared in the on-disk config.
    expect((yield* value.post("agent", { agent: "old" })).status).toBe(204)
    expect((yield* value.sessions.get(value.info.id)).agent).toBe(Agent.ID.make("old"))
    expect(yield* value.locations.has(value.location)).toBe(false)
    yield* value.sessions.switchAgent({ sessionID: value.info.id, agent: Agent.ID.make("held") })
    yield* value.warm
    const select = spyOn(value.sessions, "switchAgent")
    yield* Effect.addFinalizer(() => Effect.sync(() => select.mockRestore()))
    const before = (yield* rows()).length
    expect((yield* value.post("agent", { agent: "old" })).status).toBe(204)
    expect((yield* value.sessions.get(value.info.id)).agent).toBe(Agent.ID.make("held"))
    expect((yield* rows()).length).toBe(before)
    expect(select).not.toHaveBeenCalled()
    // ACF: pass the exact ID to Core even ON. Upstream #65122 skips recording a native same-ID write.
    expect((yield* value.post("agent", { agent: "held" })).status).toBe(204)
    expect(select.mock.calls).toEqual([[{ sessionID: value.info.id, agent: Agent.ID.make("held") }]])
    expect((yield* rows()).length).toBe(before)
    yield* value.sessions.switchAgent({ sessionID: value.info.id, agent: Agent.ID.make("broken") })
    const broken = (yield* rows()).length
    expect((yield* value.post("agent", { agent: "held" })).status).toBe(204)
    expect((yield* value.sessions.get(value.info.id)).agent).toBe(Agent.ID.make("held"))
    expect((yield* rows()).length).toBe(broken + 1)
  }),
)

it.live(
  "live incompatible generation refuses both selection endpoints before mutation with existing InvalidRequestError",
  () =>
    Effect.gen(function* () {
      const value = yield* fixture({
        experimental: { acf_role_profiles: true },
        agents: { held: { system: tagged.replace("</acf-model>", "") } },
      })
      yield* value.warm
      expect(yield* value.instances.live!(value.info)).toBe(true)
      for (const [kind, body] of [
        ["agent", { agent: "replacement" }],
        ["model", { model: Model.Ref.parse("test/n") }],
      ] as const) {
        const response = yield* value.post(kind, body)
        expect(response.status).toBe(400)
        expect(yield* Effect.promise(() => response.json())).toMatchObject({
          message: expect.stringContaining("acf-model"),
          kind: "role_profiles_configuration",
        })
        const current = yield* value.sessions.get(value.info.id)
        expect(current.agent).toBe(value.info.agent)
        expect(current.model).toEqual(value.info.model)
      }
    }),
)

for (const flag of [undefined, false, true])
  it.live(`ordinary live config never refuses or changes native selector semantics (flag=${String(flag)})`, () =>
    Effect.gen(function* () {
      const value = yield* fixture({
        ...(flag === undefined ? {} : { experimental: { acf_role_profiles: flag } }),
        agents: { held: { system: "Unconditional role" } },
      })
      yield* value.warm
      expect((yield* value.post("agent", { agent: "deliberate-unregistered" })).status).toBe(204)
      expect((yield* value.post("model", { model: Model.Ref.parse("test/n#high") })).status).toBe(204)
      const current = yield* value.sessions.get(value.info.id)
      expect(current.agent).toBe(Agent.ID.make("deliberate-unregistered"))
      expect(current.model).toEqual(Model.Ref.parse("test/n#high"))
    }),
  )

// ACF: CP-ocp-117. Without a role declaration a generation is known off and skips the guard. Before, a tagged prompt
// with the old switch off was also off and incompatible; a declaration now turns role features on, so that state is gone
// (the cold incompatible case below covers refusal at the next model operation).
it.live("a known-off live generation skips its selection guard", () =>
  Effect.gen(function* () {
    const value = yield* fixture({ agents: { held: { system: "Unconditional role" } } })
    yield* value.warm
    const agents = yield* Agent.Service.pipe(value.instances.provide(value.info))
    const guard = spyOn(agents, "resolve")
    yield* Effect.addFinalizer(() => Effect.sync(() => guard.mockRestore()))
    expect((yield* value.post("agent", { agent: "deliberate-unregistered" })).status).toBe(204)
    expect((yield* value.post("model", { model: Model.Ref.parse("test/n#high") })).status).toBe(204)
    expect(guard.mock.calls).toHaveLength(0)
    const current = yield* value.sessions.get(value.info.id)
    expect(current.agent).toBe(Agent.ID.make("deliberate-unregistered"))
    expect(current.model).toEqual(Model.Ref.parse("test/n#high"))
  }),
)
it.live("an unrelated existing-Location boot failure passes through to native selectors, never a new 500", () =>
  Effect.gen(function* () {
    const value = yield* fixture({
      experimental: { acf_role_profiles: true },
      agents: { held: { system: "Ordinary role" } },
    })
    const boot = spyOn(value.locations, "contextEffectOption").mockImplementation(() =>
      Effect.die(new Error("native Location boot failed")),
    )
    yield* Effect.addFinalizer(() => Effect.sync(() => boot.mockRestore()))
    expect((yield* value.post("agent", { agent: "deliberate-unregistered" })).status).toBe(204)
    expect((yield* value.post("model", { model: Model.Ref.parse("test/n#high") })).status).toBe(204)
    expect(boot.mock.calls).toHaveLength(2)
    const current = yield* value.sessions.get(value.info.id)
    expect(current.agent).toBe(Agent.ID.make("deliberate-unregistered"))
    expect(current.model).toEqual(Model.Ref.parse("test/n#high"))
    expect(value.exits).toHaveLength(2)
    expect(value.exits.every(Exit.isSuccess)).toBe(true)
  }),
)

it.live("an interrupt-only borrowed-context failure remains cancellation and cannot commit either selector", () =>
  Effect.gen(function* () {
    const value = yield* fixture({
      experimental: { acf_role_profiles: true },
      agents: { held: { system: "Ordinary role" } },
    })
    const borrow = spyOn(value.locations, "contextEffectOption").mockImplementation(() => Effect.interrupt)
    yield* Effect.addFinalizer(() => Effect.sync(() => borrow.mockRestore()))
    for (const [kind, body] of [
      ["agent", { agent: "deliberate-unregistered" }],
      ["model", { model: Model.Ref.parse("test/n#high") }],
    ] as const) {
      const response = yield* value.post(kind, body)
      expect(response.status).not.toBe(204)
      const exit = value.exits.at(-1)!
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true)
      const current = yield* value.sessions.get(value.info.id)
      expect(current.agent).toBe(value.info.agent)
      expect(current.model).toEqual(value.info.model)
    }
    expect(borrow.mock.calls).toHaveLength(2)
  }),
)

it.live("cold incompatible selectors stay native without boot; the next model operation validates", () =>
  Effect.gen(function* () {
    const value = yield* fixture({ agents: { held: { system: broken } } })
    expect(yield* value.locations.has(value.location)).toBe(false)
    expect((yield* value.post("agent", { agent: "replacement" })).status).toBe(204)
    expect((yield* value.post("model", { model: Model.Ref.parse("test/n") })).status).toBe(204)
    expect(yield* value.locations.has(value.location)).toBe(false)
    const operation = yield* value.sessions
      .generate({ sessionID: value.info.id, prompt: "no request should run" })
      .pipe(Effect.exit)
    expect(Exit.isFailure(operation)).toBe(true)
    if (Exit.isFailure(operation)) expect(Cause.squash(operation.cause)).toBeInstanceOf(ProfileAgent.ConfigurationError)
  }),
)
