import { expect, test } from "bun:test"
import { type PollClock, until } from "./home"

// CP-ocp-115: NH10 exposed's expiry wait backs off between polls (each poll is a model turn); every other `until`
// keeps the steady 80 ms. A scripted monotonic clock makes each requested pause exact (review 2026-11-23T01-02).
function scripted(turnMs: number, early = 0) {
  let now = 0
  const sleeps: number[] = []
  const starts: number[] = []
  const clock: PollClock = {
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms)
      now += Math.max(0, ms - early)
    },
  }
  // Each read is one native turn: it starts now and ends `turnMs` later; `holdsFrom` is when the condition holds.
  const read = (holdsFrom: number) => async () => {
    starts.push(now)
    const started = now
    now += turnMs
    return started >= holdsFrom ? "held" : undefined
  }
  return { clock, sleeps, starts, read, at: () => now }
}
const backoff = { maxMs: 1_000, tailMs: 5_000 } as const

test("the back-off grows by half to its cap, then returns to the steady pause for the window's last five seconds", async () => {
  const run = scripted(90)
  await expect(until(run.read(Infinity), 30_000, "never", backoff, run.clock)).rejects.toThrow("Timed out: never")
  expect(run.sleeps.slice(0, 8)).toEqual([80, 120, 180, 270, 405, 608, 912, 1_000])
  // Every pause that began with more than five seconds plus the next pause left is a back-off pause; the rest are 80.
  const tail = run.sleeps.findIndex((ms, index) => index > 0 && ms === 80)
  expect(tail).toBeGreaterThan(8)
  expect(run.sleeps.slice(tail).every((ms) => ms === 80)).toBe(true)
  expect(run.starts.filter((start) => start >= 30_000 - 5_000).length).toBeGreaterThan(25)
  // The deadline is checked exactly as before, after each read: the last read began within one steady pause of it.
  expect(run.starts.at(-1)!).toBeLessThan(30_000 + 80)
  expect(run.at()).toBeGreaterThanOrEqual(30_000)
})

test("without a back-off, the steady 80 ms poll is unchanged", async () => {
  const run = scripted(90)
  await expect(until(run.read(Infinity), 30_000, "never", undefined, run.clock)).rejects.toThrow("Timed out: never")
  expect(run.sleeps.every((ms) => ms === 80)).toBe(true)
  // One read every 170 ms (a 90 ms turn and an 80 ms pause) across the whole window.
  expect(run.sleeps.length).toBe(Math.floor((30_000 - 90) / 170) + 1)
})

test("a condition that holds near the deadline is seen as early with a back-off as without one", async () => {
  // The review's counterexample: a 240 s window, 90 ms turns, the condition holding from 239,800 ms.
  for (const holds of [239_800, 236_000, 200_000]) {
    const steady = scripted(90)
    const backed = scripted(90)
    const plain = await until(steady.read(holds), 240_000, "steady", undefined, steady.clock).then(() => steady.at(), () => undefined)
    const sparse = await until(backed.read(holds), 240_000, "backed", backoff, backed.clock).then(() => backed.at(), () => undefined)
    expect(plain).toBeDefined()
    expect(sparse).toBeDefined()
    // Inside the steady tail both cadences are the same; before it, the back-off sees it within its cap plus a turn.
    if (holds >= 240_000 - 5_000) expect(sparse! - plain!).toBeLessThanOrEqual(170)
    else expect(sparse! - holds).toBeLessThanOrEqual(1_000 + 2 * 90)
  }
})

test("an early wake or an answer ends nothing early, and success returns at once on both paths", async () => {
  const early = scripted(90, 1)
  await expect(until(early.read(Infinity), 10_000, "never", backoff, early.clock)).rejects.toThrow("Timed out: never")
  expect(early.starts.at(-1)!).toBeLessThan(10_000 + 80)
  for (const options of [backoff, undefined]) {
    const run = scripted(90)
    expect(await until(run.read(0), 10_000, "at once", options, run.clock)).toBe("held")
    expect(run.sleeps).toEqual([])
  }
})
