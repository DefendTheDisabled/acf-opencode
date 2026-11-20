import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { OpenCode, type AgentListOutput } from "@opencode/client/promise"
import { resolveSavedAgent } from "@opencode/client/saved-agent"
import { ModelsDev } from "@opencode/core/models-dev"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Global } from "@opencode/util/global"
import { Context, Effect, Layer } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { tempGlobalLayer } from "../../../core/test/fixture/global"
import { tmpdirScoped } from "../../../core/test/fixture/tmpdir"
import { it } from "../../../core/test/lib/effect"
import { loadRunAgents } from "../../src/mini/catalog.shared"
import { createEmbeddedRoutes } from "../../../server/src/routes"

// ACF: CP-ocp-117. Role features are on where the configuration declares one (here model_permissions); model_profiles
// alone selects profiles only, and the retired experimental.acf_role_profiles switch changes nothing.
for (const example of [
  { name: "role feature declared", roles: true, retired: false, profiles: true },
  { name: "no declarations, no profile definitions", roles: false, retired: false, profiles: false },
  { name: "CP055 profiles alone", roles: false, retired: false, profiles: true },
  { name: "retired switch on, CP055 profiles alone", roles: false, retired: true, profiles: true },
] as const)
  it.live(`actual Core catalog -> HTTP -> Promise SDK -> Mini preserves the saved hidden ID: ${example.name}`, () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(directory.path, "opencode.json"),
          JSON.stringify({
            ...(example.retired ? { experimental: { acf_role_profiles: true } } : {}),
            default_agent: "principal",
            agents: {
              principal: {
                mode: "primary",
                system: "Common role.",
                ...(example.roles
                  ? { model_permissions: { "test/one": [{ action: "read", resource: "*", effect: "allow" }] } }
                  : {}),
              },
              old: {
                mode: "subagent",
                hidden: true,
                system: "Exact retained role.",
                ...(example.profiles
                  ? { model_profiles: [{ alias: "one", model: { providerID: "test", model: "one", variant: "high" } }] }
                  : {}),
              },
            },
          }),
        ),
      )
      const context = yield* Layer.build(
        createEmbeddedRoutes({ database: { path: ":memory:" } }, [
          Global.node.replace(tempGlobalLayer),
          ModelsDev.node.replace(ModelsDev.configured({ fetch: false })),
          Watcher.node.replace(Watcher.configured({ enabled: false })),
        ]).pipe(Layer.provide(HttpServer.layerServices)),
      )
      const handler = Context.get(context, HttpRouter.HttpRouter)
        .asHttpEffect()
        .pipe(HttpEffect.toWebHandlerWith(context))
      const observed: AgentListOutput[] = []
      // No injected catalog: this fetch adapter forwards the SDK's real request to the native in-process server.
      const sdk = OpenCode.make({
        baseUrl: "http://opencode.local",
        fetch: Object.assign(
          async (input: RequestInfo | URL, init?: RequestInit) => {
            const response = await handler(new Request(input, init))
            if (response.ok) observed.push(await response.clone().json())
            return response
          },
          { preconnect: fetch.preconnect },
        ),
      })
      const projected = yield* Effect.promise(() => loadRunAgents(sdk, { directory: directory.path }))
      const result = resolveSavedAgent({ catalog: projected, session: { agent: "old" }, interlink: false })
      // This is the mutation target's behavioral assertion, not just a check that a boolean exists on the wire.
      expect(result.state).toBe(example.roles ? "ready" : "native")
      if (result.state === "ready") expect(result.id).toBe("old")
      expect(observed).toHaveLength(1)
      const catalog = observed[0]!.data
      expect(catalog.length).toBeGreaterThan(1)
      expect(catalog.some((agent) => agent.id === "old" && agent.hidden && agent.mode === "subagent")).toBe(true)
      expect(
        catalog.every((agent) => (example.roles ? agent.roleProfiles === true : !Object.hasOwn(agent, "roleProfiles"))),
      ).toBe(true)
      expect(
        projected.every((agent) =>
          example.roles ? agent.roleProfiles === true : !Object.hasOwn(agent, "roleProfiles"),
        ),
      ).toBe(true)
      const old = projected.find((agent) => agent.id === "old")!
      expect(old.modelProfiles?.[0]?.model.variant).toBe(example.profiles ? "high" : undefined)
    }),
  )
