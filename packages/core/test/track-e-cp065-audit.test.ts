// CP-ocp-065 implementation-audit counterexamples (Associate-GPT ses_e9bb1d71affegq6V1BQBxRdD5b, at 6d99b9f394),
// adopted as regression tests for audit findings F1-F11. Each pair runs a contract case and its confusable control.
import { expect } from "bun:test"
import { Effect, Fiber, Layer } from "effect"
import { SessionNotice } from "@opencode/core/session/notice"
import { testEffect } from "./lib/effect"
import { Controls, buildRuntime, callTool, gatedSay, globalAt, interceptJobWrites, newDir, newWorld, probe, quiesce, ready, say, sayWithHook, seedJob, starts, textsOf, until, vacuumInto } from "./track-e-harness"

const it = testEffect(Layer.empty)
const ON = { experimental: { subagent_depth: 4, subagent_attached_return: true } }
const recoveryOf = (parent: string, child: string) => ({ kind: "subagent" as const, parentSessionID: parent as never, childSessionID: child as never, agent: "reviewer", description: "audit child" })

// Opposite controls: an ancestor stop DOES await this same cleanup; a direct stop must too.
for (const direct of [false, true])
  it.live(`audit selected-session closure: ${direct ? "direct child stop" : "ancestor control"}`, () =>
    probe(`audit-own-${direct}`, (t) => Effect.gen(function* () {
      const controls = new Controls()
      const w = yield* newWorld({ trace: t, controls, config: ON, wake: true, rootPrompt: "[[R]] launch C", steps: {
        R: [() => callTool("subagent", { agent: "reviewer", description: "child", prompt: "[[C]] work", background: true }), () => say("R-idle")],
        C: [() => callTool("probe_wait", { label: "c!" })],
      } })
      yield* Effect.addFinalizer(() => controls.release("c!-cleanup"))
      yield* controls.reached("c!")
      yield* until("root idle", () => Effect.gen(function* () { return textsOf(t, "R").includes("R-idle") && !(yield* w.rt.execution.isActive(w.root.id)) }))
      const C = t.idOf("C")!
      const stop = yield* w.rt.subagents.stop((direct ? C : w.root.id) as never).pipe(Effect.forkChild({ startImmediately: true }))
      yield* controls.reached("c!-cleanup")
      yield* Effect.sleep(30)
      console.log("AUDIT own-stop", { direct, returnedBeforeCleanup: stop.pollUnsafe() !== undefined, active: yield* w.rt.execution.isActive(C as never) })
      expect(stop.pollUnsafe()).toBeUndefined()
      yield* controls.release("c!-cleanup")
      expect(yield* Fiber.join(stop)).toBe(true)
    })), 20_000)

// Fix (F6, confirmation F6): each admission attempt classifies and commits under the lock a stop takes to register
// its intent. Three cases: a pre-marked evidence notice stays passive (control); an ordinary admission already
// committing when the stop begins finishes first, as input the stop finds, and is never woken afterwards; one that
// begins once the intent exists is a stored notice and never wakes the receiver.
for (const mode of ["evidence control", "ordinary crossing", "after intent"] as const)
  it.live(`audit delivery crossing Stop: ${mode}`, () =>
    probe(`audit-delivery-${mode.replace(" ", "-")}`, (t) => Effect.gen(function* () {
      const controls = new Controls()
      const w = yield* newWorld({ trace: t, controls, config: ON, wake: true, rootPrompt: "[[R]] parent", steps: { R: [() => say("R-idle"), () => say("ORPHAN-AFTER-STOP")] } })
      yield* until("root idle", () => Effect.gen(function* () { return textsOf(t, "R").includes("R-idle") && !(yield* w.rt.execution.isActive(w.root.id)) }))
      const child = yield* w.rt.sessions.create({ parentID: w.root.id, agent: "reviewer" as never, title: "C" })
      const recovery = recoveryOf(w.root.id, child.id)
      yield* w.rt.jobs.start({ id: child.id, type: "subagent", recovery, run: Effect.succeed("C-done") })
      yield* w.rt.jobs.wait({ id: child.id })
      const info = (yield* w.rt.jobs.background(child.id))!
      if (mode === "evidence control") yield* w.rt.jobs.mark({ id: child.id, generation: info.generation }, { evidence: true })
      const before = w.rt.script.count("R")
      const started = starts(t, "R")
      const original = w.rt.sessions.synthetic
      const interrupt = w.rt.execution.interrupt
      yield* Effect.addFinalizer(() => Effect.sync(() => { (w.rt.sessions as any).synthetic = original; (w.rt.execution as any).interrupt = interrupt }).pipe(Effect.andThen(controls.release("admission")), Effect.andThen(controls.release("stopping"))))
      if (mode === "after intent") {
        // Hold the stop after it registered its intent, then deliver.
        ;(w.rt.execution as any).interrupt = (id: any, options: any) => id === w.root.id
          ? controls.signal("stopping").pipe(Effect.andThen(controls.hold("stopping")), Effect.andThen(interrupt(id, options)))
          : interrupt(id, options)
        const stop = yield* w.rt.subagents.stop(w.root.id).pipe(Effect.forkChild({ startImmediately: true }))
        yield* controls.reached("stopping")
        yield* w.rt.subagents.deliver({ ...info, recovery })
        yield* controls.release("stopping")
        yield* Fiber.join(stop)
      } else {
        ;(w.rt.sessions as any).synthetic = (input: any) => input.metadata?.source === "subagent"
          ? controls.signal("admission").pipe(Effect.andThen(controls.hold("admission")), Effect.andThen(original(input)))
          : original(input)
        // The delivery is held between its commit and its wake decision (at the version bump), so the stop registers
        // and finishes in between: the wake decision must then find the stop and leave R asleep.
        const bump = w.rt.jobs.bump
        ;(w.rt.jobs as any).bump = controls.signal("bumped").pipe(Effect.andThen(controls.hold("bump")), Effect.andThen(bump))
        yield* Effect.addFinalizer(() => Effect.sync(() => { (w.rt.jobs as any).bump = bump }).pipe(Effect.andThen(controls.release("bump"))))
        const delivery = yield* w.rt.subagents.deliver({ ...info, recovery }).pipe(Effect.forkChild({ startImmediately: true }))
        yield* controls.reached("admission")
        const stop = yield* w.rt.subagents.stop(w.root.id).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Effect.sleep(50)
        // The stop registers its intent only after the admission in progress has committed.
        expect(stop.pollUnsafe()).toBeUndefined()
        yield* controls.release("admission")
        yield* controls.reached("bumped")
        yield* Fiber.join(stop)
        yield* controls.release("bump")
        yield* Fiber.join(delivery)
      }
      yield* quiesce(w.rt)
      const rows: any[] = [...(yield* w.rt.sessions.inbox(w.root.id)), ...(yield* w.rt.store.messages({ sessionID: w.root.id, order: "asc" }))]
      const row = rows.find((row) => row.id === info.notificationID)
      const marker = (row?.payload?.metadata ?? row?.metadata)?.[SessionNotice.KEY]
      console.log("AUDIT stop-crossing", { mode, before, after: w.rt.script.count("R"), stored: marker !== undefined })
      expect(row).toBeDefined()
      expect(w.rt.script.count("R")).toBe(before)
      // Not even a turn that the stop then interrupts: R is never started.
      expect(starts(t, "R")).toBe(started)
      if (mode === "ordinary crossing") expect(marker).toBeUndefined()
      else expect(marker).toMatchObject({ producer: "subagent" })
    })), 20_000)

// A running generation appears between restart's initial census and its recover call. Only timing is intercepted;
// launch, recovery, real Job gates and the complete Session runner are unchanged.
for (const race of [false, true])
  it.live(`audit recovery attach reservation: ${race ? "racing launch" : "normal launch control"}`, () =>
    probe(`audit-recover-${race}`, (t) => Effect.gen(function* () {
      const controls = new Controls()
      const w = yield* newWorld({ trace: t, controls, config: ON, rootPrompt: "[[R]] parent", steps: { C: [() => gatedSay(controls, "c", "C-done"), () => say("C-after-restart")] } })
      yield* Effect.addFinalizer(() => controls.release("c").pipe(Effect.andThen(controls.release("prepare"))))
      const child = yield* w.rt.sessions.create({ parentID: w.root.id, agent: "reviewer" as never, title: "C" })
      let restart: any
      const original = w.rt.store.countResume
      if (race) {
        yield* w.rt.store.claim(child.id)
        yield* seedJob(w.rt.database, { id: child.id, notificationID: "msg_audit_old" as never, recovery: recoveryOf(w.root.id, child.id), status: "running" })
        ;(w.rt.store as any).countResume = (id: any) => id === child.id
          ? controls.signal("prepare").pipe(Effect.andThen(controls.hold("prepare")), Effect.andThen(original(id)))
          : original(id)
        yield* Effect.addFinalizer(() => Effect.sync(() => { (w.rt.store as any).countResume = original }))
        restart = yield* w.rt.restart.resumeSuspendedSessions.pipe(Effect.forkChild({ startImmediately: true }))
        yield* controls.reached("prepare")
      }
      yield* w.call({ agent: "reviewer", description: "new call", sessionID: child.id, prompt: "[[C]] real new prompt", background: true }, "audit-new")
      yield* controls.reached("c")
      if (race) { yield* controls.release("prepare"); yield* Fiber.join(restart) }
      yield* controls.release("c")
      yield* until("C execution ended", () => w.rt.execution.isActive(child.id).pipe(Effect.map((active) => !active)))
      yield* Effect.sleep(150)
      const info = yield* w.rt.jobs.get(child.id)
      console.log("AUDIT recover-reservation", { race, job: info?.status, active: yield* w.rt.execution.isActive(child.id) })
      expect(info?.status).not.toBe("running")
    })), 20_000)

it.live("audit earlier launch debt must disqualify a new run's waiting yield", () =>
  probe("audit-inherited-debt", (t) => Effect.gen(function* () {
    const controls = new Controls()
    let w: any
    let childID: any
    w = yield* newWorld({ trace: t, controls, config: ON, rootPrompt: "[[R]] parent", steps: {
      C: [
        () => callTool("subagent", { agent: "reviewer", description: "G", prompt: "[[G]] slow", background: true }),
        () => say("old-yield"),
        () => sayWithHook("NEW-YIELD-STILL-WAITING-FOR-G", w.call({ agent: "reviewer", description: "follow", sessionID: childID, prompt: "[[C]] follow-up" }, "audit-follow").pipe(Effect.asVoid)),
        () => gatedSay(controls, "c-next", "C-final"),
        () => say("C-after-G"),
      ],
      G: [() => gatedSay(controls, "g", "G-final")],
    } })
    yield* Effect.addFinalizer(() => controls.release("g").pipe(Effect.andThen(controls.release("c-next"))))
    const child = yield* w.rt.sessions.create({ parentID: w.root.id, agent: "reviewer", title: "C" })
    childID = child.id
    // Legitimate person-driven child session, with no surrounding SubagentJob. Its launched G is durable debt.
    yield* w.rt.sessions.prompt({ sessionID: childID, text: "[[C]] person-driven work" })
    yield* until("old child idle but G live", () => Effect.gen(function* () { return textsOf(t, "C").includes("old-yield") && !(yield* w.rt.execution.isActive(childID)) }) as Effect.Effect<boolean>)
    yield* w.call({ agent: "reviewer", description: "continue C", sessionID: childID, prompt: "[[C]] continue", background: true }, "audit-continue")
    yield* controls.reached("c-next")
    yield* Effect.sleep(150)
    const leaked = t.entries.filter((entry: any) => entry.kind.endsWith(":session.inbox.enqueued") && entry.data?.sessionID === "R" && String(entry.fullText).includes("NEW-YIELD-STILL-WAITING-FOR-G"))
    console.log("AUDIT inherited-debt", { leaked: leaked.length, G: (yield* w.rt.jobs.get(t.idOf("G")))?.status })
    expect(leaked).toHaveLength(0)
  })), 20_000)

for (const replacement of [false, true])
  it.live(`audit stop marks every outstanding notification: ${replacement ? "replaced slot" : "single-generation control"}`, () =>
    probe(`audit-record-${replacement}`, (t) => Effect.gen(function* () {
      const w = yield* newWorld({ trace: t, config: ON, wake: true, rootPrompt: "[[R]] parent", steps: { R: [() => say("R-idle")] } })
      yield* until("root idle", () => Effect.gen(function* () { return textsOf(t, "R").includes("R-idle") && !(yield* w.rt.execution.isActive(w.root.id)) }))
      const child = yield* w.rt.sessions.create({ parentID: w.root.id, agent: "reviewer" as never, title: "C" })
      const recovery = recoveryOf(w.root.id, child.id)
      yield* w.rt.jobs.start({ id: child.id, type: "subagent", recovery, run: Effect.succeed("old-result") })
      yield* w.rt.jobs.wait({ id: child.id })
      const old = (yield* w.rt.jobs.background(child.id))!
      if (replacement) yield* w.rt.jobs.start({ id: child.id, type: "subagent", recovery, background: true, run: Effect.never })
      yield* w.rt.subagents.stop(w.root.id)
      const pending = yield* w.rt.jobs.pendingBackground
      const oldRecord = pending.find((item) => item.notificationID === old.notificationID)
      console.log("AUDIT old-record", { replacement, evidence: oldRecord?.evidence, records: pending.length })
      expect(oldRecord?.evidence).toBe(true)
    })), 20_000)

it.live("audit failed initial admission cannot orphan an already-accepted join", () =>
  probe("audit-initial-failure", (t) => Effect.gen(function* () {
    const controls = new Controls()
    const w = yield* newWorld({ trace: t, controls, config: ON, rootPrompt: "[[R]] parent", steps: { C: [() => say("P2-ANSWER")] } })
    yield* Effect.addFinalizer(() => controls.release("first"))
    const child = yield* w.rt.sessions.create({ parentID: w.root.id, agent: "reviewer" as never, title: "C" })
    const first = yield* w.rt.subagents.launch({ recovery: recoveryOf(w.root.id, child.id), background: true,
      admit: controls.signal("first").pipe(Effect.andThen(controls.hold("first")), Effect.andThen(Effect.fail(new Error("injected prompt preparation failure"))))
    }).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
    yield* controls.reached("first")
    // Fix (F3): P2 arriving during P1's initial admission waits rather than joining a generation that may never
    // start; once P1's admission fails, P2 starts its own generation and its answer is delivered.
    const original = w.rt.jobs.attach
    ;(w.rt.jobs as any).attach = (input: any) => original(input).pipe(Effect.tap((attached) => input.id === child.id && attached.type === "wait" ? controls.signal("p2-waiting") : Effect.void))
    yield* Effect.addFinalizer(() => Effect.sync(() => { (w.rt.jobs as any).attach = original }))
    const call = yield* w.call({ agent: "reviewer", description: "P2", sessionID: child.id, prompt: "[[C]] P2", background: true }, "audit-P2").pipe(Effect.forkChild({ startImmediately: true }))
    yield* controls.reached("p2-waiting")
    expect(textsOf(t, "C").includes("P2-ANSWER")).toBe(false)
    yield* controls.release("first")
    expect((yield* Fiber.join(first))._tag).toBe("Failure")
    const join = yield* Fiber.join(call)
    yield* quiesce(w.rt)
    const rows = [...(yield* w.rt.store.messages({ sessionID: w.root.id, order: "asc" })), ...(yield* w.rt.sessions.inbox(w.root.id))]
    const delivered = rows.filter((row: any) => row.type === "synthetic" && String(row.text ?? row.payload?.text).includes("P2-ANSWER"))
    console.log("AUDIT initial-failure", { receipt: join.metadata, childAnswered: textsOf(t, "C").includes("P2-ANSWER"), deliveries: delivered.length })
    expect(join.metadata?.receipt).toBe("started")
    expect(delivered.length).toBeGreaterThan(0)
  })), 20_000)

it.live("audit a skipped post-epoch successor must not be awaited by the old stop", () =>
  probe("audit-successor-wait", (t) => Effect.gen(function* () {
    const controls = new Controls()
    const w = yield* newWorld({ trace: t, controls, config: ON, wake: true, rootPrompt: "[[R]] launch old C", steps: {
      R: [
        () => callTool("subagent", { agent: "reviewer", description: "old C", prompt: "[[C]] old work", background: true }),
        () => callTool("probe_wait", { label: "r" }),
        () => callTool("subagent", { agent: "reviewer", description: "new G", prompt: "[[G]] successor work", background: true }),
        () => say("R-successor-idle"),
      ],
      C: [() => callTool("probe_wait", { label: "c!" })],
      G: [() => gatedSay(controls, "g", "G-new-done")],
    } })
    yield* Effect.addFinalizer(() => controls.release("c!-cleanup").pipe(Effect.andThen(controls.release("g"))))
    yield* controls.reached("r")
    yield* controls.reached("c!")
    yield* w.rt.sessions.prompt({ sessionID: w.root.id, text: "[[R]] a person's genuine steer", resume: false })
    const stop = yield* w.rt.subagents.stop(w.root.id, { resume: true }).pipe(Effect.forkChild({ startImmediately: true }))
    yield* controls.reached("c!-cleanup")
    yield* controls.reached("g")
    yield* until("R successor idle", () => Effect.gen(function* () { return textsOf(t, "R").includes("R-successor-idle") && !(yield* w.rt.execution.isActive(w.root.id)) }))
    yield* controls.release("c!-cleanup")
    yield* until("old C is closed", () => w.rt.execution.isActive(t.idOf("C")! as never).pipe(Effect.map((active) => !active)))
    yield* Effect.sleep(150)
    const returnedBeforeG = stop.pollUnsafe() !== undefined
    console.log("AUDIT successor-wait", { stopReturned: returnedBeforeG, G: (yield* w.rt.jobs.get(t.idOf("G")!))?.status, oldCIdle: !(yield* w.rt.execution.isActive(t.idOf("C")! as never)) })
    // The successor's own notice is not this stop's: it is never filed as evidence.
    const successor = (yield* w.rt.jobs.get(t.idOf("G")!))!
    expect(successor.notificationID).toBeDefined()
    expect((yield* w.rt.jobs.marks({ notificationID: successor.notificationID! }))?.evidence).not.toBe(true)
    yield* controls.release("g")
    yield* Fiber.join(stop)
    console.log("AUDIT successor-wait-after-G", { stopReturned: stop.pollUnsafe() !== undefined })
    expect(returnedBeforeG).toBe(true)
  })), 20_000)

it.live("audit a replacement appearing during cancel-first survives the stale interrupt", () =>
  probe("audit-cancel-first", (t) => Effect.gen(function* () {
    const controls = new Controls()
    const w = yield* newWorld({ trace: t, controls, config: ON, wake: true, rootPrompt: "[[R]] launch C", steps: {
      R: [() => callTool("subagent", { agent: "reviewer", description: "old C", prompt: "[[C]] old", background: true }), () => say("R-idle")],
      C: [() => gatedSay(controls, "c", "C-old"), () => say("C-new")],
    } })
    yield* Effect.addFinalizer(() => controls.release("c").pipe(Effect.andThen(controls.release("post-cancel"))))
    yield* controls.reached("c")
    yield* until("R idle", () => Effect.gen(function* () { return textsOf(t, "R").includes("R-idle") && !(yield* w.rt.execution.isActive(w.root.id)) }))
    const child = t.idOf("C")!
    const old = (yield* w.rt.jobs.get(child))!
    const original = w.rt.jobs.cancel
    let delayed = false
    ;(w.rt.jobs as any).cancel = (id: string, options: any) => original(id, options).pipe(Effect.tap(() => {
      if (id !== child || options?.generation !== old.generation || delayed) return Effect.void
      delayed = true
      return controls.signal("post-cancel").pipe(Effect.andThen(controls.hold("post-cancel")))
    }))
    yield* Effect.addFinalizer(() => Effect.sync(() => { (w.rt.jobs as any).cancel = original }))
    const stop = yield* w.rt.subagents.stop(w.root.id).pipe(Effect.forkChild({ startImmediately: true }))
    yield* controls.reached("post-cancel")
    yield* w.call({ agent: "reviewer", description: "new C", sessionID: child, prompt: "[[C]] new", background: true }, "audit-new-gen")
    const newer = (yield* w.rt.jobs.get(child))!
    expect(newer.generation!).toBeGreaterThan(old.generation!)
    yield* controls.release("post-cancel")
    yield* Fiber.join(stop)
    const after = yield* w.rt.jobs.get(child)
    console.log("AUDIT cancel-first", { old: old.generation, newer: newer.generation, after: after?.status, active: yield* w.rt.execution.isActive(child as never) })
    expect(after?.generation).toBe(newer.generation)
    expect(after?.status).toBe("running")
  })), 20_000)

it.live("audit a launch waiting behind a seal rechecks its caller's stop fence", () =>
  probe("audit-launch-fence", (t) => Effect.gen(function* () {
    const controls = new Controls()
    const w = yield* newWorld({ trace: t, controls, config: ON, wake: true, rootPrompt: "[[R]] launch C", steps: {
      R: [() => callTool("subagent", { agent: "reviewer", description: "C", prompt: "[[C]] old", background: true }), () => say("R-idle")],
      C: [() => callTool("probe_wait", { label: "c!" })],
      G: [() => gatedSay(controls, "g", "G-late")],
    } })
    yield* Effect.addFinalizer(() => controls.release("c!-cleanup").pipe(Effect.andThen(controls.release("g"))))
    yield* controls.reached("c!")
    yield* until("R idle", () => Effect.gen(function* () { return textsOf(t, "R").includes("R-idle") && !(yield* w.rt.execution.isActive(w.root.id)) }))
    const D = yield* w.rt.sessions.create({ parentID: w.root.id, agent: "reviewer" as never, title: "D" })
    const G = yield* w.rt.sessions.create({ parentID: D.id, agent: "reviewer" as never, title: "G" })
    const recovery = recoveryOf(D.id, G.id)
    const prior = yield* w.rt.jobs.start({ id: G.id, type: "subagent", recovery, run: Effect.never })
    yield* w.rt.jobs.seal(G.id, prior.generation!)
    const original = w.rt.jobs.attach
    ;(w.rt.jobs as any).attach = (input: any) => original(input).pipe(Effect.tap((attached) => input.id === G.id && attached.type === "wait" ? controls.signal("waiting") : Effect.void))
    yield* Effect.addFinalizer(() => Effect.sync(() => { (w.rt.jobs as any).attach = original }))
    const launch = yield* w.rt.subagents.launch({ recovery, background: true, admit: w.rt.sessions.prompt({ sessionID: G.id, text: "[[G]] late call", resume: false }) }).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
    yield* controls.reached("waiting")
    const stop = yield* w.rt.subagents.stop(w.root.id).pipe(Effect.forkChild({ startImmediately: true }))
    yield* controls.reached("c!-cleanup")
    const exit = yield* Fiber.join(launch)
    console.log("AUDIT launch-fence", { tag: exit._tag, started: exit._tag === "Success" ? exit.value.type : "refused" })
    yield* controls.release("c!-cleanup")
    yield* controls.release("g")
    yield* Fiber.join(stop)
    expect(exit._tag).toBe("Failure")
  })), 20_000)

// Fix (F4; confirmation fixture review): interruption pending when `attach` returns (the acquired generation is
// latched before any preparation) and interruption during admission both settle the generation and run nothing.
// Interruption that lands while readiness is being published, after admission, leaves a launched async run that is
// observed: its notice still reaches the caller.
for (const when of ["attach", "admit", "publication"] as const)
  it.live(`audit interruption while acquiring launch ownership: ${when}`, () =>
    probe(`audit-acquire-${when}`, (t) => Effect.gen(function* () {
      const controls = new Controls()
      const w = yield* newWorld({ trace: t, controls, config: ON, rootPrompt: "[[R]] parent", steps: { C: [() => gatedSay(controls, "c", "C-done")] } })
      yield* Effect.addFinalizer(() => controls.release("critical").pipe(Effect.andThen(controls.release("c"))))
      const child = yield* w.rt.sessions.create({ parentID: w.root.id, agent: "reviewer" as never, title: "C" })
      const latch = controls.signal("critical").pipe(Effect.andThen(controls.hold("critical")))
      const attach = w.rt.jobs.attach
      yield* Effect.addFinalizer(() => Effect.sync(() => { (w.rt.jobs as any).attach = attach }))
      if (when === "attach")
        (w.rt.jobs as any).attach = (input: any) => attach(input).pipe(Effect.tap((accepted: any) => input.id === child.id && accepted.type === "started" ? latch : Effect.void))
      let held = false
      // Publication: the latch follows the child's first successful record write (its readiness), inside `ready`.
      const writes = when !== "publication" ? undefined : yield* interceptJobWrites(
        w.rt.database,
        (write) => !held && write.params.includes(child.id),
        (statement) => statement.pipe(Effect.tap(() => Effect.suspend(() => {
          held = true
          return latch
        }))),
      )
      const prompt = w.rt.sessions.prompt({ sessionID: child.id, text: "[[C]] actual prompt", resume: false })
      const launch = yield* w.rt.subagents.launch({ recovery: recoveryOf(w.root.id, child.id), background: true,
        admit: when === "admit" ? latch.pipe(Effect.andThen(prompt)) : prompt,
      }).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
      yield* controls.reached("critical")
      const interrupt = yield* Fiber.interrupt(launch).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Effect.yieldNow
      yield* controls.release("critical")
      yield* Fiber.join(interrupt)
      yield* Effect.sleep(40)
      const job = yield* w.rt.jobs.get(child.id)
      console.log("AUDIT acquire-interruption", { when, job: job?.status, requests: w.rt.script.count("C") })
      if (when !== "publication") {
        expect(job?.status).not.toBe("running")
        expect(w.rt.script.count("C")).toBe(0)
        return
      }
      expect(job?.status).toBe("running")
      expect(held).toBe(true)
      expect(writes?.seen.map((write) => write.sql.slice(0, 17))).toEqual(['insert into "job"'])
      yield* controls.release("c")
      yield* until("C's notice reached R", () => Effect.gen(function* () {
        const rows: any[] = [...(yield* w.rt.sessions.inbox(w.root.id)), ...(yield* w.rt.store.messages({ sessionID: w.root.id, order: "asc" }))]
        return rows.some((row) => row.type === "synthetic" && (row.payload?.metadata ?? row.metadata)?.childID === child.id)
      }).pipe(Effect.orDie))
    })), 20_000)

for (const admitted of [true, false])
  it.live(`audit crash before initial admission: ${admitted ? "admitted control" : "reserved-only record"}`, () =>
    probe(`audit-crash-${admitted}`, (t) => Effect.gen(function* () {
      const controls = new Controls()
      // Fix (F11): the control's crash image is taken once the launch is accepted and the child is working (the
      // record is written when the initial admission succeeds); the contract case is taken before admission.
      const w = yield* newWorld({ trace: t, controls, config: ON, rootPrompt: "[[R]] parent", steps: { C: [() => gatedSay(controls, "c-run", "C-first")] } })
      yield* Effect.addFinalizer(() => controls.release("prompt").pipe(Effect.andThen(controls.release("c-run"))))
      const child = yield* w.rt.sessions.create({ parentID: w.root.id, agent: "reviewer" as never, title: "C" })
      t.label(child.id, "C")
      const prompt = w.rt.sessions.prompt({ sessionID: child.id, text: "[[C]] THE-ACTUAL-TASK", resume: false })
      yield* w.rt.subagents.launch({ recovery: recoveryOf(w.root.id, child.id), background: true,
        admit: admitted ? prompt : controls.signal("prompt").pipe(Effect.andThen(controls.hold("prompt")), Effect.andThen(prompt)),
      }).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
      yield* controls.reached(admitted ? "c-run" : "prompt")
      const before = yield* w.rt.store.messages({ sessionID: child.id, order: "asc" })
      const snapshot = yield* newDir("audit-crash-")
      const image = `${snapshot.path}/image.db`
      yield* vacuumInto(w.rt, image)
      const fresh = yield* buildRuntime({ name: "rt2", trace: t, controls: new Controls(), global: globalAt(`${snapshot.path}/rt2-home`), db: image, steps: { C: [() => say("C-recovered")], R: [() => say("R-after")] } })
      yield* ready(fresh, w.location)
      yield* fresh.restart.resumeSuspendedSessions
      yield* quiesce(fresh)
      const executions = starts(t, "C", "rt2")
      console.log("AUDIT initial-crash", { admitted, initialRows: before.length, childExecutionsAfterRecovery: executions, requests: fresh.script.requests.map((request: any) => ({ key: request.key, rendered: request.rendered })) })
      expect(executions > 0).toBe(admitted)
    })), 20_000)

// Fix (F1): an interrupt's settled hook cancels only the generation running when the interrupt was accepted. A
// replacement registered while the interrupted execution is still cleaning up keeps running and completes.
it.live("audit a replacement registered during interrupt cleanup survives the settled hook", () =>
  probe("audit-settled-hook", (t) => Effect.gen(function* () {
    const controls = new Controls()
    const w = yield* newWorld({ trace: t, controls, config: ON, wake: true, rootPrompt: "[[R]] launch C", steps: {
      R: [() => callTool("subagent", { agent: "reviewer", description: "old C", prompt: "[[C]] old", background: true }), () => say("R-idle")],
      C: [() => callTool("probe_wait", { label: "c!" }), () => say("C-new")],
    } })
    yield* Effect.addFinalizer(() => controls.release("c!-cleanup"))
    yield* controls.reached("c!")
    const child = t.idOf("C")!
    const old = (yield* w.rt.jobs.get(child))!
    yield* w.rt.execution.interrupt(child as never)
    yield* controls.reached("c!-cleanup")
    yield* w.rt.jobs.cancel(child, { generation: old.generation })
    yield* w.call({ agent: "reviewer", description: "new C", sessionID: child, prompt: "[[C]] new", background: true }, "audit-replacement")
    const newer = (yield* w.rt.jobs.get(child))!
    expect(newer.generation!).toBeGreaterThan(old.generation!)
    yield* controls.release("c!-cleanup")
    // The replacement completes (C writes its new reply) and its notice reaches R as completed.
    const notice: any = yield* until("replacement notice in R", () => Effect.gen(function* () {
      const rows: any[] = [...(yield* w.rt.sessions.inbox(w.root.id)), ...(yield* w.rt.store.messages({ sessionID: w.root.id, order: "asc" }))]
      return rows.find((row) => row.type === "synthetic" && String(row.text ?? row.payload?.text).includes("C-new"))
    }).pipe(Effect.orDie))
    const text = String(notice.text ?? notice.payload?.text)
    console.log("AUDIT settled-hook", { old: old.generation, newer: newer.generation, text: text.slice(0, 120) })
    expect(text).toContain(`state="completed"`)
  })), 20_000)
