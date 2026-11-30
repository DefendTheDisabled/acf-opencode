import { expect, spyOn } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Exit, Scope } from "effect"
import { Agent } from "@opencode/core/agent"
import { Automation } from "@opencode/core/automation"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Integration } from "@opencode/core/integration"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionContext } from "@opencode/core/session/context"
import { SessionEvent } from "@opencode/core/session/event"
import { InstructionEntry } from "@opencode/core/session/instruction-entry"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionStore } from "@opencode/core/session/store"
import { Tool } from "@opencode/core/tool"
import { Worktree } from "@opencode/core/worktree"
import { ProfileAgent } from "@opencode/core/acf/profiles/agent"
import { ProfileIdentity } from "@opencode/core/acf/profiles/identity"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"
import { tmpdirScoped } from "./fixture/tmpdir"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"

const it = testEffect(
  AppNodeBuilder.build(
    // PluginHost.make needs the host's GLOBAL services as well as the target Location's exported graph.
    LayerNode.group([
      Database.node,
      Automation.node,
      Bus.node,
      KV.node,
      InstructionEntry.node,
      PersistentPty.node,
      Worktree.node,
      Session.node,
      SessionStore.node,
      LocationServiceMap.node,
    ]),
    [Global.node.replace(tempGlobalLayer), offlineModels],
  ),
)
const actor = Agent.ID.make("actor")
const rule = (action: string, effect: Permission.Rule["effect"], resource = "*"): Permission.Rule => ({
  action,
  resource,
  effect,
})
const allow = rule("compress", "allow")
interface Example {
  readonly name: string
  readonly enabled?: boolean
  readonly global?: Permission.Ruleset
  readonly agent?: Permission.Ruleset
  readonly session?: Permission.Ruleset
  readonly models?: Record<string, Permission.Ruleset>
  readonly m: boolean
  readonly n: boolean
}
const examples: readonly Example[] = [
  {
    name: "model wildcard governs its S12 tool while a global wildcard does not",
    models: { "test/m": [rule("*", "deny")] },
    m: false,
    n: true,
  },
  {
    name: "model M literal does not suppress the owner default for model N",
    models: { "test/m": [rule("compress", "deny")] },
    m: false,
    n: true,
  },
  {
    name: "full model allow follows the per-agent deny",
    agent: [rule("compress", "deny")],
    models: { "test/m": [allow] },
    m: true,
    n: false,
  },
  {
    name: "session narrowing follows the full model allow",
    session: [rule("compress", "deny")],
    models: { "test/m": [allow] },
    m: false,
    n: false,
  },
  {
    name: "explicit session rules remain last",
    session: [allow],
    models: { "test/m": [rule("compress", "deny")] },
    m: true,
    n: true,
  },
  { name: "enabled no-map discovery and execution stay on the native path", m: true, n: true },
  { name: "off no-map discovery and execution stay on the native path", enabled: false, m: true, n: true },
  {
    name: "native global literal still suppresses the owner default",
    global: [rule("*", "deny"), rule("compress", "deny")],
    m: false,
    n: false,
  },
]

for (const example of examples)
  it.live(example.name, () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const global = example.global ?? [rule("*", "deny")]
      const authored = JSON.stringify({ global, models: example.models })
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(directory.path, "opencode.json"),
          JSON.stringify({
            experimental: { acf_role_profiles: example.enabled ?? true },
            permissions: global,
            agents: {
              actor: {
                mode: "all",
                system: "Shared actor role.",
                permissions: example.agent,
                model_permissions: example.models,
              },
            },
          }),
        ),
      )
      const target = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
      const locations = yield* LocationServiceMap.Service
      yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        yield* plugins.awaitActivation
        const agents = yield* Agent.Service
        const host = PluginHost.activation(
          yield* PluginHost.make(plugins, "test"),
          {
            pluginID: "icm-profile-proof",
            kv: yield* KV.Service,
            integration: yield* Integration.Service,
          },
          yield* Scope.Scope,
        )
        yield* host.permission.defaults([allow])
        const tools = yield* Tool.Service
        const permission = yield* Permission.Service
        const effects = { count: 0 }
        yield* tools.transform((editor) =>
          editor.add({
            name: "compress",
            description: "In-process owner-tool permission consumer, not an ICM implementation.",
            input: { type: "object", properties: {}, additionalProperties: false },
            options: { codemode: false },
            execute: (_, context) =>
              permission
                .assert({
                  sessionID: context.sessionID,
                  agent: context.agent,
                  action: "compress",
                  resources: ["history"],
                  source: { type: "tool", messageID: context.messageID, id: context.id },
                })
                .pipe(
                  Effect.mapError((error) => new Tool.Error({ message: error.message })),
                  Effect.map(() => {
                    effects.count++
                    return { content: "effect ran" }
                  }),
                ),
          }),
        )
        const raw = yield* agents.resolve(actor, { unfiltered: true })
        expect(raw).toBeDefined()
        // A model literal must not enter the user-global scan that suppresses S12 defaults for every model.
        expect(raw!.permissions.some((item) => item.action === "compress" && item.effect === "allow")).toBe(
          !example.global,
        )
        expect(raw!.modelPermissions).toEqual(example.models)
        const merged = spyOn(ProfileAgent, "permissions")
        const issuing = spyOn(ProfileIdentity, "issuing")
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            merged.mockRestore()
            issuing.mockRestore()
          }),
        )
        const sessions = yield* Session.Service
        const context = yield* SessionContext.Service
        const bus = yield* Bus.Service
        for (const [key, expected] of [
          ["m", example.m],
          ["n", example.n],
        ] as const) {
          const model = Model.Ref.parse(`test/${key}#high`)
          const session = yield* sessions.create({
            location: target,
            agent: actor,
            model,
            permissions: example.session,
          })
          const start = merged.mock.results.length
          const selection = yield* context.select(session.id)
          expect(selection.tools.definitions.some((item) => item.name === "compress")).toBe(expected)
          const messageID = SessionMessage.ID.create()
          // Fixture stands at native accepted-tool entry. Streamed alone is not an acceptance/authentication proof.
          yield* bus.publish(SessionEvent.Step.Started, {
            sessionID: session.id,
            assistantMessageID: messageID,
            agent: actor,
            model,
            started: 0,
          })
          yield* bus.publish(SessionEvent.Step.Streamed, { sessionID: session.id, assistantMessageID: messageID })
          yield* sessions.switchModel({
            sessionID: session.id,
            model: Model.Ref.parse(`test/${key === "m" ? "n" : "m"}`),
          })
          // Bypass the request's discovery result with an intentionally permissive snapshot. The executor must still
          // check the ISSUING model, not the session's later selection, before its first effect.
          const forced = yield* tools.snapshot(Permission.Policy.fromRules([allow]))
          const before = effects.count
          const result = yield* forced
            .execute({
              sessionID: session.id,
              agent: actor,
              messageID,
              call: { type: "tool-call", id: `call_${key}`, name: "compress", input: {} },
            })
            .pipe(Effect.exit)
          expect(Exit.isSuccess(result)).toBe(expected)
          expect(effects.count - before).toBe(expected ? 1 : 0)
          expect(yield* permission.list()).toEqual([])
          const lists = merged.mock.results
            .slice(start)
            .filter((item) => item.type === "return")
            .map((item) => item.value)
          if (example.models) {
            expect(lists).toHaveLength(2)
            expect(lists[0]).toEqual(lists[1])
            expect(lists[0]).toEqual(
              Permission.merge(raw!.permissions, example.models[`test/${key}`] ?? [], example.session ?? []),
            )
          } else expect(lists).toEqual([])
        }
        expect(issuing.mock.calls.length).toBe(example.models ? 2 : 0)
        expect(JSON.stringify({ global, models: example.models })).toBe(authored)
        expect((yield* agents.resolve(actor, { unfiltered: true }))!.modelPermissions).toEqual(example.models)
      }).pipe(Effect.provide(locations.get(target)))
    }),
  )
