import { describe, expect, test } from "bun:test"
import { Identifier } from "../src/identifier.js"

// An ascending ID's time field holds milliseconds modulo 2^36; the most recent wrap is the multiple after this date.
const wrap = Math.ceil(Date.UTC(2026, 7, 1) / 2 ** 36) * 2 ** 36
const day = 86_400_000
const at = (offset: number) => "msg_" + Identifier.create(false, wrap + offset)

describe("Identifier.compare", () => {
  test("the most recent wrap falls on 2026-08-14", () => {
    expect(new Date(wrap).toISOString().slice(0, 10)).toBe("2026-08-14")
  })

  test("orders IDs by creation", () => {
    const first = at(-2_000)
    const second = at(-1_000)
    expect(Identifier.compare(first, second)).toBe(-1)
    expect(Identifier.compare(second, first)).toBe(1)
    expect(Identifier.compare(first, first)).toBe(0)
  })

  test("orders IDs that straddle the wrap by creation, not by string", () => {
    const before = at(-60_000)
    const after = at(60_000)
    expect(before > after).toBe(true)
    expect(Identifier.compare(before, after)).toBe(-1)
    expect(Identifier.compare(after, before)).toBe(1)
  })

  test("orders IDs up to about 794 days old across the wrap", () => {
    const now = wrap + 400 * day
    expect(Identifier.compare(at(-390 * day), at(390 * day), now)).toBe(-1)
    expect(Identifier.compare(at(390 * day), at(-390 * day), now)).toBe(1)
    expect(Identifier.compare(at(-393 * day), at(399 * day), now)).toBe(-1)
  })

  test("places an ID minted up to a day ahead of the clock as new, not 795 days old", () => {
    const now = wrap + 1_000
    expect(Identifier.compare(at(-60_000), at(now - wrap + 3_600_000), now)).toBe(-1)
  })

  test("reads the time field with or without a prefix", () => {
    const before = Identifier.create(false, wrap - 1_000)
    const after = Identifier.create(false, wrap + 1_000)
    expect(Identifier.compare(before, after)).toBe(-1)
    expect(Identifier.compare("evt_" + before, "msg_" + after)).toBe(-1)
  })

  test("keeps string order for other shapes and for equal time fields", () => {
    expect(Identifier.compare("msg_001", "msg_002")).toBe(-1)
    expect(Identifier.compare("msg_b", "msg_a")).toBe(1)
    // A January 2026 legacy short ID: hex digits, but not the 26-character shape, so plain string order applies.
    const legacy = "msg_19bf1e55cceb4054s964pm"
    const modern = at(60_000)
    expect(Identifier.compare(legacy, modern)).toBe(legacy < modern ? -1 : 1)
    const field = at(60_000).slice(0, 16)
    expect(Identifier.compare(field + "A".repeat(14), field + "B".repeat(14))).toBe(-1)
  })
})
