import { expect, test } from "bun:test"
import { Cause, Effect, Exit, Fiber } from "effect"
import { type CutEvent, fixtureCuts, issuedLoopbackPort } from "../../../../../cli/script/interlink-homes-controls"
import { countedCuts, workerObservations } from "./control"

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
  const before = Date.now()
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
  expect(events.every(({ at }) => Number.isSafeInteger(at) && at >= before && at <= Date.now())).toBe(true)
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

test("the latest named cut uses the emitted epoch time, never arrival, uncounted history or a missing stamp", () => {
  const name = "k.worker.after-scan"
  const hit = (at: unknown) => ({ type: "cut", name, action: "observe", at })
  const latest = hit(5_000)
  const older = hit(3_000)
  const sequence = [hit(2_000), latest, { ...hit(6_000), name: "n.store.validity-return" }, older]
  expect(countedCuts(sequence, name, 1, 8_000)).toEqual({ hits: [latest, older], last: 5_000 })
  expect(countedCuts(sequence, name, sequence.length, 8_000)).toEqual({ hits: [], last: null })
  expect(() => countedCuts([...sequence, hit(undefined)], name, 1, 8_000)).toThrow("Missing fixture receipt time")
  expect(() => countedCuts([...sequence, hit(8_001)], name, 1, 8_000)).toThrow("ahead")
})

test("the issued-listener observation records wall time and its TCP port, never a closed or other interface", () => {
  const port = 46000
  const address = (host: string) => () => ({ address: host, port, family: "IPv4" })
  const events: CutEvent[] = []
  const cuts = fixtureCuts([], (event) => events.push(event))
  const before = Date.now()
  cuts.observe("n.listener.after-open", issuedLoopbackPort({ listening: true, address: address("127.0.0.1") }))
  expect(events).toEqual([{ type: "cut", name: "n.listener.after-open", action: "observe", sequence: 1, at: expect.any(Number), listenerPort: port }])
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
    expect(plan.resume(hold.sequence + 1)).toBe(false)
    expect(plan.resume(hold.sequence)).toBe(true)
    expect(Exit.isSuccess(await Effect.runPromise(Fiber.await(held)))).toBe(true)
    const second = await Effect.runPromiseExit(plan.cut(name))
    expect(Exit.isFailure(second) && Cause.hasDies(second.cause)).toBe(true)
    expect(events.map((event) => [event.sequence, event.action])).toEqual([[1, "hold"], [2, "fail"]])
  } finally {
    await Effect.runPromise(Fiber.interrupt(held))
  }
})
