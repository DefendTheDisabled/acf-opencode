import { expect, test } from "bun:test"
import { agent, model, renderLocal, session } from "../fixture/local"

test("catalog-derived profiles preserve hidden/subagent saved IDs and full durable effort behind launch defaults", async () => {
  const selected = { providerID: "provider", id: "first", variant: "retired-effort" }
  await using setup = await renderLocal({
    args: { agent: "build" },
    agents: [
      { ...agent("build"), roleProfiles: true },
      { ...agent("old"), mode: "subagent", hidden: true, roleProfiles: true },
    ],
    models: [model("first", ["low", "high"])],
    sessions: [session("ses_old", selected, "old")],
  })
  await setup.data.session.sync("ses_old")
  setup.route.navigate({ type: "session", sessionID: "ses_old" })
  expect(setup.local.agent.current()?.id).toBe("old")
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "first", variant: "retired-effort" })
  expect(setup.local.agent.list().map((agent) => agent.id)).toEqual(["build"])
  setup.local.agent.set("build")
  expect(setup.local.agent.current()?.id).toBe("build")
})

test("missing IDs stay blocked instead of manufacturing an agent", async () => {
  await using setup = await renderLocal({
    agents: [{ ...agent("build"), roleProfiles: true }],
    sessions: [session("ses_old", undefined, "retired")],
  })
  await setup.data.session.sync("ses_old")
  setup.route.navigate({ type: "session", sessionID: "ses_old" })
  expect(setup.local.agent.current()).toBeUndefined()
  expect(setup.local.agent.resolution()).toEqual({ state: "blocked", id: "retired", reason: "agent-not-found" })
})

test("a non-first profile defaults effort; explicit default and durable selections are not rewritten", async () => {
  await using setup = await renderLocal({
    agents: [
      {
        ...agent("build"),
        roleProfiles: true,
        modelProfiles: [{ alias: "second", model: { providerID: "provider", id: "second", variant: "high" } }],
      },
    ],
    models: [model("first", ["low", "high"]), model("second", ["low", "high"])],
    sessions: [session("ses_old", { providerID: "provider", id: "first", variant: "default" })],
  })
  await setup.data.session.sync("ses_old")
  setup.route.navigate({ type: "session", sessionID: "ses_old" })
  expect(setup.local.model.selection()?.variant).toBe("default")
  setup.local.model.select({ providerID: "provider", modelID: "second" })
  expect(setup.local.model.selection()?.variant).toBe("high")
  setup.local.model.variant.set(undefined)
  expect(setup.local.model.selection()?.variant).toBeUndefined()
  expect(setup.local.model.intent.get()?.modelID).toBe("second")
})

test("a colliding legacy first-profile scalar is not implicit effort and native effort recovery remains usable", async () => {
  await using setup = await renderLocal({
    agents: [
      {
        ...agent("build"),
        roleProfiles: true,
        model: { providerID: "provider", id: "first", variant: "high" },
        modelProfiles: [
          { alias: "one", model: { providerID: "provider", id: "first", variant: "high" } },
          { alias: "two", model: { providerID: "provider", id: "first", variant: "low" } },
        ],
      },
    ],
    models: [model("first", ["low", "high"])],
  })
  expect(setup.local.agent.current()?.modelProfiles).toHaveLength(2)
  expect(setup.local.model.error()).toContain("Ambiguous model profile")
  expect(setup.local.selectionProblem()).toContain("Ambiguous model profile")
  expect(setup.local.model.variant.list()).toEqual(["low", "high"])
  setup.local.model.select({ providerID: "provider", modelID: "first" })
  expect(setup.local.model.error()).toContain("Ambiguous model profile")
  setup.local.model.variant.set("low")
  expect(setup.local.model.error()).toBeUndefined()
  expect(setup.local.model.selection()?.variant).toBe("low")
  setup.local.model.variant.set(undefined)
  expect(setup.local.model.error()).toBeUndefined()
  expect(setup.local.model.selection()?.variant).toBeUndefined()
})
