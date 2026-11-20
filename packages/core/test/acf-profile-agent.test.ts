import { describe, expect, test } from "bun:test"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Permission } from "@opencode/schema/permission"
import { ProfileAgent } from "@opencode/core/acf/profiles/agent"
import { Wildcard } from "@opencode/core/util/wildcard"

const ref = Model.Ref.parse
const base: Permission.Ruleset = Object.freeze([
  { action: "*", resource: "*", effect: "deny" },
  { action: "icm_compress", resource: "*", effect: "allow" },
  { action: "read", resource: "agent-specific", effect: "ask" },
])
const definition: ProfileAgent.Definition = {
  ...Agent.Info.default(Agent.ID.make("associate")),
  permissions: base,
  system: 'Common role.\n<acf-model ids="test/m">\nM role.\n</acf-model>\n',
  modelPermissions: Object.freeze({
    "test/m": Object.freeze([{ action: "*", resource: "*", effect: "deny" as const }]),
    "test/n": Object.freeze([{ action: "lookup_*", resource: "one", effect: "ask" as const }]),
  }),
}

describe("ProfileAgent.permissions", () => {
  test("appends the operation model after the entire native prefix, then session rules; no mutation", () => {
    const session: Permission.Ruleset = [{ action: "icm_compress", resource: "*", effect: "allow" }]
    const result = ProfileAgent.permissions(definition, ref("test/m#max"), session)
    expect(result).toEqual([...base, { action: "*", resource: "*", effect: "deny" }, ...session])
    expect(result.slice(0, base.length)).toEqual([...base])
    expect(base).toHaveLength(3)
    expect(definition.modelPermissions?.["test/m"]).toHaveLength(1)
    expect(result).not.toBe(base)
  })

  test("model keys ignore variant but not provider, model id, or wildcard spelling", () => {
    expect(ProfileAgent.permissions(definition, ref("test/m#low"))).toEqual(
      ProfileAgent.permissions(definition, ref("test/m#high")),
    )
    expect(ProfileAgent.permissions(definition, ref("other/m"))).toBe(base)
    expect(ProfileAgent.permissions(definition, ref("test/other"))).toBe(base)
    const literal = {
      ...definition,
      modelPermissions: { "test/*": [{ action: "read", resource: "*", effect: "allow" as const }] },
    }
    expect(ProfileAgent.permissions(literal, ref("test/m"))).toBe(base)
  })

  test("a model-local literal leaves every other model's owner-default prefix in place", () => {
    const local = {
      ...definition,
      modelPermissions: { "test/m": [{ action: "icm_compress", resource: "*", effect: "deny" as const }] },
    }
    expect(ProfileAgent.permissions(local, ref("test/m"))).toEqual([
      ...base,
      { action: "icm_compress", resource: "*", effect: "deny" },
    ])
    expect(ProfileAgent.permissions(local, ref("test/n"))).toBe(base)
    expect(ProfileAgent.permissions(local, ref("test/n"))[1]).toEqual({
      action: "icm_compress",
      resource: "*",
      effect: "allow",
    })
  })

  test("no model rules is an identity projection, and full allow/ask/deny rules are retained", () => {
    expect(ProfileAgent.permissions({ permissions: base }, ref("test/m"))).toBe(base)
    const full: Permission.Ruleset = [
      { action: "read", resource: "*", effect: "allow" },
      { action: "write", resource: "*", effect: "ask" },
      { action: "execute", resource: "*", effect: "deny" },
    ]
    expect(
      ProfileAgent.permissions({ permissions: base, modelPermissions: { "test/m": full } }, ref("test/m")),
    ).toEqual([...base, ...full])
  })
})

describe("ProfileAgent.needsModelRules", () => {
  test("only requested action matters, not map presence, selected key, resource, or rule effect", () => {
    const agent = {
      modelPermissions: {
        "test/unselected": [{ action: "lookup_*", resource: "one", effect: "allow" as const }],
      },
    }
    expect(ProfileAgent.needsModelRules(agent, "read")).toBe(false)
    expect(ProfileAgent.needsModelRules(agent, "lookup_search")).toBe(true)
    expect(ProfileAgent.needsModelRules({}, "lookup_search")).toBe(false)
    expect(ProfileAgent.needsModelRules(agent, "LOOKUP_SEARCH")).toBe(Wildcard.match("LOOKUP_SEARCH", "lookup_*"))
  })
})

describe("ProfileAgent.resolve", () => {
  test("resolves each model from unfiltered definition rather than filtering a previous model twice", () => {
    const m = ProfileAgent.resolve(definition, ref("test/m"))
    const n = ProfileAgent.resolve(definition, ref("test/n"))
    expect(m.agent.system).toBe("Common role.\nM role.\n")
    expect(n.agent.system).toBe("Common role.\n")
    expect(m.agent.permissions).toEqual(ProfileAgent.permissions(definition, ref("test/m")))
    expect(n.agent.permissions).toEqual(ProfileAgent.permissions(definition, ref("test/n")))
    expect(definition.system).toContain("<acf-model")
    expect(definition.permissions).toBe(base)
  })

  test("native no-system/untagged definitions preserve their exact object and bytes", () => {
    for (const system of [undefined, "", " \t\r\n", "ordinary role"]) {
      const native = { ...Agent.Info.default(Agent.ID.make("native")), system }
      expect(ProfileAgent.resolve(native, ref("test/m")).agent).toBe(native)
    }
  })

  test("an unqualified model keeps the complete common role, and permission-only views do not parse text", () => {
    expect(ProfileAgent.resolve(definition, undefined).agent.system).toBe("Common role.\n")
    const malformed = { ...definition, system: '<acf-model ids="test/m">\nnot balanced' }
    expect(ProfileAgent.resolve(malformed, ref("test/m"), { permissionsOnly: true }).agent.permissions).toEqual([
      ...base,
      { action: "*", resource: "*", effect: "deny" },
    ])
  })
})

describe("ProfileAgent configuration refusal and derived state", () => {
  test("recognized dependent declarations refuse off; ordinary whitespace, escaped tags and CP-055 lists do not", () => {
    const plain = Agent.Info.default(Agent.ID.make("plain"))
    // ACF: CP-ocp-117. Off here means no configuration declared a role feature (a plugin-made definition can still carry one).
    expect(ProfileAgent.refusal(definition)?.message).toContain(
      "role features are on only when the configuration declares one",
    )
    expect(ProfileAgent.refusal({ ...plain, modelPermissions: {} })).toBeInstanceOf(ProfileAgent.ConfigurationError)
    for (const system of [undefined, "", " \t\r\n", '\\<acf-model ids="test/m">\nordinary text'])
      expect(ProfileAgent.refusal({ ...plain, system })).toBeUndefined()
    expect(ProfileAgent.refusal({ ...plain, modelProfiles: [{ alias: "m", model: ref("test/m") }] })).toBeUndefined()
    expect(ProfileAgent.refusal(definition, { enabled: true })).toBeUndefined()
  })

  test("invalid keys, malformed/all-conditional text and lost source evidence are explicit errors", () => {
    for (const key of ["alias", "test/*", "test/m#high"])
      expect(
        ProfileAgent.refusal({ ...definition, modelPermissions: { [key]: [] } }, { enabled: true })?.message,
      ).toContain("invalid model key")
    for (const system of ['<acf-model ids="test/m">\nonly conditional\n</acf-model>\n', "Common\n</acf-model>\n"])
      expect(ProfileAgent.refusal({ ...definition, system }, { enabled: true })?.field).toBe("system")
    expect(
      ProfileAgent.refusal(definition, {
        enabled: true,
        lost: [
          {
            agent: "associate",
            field: "model_permissions",
            source: "test.json:agents.associate",
            reason: "decoder rejected entry",
          },
        ],
      })?.message,
    ).toContain("decoder rejected entry")
  })

  test("the catalog signal is derived, absent-off rather than false, and not inferred from profiles", () => {
    const plain = Agent.Info.default(Agent.ID.make("plain"))
    expect(ProfileAgent.publish(plain, false)).toBe(plain)
    expect(Object.hasOwn(ProfileAgent.publish(plain, false), "roleProfiles")).toBe(false)
    expect(ProfileAgent.publish(plain, true).roleProfiles).toBe(true)
    expect(Object.hasOwn(ProfileAgent.publish({ ...plain, roleProfiles: true }, false), "roleProfiles")).toBe(false)
    expect(
      ProfileAgent.publish({ ...plain, modelProfiles: [{ alias: "m", model: ref("test/m") }] }, false).roleProfiles,
    ).toBeUndefined()
  })
})
