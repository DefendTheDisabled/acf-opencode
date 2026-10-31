import { test, expect } from "bun:test"
import { fakeAdapter } from "./fake-adapter.js"
import { runContracts } from "./suite.js"
import { runControls } from "./controls.js"

test("CP-ocp-097 runner-neutral contract fixtures on the Promise fake", async () => {
  const result = await runContracts(fakeAdapter())
  expect(result.fixtures).toBeGreaterThan(25)
  expect(result.rejectionCodes).toHaveLength(16)
})

test("CP-ocp-097 fixture fidelity, labels, intervals and owner drivers discriminate controls", async () => {
  expect((await runControls()).length).toBeGreaterThan(10)
})
