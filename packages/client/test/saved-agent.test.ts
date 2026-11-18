import { expect, test } from "bun:test"
import {
  resolveSavedAgent,
  roleProfiles,
  sameSavedAgent,
  savedAgentCommit,
  savedAgentMessage,
} from "../src/saved-agent"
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

const pointers = {
  "partner-gpt": { agent: "partner", profile: "preferred" },
  "associate-gemini": {
    reason: "Cannot resume this session: its Gemini model is no longer available. Start a new session.",
  },
  broken: { agent: "missing", profile: "preferred" },
} as const
const roles = [
  {
    id: "partner",
    hidden: true,
    roleProfiles: true as const,
    agentResolution: pointers,
    modelProfiles: [
      { alias: "first", model: { providerID: "openai", id: "first", variant: "low" } },
      { alias: "preferred", model: { providerID: "openai", id: "gpt-6.2-sol", variant: "max" } },
    ],
  },
]

test("one-hop map resolves a real hidden target and keeps the canonical acknowledgment readable", () => {
  const result = resolveSavedAgent({ catalog: roles, session: { agent: "partner-gpt" } })
  expect(result).toEqual({
    state: "ready",
    id: "partner",
    agent: roles[0],
    requested: "partner-gpt",
    profile: roles[0]!.modelProfiles[1],
  })
  expect(resolveSavedAgent({ catalog: roles, session: { agent: "partner" } })).toMatchObject({
    state: "ready",
    id: "partner",
  })
  expect(sameSavedAgent(roles, "partner-gpt", "partner")).toBe(true)
  expect(sameSavedAgent(undefined, "partner-gpt", "partner")).toBe(false)
  expect(
    sameSavedAgent(
      roles.map((item) => ({ ...item, roleProfiles: undefined })),
      "partner-gpt",
      "partner",
    ),
  ).toBe(false)
})

test("unmapped/omitted hidden IDs, broken targets and ambiguous alias declarations never fall to the first row", () => {
  for (const id of ["missing", "old-hidden-not-in-this-catalog", "partner-gpt-guess", "broken"]) {
    expect(resolveSavedAgent({ catalog: roles, session: { agent: id } })).toMatchObject({ state: "blocked", id })
  }
  const ambiguous = [{ ...roles[0]!, modelProfiles: [...roles[0]!.modelProfiles, roles[0]!.modelProfiles[1]!] }]
  expect(resolveSavedAgent({ catalog: ambiguous, session: { agent: "partner-gpt" } })).toMatchObject({
    state: "blocked",
    id: "partner-gpt",
  })
  const chain = [
    { ...roles[0]!, agentResolution: { ...pointers, partner: { agent: "partner", profile: "preferred" } } },
  ]
  expect(resolveSavedAgent({ catalog: chain, session: { agent: "partner-gpt" } }).state).toBe("blocked")
  expect(resolveSavedAgent({ catalog: roles, session: { agent: "broken" }, choice: "partner" })).toMatchObject({
    state: "ready",
    id: "partner",
  })
  expect(
    resolveSavedAgent({
      catalog: roles.map((item) => ({ ...item, roleProfiles: undefined })),
      session: { agent: "partner-gpt" },
      interlink: false,
    }),
  ).toEqual({ state: "native" })
})

test("published retirement text is the whole body, and a valid picker escapes the saved failure", () => {
  const result = resolveSavedAgent({ catalog: roles, session: { agent: "associate-gemini" } })
  if (result.state !== "blocked") throw new Error("Expected the retired ID to be blocked")
  expect(savedAgentMessage(result)).toBe(pointers["associate-gemini"].reason)
  const plan = savedAgentCommit({ catalog: roles, session: { agent: "associate-gemini" }, agent: "partner" })
  expect(plan.commit.agent).toBe(true)
  expect(plan.implicit).toBe(false)
})

test.each([
  { providerID: "openai", id: "gpt-6.1-sol", variant: "max" },
  { providerID: "other", id: "available-unlisted", variant: "nondefault" },
])("implicit supersession keeps every durable full model and effort: %j", (stored) => {
  const plan = savedAgentCommit({
    catalog: roles,
    session: { agent: "partner-gpt", model: stored },
    agent: "partner",
    model: roles[0]!.modelProfiles[1]!.model,
  })
  expect(plan.model).toEqual(stored)
  expect(plan.sameAgent).toBe(true)
  expect(plan.implicit).toBe(true)
  expect(plan.commit).toEqual({ agent: false, model: false })
})

test("native preference fill is a model-only action on the exact durable ref, not picker intent", () => {
  const stored = { providerID: "openai", id: "gpt-6.1-sol" }
  const nativeFill = { ...stored, variant: "high" }
  const plan = savedAgentCommit({
    catalog: roles,
    session: { agent: "partner-gpt", model: stored },
    agent: "partner",
    model: roles[0]!.modelProfiles[1]!.model,
    modelChoice: false,
    nativeFill,
  })
  expect(plan.model).toEqual(nativeFill)
  expect(plan.implicit).toBe(true)
  expect(plan.commit).toEqual({ agent: false, model: true })
  const explicit = { providerID: "openai", id: "gpt-6.2-sol", variant: "max" }
  expect(
    savedAgentCommit({
      catalog: roles,
      session: { agent: "partner-gpt", model: stored },
      agent: "partner",
      model: explicit,
      modelChoice: true,
      nativeFill,
    }).model,
  ).toEqual(explicit)
  const absent = savedAgentCommit({ catalog: roles, session: { agent: "partner-gpt" }, agent: "partner", nativeFill })
  expect(absent.model).toEqual(roles[0]!.modelProfiles[1]!.model)
  expect(absent.commit).toEqual({ agent: false, model: false })
})

test.each([
  {
    name: "stored effort wins",
    stored: { providerID: "openai", id: "gpt-6.1-sol", variant: "low" },
    fill: { providerID: "openai", id: "gpt-6.1-sol", variant: "high" },
  },
  {
    name: "stored native default is present effort",
    stored: { providerID: "openai", id: "gpt-6.1-sol", variant: "default" },
    fill: { providerID: "openai", id: "gpt-6.1-sol", variant: "high" },
  },
  {
    name: "different model is not native fill",
    stored: { providerID: "openai", id: "gpt-6.1-sol" },
    fill: { providerID: "openai", id: "gpt-6.2-sol", variant: "max" },
  },
  {
    name: "different provider is not native fill",
    stored: { providerID: "openai", id: "gpt-6.1-sol" },
    fill: { providerID: "other", id: "gpt-6.1-sol", variant: "high" },
  },
  {
    name: "absent filled effort is not a fill",
    stored: { providerID: "openai", id: "gpt-6.1-sol" },
    fill: { providerID: "openai", id: "gpt-6.1-sol" },
  },
  {
    name: "derived view is not native provenance",
    stored: { providerID: "openai", id: "gpt-6.1-sol" },
    fill: undefined,
  },
])("native-fill confusable control: $name", (row) => {
  const plan = savedAgentCommit({
    catalog: roles,
    session: { agent: "partner-gpt", model: row.stored },
    agent: "partner",
    model: { providerID: "openai", id: "gpt-6.1-sol", variant: "high" },
    nativeFill: row.fill,
  })
  expect(plan.model).toEqual(row.stored)
  expect(plan.commit).toEqual({ agent: false, model: false })
})

test.each([
  {
    name: "same full ref",
    stored: { providerID: "openai", id: "gpt-6.1-sol", variant: "high" },
    chosen: { providerID: "openai", id: "gpt-6.1-sol", variant: "high" },
    active: false,
  },
  {
    name: "native missing effort equals explicit default",
    stored: { providerID: "openai", id: "gpt-6.1-sol" },
    chosen: { providerID: "openai", id: "gpt-6.1-sol", variant: "default" },
    active: false,
  },
  {
    name: "native default equals missing picker effort",
    stored: { providerID: "openai", id: "gpt-6.1-sol", variant: "default" },
    chosen: { providerID: "openai", id: "gpt-6.1-sol" },
    active: false,
  },
  {
    name: "real effort change",
    stored: { providerID: "openai", id: "gpt-6.1-sol" },
    chosen: { providerID: "openai", id: "gpt-6.1-sol", variant: "high" },
    active: true,
  },
  {
    name: "real provider change",
    stored: { providerID: "openai", id: "gpt-6.1-sol", variant: "high" },
    chosen: { providerID: "other", id: "gpt-6.1-sol", variant: "high" },
    active: true,
  },
  {
    name: "real model change",
    stored: { providerID: "openai", id: "gpt-6.1-sol", variant: "high" },
    chosen: { providerID: "openai", id: "gpt-6.2-sol", variant: "max" },
    active: true,
  },
])("a model choice ends only when its native effect is already satisfied: $name", (row) => {
  const plan = savedAgentCommit({
    catalog: roles,
    session: { agent: "partner-gpt", model: row.stored },
    agent: "partner",
    model: row.chosen,
    modelChoice: true,
  })
  expect(plan.modelChoice).toBe(row.active)
  expect(plan.model).toEqual(row.active ? row.chosen : row.stored)
  expect(plan.commit).toEqual({ agent: false, model: row.active })
})

test("equal durable model does not end a different explicit agent draft's model intent", () => {
  const stored = { providerID: "openai", id: "gpt-6.1-sol", variant: "high" }
  const plan = savedAgentCommit({
    catalog: [...roles, { ...roles[0]!, id: "other" }],
    session: { agent: "partner-gpt", model: stored },
    agent: "other",
    model: stored,
    modelChoice: true,
  })
  expect(plan.sameAgent).toBe(false)
  expect(plan.modelChoice).toBe(true)
  expect(plan.commit).toEqual({ agent: true, model: true })
})

test("pointer default only fills absence, while genuine model/effort and agent choices keep native commits", () => {
  const empty = savedAgentCommit({ catalog: roles, session: { agent: "partner-gpt" }, agent: "partner" })
  expect(empty.model).toEqual(roles[0]!.modelProfiles[1]!.model)
  expect(empty.commit).toEqual({ agent: false, model: false })
  const chosen = { providerID: "other", id: "explicit", variant: "custom" }
  const explicit = savedAgentCommit({
    catalog: roles,
    session: { agent: "partner-gpt" },
    agent: "partner",
    model: chosen,
    modelChoice: true,
  })
  expect(explicit.model).toEqual(chosen)
  expect(explicit.commit).toEqual({ agent: false, model: true })
  const other = [...roles, { id: "other", roleProfiles: true as const }]
  expect(
    savedAgentCommit({ catalog: other, session: { agent: "partner-gpt" }, agent: "other", model: chosen }).commit,
  ).toEqual({ agent: true, model: true })
  expect(
    savedAgentCommit({ catalog: undefined, session: { agent: "old" }, agent: "native", model: chosen }).commit,
  ).toEqual({ agent: true, model: true })
  const off = roles.map((item) => ({ ...item, roleProfiles: undefined }))
  expect(
    savedAgentCommit({ catalog: off, session: { agent: "partner-gpt" }, agent: "partner", model: chosen }).commit,
  ).toEqual({ agent: true, model: true })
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
