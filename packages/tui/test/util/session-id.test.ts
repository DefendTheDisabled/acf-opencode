import { describe, expect, test } from "bun:test"
import {
  BREADCRUMB_ELISION,
  BREADCRUMB_SEPARATOR,
  fitBreadcrumb,
  formatSessionIdShort,
} from "../../src/util/session-id"
import { stringWidth } from "../../src/util/string-width"

// ACF CP-ocp-070 C9.
describe("formatSessionIdShort", () => {
  test("keeps the prefix and the last eight characters", () => {
    expect(formatSessionIdShort("ses_e98b35581ffeCz0aoxKE33A6lk")).toBe("ses_…KE33A6lk")
  })
  test("leaves short IDs whole and empty IDs empty", () => {
    expect(formatSessionIdShort("ses_abc")).toBe("ses_abc")
    expect(formatSessionIdShort("")).toBe("")
  })
})

const width = (fit: ReturnType<typeof fitBreadcrumb>) =>
  fit.labels.reduce((sum, label) => sum + stringWidth(label), 0) +
  (fit.elided
    ? stringWidth(BREADCRUMB_ELISION) + stringWidth(BREADCRUMB_SEPARATOR) * Math.max(0, fit.labels.length - 2)
    : stringWidth(BREADCRUMB_SEPARATOR) * Math.max(0, fit.labels.length - 1))

describe("fitBreadcrumb", () => {
  const path = ["Consent harness", "Review caching plan", "Audit cache layer", "Find call sites"]

  test("keeps every segment when they fit", () => {
    const fit = fitBreadcrumb(path, 200)
    expect(fit).toEqual({ keep: [0, 1, 2, 3], elided: false, labels: path })
  })

  test("drops middle segments from the root side first", () => {
    const fit = fitBreadcrumb(path, 60)
    expect(fit.keep).toEqual([0, 2, 3])
    expect(fit.elided).toBe(true)
    expect(width(fit)).toBeLessThanOrEqual(60)
    const tight = fitBreadcrumb(path, 40)
    expect(tight.keep).toEqual([0, 3])
    expect(width(tight)).toBeLessThanOrEqual(40)
  })

  test("truncates the root title, then the current one, never the current below the minimum", () => {
    const long = ["A very long root conversation title indeed", "x", "An equally long current subagent title here"]
    const fit = fitBreadcrumb(long, 60)
    expect(fit.keep).toEqual([0, 2])
    expect(width(fit)).toBeLessThanOrEqual(60)
    expect(fit.labels[1]).toBe(long[2])
    expect(fit.labels[0]!.length).toBeLessThan(long[0]!.length)
    const narrow = fitBreadcrumb(long, 21)
    expect(narrow.keep).toEqual([0, 2])
    expect(stringWidth(narrow.labels[1]!)).toBeGreaterThanOrEqual(12)
    expect(width(narrow)).toBeLessThanOrEqual(21)
  })

  test("never exceeds the width, down to one column: the current title alone when nothing else fits", () => {
    const long = ["A very long root conversation title indeed", "x", "An equally long current subagent title here"]
    for (const labels of [long, path, ["Root", "Current subagent"], ["Only the current one"]])
      for (let columns = 1; columns <= 60; columns++)
        expect(width(fitBreadcrumb(labels, columns))).toBeLessThanOrEqual(columns)
    const tiny = fitBreadcrumb(long, 17)
    expect(tiny.keep).toEqual([2])
    expect(tiny.elided).toBe(false)
  })

  test("measures wide characters by display width", () => {
    const wide = ["根会話のタイトル", "サブエージェントの作業", "現在の作業"]
    const fit = fitBreadcrumb(wide, 30)
    expect(width(fit)).toBeLessThanOrEqual(30)
    expect(fit.labels.at(-1)).toBe("現在の作業")
  })
})
