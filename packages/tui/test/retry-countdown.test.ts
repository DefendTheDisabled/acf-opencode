import { expect, test } from "bun:test"
import { retryCountdown } from "../src/routes/session/retry"
import { Locale } from "../src/util/locale"

const now = new Date(2026, 0, 1, 12).getTime()
for (const [delay, text] of [
  [30_000, "30s"],
  [59_999, "60s"],
  [60_000, "1m"],
  [60_001, "2m"],
  [2_523_000, "43m"],
  [3_599_999, "60m"],
  [3_600_001, "1h 1m"],
  [94_501_000, "1d 3h"],
  [172_799_999, "2d"],
] as const)
  test(`T-11 countdown ${delay}ms rounds the final unit up`, () => {
    const result = retryCountdown(now + delay, now)
    expect(result).toStartWith(`Retrying in ${text}`)
    if (delay < 60_000) expect(result).not.toContain("(")
    if (delay >= 60_000)
      expect(result).toContain(delay >= 12 * 3_600_000 ? Locale.datetime(now + delay) : Locale.time(now + delay))
  })
test("T-11 calendar boundary uses the date even when less than a day away", () => {
  const midnight = new Date(2026, 0, 2).getTime()
  expect(retryCountdown(midnight + 60_000, midnight - 60_000)).toContain(Locale.datetime(midnight + 60_000))
})
test("T-11 due primary versus running compaction and nonnegative remaining time", () => {
  expect(retryCountdown(now, now)).toBe("Retry due")
  expect(retryCountdown(now - 1, now, true)).toBe("Retrying now")
})
