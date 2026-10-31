import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Locale } from "../../src/util/locale"

test("truncates text from the right by terminal width", () => {
  expect(Locale.truncateWidth("abcdefgh", 5)).toBe("abcd…")
  expect(Locale.truncateWidth("ab界cd", 5)).toBe("ab界…")
  expect(Locale.truncateWidth("abcdefgh", 1)).toBe("…")
  expect(Locale.truncateWidth("abcdefgh", 0)).toBe("")
})

test("takes whole graphemes within terminal width", () => {
  expect(Locale.takeWidth("ab界cd", 4)).toBe("ab界")
  expect(Locale.graphemes("a👨‍👩‍👧‍👦b")).toEqual(["a", "👨‍👩‍👧‍👦", "b"])
})

test("rolls the compact form over at the rounding boundary", () => {
  expect(Locale.number(999949)).toBe("999.9K")
  expect(Locale.number(999950)).toBe("1.0M")
  expect(Locale.number(1000000)).toBe("1.0M")
})

afterEach(() => Locale.setClock(undefined))

describe("CP-ocp-077 clock", () => {
  const at = new Date(2026, 9, 25, 15, 2, 7).getTime()

  test("unset is byte-identical to the locale for time, datetime and export options", () => {
    const date = new Date(at)
    expect(Locale.clock()).toBeUndefined()
    expect(Locale.clockOptions()).toEqual({})
    expect(Locale.time(at)).toBe(date.toLocaleTimeString(undefined, { timeStyle: "short" }))
    expect(Locale.datetime(at)).toBe(
      `${date.toLocaleTimeString(undefined, { timeStyle: "short" })} · ${date.toLocaleDateString()}`,
    )
    expect(date.toLocaleString(undefined, Locale.clockOptions())).toBe(date.toLocaleString())
  })

  test.each(["24h", "12h"] as const)("%s changes only the hour cycle, including midnight", (clock) => {
    Locale.setClock(clock)
    expect(Locale.clockOptions()).toEqual({ hourCycle: clock === "24h" ? "h23" : "h12" })
    const native = Date.prototype.toLocaleTimeString
    // The production helper intentionally has no locale parameter; constrain its runtime locale at this boundary.
    const fixed = spyOn(Date.prototype, "toLocaleTimeString").mockImplementation(function (
      this: Date,
      _?: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions,
    ) {
      return native.call(this, "en-US", options)
    })
    try {
      const times = [15, 9, 0].map((hour) => Locale.time(new Date(2026, 9, 25, hour, hour === 15 ? 2 : 5).getTime()))
      expect(times).toEqual(clock === "24h" ? ["15:02", "09:05", "00:05"] : ["3:02 PM", "9:05 AM", "12:05 AM"])
      expect(Locale.datetime(at)).toBe(`${Locale.time(at)} · ${new Date(at).toLocaleDateString()}`)
    } finally {
      fixed.mockRestore()
    }
  })

  test.each(["en-US", "en-GB"])("unset effective format follows %s; explicit choice wins", (locale) => {
    const options = new Intl.DateTimeFormat(locale, { timeStyle: "short" }).resolvedOptions()
    const resolved = spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue(options)
    try {
      expect(Locale.localeClock()).toBe(locale === "en-US" ? "12h" : "24h")
      expect(Locale.effectiveClock()).toBe(Locale.localeClock())
      Locale.setClock(locale === "en-US" ? "24h" : "12h")
      expect(Locale.effectiveClock()).toBe(locale === "en-US" ? "24h" : "12h")
    } finally {
      resolved.mockRestore()
    }
  })
})

test("truncates text in the middle without overflowing small widths", () => {
  expect(Locale.truncateMiddle("abcdefghij", 0)).toBe("")
  expect(Locale.truncateMiddle("abcdefghij", 1)).toBe("…")
  expect(Locale.truncateMiddle("abcdefghij", 2)).toBe("a…")
  expect(Locale.truncateMiddle("abcdefghij", 3)).toBe("a…j")
  expect(Locale.truncateMiddle("abcdefghij", 4)).toBe("ab…j")
  expect(Locale.truncateMiddle("abcdefghij", 9)).toBe("abcd…ghij")
  expect(Locale.truncateMiddle("abcd", 4)).toBe("abcd")
  expect(Locale.truncateMiddle("abcd", 10)).toBe("abcd")
  expect(Locale.truncateMiddle("a", 1)).toBe("a")
})
