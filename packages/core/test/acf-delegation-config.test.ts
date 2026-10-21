// ACF delegation governance (CP-ocp-055 D-9, T-14): agent configuration for model profiles and task budgets, through
// the real ConfigAgentPlugin over several configuration sources.
import { describe, expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { ConfigAgentPlugin } from "@opencode/core/config/plugin/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { AcfDelegationConfig } from "@opencode/core/acf/delegation/config"
import { AbsolutePath } from "@opencode/core/schema"
import { Document, Info } from "@opencode/schema/config"
import { Model } from "@opencode/schema/model"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { testEffect } from "./lib/effect"
import { agentHost, host } from "./plugin/host"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Agent.node, Bus.node, FSUtil.node, Global.node])))
const decode = Schema.decodeUnknownSync(Info)
const document = (agents: Record<string, unknown>, file = "/config/opencode.json") =>
  new Document({ type: "document", path: AbsolutePath.make(file), info: decode({ agents }) })
const ref = (input: string) => Model.Ref.parse(input)
const one = { alias: "one", model: "test/child" }
const two = { alias: "two", model: "test/override#fast" }

const load = (entries: Document[]) =>
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
      Effect.provide(Config.testLayer(entries)),
    )
    return yield* agents.get(Agent.ID.make("worker"))
  })

describe("model_profiles configuration", () => {
  test("validates aliases and budgets", () => {
    expect(
      decode({ agents: { worker: { model_profiles: [one, two], task_budget: 25 } } }).agents?.worker,
    ).toMatchObject({
      model_profiles: [
        { alias: "one", model: { providerID: "test", model: "child" } },
        { alias: "two", model: { providerID: "test", model: "override", variant: "fast" } },
      ],
      task_budget: 25,
    })
    for (const bad of [
      { model_profiles: [] },
      { model_profiles: [{ ...one, alias: "One" }] },
      { model_profiles: [{ ...one, alias: "1st" }] },
      { model_profiles: [{ ...one, alias: "a".repeat(33) }] },
      { task_budget: -1 },
      { task_budget: 1.5 },
    ])
      expect(() => decode({ agents: { worker: bad } })).toThrow()
    expect(decode({ agents: { worker: { model_profiles: [{ ...one, alias: "gpt-6.1-sol" }] } } })).toBeDefined()
  })

  it.effect("sets profiles, the first profile's model and the budget", () =>
    Effect.gen(function* () {
      const agent = yield* load([
        document({ worker: { mode: "subagent", model_profiles: [one, two], task_budget: 3 } }),
      ])
      expect(agent?.modelProfiles).toEqual([
        { alias: "one", model: ref("test/child") },
        { alias: "two", model: ref("test/override#fast") },
      ])
      expect(agent?.model).toEqual(ref("test/child"))
      expect(agent?.taskBudget).toBe(3)
    }),
  )

  for (const [name, entries] of [
    [
      "scalar first",
      () => [document({ worker: { model: "test/other" } }), document({ worker: { model_profiles: [two] } }, "/b.json")],
    ],
    [
      "profiles first",
      () => [document({ worker: { model_profiles: [two] } }), document({ worker: { model: "test/other" } }, "/b.json")],
    ],
    ["same document", () => [document({ worker: { model: "test/other", model_profiles: [two] } })]],
  ] as const)
    it.effect(`profiles win over a scalar model: ${name}`, () =>
      Effect.gen(function* () {
        const agent = yield* load(entries())
        expect(agent?.model).toEqual(ref("test/override#fast"))
        expect(agent?.modelProfiles?.map((profile) => profile.alias)).toEqual(["two"])
        expect(AcfDelegationConfig.conflicts(entries()).map((conflict) => conflict.agent)).toEqual(["worker"])
      }),
    )

  it.effect("a repeated alias keeps its first occurrence and is reported", () =>
    Effect.gen(function* () {
      const entries = [document({ worker: { model_profiles: [one, two, { ...two, alias: "one" }] } })]
      const agent = yield* load(entries)
      expect(agent?.modelProfiles).toEqual([
        { alias: "one", model: ref("test/child") },
        { alias: "two", model: ref("test/override#fast") },
      ])
      expect(AcfDelegationConfig.conflicts(entries)).toEqual([
        { kind: "alias", source: AbsolutePath.make("/config/opencode.json"), agent: "worker", alias: "one" },
      ])
    }),
  )

  it.effect("a scalar model alone is upstream behaviour and no conflict (control)", () =>
    Effect.gen(function* () {
      const plain = [document({ worker: { model: "test/other" } })]
      expect((yield* load(plain))?.model).toEqual(ref("test/other"))
      expect((yield* Agent.Service.use((agents) => agents.get(Agent.ID.make("worker"))))?.modelProfiles).toBeUndefined()
      expect(AcfDelegationConfig.conflicts(plain)).toEqual([])
    }),
  )

  it.effect("a later declaration replaces the whole list", () =>
    Effect.gen(function* () {
      const agent = yield* load([
        document({ worker: { model_profiles: [one, two] } }),
        document({ worker: { model_profiles: [two] } }, "/b.json"),
      ])
      expect(agent?.modelProfiles?.map((profile) => profile.alias)).toEqual(["two"])
      expect(agent?.model).toEqual(ref("test/override#fast"))
    }),
  )
})
