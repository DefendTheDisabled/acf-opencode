// CP-ocp-065 confirmation counterexamples (Associate-GPT, against 5a77165dbf), adopted as
// regression tests for N1 (readiness failure), N2 (recovered debt position), N3 (successor capture), S1 (watcher
// lifetime) and F6 (an early notice in flight across Stop). The acquisition restage lives in the audit file.
import { expect } from "bun:test"
import { Effect, Fiber, Layer, Stream } from "effect"
import { testEffect } from "./lib/effect"
import { Controls, buildRuntime, callTool, gatedSay, globalAt, interceptJobWrites, newDir, newWorld, probe, quiesce, ready, say, sayWithHook, textsOf, until, vacuumInto } from "./track-e-harness"
import { SubagentCompletion } from "@opencode/core/session/subagent-completion"
import { SessionEvent } from "@opencode/core/session/event"

const it = testEffect(Layer.empty)
const ON = { experimental: { subagent_depth: 4 } }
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
  let failed = false
  // The child's first record write (its readiness) fails once; every other statement runs.
  const writes = yield* interceptJobWrites(w.rt.database, (write) => !failed && write.params.includes(child.id), () =>
    Effect.suspend(() => {
      failed = true
      return Effect.die(new Error("one injected readiness write failure"))
    }),
  )
  yield* Effect.addFinalizer(() => w.rt.jobs.cancel(child.id).pipe(Effect.asVoid))
  const exit = yield* w.rt.subagents.launch({ recovery: recoveryOf(w.root.id, child.id), background: true,
    admit: w.rt.sessions.prompt({ sessionID: child.id, text: "[[C]] actual task", resume: false }),
  }).pipe(Effect.exit)
  expect(failed).toBe(true)
  expect(writes.seen.map((write) => write.sql.slice(0, 17))).toEqual(['insert into "job"'])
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

// N1: the gate opens only once the record is written. A starter waiting while the first launch's readiness write
// fails must not join that doomed generation; it starts its own, and its answer is delivered.
it.live("confirmation a starter waiting through a failed readiness write starts its own run", () => probe("cf-ready-joiner", (t) => Effect.gen(function* () {
  const controls = new Controls()
  const w = yield* newWorld({ trace: t, controls, config: ON, rootPrompt: "[[R]] parent", steps: { C: [() => say("P2-ANSWER")] } })
  const child = yield* w.rt.sessions.create({ parentID: w.root.id, agent: "reviewer" as never, title: "C" })
  const attach = w.rt.jobs.attach
  let failed = false
  ;(w.rt.jobs as any).attach = (input: any) => attach(input).pipe(Effect.tap((attached: any) => input.id === child.id && attached.type === "wait" ? controls.signal("p2-waiting") : Effect.void))
  yield* Effect.addFinalizer(() => Effect.sync(() => { (w.rt.jobs as any).attach = attach }).pipe(Effect.andThen(controls.release("first"))))
  // P1's readiness write is the child's first record write; it fails once and P2's own writes run.
  const writes = yield* interceptJobWrites(w.rt.database, (write) => !failed && write.params.includes(child.id), () =>
    Effect.suspend(() => {
      failed = true
      return Effect.die(new Error("injected readiness write failure"))
    }),
  )
  const first = yield* w.rt.subagents.launch({ recovery: recoveryOf(w.root.id, child.id), background: true,
    // P1 is held in its admission so that P2 waits on the unready gate before P1's readiness write fails.
    admit: controls.signal("first").pipe(Effect.andThen(controls.hold("first")), Effect.andThen(w.rt.sessions.prompt({ sessionID: child.id, text: "[[C]] P1", resume: false }))),
  }).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
  yield* controls.reached("first")
  const call = yield* w.call({ agent: "reviewer", description: "P2", sessionID: child.id, prompt: "[[C]] P2", background: true }, "cf-P2").pipe(Effect.forkChild({ startImmediately: true }))
  yield* controls.reached("p2-waiting")
  yield* controls.release("first")
  expect((yield* Fiber.join(first))._tag).toBe("Failure")
  expect(writes.seen.map((write) => write.sql.slice(0, 17))).toEqual(['insert into "job"'])
  const join = yield* Fiber.join(call)
  yield* until("P2's answer reached R", () => Effect.gen(function* () {
    const rows: any[] = [...(yield* w.rt.sessions.inbox(w.root.id)), ...(yield* w.rt.store.messages({ sessionID: w.root.id, order: "asc" }))]
    return rows.some((row) => row.type === "synthetic" && String(row.text ?? row.payload?.text).includes("P2-ANSWER"))
  }).pipe(Effect.orDie))
  console.log("CONFIRM ready-joiner", { receipt: join.metadata })
  expect(join.metadata?.receipt).toBe("started")
})), 20_000)

// Second confirmation R1: a launch a recovered run still owes with no receipt (the crash lost it) counts from the
// restart notice: a reply after it is a yield, a reply before it keeps its eligibility.
it.effect("confirmation a receiptless recovered launch counts from the restart notice", () => Effect.sync(() => {
  const a0 = reply("msg_a0", "A0 written before the crash")
  const y = reply("msg_y", "waiting for G")
  const a1 = reply("msg_a1", "G is done")
  const restart: any = { id: "msg_restart", type: "synthetic", metadata: { notice: "restart" }, text: "The server restarted" }
  const messages = [prompt("msg_p0"), a0, prompt("msg_p1"), restart, y, notice(), a1]
  const answers = SubagentCompletion.eligibility(messages, [], [{ notificationID: "msg_g" }])
  expect(answers.get(a0.id)).toBe(true)
  expect(answers.get(y.id)).toBe(false)
  expect(answers.get(a1.id)).toBe(true)
  // Without the recovered launch, the waiting reply would pass as an answer.
  expect(SubagentCompletion.eligibility(messages).get(y.id)).toBe(true)
  // After a second crash, the launch still counts from the first restart: the reply between the two stays a yield.
  const again: any = { ...restart, id: "msg_restart_2" }
  const twice = SubagentCompletion.eligibility([prompt("msg_p0"), a0, prompt("msg_p1"), restart, y, again, notice(), a1], [], [{ notificationID: "msg_g" }])
  expect(twice.get(a0.id)).toBe(true)
  expect(twice.get(y.id)).toBe(false)
}))

// Second confirmation R3: the completion route exists even when the optional early-answer watcher cannot start.
it.live("confirmation a failed watcher setup keeps the completion route", () => probe("cf-watch-setup", (t) => Effect.gen(function* () {
  const w = yield* newWorld({ trace: t, config: ON, rootPrompt: "[[R]] parent", steps: { C: [() => say("C-answer")] } })
  const child = yield* w.rt.sessions.create({ parentID: w.root.id, agent: "reviewer" as never, title: "C" })
  // CP-ocp-117: the watcher no longer reads the child's configuration, so its subscription is the step that fails.
  const subscribe = w.rt.bus.subscribe
  const ready = w.rt.jobs.ready
  let armed = false
  let fired = false
  ;(w.rt.jobs as any).ready = (...args: any[]) => (ready as any)(...args).pipe(Effect.tap(() => Effect.sync(() => { if (args[0] === child.id) armed = true })))
  ;(w.rt.bus as any).subscribe = (def: any, ...rest: any[]) => {
    if (!armed || fired || def !== SessionEvent.InboxDelivered) return (subscribe as any)(def, ...rest)
    fired = true
    // Thrown at the call itself, so the failure lands in the watcher's setup effect, not in the forked stream.
    throw new Error("injected subscription failure in watcher setup")
  }
  yield* Effect.addFinalizer(() => Effect.sync(() => { (w.rt.bus as any).subscribe = subscribe; (w.rt.jobs as any).ready = ready }))
  const exit = yield* w.rt.subagents.launch({ recovery: recoveryOf(w.root.id, child.id), background: true,
    admit: w.rt.sessions.prompt({ sessionID: child.id, text: "[[C]] task", resume: false }),
  }).pipe(Effect.exit)
  console.log("CONFIRM watch-setup", { fired, exit: exit._tag })
  expect(fired).toBe(true)
  expect(exit._tag).toBe("Success")
  yield* until("C's notice reached R", () => Effect.gen(function* () {
    const rows: any[] = [...(yield* w.rt.sessions.inbox(w.root.id)), ...(yield* w.rt.store.messages({ sessionID: w.root.id, order: "asc" }))]
    return rows.some((row) => row.type === "synthetic" && String(row.text ?? row.payload?.text).includes("C-answer"))
  }).pipe(Effect.orDie))
})), 20_000)

// Second confirmation R2: Stop of a delegated session whose execution is already settling ends its invocation; the
// run does not go on to drain input admitted during settlement. The input stays queued for a later continuation.
it.live("confirmation stop during settlement does not drain later input", () => probe("cf-stop-settling", (t) => Effect.gen(function* () {
  const controls = new Controls()
  const w = yield* newWorld({ trace: t, controls, config: ON, wake: true, rootPrompt: "[[R]] launch C", steps: {
    R: [() => callTool("subagent", { agent: "reviewer", description: "C", prompt: "[[C]] first", background: true }), () => say("R-idle")],
    C: [() => say("C-first"), () => say("C-second")],
  } })
  const publish = w.rt.bus.publish
  let held = false
  ;(w.rt.bus as any).publish = (def: any, data: any, options: any) => {
    if (held || def !== SessionEvent.Execution.Succeeded || data?.sessionID === w.root.id) return publish(def, data, options)
    held = true
    return controls.signal("settle").pipe(Effect.andThen(controls.hold("settle")), Effect.andThen(publish(def, data, options)))
  }
  yield* Effect.addFinalizer(() => Effect.sync(() => { (w.rt.bus as any).publish = publish }).pipe(Effect.andThen(controls.release("settle"))))
  yield* controls.reached("settle")
  const child = t.idOf("C")!
  yield* w.call({ agent: "reviewer", description: "P2", sessionID: child, prompt: "[[C]] P2", background: true }, "cf-P2")
  const stop = yield* w.rt.subagents.stop(child as never).pipe(Effect.forkChild({ startImmediately: true }))
  yield* Effect.sleep(30)
  yield* controls.release("settle")
  yield* Fiber.join(stop)
  yield* quiesce(w.rt)
  yield* Effect.sleep(100)
  const job = yield* w.rt.jobs.get(child)
  const inbox: any[] = yield* w.rt.sessions.inbox(child as never)
  console.log("CONFIRM stop-settling", { requests: w.rt.script.count("C"), job: job?.status, queued: inbox.length })
  expect(w.rt.script.count("C")).toBe(1)
  expect(job === undefined || job.status !== "running").toBe(true)
  // The input admitted during settlement is not deleted; it waits for a later real continuation.
  expect(inbox.length).toBeGreaterThan(0)
})), 20_000)

// Second confirmation R1, end to end: C launches async G, and the server dies once G's record is durable but before
// C's tool result (G's receipt) is. After recovery C waits for G and a follow-up arrives: neither waiting reply reaches
// R, early or as an earlier answer; G's real result does, and C's final answer follows it.
it.live("confirmation a recovered run whose launch receipt was lost keeps its waiting replies out", () => probe("cf-receiptless", (t) => Effect.gen(function* () {
  const controls = new Controls()
  const w = yield* newWorld({ trace: t, controls, config: ON, rootPrompt: "[[R]] parent", steps: {
    C: [() => callTool("subagent", { agent: "reviewer", description: "G", prompt: "[[G]] work", background: true })],
  } })
  const child = yield* w.rt.sessions.create({ parentID: w.root.id, agent: "reviewer" as never, title: "C" })
  t.label(child.id, "C")
  const jobReady = w.rt.jobs.ready
  ;(w.rt.jobs as any).ready = (...args: any[]) => (jobReady as any)(...args).pipe(Effect.tap(() => Effect.gen(function* () {
    if ((yield* w.rt.store.get(args[0]))?.parentID !== child.id) return
    yield* controls.signal("g-ready")
    yield* controls.hold("g-ready")
  })))
  yield* Effect.addFinalizer(() => Effect.sync(() => { (w.rt.jobs as any).ready = jobReady }).pipe(Effect.andThen(controls.release("g-ready"))))
  yield* w.rt.subagents.launch({ recovery: recoveryOf(w.root.id, child.id), background: true,
    admit: w.rt.sessions.prompt({ sessionID: child.id, text: "[[C]] launch G", resume: false }),
  })
  yield* controls.reached("g-ready")
  const receipts = (yield* w.rt.store.messages({ sessionID: child.id, order: "asc" })).flatMap((message: any) => message.type === "assistant" ? message.content.filter((part: any) => part.type === "tool" && part.state?.status === "completed") : [])
  const snapshot = yield* newDir("cf-receiptless-")
  const image = `${snapshot.path}/image.db`
  yield* vacuumInto(w.rt, image)
  const after = new Controls()
  const fresh = yield* buildRuntime({ name: "rt2", trace: t, controls: after, global: globalAt(`${snapshot.path}/rt2-home`), db: image, steps: {
    C: [() => say("Y-WAITING-FOR-G"), () => say("Z-STILL-WAITING"), () => say("C-FINAL")],
    G: [() => gatedSay(after, "g-run", "G-RESULT")],
    R: [() => say("R-after"), () => say("R-after-2"), () => say("R-after-3")],
  } })
  yield* Effect.addFinalizer(() => after.release("g-run"))
  yield* ready(fresh, w.location)
  yield* fresh.restart.resumeSuspendedSessions
  yield* after.reached("g-run")
  yield* until("C waiting", () => Effect.sync(() => textsOf(t, "C", "rt2").includes("Y-WAITING-FOR-G")))
  yield* fresh.subagents.launch({ recovery: recoveryOf(w.root.id, child.id), background: true,
    admit: fresh.sessions.prompt({ sessionID: child.id, text: "[[C]] follow-up", resume: false }),
  })
  yield* until("C answered the follow-up", () => Effect.sync(() => textsOf(t, "C", "rt2").includes("Z-STILL-WAITING")))
  yield* Effect.sleep(100)
  yield* after.release("g-run")
  yield* until("C's final answer reached R", () => Effect.gen(function* () {
    const rows: any[] = [...(yield* fresh.sessions.inbox(w.root.id)), ...(yield* fresh.store.messages({ sessionID: w.root.id, order: "asc" }))]
    return rows.some((row) => row.type === "synthetic" && String(row.text ?? row.payload?.text).includes("C-FINAL"))
  }).pipe(Effect.orDie))
  const rows: any[] = [...(yield* fresh.sessions.inbox(w.root.id)), ...(yield* fresh.store.messages({ sessionID: w.root.id, order: "asc" }))]
  const texts = rows.filter((row) => row.type === "synthetic").map((row) => String(row.text ?? row.payload?.text))
  const transcript = (yield* fresh.store.messages({ sessionID: child.id, order: "asc" })).map((message: any) => ({ id: message.id, type: message.type, finish: message.finish, completed: message.time?.completed !== undefined, error: message.error?.type, notice: message.metadata?.notice, parts: message.type === "assistant" ? message.content.map((part: any) => `${part.type}:${part.state?.status ?? ""}:${String(part.text ?? "").slice(0, 30)}`) : String(message.text ?? "").slice(0, 40) }))
  console.log("CONFIRM receiptless", { receiptsAtCrash: receipts.length, texts, transcript })
  expect(receipts.length).toBe(0)
  expect(texts.some((text) => text.includes("Y-WAITING-FOR-G") || text.includes("Z-STILL-WAITING"))).toBe(false)
  expect(texts.some((text) => text.includes("C-FINAL"))).toBe(true)
  // The launch step the crash cut off (completed by restart, with no finish) is not a reply, so nothing is bundled.
  expect(texts.some((text) => text.includes(SubagentCompletion.EARLIER_HEADING))).toBe(false)
})), 30_000)

// Third confirmation: after the first recovery, G's result arrives (G is no longer owed) and the server dies again
// while C is still answering the follow-up. The second recovery must still know G was launched without a receipt, so
// C's earlier waiting reply is never bundled as an answer; C's real answer reaches R.
it.live("confirmation a second recovery still knows a receiptless launch whose result arrived in between", () => probe("cf-receiptless-2", (t) => Effect.gen(function* () {
  const controls = new Controls()
  const w = yield* newWorld({ trace: t, controls, config: ON, rootPrompt: "[[R]] parent", steps: {
    C: [() => callTool("subagent", { agent: "reviewer", description: "G", prompt: "[[G]] work", background: true })],
  } })
  const child = yield* w.rt.sessions.create({ parentID: w.root.id, agent: "reviewer" as never, title: "C" })
  t.label(child.id, "C")
  const jobReady = w.rt.jobs.ready
  ;(w.rt.jobs as any).ready = (...args: any[]) => (jobReady as any)(...args).pipe(Effect.tap(() => Effect.gen(function* () {
    if ((yield* w.rt.store.get(args[0]))?.parentID !== child.id) return
    yield* controls.signal("g-ready")
    yield* controls.hold("g-ready")
  })))
  yield* Effect.addFinalizer(() => Effect.sync(() => { (w.rt.jobs as any).ready = jobReady }).pipe(Effect.andThen(controls.release("g-ready"))))
  yield* w.rt.subagents.launch({ recovery: recoveryOf(w.root.id, child.id), background: true,
    admit: w.rt.sessions.prompt({ sessionID: child.id, text: "[[C]] launch G", resume: false }),
  })
  yield* controls.reached("g-ready")
  const first = yield* newDir("cf-receiptless2a-")
  yield* vacuumInto(w.rt, `${first.path}/image.db`)
  // First recovery: C waits for G; the follow-up's answer is held while G's result arrives and is acknowledged.
  const mid = new Controls()
  const rt2 = yield* buildRuntime({ name: "rt2", trace: t, controls: mid, global: globalAt(`${first.path}/rt2-home`), db: `${first.path}/image.db`, steps: {
    C: [() => say("Y-WAITING-FOR-G"), () => gatedSay(mid, "c-p2", "Z-NEVER-WRITTEN")],
    G: [() => gatedSay(mid, "g-run", "G-RESULT")],
  } })
  yield* Effect.addFinalizer(() => mid.release("g-run").pipe(Effect.andThen(mid.release("c-p2"))))
  yield* ready(rt2, w.location)
  yield* rt2.restart.resumeSuspendedSessions
  yield* mid.reached("g-run")
  yield* until("C waiting", () => Effect.sync(() => textsOf(t, "C", "rt2").includes("Y-WAITING-FOR-G")))
  yield* rt2.subagents.launch({ recovery: recoveryOf(w.root.id, child.id), background: true,
    admit: rt2.sessions.prompt({ sessionID: child.id, text: "[[C]] follow-up", resume: false }),
  })
  yield* mid.reached("c-p2")
  yield* mid.release("g-run")
  yield* until("G's result admitted into C and acknowledged", () => Effect.gen(function* () {
    const records = (yield* rt2.jobs.pendingBackground).filter((record: any) => record.recovery.kind === "subagent" && record.recovery.parentSessionID === child.id)
    const rows: any[] = [...(yield* rt2.sessions.inbox(child.id)), ...(yield* rt2.store.messages({ sessionID: child.id, order: "asc" }))]
    return records.length === 0 && rows.some((row) => row.type === "synthetic" && String(row.text ?? row.payload?.text).includes("G-RESULT"))
  }).pipe(Effect.orDie))
  const record = (yield* rt2.jobs.pendingBackground).find((background: any) => background.recovery.childSessionID === child.id)
  const second = yield* newDir("cf-receiptless2b-")
  yield* vacuumInto(rt2, `${second.path}/image.db`)
  // Second recovery: G is no longer owed, but the run's record still names it.
  const rt3 = yield* buildRuntime({ name: "rt3", trace: t, controls: new Controls(), global: globalAt(`${second.path}/rt3-home`), db: `${second.path}/image.db`, steps: {
    C: [() => say("A1-REAL"), () => say("A1-REAL-2")],
    R: [() => say("R-after"), () => say("R-after-2")],
  } })
  yield* ready(rt3, w.location)
  yield* rt3.restart.resumeSuspendedSessions
  yield* until("C's real answer reached R", () => Effect.gen(function* () {
    const rows: any[] = [...(yield* rt3.sessions.inbox(w.root.id)), ...(yield* rt3.store.messages({ sessionID: w.root.id, order: "asc" }))]
    return rows.some((row) => row.type === "synthetic" && String(row.text ?? row.payload?.text).includes("A1-REAL"))
  }).pipe(Effect.orDie))
  const rows: any[] = [...(yield* rt3.sessions.inbox(w.root.id)), ...(yield* rt3.store.messages({ sessionID: w.root.id, order: "asc" }))]
  const texts = rows.filter((row) => row.type === "synthetic").map((row) => String(row.text ?? row.payload?.text))
  console.log("CONFIRM receiptless-2", { recorded: (record?.recovery as any)?.recovered, texts })
  expect(((record?.recovery as any)?.recovered ?? []).length).toBe(1)
  expect(texts.some((text) => text.includes("Y-WAITING-FOR-G"))).toBe(false)
  expect(texts.some((text) => text.includes("A1-REAL"))).toBe(true)
})), 40_000)
