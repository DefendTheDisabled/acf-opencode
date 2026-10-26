import { expect, test } from "bun:test"
import { Identifier } from "../src/identifier.js"

test("January derived suffixes retain time and numeric copy order without changing the existing forms", () => {
  const now = Date.UTC(2026, 9, 26)
  const january = `msg_${Date.UTC(2026, 0, 1).toString(16)}${"A".repeat(12)}`
  const current = (at: number) =>
    `msg_${((BigInt(at) * 0x1000n) & 0xffffffffffffn).toString(16).padStart(12, "0")}${"Z".repeat(14)}`
  const before = current(Date.UTC(2026, 7, 13))
  const after = current(Date.UTC(2026, 7, 15))
  expect(Identifier.compare(before, after, now)).toBeLessThan(0)
  expect(Identifier.compare(january, before, now)).toBeLessThan(0)
  expect(Identifier.compare(`${january}_1`, before, now)).toBeLessThan(0)
  expect(Identifier.compare(`${january}_2`, `${january}_10`, now)).toBeLessThan(0)
  expect(Identifier.compare(`${after}_2`, `${after}_10`, now)).toBeLessThan(0)
  // If the 12th legacy character is hex, its shorter tail still cannot become a current-format timestamp.
  for (const tail of ["A".repeat(8), "f".repeat(12)]) {
    const legacy = `msg_${Date.UTC(2026, 0, 1).toString(16)}${tail}`
    expect(Identifier.compare(`${legacy}_1`, before, now)).toBeLessThan(0)
    expect(Identifier.compare(legacy, `${legacy}_1`, now)).toBeLessThan(0)
  }
})
