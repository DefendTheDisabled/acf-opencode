// CP-ocp-115: calibrate H2c's lag window on the same path the child uses, positive and negative.
import { expect, test } from "bun:test"
import { lagSampler } from "../../../../../cli/script/interlink-homes-controls"

const busy = (ms: number) => {
  const until = performance.now() + ms
  while (performance.now() < until) {}
}

test("a free event loop reports gaps near the interval", async () => {
  const window = lagSampler()
  await Bun.sleep(400)
  const read = window.read()
  expect(read.ticks).toBeGreaterThan(5)
  expect(read.maxGapMs).toBeLessThan(500)
})

test("a synchronous span of 1.1 s inside the window is reported, not hidden", async () => {
  const window = lagSampler()
  await Bun.sleep(100)
  busy(1_100)
  await Bun.sleep(100)
  const read = window.read()
  expect(read.maxGapMs).toBeGreaterThanOrEqual(1_100)
})

test("a span still running when the window is read counts as well", async () => {
  const window = lagSampler()
  await Bun.sleep(60)
  busy(1_050)
  expect(window.read().maxGapMs).toBeGreaterThanOrEqual(1_050)
})
