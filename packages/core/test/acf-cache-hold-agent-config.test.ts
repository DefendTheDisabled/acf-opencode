// ACF: CP-ocp-116. The per-agent `cache_hold` setting through the real normalizer, the real agent configuration
// plugin, and the legacy v1 `agent` block's migration.
import { describe, expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { ConfigNormalize } from "@opencode/core/config/normalize"
import { ConfigAgentPlugin } from "@opencode/core/config/plugin/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { AbsolutePath } from "@opencode/core/schema"
import { ConfigAgentV1 } from "@opencode/core/v1/config/agent"
import { ConfigMigrateV1 } from "@opencode/core/v1/config/migrate"
import { Document, Info } from "@opencode/schema/config"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { testEffect } from "./lib/effect"
import { agentHost, host } from "./plugin/host"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Agent.node, Bus.node, FSUtil.node, Global.node])))
const decode = Schema.decodeUnknownSync(Info)
const setting = (value: unknown) => {
  const agent = decode({ agents: { worker: value } }).agents?.worker
  return agent !== undefined && "cache_hold" in agent ? agent.cache_hold : undefined
}
const document = (agents: Record<string, unknown>, file = "/config/opencode.json") =>
  new Document({ type: "document", path: AbsolutePath.make(file), info: decode({ agents }) })
const load = (entries: Document[]) =>
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
      Effect.provide(Config.testLayer(entries)),
    )
    return {
      worker: yield* agents.get(Agent.ID.make("worker")),
      plain: yield* agents.get(Agent.ID.make("plain")),
    }
  })

describe("agent cache_hold configuration", () => {
  test("decodes true and false; an invalid value reads as false and the normalizer reports it", () => {
    expect(setting({ cache_hold: true })).toBe(true)
    expect(setting({ cache_hold: false })).toBe(false)
    expect(setting({})).toBeUndefined()
    for (const bad of ["yes", 1, null, { enabled: true }]) {
      expect(setting({ cache_hold: bad })).toBe(false)
      const normalized = ConfigNormalize.normalize({ agents: { worker: { cache_hold: bad } } })
      expect(normalized.type).toBe("normalized")
      if (normalized.type !== "normalized") continue
      expect(normalized.diagnostics.map((item) => item.path.join("."))).toContain("agents.worker.cache_hold")
    }
    // A valid value is no diagnostic (control).
    const valid = ConfigNormalize.normalize({ agents: { worker: { cache_hold: true } } })
    expect(valid.type === "normalized" ? valid.diagnostics : undefined).toEqual([])
  })

  it.effect("sets Agent.Info.cacheHold when configured and leaves it absent when unset", () =>
    Effect.gen(function* () {
      const loaded = yield* load([
        document({ worker: { mode: "subagent", cache_hold: true }, plain: { mode: "subagent" } }),
      ])
      expect(loaded.worker?.cacheHold).toBe(true)
      expect(loaded.plain !== undefined && "cacheHold" in loaded.plain).toBe(false)
    }),
  )

  it.effect("a later document's false overrides an earlier true", () =>
    Effect.gen(function* () {
      const loaded = yield* load([
        document({ worker: { cache_hold: true } }),
        document({ worker: { cache_hold: false } }, "/b.json"),
      ])
      expect(loaded.worker?.cacheHold).toBe(false)
    }),
  )

  test("the legacy v1 agent block maps cache_hold to the field, not into request options", () => {
    const legacy = Schema.decodeUnknownSync(ConfigAgentV1.Info)({ cache_hold: true, temperature: 0.2, custom: 1 })
    const migrated = ConfigMigrateV1.migrateAgent(legacy)
    expect(migrated.cache_hold).toBe(true)
    expect(migrated.request?.body).toEqual({ custom: 1, temperature: 0.2 })
    expect(JSON.stringify(migrated.request ?? {})).not.toContain("cache_hold")
    // Unset stays unset (control); an invalid legacy value reads as false.
    expect(ConfigMigrateV1.migrateAgent(Schema.decodeUnknownSync(ConfigAgentV1.Info)({})).cache_hold).toBeUndefined()
    expect(
      ConfigMigrateV1.migrateAgent(Schema.decodeUnknownSync(ConfigAgentV1.Info)({ cache_hold: "yes" })).cache_hold,
    ).toBe(false)
  })
})
