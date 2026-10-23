// ACF CP-ocp-070 (CACHE-04): the desktop/web context indicator and Context tab use the TUI gauge's
// denominator: the input the model accepts, else its whole context window.
import { expect, test } from "bun:test"
import { usagePercent } from "./format"

test("usage is a share of the input limit when the model has one", () => {
  expect(usagePercent(232_005, { context: 400_000, input: 272_000 })).toBe(85)
})

test("without an input limit usage is a share of the context window", () => {
  expect(usagePercent(232_005, { context: 400_000 })).toBe(58)
  // A zero input limit means unknown, not a zero-token model.
  expect(usagePercent(232_005, { context: 400_000, input: 0 })).toBe(58)
})

test("an unknown model has no usage percentage", () => {
  expect(usagePercent(232_005, undefined)).toBeNull()
  expect(usagePercent(232_005, { context: 0 })).toBeNull()
})
