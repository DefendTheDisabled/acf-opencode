import { expect } from "bun:test"
import { Effect, Exit, Layer, Scope } from "effect"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { ConfigAgentPlugin } from "@opencode/core/config/plugin/agent"
import { ConfigNormalize } from "@opencode/core/config/normalize"
import { Integration } from "@opencode/core/integration"
import { KV } from "@opencode/core/kv"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { PluginPromise } from "@opencode/core/plugin/promise"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { Registration } from "@opencode/plugin/effect/registration"
import { Document, Info } from "@opencode/schema/config"
import { Global } from "@opencode/util/global"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer } from "./fixture"

const layer = () => makePluginTestLayer().pipe(Layer.provideMerge(Global.layerWith({})))
const it = testEffect(layer())
const build = Agent.ID.make("build")
const allow: Permission.Ruleset = [{ action: "compress", resource: "*", effect: "allow" }]
const global: Permission.Ruleset = [{ action: "*", resource: "*", effect: "ask" }]

function setup(info: Info = Info.make({ permissions: global }), register = true) {
  return Effect.gen(function* () {
    const agents = yield* Agent.Service
    const plugins = yield* Plugin.Service
    const kv = yield* KV.Service
    const integration = yield* Integration.Service
    const scope = yield* Scope.Scope
    yield* agents.transform((editor) => editor.update(build, () => {}))
    const base = yield* PluginHost.make(plugins)
    const context = PluginHost.activation(base, { pluginID: "icm", kv, integration }, scope)
    if (register) yield* context.permission.defaults(allow)
    yield* ConfigAgentPlugin.Plugin.effect(base).pipe(
      Effect.provide(Config.testLayer([new Document({ type: "document", info })])),
    )
    const rules = () => agents.get(build).pipe(Effect.map((agent) => agent!.permissions))
    return { agents, plugins, base, context, rules }
  })
}

it.effect("CP-074 S12 no registration preserves exact authored ruleset bytes", () =>
  Effect.gen(function* () {
    const authored: Permission.Ruleset = [
      { action: "compress", resource: "one", effect: "deny" },
      ...global,
      { action: "edit", resource: "project/**", effect: "deny" },
    ]
    const current = yield* setup(Info.make({ permissions: authored }), false)
    expect(JSON.stringify(yield* current.rules())).toBe(
      JSON.stringify([...Agent.Info.default(build).permissions, ...authored]),
    )
  }),
)

for (const example of [
  { name: "wildcard only", permission: { "*": "ask" }, expected: "allow" },
  { name: "explicit before wildcard", permission: { compress: "deny", "*": "ask" }, expected: "ask" },
  { name: "explicit after wildcard", permission: { "*": "ask", compress: "deny" }, expected: "deny" },
] as const) {
  it.effect(`CP-074 S12 v1 example: ${example.name}`, () =>
    Effect.gen(function* () {
      const normalized = ConfigNormalize.normalize({ permission: example.permission })
      if (normalized.type !== "normalized") throw new Error("expected normalized permissions")
      const info = Info.make(normalized.encoded)
      const current = yield* setup(info)
      const rules = yield* current.rules()
      expect(Permission.evaluate("compress", "resource", rules).effect).toBe(example.expected)
      if (example.name !== "wildcard only")
        expect(JSON.stringify(rules)).toBe(
          JSON.stringify([...Agent.Info.default(build).permissions, ...info.permissions!]),
        )
    }),
  )
}

it.effect("CP-074 S12 partial wildcard user actions do not suppress defaults", () =>
  Effect.gen(function* () {
    const current = yield* setup(
      Info.make({ permissions: [...global, { action: "comp*", resource: "*", effect: "deny" }] }),
    )
    expect(Permission.evaluate("compress", "any", yield* current.rules()).effect).toBe("allow")
  }),
)

it.effect("CP-074 S12 Windows mixed-case literal user action follows the evaluator", () =>
  Effect.gen(function* () {
    const current = yield* setup(
      Info.make({ permissions: [...global, { action: "COMPRESS", resource: "*", effect: "deny" }] }),
    )
    const rules = yield* current.rules()
    expect(Permission.evaluate("compress", "any", rules).effect).toBe(process.platform === "win32" ? "deny" : "allow")
    if (process.platform === "win32") expect(rules).not.toContainEqual(allow[0])
  }),
)

it.effect("CP-074 S12 literal action matching also normalizes backslashes", () =>
  Effect.gen(function* () {
    const current = yield* setup(
      Info.make({ permissions: [...global, { action: "icm/compress", resource: "*", effect: "deny" }] }),
      false,
    )
    yield* current.context.permission.defaults([{ action: "icm\\compress", resource: "*", effect: "allow" }])
    expect(Permission.evaluate("icm/compress", "any", yield* current.rules()).effect).toBe("deny")
  }),
)

it.effect("CP-074 S12 one literal resource rule hands the whole action to the user", () =>
  Effect.gen(function* () {
    const current = yield* setup(
      Info.make({ permissions: [...global, { action: "compress", resource: "one", effect: "deny" }] }),
    )
    const rules = yield* current.rules()
    expect(Permission.evaluate("compress", "one", rules).effect).toBe("deny")
    expect(Permission.evaluate("compress", "other", rules).effect).toBe("ask")
    expect(rules).not.toContainEqual(allow[0])
  }),
)

it.effect("CP-074 S12 includes config-created agents and keeps per-agent rules last", () =>
  Effect.gen(function* () {
    const current = yield* setup(
      Info.make({
        permissions: global,
        agents: {
          build: { permissions: [{ action: "compress", resource: "*", effect: "deny" }] },
          configured: { description: "Config-created agent" },
        },
      }),
    )
    expect(Permission.evaluate("compress", "any", yield* current.rules()).effect).toBe("deny")
    const configured = yield* current.agents.get(Agent.ID.make("configured"))
    expect(configured).toBeDefined()
    expect(Permission.evaluate("compress", "any", configured!.permissions).effect).toBe("allow")
  }),
)

it.effect("CP-074 S12 each scoped call is independent and activation unload removes all remaining calls", () =>
  Effect.gen(function* () {
    const current = yield* setup(undefined, false)
    const registrations: Registration[] = []
    const setups: string[] = []
    const plugin: Plugin.Generation = {
      id: "icm-real-id",
      revision: "1",
      effect: (ctx) =>
        Effect.gen(function* () {
          setups.push(ctx.location.directory)
          registrations.push(yield* ctx.permission.defaults([{ action: "compress", resource: "*", effect: "deny" }]))
          registrations.push(yield* ctx.permission.defaults(allow))
          registrations.push(yield* ctx.permission.defaults([{ action: "prune", resource: "*", effect: "allow" }]))
        }),
    }
    yield* current.plugins.activate([plugin])
    const registry = PluginHost.permissionDefaults(current.base.agent.reload)
    expect(registry.get("icm-real-id")?.size).toBe(3)
    expect(registry.get("test")?.size).toBe(0)
    expect(Permission.evaluate("compress", "any", yield* current.rules()).effect).toBe("allow")
    yield* registrations[0]!.dispose
    expect(registry.get("icm-real-id")?.size).toBe(2)
    expect(Permission.evaluate("compress", "any", yield* current.rules()).effect).toBe("allow")
    yield* current.agents.reload()
    expect(setups).toHaveLength(1)
    expect(Permission.evaluate("prune", "any", yield* current.rules()).effect).toBe("allow")
    yield* current.plugins.activate([])
    expect(registry.get("icm-real-id")?.size).toBe(0)
    expect(Permission.evaluate("compress", "any", yield* current.rules()).effect).toBe("ask")
    expect(Permission.evaluate("prune", "any", yield* current.rules()).effect).toBe("ask")
    yield* registrations[0]!.dispose
  }),
)

it.effect("CP-074 S12 late calls retain activation order and reordered activations take the new order", () =>
  Effect.gen(function* () {
    const current = yield* setup(undefined, false)
    const contexts: Context[] = []
    const a: Plugin.Generation = {
      id: "a",
      revision: "1",
      effect: (ctx) =>
        Effect.sync(() => {
          contexts.push(ctx)
        }),
    }
    const b: Plugin.Generation = {
      id: "b",
      revision: "1",
      effect: (ctx) =>
        ctx.permission.defaults([{ action: "compress", resource: "*", effect: "deny" }]).pipe(Effect.asVoid),
    }
    yield* current.plugins.activate([a, b])
    expect(Permission.evaluate("compress", "any", yield* current.rules()).effect).toBe("deny")
    yield* contexts[0]!.permission.defaults(allow)
    expect(Permission.evaluate("compress", "any", yield* current.rules()).effect).toBe("deny")
    yield* current.plugins.activate([b, a])
    yield* contexts[1]!.permission.defaults(allow)
    expect(Permission.evaluate("compress", "any", yield* current.rules()).effect).toBe("allow")
    yield* current.plugins.activate([b])
    expect(Permission.evaluate("compress", "any", yield* current.rules()).effect).toBe("deny")
  }),
)

for (const action of ["*", "comp*", "comp?"]) {
  it.effect(`CP-074 S12 refuses wildcard plugin action ${action}`, () =>
    Effect.gen(function* () {
      const current = yield* setup(undefined, false)
      const result = yield* current.context.permission
        .defaults([{ action, resource: "*", effect: "allow" }])
        .pipe(Effect.exit)
      expect(Exit.isFailure(result)).toBe(true)
      expect(Permission.evaluate("compress", "any", yield* current.rules()).effect).toBe("ask")
    }),
  )
}

it.effect("CP-074 S12 Promise registrations use the activation scope and can be disposed independently", () =>
  Effect.gen(function* () {
    const current = yield* setup(undefined, false)
    const registrations: Array<{ dispose: () => Promise<void> }> = []
    const plugin = PluginPromise.fromPromise({
      id: "promise-defaults",
      async setup(ctx) {
        registrations.push(await ctx.permission.defaults(allow))
        await ctx.permission.defaults([{ action: "prune", resource: "*", effect: "allow" }])
      },
    })
    yield* current.plugins.activate([{ ...plugin, revision: "1" }])
    expect(Permission.evaluate("compress", "any", yield* current.rules()).effect).toBe("allow")
    yield* Effect.promise(() => registrations[0]!.dispose())
    expect(Permission.evaluate("compress", "any", yield* current.rules()).effect).toBe("ask")
    expect(Permission.evaluate("prune", "any", yield* current.rules()).effect).toBe("allow")
    yield* current.plugins.activate([])
    expect(Permission.evaluate("prune", "any", yield* current.rules()).effect).toBe("ask")
  }),
)

it.effect("CP-074 S12 the same plugin ID stays independent across two native Locations", () =>
  Effect.gen(function* () {
    const first = yield* setup()
    yield* Effect.gen(function* () {
      const second = yield* setup(undefined, false)
      expect(second.base.location.directory).not.toBe(first.base.location.directory)
      expect(second.base.agent.reload).not.toBe(first.base.agent.reload)
      yield* second.context.permission.defaults([{ action: "compress", resource: "*", effect: "deny" }])
      expect(Permission.evaluate("compress", "any", yield* first.rules()).effect).toBe("allow")
      expect(Permission.evaluate("compress", "any", yield* second.rules()).effect).toBe("deny")
    }).pipe(Effect.provide(Layer.fresh(layer())))
    expect(Permission.evaluate("compress", "any", yield* first.rules()).effect).toBe("allow")
  }),
)
