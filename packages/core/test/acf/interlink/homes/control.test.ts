import { expect, test } from "bun:test"
import { Cause, Effect, Exit, Fiber } from "effect"
import { type CutEvent, fixtureClock, fixtureCuts, issuedLoopbackPort } from "../../../../../cli/script/interlink-homes-controls"
import { controlled, countedCuts, windowCuts, workerObservations } from "./control"
import type { Homes } from "./home"

test("a boot's return fence: read only when planned, exactly one, well-formed; absent until delivered", () => {
  const homes = { run: { build: "FixtureBuild", bun: "bun", channel: "local" } } as unknown as Homes
  const delivered = (plan: Parameters<typeof controlled>[1], ...messages: Record<string, unknown>[]) => {
    const carrier = controlled(homes, plan)
    const sent: unknown[] = []
    const subprocess = { send: (message: unknown) => sent.push(message) } as unknown as Bun.Subprocess
    for (const message of messages) carrier.ipc!(message, subprocess)
    return carrier
  }
  const fenced = { type: "boot", fixtureAncestry: false, returnFence: true } as const
  const fence = { type: "boot-returned", outcome: "returned", exitCode: 75, cutSequence: 7, ...fixtureClock() }
  expect(delivered(fenced, { type: "ready" }, fence).returned()).toMatchObject({ cursor: 1, cutSequence: 7, outcome: "returned", exitCode: 75 })
  expect(delivered(fenced, { type: "ready" }).returned()).toBeUndefined()
  expect(() => delivered(fenced, fence, fence).returned()).toThrow("More than one")
  expect(() => delivered(fenced, { ...fence, outcome: "other" }).returned()).toThrow("outcome")
  expect(() => delivered(fenced, { ...fence, exitCode: "75" }).returned()).toThrow("exit code")
  // An unplanned boot has no fence to read, whatever it was sent.
  expect(() => delivered({ type: "boot", fixtureAncestry: false }, fence).returned()).toThrow("no return fence")
})

test("retirement counters keep only observed wait-boundary cuts and successful validity returns", () => {
  const observed = (name: string) => ({ type: "cut", action: "observe", name })
  const before = [observed("n.store.validity-return"), observed("k.worker.after-scan")]
  expect(workerObservations(before)).toEqual({ scanWaits: 1, validityReturns: 1 })
  expect(
    workerObservations([
      ...before,
      observed("n.store.snapshot-ready"),
      { ...observed("k.worker.after-scan"), action: "hold" },
      { ...observed("n.store.validity-return"), type: "report" },
      observed("n.store.validity-return"),
    ]),
  ).toEqual({ scanWaits: 1, validityReturns: 2 })
})

test("an armed cut distinguishes a defect, interruption, an adjacent observer and an exhausted once", async () => {
  const before = fixtureClock()
  const events: CutEvent[] = []
  const plan = fixtureCuts(
    [
      { name: "k.tx.before-commit", action: "fail", repeat: "once" },
      { name: "k.resume.before-gate", action: "interrupt", repeat: "every" },
    ],
    (event) => events.push(event),
  )
  const run = (name: string) => Effect.runPromiseExit(plan.cut(name))
  expect(Exit.isSuccess(await run("k.tx.after-snapshot"))).toBe(true)
  const defect = await run("k.tx.before-commit")
  expect(Exit.isFailure(defect) && Cause.hasDies(defect.cause) && !Cause.hasInterrupts(defect.cause)).toBe(true)
  expect(Exit.isSuccess(await run("k.tx.before-commit"))).toBe(true)
  for (let count = 0; count < 2; count++) {
    const stopped = await run("k.resume.before-gate")
    expect(Exit.isFailure(stopped) && Cause.hasInterruptsOnly(stopped.cause)).toBe(true)
  }
  expect(events.map((event) => event.action)).toEqual(["observe", "fail", "observe", "interrupt", "interrupt"])
  const after = fixtureClock()
  expect(events.every(({ at, mono }) => Number.isSafeInteger(at) && at >= before.at && at <= after.at &&
    Number.isSafeInteger(mono) && mono >= before.mono && mono <= after.mono)).toBe(true)
})

test("only the exact one-time hold can resume; a kill cut stays blocked for the controller", async () => {
  const before = Date.now()
  const hold = Promise.withResolvers<CutEvent>()
  const kill = Promise.withResolvers<CutEvent>()
  const plan = fixtureCuts(
    [
      { name: "k.branch.after-storage", action: "hold", repeat: "once" },
      { name: "k.claim.after-commit", action: "kill", repeat: "once" },
    ],
    (event) => {
      if (event.action === "hold") hold.resolve(event)
      if (event.action === "kill") kill.resolve(event)
    },
  )
  const held = Effect.runFork(plan.cut("k.branch.after-storage"))
  const killed = Effect.runFork(plan.cut("k.claim.after-commit"))
  try {
    const [waiting, crashing] = await Promise.all([hold.promise, kill.promise])
    expect([waiting, crashing].every(({ at }) => Number.isSafeInteger(at) && at >= before && at <= Date.now())).toBe(true)
    expect(waiting.sequence).not.toBe(crashing.sequence)
    expect(plan.resume(crashing.sequence)).toBe(false)
    expect(plan.resume(waiting.sequence)).toBe(true)
    expect(plan.resume(waiting.sequence)).toBe(false)
    expect(Exit.isSuccess(await Effect.runPromise(Fiber.await(held)))).toBe(true)
    expect(Exit.isSuccess(await Effect.runPromiseExit(plan.cut("k.branch.after-storage")))).toBe(true)
  } finally {
    await Effect.runPromise(Fiber.interrupt(held))
    await Effect.runPromise(Fiber.interrupt(killed))
  }
  const exit = await Effect.runPromise(Fiber.await(killed))
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
})

test("interruption inside a mask waits through release registration and stops the restored body", async () => {
  const marks: string[] = []
  const plan = fixtureCuts([{ name: "k.tx.after-take", action: "interrupt", repeat: "once" }], () => {})
  const exit = await Effect.runPromiseExit(
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* Effect.exit(plan.cut("k.tx.after-take"))
        marks.push("Release registered")
        yield* restore(Effect.sync(() => void marks.push("Body entered")))
      }),
    ),
  )
  expect(marks).toEqual(["Release registered"])
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
})

test("competing actions at one named cut fail before any effect runs", () => {
  expect(() =>
    fixtureCuts(
      [
        { name: "k.tx.before-commit", action: "hold", repeat: "once" },
        { name: "k.tx.before-commit", action: "fail", repeat: "once" },
      ],
      () => {},
    ),
  ).toThrow("duplicate fixture cut instruction")
})

test("the full child window cannot silently lose a cut, including store and transport events", () => {
  const name = "k.worker.after-scan"
  const hit = (sequence: number, at: number, mono: number, cut = name): CutEvent => ({
    type: "cut", name: cut, action: "observe", at, mono, sequence,
  })
  const first = { type: "clock-beacon", cursor: 1, cutSequence: 10, at: 4_000, mono: 2_000 }
  const mark = { type: "clock-beacon", cursor: 3, cutSequence: 11, at: 4_100, mono: 2_100 }
  const end = { type: "clock-beacon", cursor: 8, cutSequence: 15, at: 5_001, mono: 6_000 }
  const firstScan = hit(12, 5_000, 2_100)
  // The latest emission's wall clock is now earlier; do not substitute max(wall) or count a later arrival.
  const laterScan = hit(14, 4_000, 5_000)
  const between = [hit(11, 4_100, 2_100), firstScan, hit(13, 5_005, 3_005, "n.transport.after-hello"), laterScan,
    hit(15, 4_999, 5_999, "n.store.after-read")]
  const stream: Record<string, unknown>[] = [hit(10, 3_999, 1_999), first, between[0]!, mark, ...between.slice(1), end,
    hit(16, 5_001, 6_000)]
  const captured = windowCuts(stream, mark, end)
  expect([...windowCuts(stream, first, mark), ...captured]).toEqual(between)
  expect(countedCuts(captured, name))
    .toEqual({ hits: [firstScan, laterScan], last: 4_000, lastMono: 5_000 })
  expect(countedCuts(captured, "n.store.validity-return")).toEqual({ hits: [], last: null, lastMono: null })
  expect(() => windowCuts(stream.with(5, { type: "other" }), mark, end)).toThrow("incomplete")
  expect(() => windowCuts(stream.with(5, { ...between[2], sequence: 12 }), mark, end)).toThrow("emission order")
  expect(() => windowCuts(stream.with(5, { ...between[2], mono: undefined }), mark, end)).toThrow("Missing fixture receipt time")
  expect(() => windowCuts(stream.with(5, { ...between[2], mono: 6_001 }), mark, end)).toThrow("emission order")
})

test("the issued-listener observation records wall time and its TCP port, never a closed or other interface", () => {
  const port = 46000
  const address = (host: string) => () => ({ address: host, port, family: "IPv4" })
  const events: CutEvent[] = []
  const cuts = fixtureCuts([], (event) => events.push(event))
  const before = Date.now()
  cuts.observe("n.listener.after-open", issuedLoopbackPort({ listening: true, address: address("127.0.0.1") }))
  expect(events).toEqual([{ type: "cut", name: "n.listener.after-open", action: "observe", sequence: 1, at: expect.any(Number), mono: expect.any(Number), listenerPort: port }])
  expect(events[0]!.at).toBeGreaterThanOrEqual(before)
  expect(events[0]!.at).toBeLessThanOrEqual(Date.now())
  expect(() => issuedLoopbackPort({ listening: false, address: address("127.0.0.1") })).toThrow("live issued")
  expect(() => issuedLoopbackPort({ listening: true, address: address("0.0.0.0") })).toThrow("live issued")
})

test("a running carrier can re-arm a consumed once rule but not an unconsumed one", async () => {
  const name = "k.claim.after-commit"
  const events: CutEvent[] = []
  const reached = Promise.withResolvers<CutEvent>()
  const rule = { name, action: "hold", repeat: "once" } as const
  const plan = fixtureCuts([rule], (event) => {
    events.push(event)
    if (event.action === "hold") reached.resolve(event)
  })
  expect(() => plan.arm({ name, action: "kill", repeat: "once" })).toThrow("duplicate")
  const held = Effect.runFork(plan.cut(name))
  try {
    const hold = await reached.promise
    expect(hold.action).toBe("hold")
    plan.arm({ name, action: "fail", repeat: "once" })
    // The release fence runs only for the registered hold, immediately before its resolver; never for a wrong or used one.
    const fenced: number[] = []
    expect(plan.resume(hold.sequence + 1, () => fenced.push(hold.sequence + 1))).toBe(false)
    expect(plan.resume(hold.sequence, () => fenced.push(hold.sequence))).toBe(true)
    expect(plan.resume(hold.sequence, () => fenced.push(-1))).toBe(false)
    expect(fenced).toEqual([hold.sequence])
    expect(Exit.isSuccess(await Effect.runPromise(Fiber.await(held)))).toBe(true)
    const second = await Effect.runPromiseExit(plan.cut(name))
    expect(Exit.isFailure(second) && Cause.hasDies(second.cause)).toBe(true)
    expect(events.map((event) => [event.sequence, event.action])).toEqual([[1, "hold"], [2, "fail"]])
  } finally {
    await Effect.runPromise(Fiber.interrupt(held))
  }
})
