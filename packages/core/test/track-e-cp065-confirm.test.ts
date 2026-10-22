// CP-ocp-065 confirmation counterexamples (Associate-GPT ses_e9bb1d71affegq6V1BQBxRdD5b, against 9678ba3532), adopted as
// regression tests for N1 (readiness failure), N2 (recovered debt position), N3 (successor capture), S1 (watcher
// lifetime) and F6 (an early notice in flight across Stop). The acquisition restage lives in the audit file.
import { expect } from "bun:test"
import { Effect, Fiber, Layer, Stream } from "effect"
import { testEffect } from "./lib/effect"
import { Controls, callTool, gatedSay, newWorld, probe, quiesce, say, sayWithHook, textsOf, until } from "./track-e-harness"
import { SubagentCompletion } from "@opencode/core/session/subagent-completion"
import { SessionEvent } from "@opencode/core/session/event"

const it = testEffect(Layer.empty)
const ON = { experimental: { subagent_depth: 4, subagent_attached_return: true } }
const recoveryOf = (parent: string, child: string) => ({ kind: "subagent" as const, parentSessionID: parent as never, childSessionID: child as never, agent: "reviewer", description: "confirmation child" })
const reply = (id: string, text: string): any => ({ id, type: "assistant", finish: "stop", content: [{ type: "text", text }], time: { created: 0, completed: 1 } })
const prompt = (id: string): any => ({ id, type: "user", text: "prompt", time: { created: 0 } })
const notice = (): any => ({ id: "msg_g", type: "synthetic", metadata: { source: "subagent", childID: "ses_g" }, text: "G done" })
const launch = (): any => ({ id: "msg_launch", type: "assistant", finish: "tool-calls", time: { completed: 1 }, content: [{ type: "tool", name: "subagent", state: { status: "completed", metadata: { status: "running", notificationID: "msg_g", sessionID: "ses_g" } } }] })

it.effect("confirmation true pre-mark debt still excludes its waiting reply", () => Effect.sync(() => {
  const a0 = reply("msg_a0", "waiting for G")
  const a1 = reply("msg_a1", "final")
  expect(SubagentCompletion.select([prompt("msg_p"), a0, notice(), a1], [{ notificationID: "msg_g" }]).earlier).toEqual([])
}))

it.effect("confirmation recovered in-run debt must not retroactively disqualify A0", () => Effect.sync(() => {
  const a0 = reply("msg_a0", "A0 before G was launched")
  const a1 = reply("msg_a1", "A1 after G")
  const messages = [prompt("msg_p0"), a0, prompt("msg_p1"), launch(), notice(), a1]
  expect(SubagentCompletion.select(messages).earlier.map((message) => message.id)).toEqual([a0.id])
  const restored = SubagentCompletion.select(messages, [{ notificationID: "msg_g" }]).earlier.map((message) => message.id)
  console.log("CONFIRM recovered-seed", { restored })
  expect(restored).toEqual([a0.id])
}))

it.live("confirmation readiness write failure releases the admitted signal", () => probe("cf-ready-failure", (t) => Effect.gen(function* () {
  const w = yield* newWorld({ trace: t, config: ON, rootPrompt: "[[R]] parent", steps: { C: [() => say("C-answer")] } })
  const child = yield* w.rt.sessions.create({ parentID: w.root.id, agent: "reviewer" as never, title: "C" })
  const original = w.rt.kv.set
  let failed = false
  ;(w.rt.kv as any).set = (key: string, value: any) => {
    if (failed || !key.startsWith("job.background/") || value.id !== child.id) return original(key, value)
    failed = true
    return Effect.die(new Error("one injected readiness write failure"))
  }
  yield* Effect.addFinalizer(() => Effect.sync(() => { (w.rt.kv as any).set = original }))
  yield* Effect.addFinalizer(() => w.rt.jobs.cancel(child.id).pipe(Effect.asVoid))
  const exit = yield* w.rt.subagents.launch({ recovery: recoveryOf(w.root.id, child.id), background: true,
    admit: w.rt.sessions.prompt({ sessionID: child.id, text: "[[C]] actual task", resume: false }),
  }).pipe(Effect.exit)
  expect(failed).toBe(true)
  expect(exit._tag).toBe("Failure")
  yield* Effect.sleep(30)
  const job = yield* w.rt.jobs.get(child.id)
  console.log("CONFIRM ready-failure", { job: job?.status, active: yield* w.rt.execution.isActive(child.id) })
  expect(job?.status).not.toBe("running")
})), 20_000)

it.live("confirmation old stop must not await a successor already started at interrupt return", () => probe("cf-current-successor", (t) => Effect.gen(function* () {
  const controls = new Controls()
  const w = yield* newWorld({ trace: t, controls, config: ON, wake: true, rootPrompt: "[[R]] old task", steps: {
    R: [() => callTool("probe_wait", { label: "old" }), () => gatedSay(controls, "successor", "R-new-answer")],
  } })
  yield* Effect.addFinalizer(() => controls.release("successor"))
  yield* controls.reached("old")
  yield* w.rt.sessions.prompt({ sessionID: w.root.id, text: "[[R]] genuine new steer", resume: false })
  const original = w.rt.execution.interrupt
  ;(w.rt.execution as any).interrupt = (id: any, options: any) => original(id, options).pipe(
    Effect.tap(() => id === w.root.id && options?.resume === true ? controls.reached("successor") : Effect.void),
  )
  yield* Effect.addFinalizer(() => Effect.sync(() => { (w.rt.execution as any).interrupt = original }))
  const stop = yield* w.rt.subagents.stop(w.root.id, { resume: true }).pipe(Effect.forkChild({ startImmediately: true }))
  yield* controls.reached("successor")
  yield* Effect.sleep(40)
  const before = stop.pollUnsafe() !== undefined
  console.log("CONFIRM await-current", { stopReturnedBeforeSuccessor: before, rootActive: yield* w.rt.execution.isActive(w.root.id) })
  yield* controls.release("successor")
  yield* Fiber.join(stop)
  expect(before).toBe(true)
})), 20_000)

for (const cancelled of [false, true])
  it.live(`confirmation watcher lifetime: ${cancelled ? "cancelled" : "success control"}`, () => probe(`cf-watch-${cancelled}`, (t) => Effect.gen(function* () {
    const controls = new Controls()
    const w = yield* newWorld({ trace: t, controls, config: ON, rootPrompt: "[[R]] parent", steps: { C: [() => gatedSay(controls, "c", "C-answer")] } })
    yield* Effect.addFinalizer(() => controls.release("c"))
    const original = w.rt.bus.subscribe
    let opened = 0
    let closed = 0
    ;(w.rt.bus as any).subscribe = (tag: any) => {
      const stream = original(tag)
      if (tag !== SessionEvent.InboxDelivered) return stream
      opened++
      return stream.pipe(Stream.ensuring(Effect.sync(() => { closed++ })))
    }
    yield* Effect.addFinalizer(() => Effect.sync(() => { (w.rt.bus as any).subscribe = original }))
    yield* w.call({ agent: "reviewer", description: "C", prompt: "[[C]] work", background: true }, "cf-launch")
    yield* controls.reached("c")
    const child = t.idOf("C")!
    if (cancelled) yield* w.rt.jobs.cancel(child)
    if (!cancelled) yield* controls.release("c")
    yield* until("child settled", () => w.rt.jobs.get(child).pipe(Effect.map((job) => job?.status !== "running")))
    yield* Effect.sleep(40)
    console.log("CONFIRM watcher", { cancelled, opened, closed })
    expect(opened).toBeGreaterThan(0)
    expect(closed).toBe(opened)
  })), 20_000)

it.live("confirmation an early notice in flight cannot wake the parent after Stop", () => probe("cf-early-stop", (t) => Effect.gen(function* () {
  const controls = new Controls()
  let childID: any
  let w: any
  w = yield* newWorld({ trace: t, controls, config: ON, wake: true, rootPrompt: "[[R]] parent", steps: {
    R: [() => say("R-idle"), () => say("R-ORPHAN")],
    C: [() => sayWithHook("A0", w.call({ agent: "reviewer", description: "follow", sessionID: childID, prompt: "[[C]] follow-up" }, "cf-follow").pipe(Effect.asVoid)), () => gatedSay(controls, "c-next", "A1")],
  } })
  yield* until("root idle", () => Effect.gen(function* () { return textsOf(t, "R").includes("R-idle") && !(yield* w.rt.execution.isActive(w.root.id)) }) as Effect.Effect<boolean>)
  const child = yield* w.rt.sessions.create({ parentID: w.root.id, agent: "reviewer", title: "C" })
  childID = child.id
  const original = w.rt.sessions.synthetic
  ;(w.rt.sessions as any).synthetic = (input: any) => input.metadata?.reply !== undefined
    ? controls.signal("early").pipe(Effect.andThen(controls.hold("early")), Effect.andThen(original(input)))
    : original(input)
  yield* Effect.addFinalizer(() => Effect.sync(() => { (w.rt.sessions as any).synthetic = original }).pipe(Effect.andThen(controls.release("early")), Effect.andThen(controls.release("c-next"))))
  yield* w.call({ agent: "reviewer", description: "C", sessionID: childID, prompt: "[[C]] first task", background: true }, "cf-launch")
  yield* controls.reached("early")
  yield* controls.reached("c-next")
  // Under the lock, the stop's intent waits for the early admission already committing: that notice is input the
  // stop finds, and its wake is decided after the intent exists, so it never wakes R.
  const stop = yield* w.rt.subagents.stop(w.root.id).pipe(Effect.forkChild({ startImmediately: true }))
  yield* Effect.sleep(100)
  const before = w.rt.script.count("R")
  yield* controls.release("early")
  yield* Fiber.join(stop)
  yield* quiesce(w.rt)
  yield* Effect.sleep(40)
  console.log("CONFIRM late-early", { before, after: w.rt.script.count("R") })
  expect(w.rt.script.count("R")).toBe(before)
})), 20_000)
