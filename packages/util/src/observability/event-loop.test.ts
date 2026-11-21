import { expect, test } from "bun:test"
import { Effect, Fiber, Logger } from "effect"
import { EventLoop } from "./event-loop.js"

const options: EventLoop.Options = { interval: 250, threshold: 1_000, memoryEvery: 10 * 60_000, maxWarnings: 2 }

// The sampler reads a clock it is given; work labels carry real `performance.now()` times, so the test clock starts
// from the real one, on a whole millisecond so offsets add exactly.
function clock() {
  const base = Math.floor(performance.now())
  const state = { offset: 0 }
  return {
    now: () => base + state.offset,
    advance: (ms: number) => {
      state.offset += ms
    },
  }
}

test("a sample a second late warns and names the running work as a candidate", () => {
  const time = clock()
  using sampler = EventLoop.create(options, time.now)
  const leave = EventLoop.enter("tool session_search")
  try {
    time.advance(250 + 1_500)
    const lines = sampler.tick()
    expect(lines).toHaveLength(1)
    expect(lines[0]?.level).toBe("warn")
    expect(lines[0]?.message).toContain("candidate, not a proven cause")
    expect(lines[0]?.fields.delayMs).toBe(1_500)
    expect(lines[0]?.fields.running).toContain("tool session_search")
  } finally {
    leave()
  }
})

test("a sample late by less than the threshold logs nothing", () => {
  const time = clock()
  using sampler = EventLoop.create(options, time.now)
  time.advance(250 + 999)
  expect(sampler.tick()).toEqual([])
  time.advance(250)
  expect(sampler.tick()).toEqual([])
})

test("work that ended while the thread was held is listed; work that ended before is not", () => {
  const time = clock()
  using sampler = EventLoop.create(options, time.now)
  EventLoop.enter("hook session.prompt plugin-a")()
  // Held from the start of the clock, so the hook ended inside the delay.
  time.advance(250 + 1_250)
  expect(sampler.tick()[0]?.fields.running).toContain("hook session.prompt plugin-a (ended)")

  // Long after the hook ended, another delay does not list it.
  time.advance(60_000)
  sampler.tick()
  time.advance(250 + 2_000)
  expect(sampler.tick()[0]?.fields.running).not.toContain("plugin-a")
})

test("warnings are limited per minute and the rest are counted in the memory line", () => {
  const time = clock()
  using sampler = EventLoop.create({ ...options, memoryEvery: 30_000 }, time.now)
  const warnings = [1_200, 1_400, 1_600].map((delay) => {
    time.advance(250 + delay)
    return sampler.tick().filter((line) => line.level === "warn").length
  })
  expect(warnings).toEqual([1, 1, 0])

  time.advance(30_000)
  const memory = sampler.tick().find((line) => line.level === "info")
  expect(memory?.message).toBe("service memory")
  // The 30 s wait was itself one more delay, counted with the three before it.
  expect(memory?.fields.delays).toBe(4)
  expect(memory?.fields.unreported).toBe(2)
  expect(memory?.fields.longestDelayMs).toBe(29_750)
  expect(typeof memory?.fields.rssMB).toBe("number")
})

test("the memory line comes every interval and starts its counts afresh", () => {
  const time = clock()
  using sampler = EventLoop.create({ ...options, memoryEvery: 1_000 }, time.now)
  time.advance(250)
  expect(sampler.tick()).toEqual([])
  time.advance(750)
  const first = sampler.tick()
  expect(first.map((line) => line.message)).toEqual(["service memory"])
  expect(first[0]?.fields.delays).toBe(0)
  time.advance(250)
  expect(sampler.tick()).toEqual([])
})

test("track marks work running only while it runs, however it ends", async () => {
  const time = clock()
  using sampler = EventLoop.create(options, time.now)
  const seen: string[] = []
  const peek = Effect.sync(() => {
    time.advance(250 + 1_000)
    seen.push(String(sampler.tick()[0]?.fields.running))
  })
  await Effect.runPromise(EventLoop.track("plugin setup sams", peek))
  await Effect.runPromise(
    EventLoop.track("tool failing", peek.pipe(Effect.andThen(Effect.fail("no")))).pipe(Effect.ignore),
  )
  time.advance(60_000)
  sampler.tick()
  time.advance(250 + 1_000)
  // Other tests' work may also show as ended: the registry is process-wide, as the service needs it to be.
  expect(seen[0]).toMatch(/^plugin setup sams \(\d+ s\)/)
  // The first work is no longer running; whether it shows as ended depends on the window, tested above.
  expect(seen[1]).toMatch(/^tool failing \(\d+ s\)/)
  expect(seen[1]).not.toMatch(/plugin setup sams \(\d+ s\)/)
  expect(sampler.tick()[0]?.fields.running).not.toMatch(/\(\d+ s\)/)
})

test("monitor logs a real block of the thread when it resumes", async () => {
  const logged: { level: string; message: unknown }[] = []
  const logger = Logger.make((entry) => {
    logged.push({ level: entry.logLevel, message: entry.message })
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        EventLoop.monitor({ interval: 20, threshold: 200, memoryEvery: 60_000, maxWarnings: 6 }),
      )
      yield* Effect.sleep(60)
      yield* Effect.sync(() => {
        const end = performance.now() + 500
        while (performance.now() < end) {}
      })
      yield* Effect.sleep(100)
      yield* Fiber.interrupt(fiber)
    }).pipe(Effect.provide(Logger.layer([logger]))),
  )
  expect(logged.some((line) => line.level === "Warn" && String(line.message).includes("event loop delayed"))).toBe(true)
})

test("work is not recorded while no sampler runs", () => {
  const closed = EventLoop.create(options)
  closed.close()
  const leave = EventLoop.enter("tool unseen-while-unmonitored")
  const time = clock()
  using sampler = EventLoop.create(options, time.now)
  try {
    time.advance(250 + 1_500)
    expect(String(sampler.tick()[0]?.fields.running)).not.toContain("unseen-while-unmonitored")
  } finally {
    leave()
  }
})
