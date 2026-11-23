import { expect, test } from "bun:test"
import { until } from "./home"

// CP-ocp-115: a status `until` backs off between polls (each poll is a model turn); every other `until` stays at 80 ms.
const gaps = async (ms: number, backoff?: { readonly maxMs: number }) => {
  const starts: number[] = []
  await expect(until(async () => void starts.push(performance.now()), ms, "never", backoff)).rejects.toThrow(
    "Timed out: never",
  )
  return { starts, gaps: starts.slice(1).map((at, index) => at - starts[index]!) }
}

test("with a back-off, pauses grow by half to the cap, and the last read still starts inside the window", async () => {
  const started = performance.now()
  const { starts, gaps: seen } = await gaps(2_400, { maxMs: 400 })
  // 80, 120, 180, 270, 400, 400, ...: far fewer reads than a steady 80 ms poll over the same window.
  expect([80, 120, 180, 270].map((pause, index) => seen[index]! >= pause - 5)).toEqual([true, true, true, true])
  expect(seen.slice(4, -1).every((gap) => gap >= 395 && gap < 600)).toBe(true)
  expect(starts.length).toBeLessThan(14)
  expect(starts.at(-1)! - started).toBeLessThan(2_400)
  expect(starts.at(-1)! - started).toBeGreaterThan(2_400 - 600)
})

test("without a back-off, the steady 80 ms poll is unchanged", async () => {
  const { starts, gaps: seen } = await gaps(800)
  expect(seen.every((gap) => gap >= 75 && gap < 300)).toBe(true)
  expect(starts.length).toBeGreaterThan(6)
})

test("an answer ends the wait at once, with or without a back-off", async () => {
  let reads = 0
  expect(await until(async () => (++reads === 3 ? "done" : undefined), 5_000, "answer", { maxMs: 1_000 })).toBe("done")
  expect(reads).toBe(3)
})
