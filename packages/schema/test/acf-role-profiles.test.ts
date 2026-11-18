import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { Agent } from "../src/agent.js"
import { ConfigAgent } from "../src/config/agent.js"
import { ConfigExperimental } from "../src/config/experimental.js"

describe("CP-ocp-102 configuration schema", () => {
  test("supersession field schemas accept only nonempty trimmed text without transforming it", () => {
    const pointer = Schema.decodeUnknownSync(ConfigAgent.Superseded)
    const retired = Schema.decodeUnknownSync(ConfigAgent.Unavailable)
    for (const value of ["", " ", "\t\n", " padded "]) {
      expect(() => pointer({ superseded_by: value })).toThrow()
      expect(() => retired({ unavailable: value })).toThrow()
    }
    const target = { superseded_by: "principal#opus-5-5" }
    const reason = { unavailable: "This model is no longer available." }
    expect(pointer(target)).toEqual(target)
    expect(retired(reason)).toEqual(reason)
  })

  test("keeps model permissions separate from the agent rules and preserves array order", () => {
    const base = [{ action: "*", resource: "*", effect: "allow" as const }]
    const rules = [
      { action: "courtlistener_*", resource: "*", effect: "deny" as const },
      { action: "courtlistener_search", resource: "approved", effect: "ask" as const },
    ]
    const input = {
      permissions: base,
      model_permissions: { "opencode-go/glm-5.3-flash": rules },
    }
    const result = Schema.decodeUnknownSync(ConfigAgent.Info)(input)
    expect(result.permissions).toEqual(base)
    expect(result.model_permissions).toEqual({ "opencode-go/glm-5.3-flash": rules })
    expect(input.permissions).toEqual(base)
    expect(Schema.encodeSync(ConfigAgent.Info)(result)).toEqual(input)
  })

  test("keeps an empty declaration distinguishable for flag-off validation", () => {
    const result = Schema.decodeUnknownSync(ConfigAgent.Info)({ model_permissions: {} })
    expect(result.model_permissions).toEqual({})
    expect(Object.hasOwn(result, "model_permissions")).toBe(true)
  })

  test("the native Agent.Info map uses the same rules without changing defaults", () => {
    const original = Agent.Info.default(Agent.ID.make("associate"))
    expect(Object.hasOwn(original, "modelPermissions")).toBe(false)
    const map = { "provider/model": [{ action: "edit", resource: "*", effect: "deny" as const }] }
    const result = Schema.decodeUnknownSync(Agent.Info)({ ...original, modelPermissions: map })
    expect(result.permissions).toEqual(original.permissions)
    expect(result.modelPermissions).toEqual(map)
    expect(Object.hasOwn(original, "modelPermissions")).toBe(false)
  })

  test("rejects invalid rule effects rather than inventing a permission", () => {
    expect(() =>
      Schema.decodeUnknownSync(ConfigAgent.Info)({
        model_permissions: { "provider/model": [{ action: "edit", resource: "*", effect: "ignore" }] },
      }),
    ).toThrow()
  })

  test("the role flag is optional and accepts only a boolean", () => {
    const decode = Schema.decodeUnknownSync(ConfigExperimental.Info)
    expect(Object.hasOwn(decode({}), "acf_role_profiles")).toBe(false)
    expect(decode({ acf_role_profiles: false }).acf_role_profiles).toBe(false)
    expect(decode({ acf_role_profiles: true }).acf_role_profiles).toBe(true)
    expect(() => decode({ acf_role_profiles: "true" })).toThrow()
  })

  test("the catalog feature signal is optional and only represents enabled", () => {
    const original = Agent.Info.default(Agent.ID.make("partner"))
    const decode = Schema.decodeUnknownSync(Agent.Info)
    expect(Object.hasOwn(decode(original), "roleProfiles")).toBe(false)
    expect(decode({ ...original, roleProfiles: true }).roleProfiles).toBe(true)
    expect(() => decode({ ...original, roleProfiles: false })).toThrow()
    expect(Object.hasOwn(Schema.decodeUnknownSync(ConfigAgent.Info)({}), "roleProfiles")).toBe(false)
  })

  test("a resolution snapshot carries a canonical target/profile or a visible per-ID reason", () => {
    const original = Agent.Info.default(Agent.ID.make("principal"))
    const reason = "Cannot resume this session: its Gemini model is no longer available. Start a new session."
    const map = {
      "principal-opus": { agent: Agent.ID.make("principal"), profile: "opus-5-5" },
      "principal-gemini": { reason },
    }
    const result = Schema.decodeUnknownSync(Agent.Info)({ ...original, roleProfiles: true, agentResolution: map })
    expect(result.id).toBe(original.id)
    expect(result.agentResolution).toEqual(map)
    expect(Schema.encodeSync(Agent.Info)(result).agentResolution).toEqual(map)
    expect(Object.hasOwn(original, "agentResolution")).toBe(false)
  })

  test("an ordinary native Info still encodes without any resolution field", () => {
    const original = Agent.Info.default(Agent.ID.make("build"))
    expect(Schema.encodeSync(Agent.Info)(Schema.decodeUnknownSync(Agent.Info)(original))).toEqual(original)
    expect(Object.hasOwn(original, "agentResolution")).toBe(false)
  })

  test("the resolution contract refuses incomplete targets and non-string reasons", () => {
    const decode = Schema.decodeUnknownSync(Agent.ResolutionMap)
    expect(() => decode({ old: { agent: "principal" } })).toThrow()
    expect(() => decode({ old: { reason: false } })).toThrow()
    expect(() => decode({ old: {} })).toThrow()
  })
})
