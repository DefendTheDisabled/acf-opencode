import { expect, test } from "bun:test"
import { failureFact, foundSession, initialCases, initialSuite, listenerLossSide, outcomeItem, resolvePlanArgs, selectedPlan, selectedSide } from "./tranche-operands"

test("the H carrier selects only wired plans and rejects unwired case surfaces", () => {
  for (const name of Object.keys(initialCases)) {
    expect(initialSuite(name)).toBe(true)
    if (!initialSuite(name)) throw new Error("Expected the commissioned suite")
    expect(selectedPlan(name).case).toBe(initialCases[name])
  }
  expect(initialSuite("K-T-COLLECTOR")).toBe(false)
  expect(initialSuite("K-FI-S74")).toBe(false)
  expect(initialSuite("copy")).toBe(false)
  expect(() => selectedSide("copy")).toThrow("does not commission")
})

test("the N1 plans capture only the specified native listener, not its sibling or every boot", () => {
  for (const [suite, side] of [["h-nh11-h", "a"], ["h-nh11-i", "b"], ["h-nh11-i-control", "b"]] as const) {
    const plan = selectedPlan(suite)
    expect(listenerLossSide(plan.case)).toBe(side)
    expect(plan.steps.filter((step) => step.step === "n-off")).toEqual([{ step: "n-off", home: side, as: `${side}.off` }])
  }
  expect(listenerLossSide(selectedPlan("h-smoke").case)).toBeUndefined()
  expect(listenerLossSide(selectedPlan("h-passive").case)).toBeUndefined()
})

test("the failure-count evidence cannot confuse the branch and the rerun", () => {
  expect(failureFact("a.prepass.failed")).toMatchObject({ cut: "k.branch.after-prepass", hits: 2 })
  expect(failureFact("a.storage.failed")).toMatchObject({ cut: "k.branch.after-storage", hits: 1 })
  expect(() => failureFact("b.prepass.failed")).toThrow("Uncommissioned plan fact")
})

test("plan arguments bind only to recorded metadata, exact sessions and established facts", () => {
  const sessions = new Map([["b.holder", { side: "b" as const, id: "ses_000000" }]])
  const observed = { facts: { "b.service": "FixtureB", unset: null }, metadata: { task: { id: "msg_000000" } } }
  expect(resolvePlanArgs({
    service: { fact: "b.service" }, sessionIDs: [{ session: "b.holder" }], task: { item: "task" }, depth: 0,
  }, observed, sessions)).toEqual({ service: "FixtureB", sessionIDs: ["ses_000000"], task: "msg_000000", depth: 0 })
  expect(() => foundSession(sessions, "b.holder", "a")).toThrow("assigned home")
  expect(() => outcomeItem(observed.metadata, "returned")).toThrow("No actual native tool-success item ID")
  expect(() => resolvePlanArgs({ value: { fact: "unset" } }, observed, sessions)).toThrow("No recorded fixture fact")
})
