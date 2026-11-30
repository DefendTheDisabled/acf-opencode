import { expect } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect"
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
import { State } from "@opencode/core/state"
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
// Plugin JavaScript or JSON can hand the host data that the types forbid.
const malformed = (rules: unknown) => rules as Permission.Ruleset
const died = (exit: Exit.Exit<unknown, unknown>) => Exit.isFailure(exit) && Cause.hasDies(exit.cause)

function setup(info: Info = Info.make({ permissions: global }), register = true) {
  return Effect.gen(function* () {
    const agents = yield* Agent.Service
    const plugins = yield* Plugin.Service
    const kv = yield* KV.Service
    const integration = yield* Integration.Service
    const scope = yield* Scope.Scope
    const reports: State.Failure[] = []
    yield* agents.transform((editor) => editor.update(build, () => {}))
    const base = yield* PluginHost.make(plugins, "test")
    const context = PluginHost.activation(base, { pluginID: "icm", kv, integration }, scope)
    if (register) yield* context.permission.defaults(allow)
    // As in production, the built-in's transform runs in a registration group: its failure disables the built-in.
    yield* ConfigAgentPlugin.Plugin.effect(base).pipe(
      State.group((failure) => reports.push(failure)),
      Effect.provide(Config.testLayer([new Document({ type: "document", info })])),
    )
    const rules = () => agents.get(build).pipe(Effect.map((agent) => agent!.permissions))
    return { agents, plugins, base, context, rules, reports }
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

it.effect("CP-074 S12 Q-AG resource literal decides its resource without dropping the default", () =>
  Effect.gen(function* () {
    const current = yield* setup(
      Info.make({ permissions: [...global, { action: "compress", resource: "one", effect: "deny" }] }),
    )
    const rules = yield* current.rules()
    expect(Permission.evaluate("compress", "one", rules).effect).toBe("deny")
    expect(Permission.evaluate("compress", "other", rules).effect).toBe("allow")
    expect(rules).toEqual([
      ...Agent.Info.default(build).permissions,
      ...global,
      ...allow,
      { action: "compress", resource: "one", effect: "deny" },
    ])
  }),
)

it.effect("CP-074 S12 Q-AG anchors each action and preserves same-action default registration order", () =>
  Effect.gen(function* () {
    const authored: Permission.Ruleset = [
      { action: "prune", resource: "one", effect: "deny" },
      { action: "comp*", resource: "*", effect: "ask" },
      { action: "compress", resource: "one", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
    ]
    const current = yield* setup(Info.make({ permissions: authored }), false)
    const pruning: Permission.Rule = { action: "prune", resource: "*", effect: "allow" }
    const narrowed: Permission.Rule = { action: "compress", resource: "other", effect: "ask" }
    yield* current.context.permission.defaults([...allow, pruning, narrowed])
    const rules = yield* current.rules()
    expect(rules).toEqual([
      ...Agent.Info.default(build).permissions,
      pruning,
      authored[0]!,
      authored[1]!,
      ...allow,
      narrowed,
      authored[2]!,
      authored[3]!,
    ])
    expect(Permission.evaluate("compress", "one", rules).effect).toBe("deny")
    expect(Permission.evaluate("compress", "other", rules).effect).toBe("ask")
    expect(Permission.evaluate("prune", "other", rules).effect).toBe("allow")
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
      expect(died(result)).toBe(true)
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
      // The first Location caches its agents; rebuild them so a registry shared across Locations would be read.
      yield* first.agents.reload()
      expect(Permission.evaluate("compress", "any", yield* first.rules()).effect).toBe("allow")
      expect(Permission.evaluate("compress", "any", yield* second.rules()).effect).toBe("deny")
    }).pipe(Effect.provide(Layer.fresh(layer())))
    yield* first.agents.reload()
    expect(Permission.evaluate("compress", "any", yield* first.rules()).effect).toBe("allow")
  }),
)

it.effect("CP-074 S12 malformed plugin rules die without disabling the config agent built-in", () =>
  Effect.gen(function* () {
    const current = yield* setup(
      Info.make({
        permissions: [...global, { action: "bash", resource: "*", effect: "deny" }],
        agents: { configured: { description: "Config-created agent" } },
      }),
      false,
    )
    const exit = yield* current.context.permission
      .defaults(malformed([{ resource: "*", effect: "allow" }]))
      .pipe(Effect.exit)
    expect({
      died: died(exit),
      reports: current.reports.length,
      configured: (yield* current.agents.get(Agent.ID.make("configured"))) !== undefined,
      bash: Permission.evaluate("bash", "any", yield* current.rules()).effect,
    }).toEqual({ died: true, reports: 0, configured: true, bash: "deny" })
  }),
)

it.effect("CP-074 S12 malformed plugin rules die when no user literal rule would read them", () =>
  Effect.gen(function* () {
    const current = yield* setup()
    const exit = yield* current.context.permission
      .defaults(malformed([{ resource: "*", effect: "allow" }]))
      .pipe(Effect.exit)
    expect(died(exit)).toBe(true)
    const rules = yield* current.rules()
    expect(Permission.evaluate("read", "any", rules).effect).toBe("ask")
    expect(Permission.evaluate("compress", "any", rules).effect).toBe("allow")
  }),
)

for (const example of [
  { name: "missing resource", rule: { action: "compress", effect: "deny" } },
  { name: "unknown effect", rule: { action: "compress", resource: "*", effect: "permit" } },
]) {
  it.effect(`CP-074 S12 malformed plugin rule dies: ${example.name}`, () =>
    Effect.gen(function* () {
      const current = yield* setup()
      const exit = yield* current.context.permission.defaults(malformed([example.rule])).pipe(Effect.exit)
      expect(died(exit)).toBe(true)
      expect(PluginHost.permissionDefaults(current.base.agent.reload).get("icm")?.size).toBe(1)
      expect(Permission.evaluate("compress", "any", yield* current.rules()).effect).toBe("allow")
    }),
  )
}

it.effect("CP-074 S12 Promise registrations reject malformed plugin rules", () =>
  Effect.gen(function* () {
    const current = yield* setup(undefined, false)
    const rejected: unknown[] = []
    const plugin = PluginPromise.fromPromise({
      id: "promise-malformed",
      async setup(ctx) {
        await ctx.permission
          .defaults(malformed([{ resource: "*", effect: "allow" }]))
          .catch((error: unknown) => rejected.push(error))
      },
    })
    yield* current.plugins.activate([{ ...plugin, revision: "1" }])
    expect(rejected).toHaveLength(1)
    expect(PluginHost.permissionDefaults(current.base.agent.reload).get("promise-malformed")?.size).toBe(0)
    expect(Permission.evaluate("compress", "any", yield* current.rules()).effect).toBe("ask")
  }),
)

it.effect("CP-074 S12 a plugin whose setup fails after registering leaves no defaults", () =>
  Effect.gen(function* () {
    const current = yield* setup(undefined, false)
    const plugin: Plugin.Generation = {
      id: "failing",
      revision: "1",
      effect: (ctx) => ctx.permission.defaults(allow).pipe(Effect.andThen(Effect.die(new Error("setup failed")))),
    }
    yield* current.plugins.activate([plugin])
    expect(PluginHost.permissionDefaults(current.base.agent.reload).get("failing")?.size).toBe(0)
    expect(Permission.evaluate("compress", "any", yield* current.rules()).effect).toBe("ask")
  }),
)

it.effect("CP-074 S12 a call made after its activation closed is cleaned up at once", () =>
  Effect.gen(function* () {
    const current = yield* setup(undefined, false)
    const contexts: Context[] = []
    yield* current.plugins.activate([
      { id: "late", revision: "1", effect: (ctx) => Effect.sync(() => void contexts.push(ctx)) },
    ])
    yield* current.plugins.activate([])
    yield* contexts[0]!.permission.defaults(allow)
    expect(PluginHost.permissionDefaults(current.base.agent.reload).get("late")?.size).toBe(0)
    expect(Permission.evaluate("compress", "any", yield* current.rules()).effect).toBe("ask")
  }),
)

// Parks a reload that has a queued gate, so an interrupt can land while a registration or disposal is half applied.
function gated() {
  return Effect.gen(function* () {
    const base = yield* PluginHost.make(yield* Plugin.Service, "test")
    const kv = yield* KV.Service
    const integration = yield* Integration.Service
    const scope = yield* Scope.Scope
    const gates: Array<{ entered: Deferred.Deferred<void>; release: Deferred.Deferred<void> }> = []
    const count = { reloads: 0 }
    const reload = Effect.gen(function* () {
      const gate = gates.shift()
      if (gate) {
        yield* Deferred.succeed(gate.entered, undefined)
        yield* Deferred.await(gate.release)
      }
      count.reloads++
    })
    const host: Context = { ...base, agent: { ...base.agent, reload: () => reload } }
    const context = PluginHost.activation(host, { pluginID: "gated", kv, integration }, scope)
    const interrupt = <A>(effect: Effect.Effect<A, never, Scope.Scope>) =>
      Effect.gen(function* () {
        const gate = { entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
        gates.push(gate)
        const fiber = yield* effect.pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(gate.entered)
        const stopping = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.succeed(gate.release, undefined)
        yield* Fiber.join(stopping)
      })
    return { context, count, interrupt }
  })
}

it.effect("CP-074 S12 interrupting a registration cannot skip its reload", () =>
  Effect.gen(function* () {
    const probe = yield* gated()
    yield* probe.interrupt(probe.context.permission.defaults(allow))
    expect(probe.count.reloads).toBe(1)
  }),
)

it.effect("CP-074 S12 interrupting a disposal cannot skip its reload", () =>
  Effect.gen(function* () {
    const probe = yield* gated()
    const registration = yield* probe.context.permission.defaults(allow)
    expect(probe.count.reloads).toBe(1)
    yield* probe.interrupt(registration.dispose)
    expect(probe.count.reloads).toBe(2)
  }),
)
