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

  test("holds across the wrap for IDs created up to about 397 days apart", () => {
    expect(Identifier.compare(at(-200 * day), at(190 * day))).toBe(-1)
    expect(Identifier.compare(at(190 * day), at(-200 * day))).toBe(1)
  })

  test("reads the time field with or without a prefix", () => {
    const before = Identifier.create(false, wrap - 1_000)
    const after = Identifier.create(false, wrap + 1_000)
    expect(Identifier.compare(before, after)).toBe(-1)
    expect(Identifier.compare("evt_" + before, "msg_" + after)).toBe(-1)
  })

  test("keeps string order for IDs without the time field or with the same time field", () => {
    expect(Identifier.compare("msg_001", "msg_002")).toBe(-1)
    expect(Identifier.compare("msg_b", "msg_a")).toBe(1)
    expect(Identifier.compare("msg_000000000001a", "msg_000000000001b")).toBe(-1)
  })
})
