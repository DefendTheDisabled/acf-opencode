import { describe, expect, test } from "bun:test"
import { Cause, Effect, Exit, Schema } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { ConfigNormalize } from "@opencode/core/config/normalize"
import { ConfigAgentPlugin } from "@opencode/core/config/plugin/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { AgentPlugin } from "@opencode/core/plugin/agent"
import { State } from "@opencode/core/state"
import { ProfileAgent } from "@opencode/core/acf/profiles/agent"
import { ProfileConfig } from "@opencode/core/acf/profiles/config"
import { Model } from "@opencode/schema/model"
import { Document, Event as ConfigEvent, Info } from "@opencode/schema/config"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"
import path from "node:path"
import { tmpdirScoped } from "./fixture/tmpdir"
import { AbsolutePath } from "@opencode/core/schema"
import { Directory } from "@opencode/schema/config"
import { advance } from "./lib/clock"
import { agentHost, host } from "./plugin/host"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Agent.node, Bus.node, FSUtil.node, Global.node])))
const model = Model.Ref.parse("test/m#high")
const system = 'Shared role.\n<acf-model ids="test/m">\nM instructions.\n</acf-model>\n'
const rule = { action: "icm_compress", resource: "*", effect: "deny" as const }
// ACF: CP-ocp-117. Declaring a role feature turns role features on; an unusable declaration makes an incompatible
// generation (the old switch-off state no longer exists for a configuration that declares one).
const broken = 'Shared role.\n<acf-model ids="">\nM instructions.\n</acf-model>\n'
const document = (valid = true) =>
  new Document({
    type: "document",
    info: Info.make({
      agents: {
        retained: {
          mode: "subagent",
          hidden: true,
          model: { providerID: model.providerID, model: model.id, variant: model.variant },
          system: valid ? system : broken,
          model_permissions: { "test/m": [rule] },
        },
        ordinary: { system: "Ordinary role", permissions: [{ action: "read", resource: "kept", effect: "deny" }] },
      },
    }),
  })

describe("role-profile normalization evidence", () => {
  test("native maps are separate and legacy new declarations visibly require migration", () => {
    for (const key of ["agent", "mode", "agents"]) {
      const result = ConfigNormalize.normalize({
        [key]: { worker: { model_permissions: { "test/m": [rule] } } },
      })
      expect(result.type).toBe("normalized")
      if (result.type !== "normalized") throw new Error("expected native normalization")
      if (key === "agents") {
        expect(result.encoded.agents).toMatchObject({ worker: { model_permissions: { "test/m": [rule] } } })
        expect(result.profileLosses).toBeUndefined()
      } else {
        // Same definition as 8b36; separate evidence prevents ever sending this body to a provider.
        expect(result.encoded.agents).toMatchObject({
          worker: { request: { body: { model_permissions: { "test/m": [rule] } } } },
        })
        expect(result.profileLosses?.[0].reason).toContain("native agents/permissions syntax")
      }
    }
  })
  test("only a recognized declaration lost by its decoder carries evidence", () => {
    expect(
      ProfileConfig.losses({
        agents: { bad: { steps: -1, model_permissions: { "test/m": [rule] }, hidden: true, mode: "subagent" } },
      }),
    ).toMatchObject([{ agent: "bad", field: "model_permissions", hidden: true, mode: "subagent" }])
    expect(ProfileConfig.losses({ agents: { bad: { steps: -1 } } })).toEqual([])
    expect(ProfileConfig.declarations({ agents: { bad: { system } } }, "broken.json")).toMatchObject([
      { agent: "bad", field: "system", source: "broken.json:agents.bad.system" },
    ])
  })
})

for (const profiles of [false, true])
  it.effect(
    `compatible off catalog is native byte-exact ${profiles ? "with CP-055 profiles" : "without profiles"}`,
    () =>
      Effect.gen(function* () {
        const agents = yield* Agent.Service
        yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(agents) }))
        const entry = new Document({
          type: "document",
          info: Info.make({
            default_agent: "reviewer",
            agents: {
              reviewer: {
                system: "Unconditional role\r\n",
                ...(profiles
                  ? {
                      model_profiles: [
                        {
                          alias: "m",
                          model: { providerID: model.providerID, model: model.id, variant: model.variant },
                        },
                      ],
                    }
                  : {}),
              },
            },
          }),
        })
        yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
          Effect.provide(Config.testLayer([entry])),
        )
        const raw: Agent.Info[] = []
        yield* agents.transform((editor) => {
          raw.push(...editor.list())
        })
        const preferred = raw.find((item) => item.id === "reviewer")!
        const expected = [preferred, ...raw.filter((item) => item.id !== "reviewer")]
        expect(JSON.stringify(yield* agents.list())).toBe(JSON.stringify(expected))
        expect((yield* agents.list()).every((item) => !Object.hasOwn(item, "roleProfiles"))).toBe(true)
      }),
  )

it.effect("one Agent generation publishes the same derived flag and actual-model views without registry mutation", () =>
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(agents) }))
    yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
      Effect.provide(Config.testLayer([document()])),
    )
    const listed = yield* agents.list()
    expect(listed.every((item) => item.roleProfiles === true)).toBe(true)
    const selected = yield* agents.select(Agent.ID.make("retained"))
    expect(selected.info?.system).toBe(system)
    const actual = yield* agents.resolve("retained", { model: Model.Ref.parse("test/m") })
    const other = yield* agents.resolve("retained", { model: Model.Ref.parse("test/n") })
    expect(actual?.system).toBe("Shared role.\nM instructions.\n")
    expect(actual?.permissions.at(-1)).toEqual(rule)
    expect(other?.system).toBe("Shared role.\n")
    expect(other?.permissions).not.toContainEqual(rule)
    expect((yield* agents.resolve("retained", { unfiltered: true }))?.system).toBe(system)
    expect((yield* agents.get(Agent.ID.make("retained")))?.roleProfiles).toBe(true)
  }),
)

it.effect(
  "a plugin-registered tagged definition refuses while off without relying on config declaration evidence",
  () =>
    Effect.gen(function* () {
      const agents = yield* Agent.Service
      yield* agents.transform((editor) => {
        Agent.profiles(editor, { enabled: false })
        editor.update(Agent.ID.make("plugin-tagged"), (agent) => {
          agent.system = system
        })
        editor.update(Agent.ID.make("ordinary"), (agent) => {
          agent.system = "Unconditional native role"
        })
      })
      expect((yield* agents.get(Agent.ID.make("plugin-tagged")))?.system).toBe(system)
      expect((yield* agents.list()).every((agent) => agent.roleProfiles === undefined)).toBe(true)
      for (const id of ["plugin-tagged", "ordinary"]) {
        const refused = yield* agents.resolve(id, { model }).pipe(Effect.exit)
        expect(Exit.isFailure(refused)).toBe(true)
        if (Exit.isFailure(refused)) expect(Cause.squash(refused.cause)).toBeInstanceOf(ProfileAgent.ConfigurationError)
      }
      // The literal escape is not a tag declaration. Removing the real tagged definition restores native operation.
      yield* agents.transform((editor) => {
        editor.remove(Agent.ID.make("plugin-tagged"))
        editor.update(Agent.ID.make("literal"), (agent) => {
          agent.system = 'Common role.\n\\<acf-model ids="test/m">\n'
        })
      })
      expect((yield* agents.resolve("ordinary", { model }))?.system).toBe("Unconditional native role")
    }),
)

it.effect(
  "an incompatible generation retains IDs and the config group, refuses selection, and correction recovers",
  () =>
    Effect.gen(function* () {
      const agents = yield* Agent.Service
      const failures: State.Failure[] = []
      const config = yield* Config.Test
      const bus = yield* Bus.Service
      yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(agents) }))
      let reloads = 0
      yield* ConfigAgentPlugin.Plugin.effect(
        host({
          agent: {
            ...agentHost(agents),
            reload: () => agents.reload().pipe(Effect.tap(() => Effect.sync(() => reloads++))),
          },
          event: { subscribe: () => bus.subscribe(ConfigEvent.Updated) },
        }),
      ).pipe(State.group((failure) => failures.push(failure)))
      expect((yield* agents.select(Agent.ID.make("retained"))).info?.id).toBe(Agent.ID.make("retained"))
      yield* config.setEntries([document(false)])
      yield* bus.publish(ConfigEvent.Updated, {})
      yield* advance(() => reloads >= 1)
      const refused = yield* agents.select(Agent.ID.make("retained")).pipe(Effect.exit)
      expect(Exit.isFailure(refused)).toBe(true)
      if (Exit.isFailure(refused)) expect(Cause.squash(refused.cause)).toBeInstanceOf(ProfileAgent.ConfigurationError)
      expect(failures).toEqual([])
      expect((yield* agents.get(Agent.ID.make("retained")))?.hidden).toBe(true)
      // An incompatible generation that declares role features keeps every ID but shows the refusal and denies all.
      expect((yield* agents.get(Agent.ID.make("ordinary")))?.system).toContain(
        "Role/model profile configuration refused for retained",
      )
      expect((yield* agents.list()).map((item) => item.id)).toContain(Agent.ID.make("ordinary"))
      yield* config.setEntries([document()])
      yield* bus.publish(ConfigEvent.Updated, {})
      yield* advance(() => reloads >= 2)
      expect((yield* agents.resolve("retained", { model }))?.system).toBe("Shared role.\nM instructions.\n")
    }).pipe(Effect.provide(Config.testLayer([document()]))),
)

// ACF: CP-ocp-117. A lost declaration is still a declaration: role features are on and the generation refuses. Before,
// with the switch off, these sources kept native definitions and refused for the missing switch.
for (const invalid of [false, true])
  it.effect(
    `a lost declaration turns role features on and refuses the generation (${invalid ? "lost old fields" : "invalid new map"})`,
    () =>
      Effect.gen(function* () {
        const agents = yield* Agent.Service
        yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(agents) }))
        const before = JSON.stringify(yield* agents.get(Agent.ID.make("build")))
        const result = ConfigNormalize.normalize({
          agents: {
            build: invalid
              ? { steps: -1, mode: "subagent", hidden: true, model_permissions: { "test/m": [rule] } }
              : { model_permissions: true },
          },
        })
        if (result.type !== "normalized") throw new Error("expected normalized source")
        const entry = new Document({ type: "document", info: Schema.decodeUnknownSync(Info)(result.encoded) })
        const config = yield* Config.Service
        yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
          Effect.provideService(Config.Service, {
            ...config,
            entries: () => Effect.succeed([entry]),
            profileLosses: () => result.profileLosses ?? [],
          }),
        )
        const build = yield* agents.get(Agent.ID.make("build"))
        expect(JSON.stringify(build)).not.toBe(before)
        expect(build?.system).toContain("Role/model profile configuration refused for build")
        expect(build?.permissions).toEqual([{ action: "*", resource: "*", effect: "deny" }])
        expect(build?.mode).toBe(invalid ? "subagent" : "primary")
        expect(build?.hidden).toBe(invalid)
        const blocked = yield* agents.select(Agent.ID.make("build")).pipe(Effect.exit)
        expect(Exit.isFailure(blocked)).toBe(true)
      }).pipe(Effect.provide(Config.testLayer([]))),
  )

// ACF: CP-ocp-117. Each file declares a role feature, so role features are on and the generation refuses.
for (const sample of [
  {
    name: "native new-map decoder",
    header: "permissions: []\nmodel_permissions: true",
    body: "Unconditional role",
    present: true,
    legacy: false,
  },
  {
    name: "legacy unknown-options decoder",
    header:
      'permission:\n  read: deny\nmodel_permissions:\n  test/m:\n    - action: icm_compress\n      resource: "*"\n      effect: deny',
    body: "Unconditional role",
    present: true,
    legacy: true,
  },
  {
    name: "lost entry mode and visibility",
    header: "steps: -1\nhidden: true\nmode: subagent",
    body: system,
    present: false,
    legacy: false,
    // The refusal stub keeps the rejected entry's mode and visibility.
    kept: { mode: "subagent" as const, hidden: true },
  },
  { name: "malformed frontmatter loss", header: "broken: [", body: system, present: false, legacy: false },
])
  it.live(`Markdown ${sample.name}: the declaration turns role features on and the generation refuses`, () =>
    Effect.gen(function* () {
      const agents = yield* Agent.Service
      const fs = yield* FSUtil.Service
      const directory = yield* tmpdirScoped()
      yield* fs.makeDirectory(path.join(directory.path, "agents"))
      yield* fs.writeFileString(
        path.join(directory.path, "agents", "reviewer.md"),
        `---\n${sample.header}\n---\n${sample.body}`,
      )
      yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(agents) }))
      const entry = new Directory({ type: "directory", path: AbsolutePath.make(directory.path) })
      yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
        Effect.provide(Config.testLayer([entry])),
      )
      const reviewer = yield* agents.get(Agent.ID.make("reviewer"))
      expect(reviewer?.system).toContain("Role/model profile configuration refused for reviewer")
      expect(reviewer?.permissions).toEqual([{ action: "*", resource: "*", effect: "deny" }])
      expect(reviewer?.roleProfiles).toBe(true)
      if (sample.kept) expect({ mode: reviewer?.mode, hidden: reviewer?.hidden }).toEqual(sample.kept)
      expect(Exit.isFailure(yield* agents.select(Agent.ID.make("build")).pipe(Effect.exit))).toBe(true)
    }),
  )

// ACF: CP-ocp-117. Role features follow the configuration's own declarations, configuration-wide: any declaration
// (a model-tagged prompt, model_permissions or a retirement) turns them on for every agent, including agents that
// declare none; model_profiles alone gives profile selection only.
const profiles = [{ alias: "m", model: { providerID: model.providerID, model: model.id, variant: model.variant } }]
for (const example of [
  { name: "model_profiles alone", agents: { reviewer: { system: "Plain role", model_profiles: profiles } }, on: false },
  {
    name: "one agent's model_permissions, another plain",
    agents: { reviewer: { system: "Plain role", model_permissions: { "test/m": [rule] } }, plain: { system: "Plain" } },
    on: true,
  },
  {
    name: "one agent's tagged prompt, another with profiles only",
    agents: { reviewer: { system }, plain: { system: "Plain", model_profiles: profiles } },
    on: true,
  },
  { name: "a retirement only", agents: { old: { unavailable: "Retired." }, plain: { system: "Plain" } }, on: true },
])
  it.effect(`role features follow the configuration's declarations: ${example.name}`, () =>
    Effect.gen(function* () {
      const agents = yield* Agent.Service
      yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(agents) }))
      const entry = new Document({ type: "document", info: Schema.decodeUnknownSync(Info)({ agents: example.agents }) })
      yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
        Effect.provide(Config.testLayer([entry])),
      )
      const listed = yield* agents.list()
      expect(listed.length).toBeGreaterThan(1)
      // Every agent, built-in ones included, carries the same derived state.
      expect(listed.every((item) => (item.roleProfiles === true) === example.on)).toBe(true)
    }),
  )
