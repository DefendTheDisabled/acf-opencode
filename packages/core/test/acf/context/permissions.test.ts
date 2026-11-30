import { expect } from "bun:test"
import { Effect, Layer, Scope } from "effect"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { ConfigAgentPlugin } from "@opencode/core/config/plugin/agent"
import { Integration } from "@opencode/core/integration"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { AgentPlugin } from "@opencode/core/plugin/agent"
import { PluginHost } from "@opencode/core/plugin/host"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { Document, Info } from "@opencode/schema/config"
import { Global } from "@opencode/util/global"
import { testEffect } from "../../lib/effect"
import { makePluginTestLayer } from "../../plugin/fixture"

// null selects the real Permission service, not the plugin fixture's permissive replacement.
const it = testEffect(makePluginTestLayer(null).pipe(Layer.provideMerge(Global.layerWith({}))))
const build = Agent.ID.make("build")
const actions = ["compress", "extract-distill", "prune", "execute-management"]
type Outcome = Permission.Rule["effect"]
const rule = (action: string, effect: Outcome, resource = "*"): Permission.Rule => ({
  action,
  resource,
  effect,
})
const defaults = actions.map((action) => rule(action, "allow"))
interface Example {
  readonly name: string
  readonly builtin?: boolean
  readonly global: Permission.Ruleset
  readonly agent?: Permission.Ruleset
  readonly session?: Permission.Ruleset
  readonly defaults?: Permission.Ruleset | false
  readonly ordered?: Permission.Ruleset
  readonly compress: { readonly visible: boolean; readonly one: Outcome; readonly other: Outcome }
  readonly rest?: Outcome
  readonly read: Outcome
}
const allowed = { visible: true, one: "allow", other: "allow" } as const
const denied = { visible: false, one: "deny", other: "deny" } as const
const examples: readonly Example[] = [
  { name: "global deny retains all four tools", global: [rule("*", "deny")], compress: allowed, read: "deny" },
  {
    name: "named deny wins",
    global: [rule("*", "deny"), rule("compress", "deny")],
    ordered: [rule("*", "deny"), rule("compress", "deny"), ...defaults.slice(1)],
    compress: denied,
    read: "deny",
  },
  {
    name: "named ask still creates an approval request",
    global: [rule("*", "deny"), rule("compress", "ask")],
    compress: { visible: true, one: "ask", other: "ask" },
    read: "deny",
  },
  {
    name: "per-agent deny wins",
    global: [rule("*", "deny")],
    agent: [rule("compress", "deny")],
    compress: denied,
    read: "deny",
  },
  {
    name: "session narrowing wins",
    global: [rule("*", "deny")],
    session: [rule("compress", "deny")],
    compress: denied,
    read: "deny",
  },
  {
    name: "partial wildcard does not suppress the literal default",
    global: [rule("*", "deny"), rule("comp*", "deny")],
    compress: allowed,
    read: "deny",
  },
  {
    name: "resource allow preserves the default outside its resource",
    global: [rule("*", "deny"), rule("compress", "allow", "one")],
    compress: allowed,
    read: "deny",
  },
  {
    name: "resource deny does not hide an otherwise available tool",
    global: [rule("*", "ask"), rule("compress", "deny", "one")],
    compress: { visible: true, one: "deny", other: "allow" },
    read: "ask",
  },
  {
    name: "Q-AG resource literal inserts its default without a global wildcard",
    global: [rule("compress", "deny", "one")],
    ordered: [defaults[0]!, rule("compress", "deny", "one"), ...defaults.slice(1)],
    compress: { visible: true, one: "deny", other: "allow" },
    read: "allow",
  },
  {
    name: "Q-AG wildcard deny before a resource literal still yields to the default",
    global: [rule("*", "deny"), rule("compress", "deny", "one")],
    ordered: [rule("*", "deny"), defaults[0]!, rule("compress", "deny", "one"), ...defaults.slice(1)],
    compress: { visible: true, one: "deny", other: "allow" },
    read: "deny",
  },
  {
    name: "Q-AG wildcard after the resource literal retains the user's order",
    // The default belongs before the literal. A later user wildcard can therefore override both of them.
    global: [rule("*", "deny"), rule("compress", "deny", "one"), rule("comp*", "deny")],
    ordered: [
      rule("*", "deny"),
      defaults[0]!,
      rule("compress", "deny", "one"),
      rule("comp*", "deny"),
      ...defaults.slice(1),
    ],
    compress: denied,
    read: "deny",
  },
  {
    name: "Q-AG first resource literal anchors the default and per-agent rules still come last",
    global: [rule("*", "deny"), rule("compress", "deny", "one"), rule("compress", "allow", "other")],
    ordered: [
      rule("*", "deny"),
      defaults[0]!,
      rule("compress", "deny", "one"),
      rule("compress", "allow", "other"),
      ...defaults.slice(1),
    ],
    agent: [rule("compress", "deny")],
    compress: denied,
    read: "deny",
  },
  {
    name: "Q-AG any scalar literal suppresses the default even after a resource literal",
    global: [rule("*", "deny"), rule("compress", "deny", "one"), rule("compress", "ask")],
    ordered: [rule("*", "deny"), rule("compress", "deny", "one"), rule("compress", "ask"), ...defaults.slice(1)],
    compress: { visible: true, one: "ask", other: "ask" },
    read: "deny",
  },
  {
    name: "resource-limited defaults do not widen execution",
    global: [rule("*", "deny")],
    defaults: actions.map((action) => rule(action, "allow", action === "compress" ? "one" : "*")),
    compress: { visible: true, one: "allow", other: "deny" },
    read: "deny",
  },
  {
    name: "no defaults preserves the exact baseline and both paths",
    global: [rule("*", "deny")],
    defaults: false,
    compress: denied,
    rest: "deny",
    read: "deny",
  },
  {
    name: "Q-AG no defaults keeps 56e's resource and wildcard rule bytes",
    global: [rule("compress", "deny", "one"), rule("*", "ask"), rule("read", "deny")],
    defaults: false,
    compress: { visible: true, one: "ask", other: "ask" },
    rest: "ask",
    read: "deny",
  },
  {
    name: "unrelated named rule before a wildcard keeps its position",
    global: [rule("read", "deny"), rule("*", "allow")],
    compress: allowed,
    read: "allow",
  },
  {
    name: "unrelated named rule after a wildcard keeps its position",
    global: [rule("*", "allow"), rule("read", "deny")],
    compress: allowed,
    read: "deny",
  },
  {
    name: "builtin explore remains restrictive without registered defaults",
    builtin: true,
    global: [],
    defaults: false,
    compress: denied,
    rest: "deny",
    read: "allow",
  },
  {
    name: "registered defaults follow builtin explore restrictions",
    builtin: true,
    global: [],
    compress: allowed,
    read: "allow",
  },
  {
    name: "configured explore narrowing still follows the defaults",
    builtin: true,
    global: [],
    agent: [rule("compress", "deny")],
    compress: denied,
    read: "allow",
  },
]

for (const example of examples) {
  it.effect(`CP-097 S12 discovery/execution matrix: ${example.name}`, () =>
    Effect.gen(function* () {
      const agents = yield* Agent.Service
      yield* agents.transform((editor) => editor.update(build, () => {}))
      const base = yield* PluginHost.make(yield* Plugin.Service, "test")
      if (example.builtin) yield* AgentPlugin.Plugin.effect(base)
      const selected = example.builtin ? Agent.ID.make("explore") : build
      const baseline = [...(yield* agents.get(selected))!.permissions]
      const context = PluginHost.activation(
        base,
        { pluginID: "icm", kv: yield* KV.Service, integration: yield* Integration.Service },
        yield* Scope.Scope,
      )
      if (example.defaults !== false) yield* context.permission.defaults(example.defaults ?? defaults)
      yield* ConfigAgentPlugin.Plugin.effect(base).pipe(
        Effect.provide(
          Config.testLayer([
            new Document({
              type: "document",
              info: Info.make({ permissions: example.global, agents: { [selected]: { permissions: example.agent } } }),
            }),
          ]),
        ),
      )
      const location = yield* Location.Service
      const session = yield* (yield* Session.Service).create({
        location: Location.Ref.make({ directory: location.directory }),
        agent: selected,
        permissions: example.session,
      })
      const agent = (yield* agents.get(selected))!
      // The list is assembled exactly as SessionContext does, before Tool.snapshot consumes it.
      const rules = Permission.merge(agent.permissions, session.permissions ?? [])
      if (example.defaults === false)
        // 56e appends expanded globals unchanged, then per-agent/session rules; keep those exact serialized bytes.
        expect(JSON.stringify(rules)).toBe(
          JSON.stringify([...baseline, ...example.global, ...(example.agent ?? []), ...(example.session ?? [])]),
        )
      if (example.ordered)
        expect(rules.slice(baseline.length)).toEqual([
          ...example.ordered,
          ...(example.agent ?? []),
          ...(example.session ?? []),
        ])
      const tools = yield* Tool.Service
      yield* tools.transform((editor) => {
        for (const name of [...actions, "read"])
          editor.add({
            name,
            description: name,
            input: { type: "object", properties: {}, additionalProperties: false },
            options: { codemode: false },
            execute: () => Effect.die("the matrix observes discovery and the real permission resolver, not execution"),
          })
      })
      // SessionContext hands the registry a `Permission.Policy` built from the same flat list.
      const snapshot = yield* tools.snapshot(Permission.Policy.fromRules(rules))
      const visible = new Set(snapshot.definitions.map((definition) => definition.name))
      const permission = yield* Permission.Service
      for (const action of [...actions, "read"]) {
        const expected =
          action === "compress"
            ? example.compress
            : { visible: (action === "read" ? example.read : (example.rest ?? "allow")) !== "deny" }
        expect(visible.has(action)).toBe(expected.visible)
        for (const resource of ["one", "other"] as const) {
          const effect =
            action === "compress"
              ? example.compress[resource]
              : action === "read"
                ? example.read
                : (example.rest ?? "allow")
          // ask() and assert() both call the private evaluateInput; ask lets the test observe a real pending Ask.
          const result = yield* permission.ask({
            sessionID: session.id,
            agent: selected,
            action,
            resources: [resource],
          })
          expect(result.effect).toBe(effect)
          const pending = yield* permission.forSession(session.id)
          expect(pending).toHaveLength(effect === "ask" ? 1 : 0)
          if (effect === "ask") {
            expect(pending[0]).toMatchObject({ action, resources: [resource] })
            yield* permission.reply({ requestID: result.id, reply: "once" })
          }
        }
      }
      expect(yield* permission.forSession(session.id)).toEqual([])
    }),
  )
}
