import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { AcfAgentIdentity } from "../src/acf-agent-identity.js"
import { Agent } from "../src/agent.js"
import { Model } from "../src/model.js"
import { Project } from "../src/project.js"
import { SessionID } from "../src/session-id.js"
import { SessionMessage } from "../src/session-message.js"

const ref = Model.Ref.parse
const profiles = [
  { alias: "opus", model: ref("anthropic/opus-5-5#xhigh") },
  { alias: "sol", model: ref("openai/gpt-6.1-sol#max") },
]
const identity: AcfAgentIdentity.Info = {
  sessionID: SessionID.make("ses_identity"),
  projectID: Project.ID.make("project-id"),
  projectLabel: "opencode-pr",
  agentID: Agent.ID.make("partner"),
  selectedModel: ref("openai/gpt-6.1-sol#max"),
  profile: { state: "known", alias: "sol" },
  served: { state: "unknown" },
  scope: "selection",
}

describe("AcfAgentIdentity.profile", () => {
  test("matches the selected provider/model, not the first entry, effort, or a provider look-alike", () => {
    for (const selection of ["openai/gpt-6.1-sol", "openai/gpt-6.1-sol#low", "openai/gpt-6.1-sol#default"])
      expect(AcfAgentIdentity.profile(profiles, ref(selection))).toEqual({ state: "known", alias: "sol" })
    expect(AcfAgentIdentity.profile(profiles, ref("other/gpt-6.1-sol"))).toEqual({
      state: "unknown",
      reason: "unlisted",
    })
    expect(AcfAgentIdentity.profile(profiles, ref("openai/gpt-6-astra"))).toEqual({
      state: "unknown",
      reason: "unlisted",
    })
  })

  test("distinguishes no declarations from unavailable selection", () => {
    expect(AcfAgentIdentity.profile(undefined)).toEqual({ state: "none" })
    expect(AcfAgentIdentity.profile([])).toEqual({ state: "none" })
    expect(AcfAgentIdentity.profile(profiles)).toEqual({ state: "unknown", reason: "selection-unavailable" })
  })

  test("alias changes follow the current list and whole-list removal is genuinely unprofiled", () => {
    expect(AcfAgentIdentity.profile([{ ...profiles[1], alias: "renamed" }], profiles[1].model)).toEqual({
      state: "known",
      alias: "renamed",
    })
    expect(AcfAgentIdentity.profile([profiles[0]], profiles[1].model)).toEqual({ state: "unknown", reason: "unlisted" })
    expect(AcfAgentIdentity.profile([], profiles[1].model)).toEqual({ state: "none" })
  })

  test("diagnoses colliding provider/model keys without dropping unrelated entries or choosing a variant", () => {
    const entries = Object.freeze([...profiles, { alias: "opus-low", model: ref("anthropic/opus-5-5#low") }])
    expect(AcfAgentIdentity.collisions(entries)).toEqual([{ key: "anthropic/opus-5-5", aliases: ["opus", "opus-low"] }])
    expect(AcfAgentIdentity.profile(entries, profiles[0].model)).toEqual({ state: "unknown", reason: "ambiguous" })
    expect(AcfAgentIdentity.profile(entries, profiles[1].model)).toEqual({ state: "known", alias: "sol" })
    expect(entries).toHaveLength(3)
    expect(AcfAgentIdentity.collisions(profiles)).toEqual([])
  })

  test("explicit and saved effort win over the unique profile's choice default", () => {
    const omitted = ref("openai/gpt-6.1-sol")
    expect(AcfAgentIdentity.preferred(profiles, omitted)).toEqual(profiles[1].model)
    const explicit = ref("openai/gpt-6.1-sol#default")
    expect(AcfAgentIdentity.preferred(profiles, explicit, Model.VariantID.make("low"))).toBe(explicit)
    expect(AcfAgentIdentity.preferred(profiles, omitted, Model.VariantID.make("low"))).toEqual(
      ref("openai/gpt-6.1-sol#low"),
    )
    const ambiguous = [...profiles, { alias: "sol-low", model: ref("openai/gpt-6.1-sol#low") }]
    expect(AcfAgentIdentity.preferred(ambiguous, omitted)).toBe(omitted)
    const unlisted = ref("openai/other")
    expect(AcfAgentIdentity.preferred(profiles, unlisted)).toBe(unlisted)
  })
})

describe("AcfAgentIdentity.Info", () => {
  test("portable optional fields omit undefined and never add a root/ancestry field", () => {
    const value = { ...identity, selectedModel: undefined, agentLabel: undefined, parentID: undefined }
    const encoded = Schema.encodeSync(AcfAgentIdentity.Info)(value)
    expect(Object.hasOwn(encoded, "selectedModel")).toBe(false)
    expect(Object.hasOwn(encoded, "agentLabel")).toBe(false)
    expect(Object.hasOwn(encoded, "parentID")).toBe(false)
    expect(Object.hasOwn(AcfAgentIdentity.Info.fields, "root")).toBe(false)
    expect(Schema.decodeUnknownSync(AcfAgentIdentity.Info)(encoded)).toEqual(value)
  })

  test("preserves immediate native parentage and all catalog-unavailable reasons", () => {
    for (const reason of ["catalog-unavailable", "selection-unavailable", "unlisted", "ambiguous"] as const) {
      const value = {
        ...identity,
        parentID: SessionID.make("ses_parent"),
        profile: { state: "unknown" as const, reason },
      }
      expect(Schema.decodeUnknownSync(AcfAgentIdentity.Info)(Schema.encodeSync(AcfAgentIdentity.Info)(value))).toEqual(
        value,
      )
    }
  })
})

describe("AcfAgentIdentity.format", () => {
  test("compact formatting uses the same native form without any session or project identifier", () => {
    expect(AcfAgentIdentity.compact("partner", profiles[1].model)).toBe("partner:gpt-6.1-sol")
    expect(AcfAgentIdentity.compact("partner")).toBe("partner")
    expect(AcfAgentIdentity.compact("partner", profiles[1].model, { provider: true })).toBe(
      "partner:openai/gpt-6.1-sol",
    )
    expect(AcfAgentIdentity.format(identity, "selection", { compact: true })).toBe(
      AcfAgentIdentity.compact("partner", profiles[1].model),
    )
  })
  test("current selection and frozen authorship are separate, without alias/effort abbreviations", () => {
    const value: AcfAgentIdentity.Info = {
      ...identity,
      served: { state: "known", model: profiles[0].model, assistantMessageID: SessionMessage.ID.make("msg_issuer") },
    }
    expect(AcfAgentIdentity.format(value, "selection")).toBe("partner:gpt-6.1-sol@opencode-pr:ses_identity")
    expect(AcfAgentIdentity.format(value, "attempt")).toBe("partner:opus-5-5@opencode-pr:ses_identity")
    expect(AcfAgentIdentity.format(value, "attempt", { provider: true, compact: true })).toBe(
      "partner:anthropic/opus-5-5",
    )
  })

  test("unknown model is omitted, not replaced with selection or a fake model component", () => {
    expect(AcfAgentIdentity.format(identity, "attempt")).toBe("partner@opencode-pr:ses_identity")
    expect(AcfAgentIdentity.format({ ...identity, selectedModel: undefined }, "selection")).toBe(
      "partner@opencode-pr:ses_identity",
    )
    expect(AcfAgentIdentity.format({ ...identity, agentID: undefined }, "selection")).toBeUndefined()
  })

  test("display names are presentation only and configured model IDs remain verbatim", () => {
    const value = {
      ...identity,
      agentLabel: Agent.Name.make("Partner"),
      selectedModel: ref("google/antigravity-gemini-4-argon-high#high"),
    }
    expect(AcfAgentIdentity.format(value, "selection", { compact: true })).toBe(
      "Partner:antigravity-gemini-4-argon-high",
    )
    expect(AcfAgentIdentity.resource(Agent.ID.make("partner"), "sol")).toBe("partner#sol")
  })
})

describe("AcfAgentIdentity.resource", () => {
  test("ordinary names stay byte-identical and literal separators/wildcards cannot become syntax", () => {
    expect(AcfAgentIdentity.resource(Agent.ID.make("principal"), "opus-5-5")).toBe("principal#opus-5-5")
    expect(AcfAgentIdentity.resource(Agent.ID.make("principal#opus"))).toBe("principal%23opus")
    expect(AcfAgentIdentity.resource(Agent.ID.make("a/b%*?!'()"), "x#y")).toBe("a%2Fb%25%2A%3F%21%27%28%29#x%23y")
    expect(AcfAgentIdentity.resource(Agent.ID.make("é_~.-"))).toBe("%C3%A9_~.-")
    expect(AcfAgentIdentity.resource(Agent.ID.make("a#b"))).not.toBe(AcfAgentIdentity.resource(Agent.ID.make("a"), "b"))
  })
})
