import { expect, test } from "bun:test"
import { resolveSavedAgent, roleProfiles } from "../src/saved-agent"
import { agentIdentityLabel, preferredModel, profileAnnotation, sessionAgentLabel } from "../src/profile-selection"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"

const catalog = [
  { id: "build", mode: "primary", hidden: false, roleProfiles: true as const },
  { id: "old", mode: "subagent", hidden: true, roleProfiles: true as const },
]

test("catalog signal preserves every saved ID and launch defaults are not session choices", () => {
  expect(roleProfiles(catalog)).toBe(true)
  expect(resolveSavedAgent({ catalog, session: { agent: "old", parentID: "parent" }, launchDefault: "build" })).toEqual(
    { state: "ready", id: "old", agent: catalog[1] },
  )
  expect(resolveSavedAgent({ catalog, session: { agent: "old" }, choice: "build" })).toEqual({
    state: "ready",
    id: "build",
    agent: catalog[0],
  })
  expect(resolveSavedAgent({ catalog, session: { agent: "old" }, choice: "retired" })).toEqual({
    state: "blocked",
    id: "retired",
    reason: "agent-not-found",
  })
  expect(resolveSavedAgent({ catalog, session: { agent: "retired" } })).toEqual({
    state: "blocked",
    id: "retired",
    reason: "agent-not-found",
  })
  expect(resolveSavedAgent({ catalog: undefined, session: { agent: "old" } })).toEqual({
    state: "native",
  })
})

test("without the signal preserve CP104 on/unknown config, hidden/child/launch and native controls", () => {
  const native = catalog.map(({ roleProfiles, ...agent }) => agent)
  const visible = [{ ...native[1], hidden: false }]
  expect(roleProfiles(native)).toBe(false)
  expect(roleProfiles(undefined)).toBe(false)
  expect(resolveSavedAgent({ catalog: undefined, session: { agent: "old" }, choice: "build" })).toEqual({
    state: "native",
  })
  expect(resolveSavedAgent({ catalog: undefined, session: undefined })).toEqual({ state: "native" })
  expect(resolveSavedAgent({ catalog: native, session: { agent: "old" } })).toEqual({ state: "native" })
  expect(resolveSavedAgent({ catalog: visible, session: { agent: "old" } }).state).toBe("ready")
  expect(resolveSavedAgent({ catalog: visible, session: { agent: "old" }, interlink: false }).state).toBe("native")
  expect(resolveSavedAgent({ catalog: visible, session: { agent: "old", parentID: "parent" } }).state).toBe("native")
  expect(resolveSavedAgent({ catalog: visible, session: { agent: "old" }, launchDefault: "build" }).state).toBe(
    "native",
  )
  expect(resolveSavedAgent({ catalog: native, session: undefined }).state).toBe("native")
})

const model = { providerID: "provider", id: "second" }
const profiled = {
  roleProfiles: true as const,
  modelProfiles: [
    {
      alias: "second",
      model: {
        providerID: Provider.ID.make("provider"),
        id: Model.ID.make("second"),
        variant: Model.VariantID.make("high"),
      },
    },
  ] satisfies readonly Agent.ModelProfile[],
}

test("shared effort defaults preserve explicit default/saved preference and refuse unsupported/ambiguous defaults", () => {
  expect(preferredModel(profiled, model, { variants: ["low", "high"] }).variant).toBe("high")
  expect(preferredModel(profiled, model, { saved: "default", variants: ["low", "high"] }).variant).toBe("default")
  expect(
    preferredModel(profiled, { ...model, variant: "default" }, { saved: "low", variants: ["low", "high"] }).variant,
  ).toBe("default")
  expect(preferredModel(profiled, model, { saved: "low", variants: ["low", "high"] }).variant).toBe("low")
  expect(() => preferredModel(profiled, model, { variants: ["low"] })).toThrow("does not support effort")
  const ambiguous = {
    ...profiled,
    modelProfiles: [...profiled.modelProfiles, { ...profiled.modelProfiles[0], alias: "duplicate" }],
  }
  expect(() => preferredModel(ambiguous, model, { variants: ["high"] })).toThrow("Ambiguous model profile")
  expect(() => preferredModel(ambiguous, model, { fallback: "high", variants: ["low", "high"] })).toThrow(
    "Ambiguous model profile",
  )
  expect(preferredModel(ambiguous, model, { saved: "low", fallback: "high", variants: ["low", "high"] }).variant).toBe(
    "low",
  )
  expect(profileAnnotation(ambiguous, model)).toBe("ambiguous profile")
  expect(preferredModel(ambiguous, { ...model, variant: "high" }, { variants: ["high"] }).variant).toBe("high")
  expect(preferredModel({ modelProfiles: profiled.modelProfiles }, model)).toEqual(model)
})

test("one formatter keeps configured IDs/session addresses and profile annotation does not rename the model", () => {
  const selected = { providerID: "provider", id: "configured-model-long-id", variant: "high" }
  expect(agentIdentityLabel({ agent: "old", model: selected, projectID: "project", sessionID: "ses_saved" })).toBe(
    "old:configured-model-long-id@project:ses_saved",
  )
  expect(
    sessionAgentLabel(
      [{ id: "old", roleProfiles: true }],
      { id: "ses_saved", projectID: "project", agent: "old", model: selected },
      true,
    ),
  ).toBe("old:configured-model-long-id")
  expect(
    sessionAgentLabel([{ id: "old" }], { id: "ses_saved", projectID: "project", agent: "old", model: selected }),
  ).toBeUndefined()
  expect(profileAnnotation(profiled, { ...model, variant: "low" })).toBe("second · high")
})
