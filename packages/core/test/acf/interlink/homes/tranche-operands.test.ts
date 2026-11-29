import { expect, test } from "bun:test"
import path from "node:path"
import { firstTaskPrompt } from "../../../../../cli/script/interlink-homes-first-prompt"
import { COPY_CLOSED, plans, type Plan, type Step } from "../peer/h/plans"
import { InterlinkText } from "../../../../src/acf/interlink/text"
import { isPassiveText } from "./model"
import { failureFact, foundSession, initialCases, initialSuite, listenerLossSide, nFixtureOperand, outcomeItem, plannedCrash, receiverCrashCut,
  copyCase, deliveredNoticeLayout, downgradeFamily, firstAttemptRefusal, h2cAddedRow, h2cClockProblem, h2cCue, h2cProblems, namesBoot, preKPermit, resolvePlanArgs, selectedPlan, selectedSide, slice8Case, slice8Steps, steppedExchange, stoppedReservation, validateCheck1, validateCheck2, validateCopy, validateDowngrade, validateH2c, validateSlice8, wakeBoot,
  registryBusyRefusal, registryBusyText, settleWithin, stepBudget, unprovedBoot, windowPlan, type H2cFirstReading, type H2cTaskRow } from "./tranche-operands"

/** A cloned K plan with one step changed: a confusable near miss, never an edit to K's plans. */
function changed(name: Plan["case"], edit: (steps: Step[]) => void): Plan {
  const plan = structuredClone(plans[name]) as Plan & { steps: Step[] }
  edit(plan.steps)
  return plan
}
const at = (steps: Step[], predicate: (step: Step) => boolean) => steps.findIndex(predicate)

test("timing and fence validators accept K's plans and refuse near misses", () => {
  expect(() => validateH2c(plans["K-FI-H2c"])).not.toThrow()
  expect(() => validateCheck1(plans["K-H-CHECK-1"], false)).not.toThrow()
  expect(() => validateCheck1(plans["K-H-CHECK-1 control"], true)).not.toThrow()
  expect(() => validateCheck2(plans["K-H-CHECK-2"])).not.toThrow()
  // The control's 10 s window shortened, or moved before the guard's release.
  expect(() => validateCheck1(changed("K-H-CHECK-1 control", (steps) => {
    const index = at(steps, (step) => step.step === "elapse")
    steps[index] = { ...steps[index], ms: 1 } as Step
  }), true)).toThrow()
  expect(() => validateCheck1(changed("K-H-CHECK-1 control", (steps) => {
    const index = at(steps, (step) => step.step === "elapse")
    const [elapse] = steps.splice(index, 1)
    steps.splice(at(steps, (step) => step.step === "store-release"), 0, elapse!)
  }), true)).toThrow()
  // CHECK-2's 3 s window moved after the release, or its held count after the release, or B not linked.
  expect(() => validateCheck2(changed("K-H-CHECK-2", (steps) => {
    const [elapse] = steps.splice(at(steps, (step) => step.step === "elapse"), 1)
    steps.splice(at(steps, (step) => step.step === "release") + 1, 0, elapse!)
  }))).toThrow()
  expect(() => validateCheck2(changed("K-H-CHECK-2", (steps) => {
    const [count] = steps.splice(at(steps, (step) => step.step === "count"), 1)
    steps.splice(at(steps, (step) => step.step === "release") + 1, 0, count!)
  }))).toThrow()
  expect(() => validateCheck2({ ...plans["K-H-CHECK-2"], setup: { ...plans["K-H-CHECK-2"].setup, b: { state: "enrolled-stopped" } } })).toThrow()
})

test("K-FI-H2c's added row: the wired plan passes; each confusable near miss fails on its own named check", () => {
  expect(h2cProblems(plans["K-FI-H2c"])).toEqual([])
  expect(selectedPlan("h-h2c").case).toBe("K-FI-H2c")
  // Each near miss keeps every step kind and count; only where one step sits, or one operand, changes.
  const move = (steps: Step[], from: (step: Step) => boolean, before: (step: Step) => boolean, after = 0) => {
    const [moved] = steps.splice(at(steps, from), 1)
    steps.splice(at(steps, before) + after, 0, moved!)
  }
  const clock = (as: string) => (step: Step) => step.step === "clock" && step.as === as
  const hold = (step: Step) => step.step === "store-hold"
  const release = (step: Step) => step.step === "store-release"
  const cases: [string, Plan][] = [
    // The guard taken before A's claim was reached (the window would open before the refused attempt exists).
    ["held: the guard taken once, after A's first claim was reached", changed("K-FI-H2c", (steps) => {
      move(steps, hold, (step) => step.step === "prompt" && step.text === "Fixture begin H2c held")
    })],
    // The guard released before the window's rest, or only after the later message is sent again.
    ["held: the guard released once, after the window's rest", changed("K-FI-H2c", (steps) => {
      move(steps, release, (step) => step.step === "elapse")
    })],
    ["held: the guard released once, after the window's rest", changed("K-FI-H2c", (steps) => {
      move(steps, release, (step) => step.step === "call" && step.as === "held.late.again", 1)
    })],
    // The free phase given the held phase's guard and rest.
    ["free: no guard and no rest", changed("K-FI-H2c", (steps) => {
      move(steps, hold, clock("free.window"))
      move(steps, release, (step) => step.step === "call" && step.as === "free.late", 1)
    })],
    // A phase's clocks out of order: the window clock taken before the claim was reached.
    ["free: A's first claim armed after begin", changed("K-FI-H2c", (steps) => {
      move(steps, clock("free.window"), (step) => step.step === "reached")
    })],
    ["held: its clocks begin, window, start, end and done", changed("K-FI-H2c", (steps) => {
      move(steps, clock("held.done"), clock("held.end"))
    })],
    // The later message sent inside the exchange's clocks.
    ["held: the later message sent after the exchange", changed("K-FI-H2c", (steps) => {
      move(steps, (step) => step.step === "call" && step.as === "held.late", clock("held.end"))
    })],
    // B's native message moved outside its exchange clocks.
    ["free: B's task, message and their settles inside its exchange clocks", changed("K-FI-H2c", (steps) => {
      move(steps, (step) => step.step === "call" && step.as === "free.message", clock("free.start"))
    })],
    // Two sessions created in the other order: every named check holds; only the projected sequence differs.
    ["the step sequence this adapter was wired to", changed("K-FI-H2c", (steps) => {
      move(steps, (step) => step.step === "session" && step.as === "a.free.d", (step) => step.step === "session" && step.as === "a.free.c")
    })],
    // The later note's text changed (invisible to the projection), or the window's rest shortened (visible to it).
    ["every behaviour-bearing operand as wired", changed("K-FI-H2c", (steps) => {
      const index = at(steps, (step) => step.step === "call" && step.as === "free.late")
      const call = steps[index] as Extract<Step, { step: "call" }>
      steps[index] = { ...call, args: { ...call.args, prompt: "Fixture H2c free late notes" } }
    })],
    ["the step sequence this adapter was wired to", changed("K-FI-H2c", (steps) => {
      const index = at(steps, (step) => step.step === "elapse")
      steps[index] = { ...steps[index], ms: 500 } as Step
    })],
    ["both homes linked from setup", { ...plans["K-FI-H2c"], setup: { ...plans["K-FI-H2c"].setup, b: { state: "enrolled-stopped" } } }],
  ]
  for (const [named, plan] of cases) {
    const problems = h2cProblems(plan)
    expect(problems.some((problem) => problem.startsWith(named))).toBe(true)
    expect(() => validateH2c(plan)).toThrow(named)
  }
  // Only the operand change is invisible to the projection: its sequence is unchanged, its digest is not.
  const operand = cases.find(([named]) => named.startsWith("every behaviour-bearing"))![1]
  expect(h2cProblems(operand)).toEqual(["every behaviour-bearing operand as wired (digest)"])
})

test("no plan names a boot: the timed-boot instrument was withdrawn with H2c's held boot", () => {
  for (const plan of Object.values(plans)) expect(namesBoot(plan)).toBe(false)
  expect(namesBoot(changed("K-H-CHECK-1", (steps) => {
    const index = at(steps, (step) => step.step === "start")
    steps[index] = { ...steps[index], as: "free" } as Step
  }))).toBe(true)
})

test("check 1's N fixture is routed by `of` alone", () => {
  expect(nFixtureOperand({ step: "n-fixture", name: "later-profile-end", of: "a" })).toBe("a")
  expect(() => nFixtureOperand({ step: "n-fixture", name: "later-profile-end", of: "b" })).toThrow()
  expect(() => nFixtureOperand({ step: "n-fixture", name: "later-profile-end", of: "a", home: "a" } as unknown as Step)).toThrow()
})

test("an H2c exchange or phase with a stepped wall clock is caught even when row membership could survive", () => {
  const clean = { "free.begin": 0, "free.begin.mono": -950, "free.start": 1_000, "free.start.mono": 50, "free.end": 4_000,
    "free.end.mono": 3_050, "free.done": 6_000, "free.done.mono": 5_050,
    "held.begin": 9_000, "held.begin.mono": 8_050, "held.start": 10_000, "held.start.mono": 9_050, "held.end": 19_000,
    "held.end.mono": 18_050, "held.done": 30_000, "held.done.mono": 29_050 }
  expect(steppedExchange(clean, 1_000)).toBeUndefined()
  // Held truly took 9 s; a 4 s backward step before its end scores 5 s on the wall (under a 6 s limit).
  expect(steppedExchange({ ...clean, "held.end": 15_000, "held.done": 26_000 }, 1_000))
    .toEqual({ phase: "held", span: "start-end", wall: 5_000, mono: 9_000 })
  expect(steppedExchange({ ...clean, "free.end": 9_000, "free.done": 11_000 }, 1_000)?.phase).toBe("free")
  // A step after the exchange, between the window and the retry the verdict times: the exchange is clean, the phase is not.
  expect(steppedExchange({ ...clean, "held.done": 27_000 }, 1_000)).toEqual({ phase: "held", span: "begin-done", wall: 18_000, mono: 21_000 })
  // Within the tolerance on both spans: not a step.
  expect(steppedExchange({ ...clean, "held.done": 29_500 }, 1_000)).toBeUndefined()
  expect(() => steppedExchange({ ...clean, "held.end.mono": undefined }, 1_000)).toThrow("Missing H2c clock")
  expect(() => steppedExchange({ ...clean, "free.done.mono": undefined }, 1_000)).toThrow("Missing H2c clock")
})

test("H2c's cues: each exact text names its answering home, tool or text, and exact sender; near misses are none", () => {
  expect(h2cCue("Fixture begin H2c held")).toEqual({ phase: "held", side: "a", tool: true })
  expect(h2cCue("Fixture H2c free peer task")).toEqual({ phase: "free", side: "b", tool: true,
    input: { kind: "task", from: "a.free.c", fromSide: "a", remote: true } })
  expect(h2cCue("Fixture H2c held peer back")).toEqual({ phase: "held", side: "a", tool: false,
    input: { kind: "return", from: "b.held.h", fromSide: "b", remote: true, task: "held.peer" } })
  expect(h2cCue("Fixture H2c held late note")).toEqual({ phase: "held", side: "b", tool: false,
    input: { kind: "message", from: "a.held.d", fromSide: "a", remote: true } })
  expect(h2cCue("Fixture H2c free back")).toEqual({ phase: "free", side: "b", tool: false,
    input: { kind: "return", from: "b.free.y", fromSide: "b", remote: false, task: "free.task" } })
  expect(h2cCue("Fixture H2c held task")?.input).toEqual({ kind: "task", from: "b.held.x", fromSide: "b", remote: false })
  expect(h2cCue("Fixture H2c held note")?.input).toEqual({ kind: "message", from: "b.held.x", fromSide: "b", remote: false })
  for (const near of ["Fixture H2c free peer tasks", "Fixture H2c warm peer task", "Fixture begin H2c", "Fixture begin H2c held ",
      "Fixture H2c held late", "Fixture H2c held peer back read", "Fixture H2c free back read", "fixture H2c free task"])
    expect(h2cCue(near)).toBeUndefined()
  // Every reply K's plan arms is one of these, answered on its home, with a tool exactly when the cue says.
  const replies = plans["K-FI-H2c"].steps.flatMap((step) => step.step === "reply" ? [step] : [])
  // Seven in each phase: the three local cues, the three peer inputs and A's own prompt.
  expect(replies.length).toBe(14)
  expect(new Set(replies.map((reply) => reply.to)).size).toBe(14)
  for (const reply of replies) {
    const cue = h2cCue(reply.to)
    expect(cue?.side).toBe(reply.home as "a" | "b")
    expect(cue?.tool).toBe("tool" in reply.with)
  }
})

test("H2c's clocks: each phase clock where the plan puts it; one fact out of place is refused, by name", () => {
  const facts = new Set<string>()
  const status = new Set<string>()
  const state = (guard: boolean, claim: boolean) => ({ running: { a: true, b: true }, guard, claim,
    recorded: (fact: string) => facts.has(fact), status: (name: string) => status.has(name) })
  const take = (as: string, guard: boolean, claim: boolean) => {
    expect(h2cClockProblem(as, state(guard, claim))).toBeUndefined()
    facts.add(as)
  }
  // The free phase, then the held: links read, claim held at the window, the guard only across the held window.
  for (const phase of ["free", "held"] as const) {
    const held = phase === "held"
    expect(h2cClockProblem(`${phase}.begin`, state(false, false))).toBe("both homes' links read on first")
    status.add(`${phase}.a.linked`).add(`${phase}.b.linked`)
    take(`${phase}.begin`, false, false)
    expect(h2cClockProblem(`${phase}.window`, state(held, false))).toBe("A's first claim must be held")
    if (held) expect(h2cClockProblem("held.window", state(false, true))).toBe("the guard must be held")
    else expect(h2cClockProblem("free.window", state(true, true))).toBe("no guard may be held")
    take(`${phase}.window`, held, true)
    expect(h2cClockProblem(`${phase}.start`, state(held, true))).toBe("A's first claim must not be held")
    take(`${phase}.start`, held, false)
    if (held) expect(h2cClockProblem("held.end", state(false, false))).toBe("the guard must be held")
    take(`${phase}.end`, held, false)
    expect(h2cClockProblem(`${phase}.done`, state(false, false))).toBe("both homes' links read on again first")
    status.add(`${phase}.a.after`).add(`${phase}.b.after`)
    if (held) {
      expect(h2cClockProblem("held.done", state(true, false))).toBe("no guard may be held")
      expect(h2cClockProblem("held.done", state(false, false))).toBe("the guard's release is recorded first")
      facts.add("guard.released.at")
    }
    take(`${phase}.done`, false, false)
    if (!held) expect(h2cClockProblem("free.done", state(false, false))).toBe("already taken")
  }
  facts.clear()
  status.add("held.a.linked")
  expect(h2cClockProblem("held.begin", state(false, false))).toBe("it follows free.done")
  expect(h2cClockProblem("free.window", state(false, true))).toBe("it follows free.begin")
  expect(h2cClockProblem("free.begin", { ...state(false, false), running: { a: true, b: false } })).toBe("both homes must be running")
  expect(h2cClockProblem("free.start.mono", state(false, false))).toBe("not one of H2c's phase clocks")
  expect(h2cClockProblem("free.ready", state(false, false))).toBe("not one of H2c's phase clocks")
})

test("H2c's added-row record keeps the raw times and derives each bound's inputs; a moved due time and absent inputs show", () => {
  const facts = { "free.window": 50_000, "held.begin": 100_000, "held.window": 101_000, "held.start": 101_500, "held.end": 104_000,
    "held.done": 125_000, "guard.held.at": 100_900, "guard.released.at": 105_500 }
  // Synthetic stored rows (K's branded IDs and union states are product types; the record reads plain values).
  const row = (value: object) => value as unknown as H2cTaskRow
  const task = row({ id: "msg_FixtureHeldPeer1", attempts: 2, first_sent_at: 100_950, last_attempt_at: 111_200, next_attempt_at: 111_100,
    decided_at: 111_400, delivery: "accepted", last_observation: { type: "decided", at: 111_400 }, told: "msg_FixtureTold1", time_created: 100_940 })
  const first = { read: { at: 105_400, mono: 9 }, row: { attempts: 1, delivery: "owed", in_flight: null, first_sent_at: 100_950,
    last_attempt_at: 100_950, next_attempt_at: 111_100, last_observation: { type: "notSent", observation: "busy", at: 101_100 } } } as unknown as H2cFirstReading
  const hits = [{ at: 100_950, mono: 1, sequence: 7, action: "hold" }, { at: 111_200, mono: 2, sequence: 31, action: "observe" }]
  const free = { task: row({ ...task, id: "msg_FixtureFreePeer1", attempts: 1, next_attempt_at: null, last_attempt_at: 50_010, decided_at: 50_060 }),
    receivedAtB: 50_050, claims: { hits: [hits[0]!] } }
  const record = h2cAddedRow(facts, { free, held: { task, receivedAtB: 111_350, claims: { hits }, first } }, 10_000, 1_500)
  const held = record.phases.held
  const value = (name: string) => (held.derived as Record<string, { readonly value: unknown }>)[name]?.value
  expect(record.guard).toEqual({ heldAt: 100_900, releasedAt: 105_500 })
  expect(held.task as unknown).toEqual({ id: task.id, stored: { attempts: 2, first_sent_at: 100_950, last_attempt_at: 111_200, next_attempt_at: 111_100,
    decided_at: 111_400, delivery: "accepted", last_observation: { type: "decided", at: 111_400 }, told: "msg_FixtureTold1", time_created: 100_940 },
    receivedAtB: 111_350 })
  expect(held.claims).toEqual({ cut: "k.claim.after-commit", count: 2, hits: [{ at: 100_950, mono: 1, cutSequence: 7, action: "hold" },
    { at: 111_200, mono: 2, cutSequence: 31, action: "observe" }] })
  expect([value("windowSpanMs"), value("releaseToAcceptanceMs"), value("releaseBeforeDueFloorMs"), value("pickupAttempt")])
    .toEqual([4_600, 5_900, 5_500, 2])
  expect([value("dueFloor"), value("claimDelayAfterDueFloorMs"), value("acceptanceAfterDueFloorMs")]).toEqual([111_000, 200, 400])
  expect([value("claimDelayAfterStoredDueMs"), value("acceptanceAfterStoredDueMs"), value("refusedObservedFromStoredDue"),
    value("storedDueAfterDueFloorMs"), value("liveRefusedObservedAt"), value("liveDueEqualsStored")])
    .toEqual([100, 300, 101_100, 100, 101_100, true])
  expect((held.derived as Record<string, { readonly from: unknown }>).dueFloor!.from).toEqual({ "held.window": 101_000, "retrySteps[0]": 10_000 })
  // The confusable: a contact after the release brought the owed retry forward (`reconcile.ts` forward), so the stored
  // due time is no longer the refused attempt's: the live reading disagrees, and the stored due sits before the floor.
  const forwarded = h2cAddedRow(facts, { free, held: { task: row({ ...task, next_attempt_at: 106_000 }), claims: { hits }, first } }, 10_000, 1_500)
  const moved = forwarded.phases.held.derived as Record<string, { readonly value: unknown }>
  expect([moved.liveDueEqualsStored!.value, moved.storedDueAfterDueFloorMs!.value, moved.liveRefusedObservedAt!.value])
    .toEqual([false, -5_000, 101_100])
  // The free phase: accepted at its first attempt, so nothing was scheduled; due-based values are null, held-only absent.
  const control = record.phases.free.derived as Record<string, { readonly value: unknown }>
  expect([control.pickupAttempt!.value, control.dueFloor!.value, control.claimDelayAfterStoredDueMs!.value]).toEqual([1, 60_000, null])
  expect(Object.hasOwn(control, "windowSpanMs") || Object.hasOwn(control, "liveDueEqualsStored")).toBe(false)
  // Absent inputs: recorded as such, never thrown.
  const absent = h2cAddedRow({}, { free: { claims: { problem: "Fixture cut stream is incomplete" } }, held: { claims: { hits: [] } } }, 10_000, 1_500)
  expect(absent.phases.held.task).toEqual({ missing: "A's stopped outbox row for the task" })
  expect(absent.phases.free.claims).toEqual({ cut: "k.claim.after-commit", problem: "Fixture cut stream is incomplete" })
  const none = absent.phases.held.derived as Record<string, { readonly value: unknown }>
  expect([none.windowSpanMs!.value, none.dueFloor!.value, none.liveDueEqualsStored!.value, none.pickupAttempt!.value]).toEqual([null, null, null, null])
})

test("the held task's passive delivered notice is allowed in its exact form only, and its first attempt by its refusal", () => {
  const task = "msg_FixtureHeldPeer1"
  const passive = { name: "held-delivered", kind: "notice" as const, task, ...deliveredNoticeLayout(task, "FixtureB") }
  const at = Date.UTC(2026, 10, 29, 9, 30)
  const notice = (id: string, label: string) =>
    `[Interlink notice · task ${id} · ${InterlinkText.localTime(at)}]\n${InterlinkText.peer.outcome.delivered(id, label, at, at - 3 * 60_000)}`
  expect(isPassiveText(notice(task, "FixtureB"), passive)).toBe(true)
  // Another task's notice, or the same task's delivered to another peer, is not this passive input.
  expect(isPassiveText(notice("msg_FixtureHeldPeer2", "FixtureB"), passive)).toBe(false)
  expect(isPassiveText(notice(task, "FixtureA"), passive)).toBe(false)
  // The first attempt: refused by N's pre-send sample (owed, cleared, notSent), or not.
  const refused = { attempts: 1, delivery: "owed", in_flight: null, last_observation: { type: "notSent", observation: "busy", at } }
  expect(firstAttemptRefusal(refused)).toBeUndefined()
  expect(firstAttemptRefusal({ ...refused, delivery: "accepted", last_observation: { type: "decided", at } }))
    .toBe("attempts 1, delivery accepted, in flight none, last observation decided")
  expect(firstAttemptRefusal({ ...refused, attempts: 2 })).toContain("attempts 2")
  expect(firstAttemptRefusal({ ...refused, in_flight: 1 })).toContain("in flight 1")
  expect(firstAttemptRefusal({ ...refused, last_observation: { type: "unknown", at } })).toContain("last observation unknown")
  expect(firstAttemptRefusal({ ...refused, last_observation: null })).toContain("last observation none")
})

test("the H carrier selects only wired plans and rejects unwired case surfaces", () => {
  for (const name of Object.keys(initialCases)) {
    expect(initialSuite(name)).toBe(true)
    if (!initialSuite(name)) throw new Error("Expected the commissioned suite")
    expect(selectedPlan(name).case).toBe(initialCases[name])
  }
  expect(initialSuite("K-T-COLLECTOR")).toBe(false)
  expect(initialSuite("K-FI-S74")).toBe(false)
  expect(initialSuite("copy")).toBe(false)
  // The copy home exists only in K's three copy plans; every other plan naming it is refused in selectedPlan.
  expect(selectedSide("copy")).toBe("copy")
  expect(["K-FI-NH10", "K-FI-NH10 exposed", "K-FI-END-COPY-OWNER"].every((name) => copyCase(name as never))).toBe(true)
  expect(copyCase("K-FI-S74")).toBe(false)
})

test("S74 delays real start preparation, not copied task metadata or an ordinary prompt", () => {
  const messageID = "msg_000000FixtureStart"
  const sessionID = "ses_000000FixtureStarted"
  const event = {
    messageID, sessionID, prompt: { text: "Fixture unchanged" },
    metadata: { acf: { interlink: { task: messageID, kind: "task" } } },
  }
  expect(firstTaskPrompt(event)).toEqual({ item: messageID, session: sessionID, text: event.prompt.text })
  expect(firstTaskPrompt({ ...event, metadata: undefined })).toBeUndefined()
  expect(firstTaskPrompt({ ...event, messageID: "msg_000000Confusable" })).toBeUndefined()
  expect(firstTaskPrompt({ ...event, metadata: { acf: { interlink: { task: messageID, kind: "message" } } } })).toBeUndefined()
  expect(firstTaskPrompt({ ...event, metadata: { source: "ordinary", ...event.metadata } })).toEqual(firstTaskPrompt(event))
  expect(() => firstTaskPrompt({ ...event, sessionID: "not-a-native-session" })).toThrow("native first-prompt identity")
  const plan = selectedPlan("h-s74")
  expect(plannedCrash(plan.case)).toEqual({ home: "a", cut: "k.tx.before-commit" })
  expect(plan.steps.filter((step) => step.step === "start").map((step) => step.boot?.slowPromptMs)).toEqual([20_000, 20_000])
})

test("the N1 plans capture only the specified native listener, not its sibling or every boot", () => {
  for (const [suite, side] of [["h-nh11-h", "a"], ["h-nh11-i", "b"], ["h-nh11-i-control", "b"]] as const) {
    const plan = selectedPlan(suite)
    expect(listenerLossSide(plan.case)).toBe(side)
    expect(plan.steps.filter((step) => step.step === "n-off")).toEqual([{ step: "n-off", home: side, as: `${side}.off` }])
  }
  expect(listenerLossSide(selectedPlan("h-smoke").case)).toBeUndefined()
  expect(listenerLossSide(selectedPlan("h-passive").case)).toBeUndefined()
})

test("the failure-count evidence cannot confuse the branch and the rerun", () => {
  expect(failureFact("a.prepass.failed")).toMatchObject({ cut: "k.branch.after-prepass", hits: 2 })
  expect(failureFact("a.storage.failed")).toMatchObject({ cut: "k.branch.after-storage", hits: 1 })
  expect(() => failureFact("b.prepass.failed")).toThrow("Uncommissioned plan fact")
})

test("reservation plans use only B's ordered cuts and the one labelled stopped seed", () => {
  const suites = ["h-s72", "h-s72-fenced", "h-s72-control", "h-h2b-open", "h-h2b-closed"] as const
  for (const suite of suites) {
    const plan = selectedPlan(suite)
    const cut = suite === "h-s72-fenced" ? "k.end.after-fence" : "k.tx.before-commit"
    expect(receiverCrashCut(plan.case)).toBe(cut)
    expect(plan.steps.filter((step) => step.step === "killed")).toEqual([{ step: "killed", home: "b", cut }])
    const actions = suite === "h-s72-fenced" ? ["kill"] as const : ["hold", "kill"] as const
    expect(plan.steps.flatMap((step) => step.step === "arm" ? [[step.home, step.cut.cut, step.cut.action, step.cut.fire]] : []))
      .toEqual(actions.map((action) => ["b", cut, action, "once"]))
    expect(plan.steps.filter((step) => step.step === "seed")).toEqual(suite === "h-h2b-closed" ?
      [{ step: "seed", home: "b", item: "s", seed: "close-reserved-start" }] : [])
  }
  expect(receiverCrashCut(selectedPlan("h-h2d-off").case)).toBeUndefined()
})

test("an exact stopped start reservation cannot be confused with a completed start or another party's row", () => {
  type Rows = NonNullable<Parameters<typeof stoppedReservation>[0]>
  const sender = "srv_000000" as Rows["peerRows"][number]["peer_service"]
  const id = "msg_000000" as Rows["peerRows"][number]["id"]
  const recipient = "ses_000000" as Rows["peerRows"][number]["recipient_session"]
  const row = { id, peer_service: sender, created: true, created_at: null,
    admitted: "pending", state: "open", recipient_session: recipient } as const
  const receipt = { id, peer_service: sender, decision: "pending", kind: "start" } as Rows["receipts"][number]
  expect(stoppedReservation({ peerRows: [row], receipts: [receipt] }, id, String(sender))).toBe(recipient)
  for (const change of [{ created_at: 123 }, { admitted: "admitted" as const }, { state: "stopped" as const }]) {
    expect(() => stoppedReservation({ peerRows: [{ ...row, ...change }], receipts: [receipt] }, id, String(sender))).toThrow("Invalid reservation fixture")
  }
  expect(() => stoppedReservation({ peerRows: [row], receipts: [{ ...receipt, decision: "accepted" }] }, id, String(sender))).toThrow("Invalid reservation fixture")
  expect(() => stoppedReservation({ peerRows: [row], receipts: [receipt] }, id, "srv_000001")).toThrow("Invalid reservation fixture")
})

test("close-report and native recovery cases arm only their own cuts, and only shutdown stops held", () => {
  const stopped = selectedPlan("h-s75")
  expect(plannedCrash(stopped.case)).toEqual({ home: "b", cut: "k.report.before-write" })
  expect(stopped.steps.filter((step) => step.step === "stop-session")).toEqual([{ step: "stop-session", home: "b", session: "b.h" }])
  for (const [suite, cut, action, fire, hits] of [
    ["h-rk2c", "k.branch.after-prepass", "fail", "once", 1],
    ["h-rk2c-every", "k.branch.after-prepass", "fail", "every", 2],
    ["h-rk2c-resume", "k.resume.before-gate", "fail", "once", 1],
    ["h-rk2c-shutdown", "k.branch.after-prepass", "hold", "once", 1],
  ] as const) {
    const wake = selectedPlan(suite)
    expect(plannedCrash(wake.case)).toEqual({ home: "a", cut: "il.admit.after-enqueue" })
    expect(wakeBoot(wake.case)).toEqual({ cut, action, fire, hits })
    expect(wake.steps.some((step) => step.step === "stop" && step.whileHeld === true)).toBe(action === "hold")
    expect(wake.steps.some((step) => step.step === "stop-session")).toBe(false)
  }
  expect(wakeBoot(stopped.case)).toBeUndefined()
  expect(plannedCrash(selectedPlan("h-h2d-off").case)).toBeUndefined()
})

test("plan arguments bind only to recorded metadata, exact sessions and established facts", () => {
  const sessions = new Map([["b.holder", { side: "b" as const, id: "ses_000000" }]])
  const observed = { facts: { "b.service": "FixtureB", unset: null }, metadata: { task: { id: "msg_000000" } } }
  expect(resolvePlanArgs({
    service: { fact: "b.service" }, sessionIDs: [{ session: "b.holder" }], task: { item: "task" }, depth: 0,
  }, observed, sessions)).toEqual({ service: "FixtureB", sessionIDs: ["ses_000000"], task: "msg_000000", depth: 0 })
  expect(() => foundSession(sessions, "b.holder", "a")).toThrow("assigned home")
  expect(() => outcomeItem(observed.metadata, "returned")).toThrow("No actual native tool-success item ID")
  expect(() => resolvePlanArgs({ value: { fact: "unset" } }, observed, sessions)).toThrow("No recorded fixture fact")
})

test("observer windows distinguish the same cut on the correct home, named mark and phase", () => {
  expect(windowPlan("K-FI-H2d held", "after")).toEqual({ side: "a", sleep: 15_000,
    counts: { "after.wakes": "k.worker.after-scan", "after.reads": "n.store.validity-return" } })
  expect(windowPlan("K-H-WAITING", "armed")).toEqual({ side: "b", sleep: 12_000,
    counts: { "armed.reads": "n.store.validity-return" } })
  expect(windowPlan("K-H-WAITING restored", "resolved")).toEqual({ side: "b", sleep: 12_000,
    counts: { admits: "il.admit.after-enqueue" } })
  expect(windowPlan("K-H-WAITING control", "after")).toBeUndefined()
  expect(windowPlan("K-FI-H2d held", "resolved")).toBeUndefined()
  expect(windowPlan("K-H-WAITING restored", "armed")).toBeUndefined()
})

test("K's downgrade plans: the reviewed sequences pass; a moved pre-K boot, changed window, revert or setup is refused", () => {
  const downgrade = ["h-r1h2", "h-r1h2-hazard", "h-r1h2-done", "h-nh4p", "h-ctl6"] as const
  for (const suite of downgrade) {
    const plan = selectedPlan(suite)
    expect(downgradeFamily(plan.case)).toBe(true)
    expect(() => validateDowngrade(plan)).not.toThrow()
  }
  expect(downgrade.map((suite) => preKPermit(initialCases[suite]) ?? "none")).toEqual(["checked", "bypass", "none", "checked", "bypass"])
  expect(plannedCrash("K-FI-R1H2")).toEqual({ home: "b", cut: "k.tx.before-commit" })
  expect(plannedCrash("K-FI-R1H2 hazard")).toEqual({ home: "b", cut: "k.tx.before-commit" })
  expect(plannedCrash("K-FI-NH4 (p)")).toBeUndefined()
  // The pre-K boot moved before K's downgrade reading.
  expect(() => validateDowngrade(changed("K-FI-R1H2", (steps) => {
    const boot = at(steps, (step) => step.step === "start" && step.boot?.build === "pre-K")
    const [moved] = steps.splice(boot, 1)
    steps.splice(at(steps, (step) => step.step === "until" && step.as === "b.done"), 0, moved!)
  }))).toThrow()
  // The pre-K boot's window shortened.
  expect(() => validateDowngrade(changed("K-FI-NH4 (p)", (steps) => {
    const index = steps.findLastIndex((step) => step.step === "elapse")
    steps[index] = { ...steps[index], ms: 1_000 } as Step
  }))).toThrow()
  // The revert staged at another message, or committed first.
  expect(() => validateDowngrade(changed("K-FI-NH4 (p)", (steps) => {
    const index = at(steps, (step) => step.step === "revert")
    steps[index] = { ...steps[index], at: "Fixture NH4 message" } as Step
  }))).toThrow()
  expect(() => validateDowngrade(changed("K-FI-NH4 (p)", (steps) => {
    const index = at(steps, (step) => step.step === "revert")
    steps[index] = { step: "revert", home: "b", session: "b.r", action: "commit" }
  }))).toThrow()
  // NH4 (p)'s B sample age changed.
  const aged = structuredClone(plans["K-FI-NH4 (p)"]) as Plan
  ;(aged.setup as { b: unknown }).b = { state: "linked", boot: { settings: { peer: { sampleAgeMs: 30_000 } } } }
  expect(() => validateDowngrade(aged)).toThrow()
  // K-CTL-6's Stop before its held prompt.
  expect(() => validateDowngrade(changed("K-CTL-6", (steps) => {
    const stop = at(steps, (step) => step.step === "stop-session")
    const [moved] = steps.splice(stop, 1)
    steps.splice(at(steps, (step) => step.step === "prompt"), 0, moved!)
  }))).toThrow()
  // A pre-K boot added to a plan outside the downgrade family.
  expect(() => validateDowngrade(changed("K-FI-S72", (steps) => {
    steps.push({ step: "start", home: "b", boot: { build: "pre-K" } })
  }))).toThrow()
})

test("a step's one budget: settlement is charged to it, and a status poll after it is spent fails", () => {
  let clock = 1_000
  const left = stepBudget(240_000, () => clock)
  expect(left("start")).toBe(240_000)
  // Notices, reply and idle took most of the window: the poll gets only what is left.
  clock += 230_000
  expect(left("the copy notices")).toBe(10_000)
  // An over-budget settlement followed by an immediately true status still fails: no fresh allowance.
  clock += 10_000
  expect(() => left("settling the polled session")).toThrow("window was spent by settling the polled session")
})

test("slice-8 settlement: each planned input waits only what is left, and a late match or late idle fails the step", async () => {
  const run = async (costs: { first: number; second: number; idle: number }) => {
    let clock = 0
    const left = stepBudget(120_000, () => clock)
    const given: number[] = []
    const cost = { a: costs.first, b: costs.second }
    await settleWithin(["a", "b"] as const, left, async (label, within) => {
      given.push(within)
      clock += cost[label]
    }, async () => {
      clock += costs.idle
    })
    return given
  }
  // Two labels: the second is given what the first left, not a fresh 120 s; the idle tail fits.
  expect(await run({ first: 100_000, second: 15_000, idle: 4_000 })).toEqual([120_000, 20_000])
  // The reviewer's example: the first input seen at 119 s leaves 1 s; the second matching at 121 s fails the step.
  await expect(run({ first: 119_000, second: 2_000, idle: 0 })).rejects.toThrow("window was spent by a planned input's match")
  // Every match in time, but the recipient goes idle only after the window: fails.
  await expect(run({ first: 60_000, second: 50_000, idle: 10_001 })).rejects.toThrow("recipients going idle")
  // No planned input: nothing waits and the idle step costs the budget nothing.
  let clock = 0
  const left = stepBudget(1_000, () => clock)
  await settleWithin([], left, async () => {}, async () => {
    clock += 5_000
  })
})

test("N's exact registry-busy refusal from the ordinary CLI, against its confusables", () => {
  const busy = { code: 1, stdout: "", stderr: `${registryBusyText}\n` }
  expect(registryBusyRefusal(busy)).toBe(true)
  expect(registryBusyRefusal({ ...busy, stderr: `${registryBusyText}\r\n` })).toBe(true)
  for (const confusable of [
    // The home lease's own busy, not the registry's (`server/src/interlink-peer-helper.ts:132`).
    { ...busy, stderr: "The exact home lease is busy; no mutation was attempted\n" },
    // The busy refusal with the helper's cleanup note appended (`interlink-peer-helper.ts:42`).
    { ...busy, stderr: `${registryBusyText} The private store did not close cleanly; its locks are released when this helper exits.\n` },
    // An uncertain publication, the generic refusal, and a prefixed or second-line form.
    { ...busy, stderr: "Registry publication durability could not be confirmed; current generation unknown. Inspect before retrying.\n" },
    { ...busy, stderr: "The stopped-home helper refused or could not verify its result. Use inspect before retrying.\n" },
    { ...busy, stderr: `error: ${registryBusyText}\n` },
    { ...busy, stderr: `something else\n${registryBusyText}\n` },
    { ...busy, stdout: "{}\n" },
    { ...busy, code: 0 },
    { ...busy, code: 2 },
  ]) expect(registryBusyRefusal(confusable)).toBe(false)
})

test("a guard-held boot at N1: busy binding checks, a fenced lease let go, never a kept lease; a proved boot is not one", () => {
  const cut = (name: string, action = "observe") => ({ type: "cut", name, action })
  const busyChecks = [cut("n.store.binding-check"), cut("n.store.binding-check"), cut("n.store.binding-check")]
  // The unproved boot: tries refused busy, then the free lease taken (a lock) and let go; native K cuts may follow.
  const unproved = [{ type: "ready" }, ...busyChecks, cut("n.store.lock-acquired"), cut("k.open.before-cut")]
  expect(unprovedBoot(unproved)).toEqual({ checks: 3, problems: [] })
  // The proved boot (guard free): its check completes, the lease is kept and cut. Every part of it is refused.
  const proved = [cut("n.store.binding-check"), cut("n.store.guard-acquired"), cut("n.store.binding-checked"),
    cut("n.store.lock-acquired"), cut("n.lease.acquired")]
  expect(unprovedBoot(proved).problems).toEqual([
    "a binding check completed, so the guard was not held across it", "the start kept its home lease"])
  // A kept lease after busy checks (a held or resumed lease cut included): refused.
  expect(unprovedBoot([...unproved, cut("n.lease.acquired", "hold")]).problems).toEqual(["the start kept its home lease"])
  // The only lock before the last check: no lease fence after it.
  expect(unprovedBoot([...busyChecks.slice(0, 2), cut("n.store.lock-acquired"), busyChecks[2]!]).problems)
    .toEqual(["no lock was taken after the last binding check (the lease fence)"])
  // No binding check at all (a pre-N1 boot, or the stream not yet read): refused, even with a lock.
  expect(unprovedBoot([cut("n.store.lock-acquired")]).problems).toEqual(["no binding check was cut"])
  // A non-cut event named like a cut is not one.
  expect(unprovedBoot([{ type: "note", name: "n.store.binding-check" }, cut("n.store.lock-acquired")]).checks).toBe(0)
})

test("the guard-held boot's shape is the product's: busy returns before the checked cut; a free probe returns before the lease cut", async () => {
  const read = async (file: string) =>
    (await Bun.file(path.resolve(import.meta.dir, "../../../../..", file)).text()).replace(/\r\n/g, "\n")
  const store = await read("core/src/acf/interlink/network/store.ts")
  const check = store.slice(store.indexOf("  bindsBeforeLease(reference: Reference, paths: FolderPaths): boolean | Busy {"))
  expect(check.indexOf('this.controls.cut?.("binding-check")')).toBeLessThan(check.indexOf('if (!release) return busy("The host registry is busy")'))
  expect(check.indexOf('if (!release) return busy("The host registry is busy")')).toBeLessThan(check.indexOf("    try {"))
  expect(check.indexOf("    try {")).toBeLessThan(check.indexOf('this.controls.cut?.("binding-checked")'))
  const peer = await read("server/src/interlink-peer.ts")
  const probe = peer.indexOf('return { type: "free" } as const')
  expect(peer.indexOf("taken.release()")).toBeLessThan(probe)
  expect(probe).toBeLessThan(peer.indexOf('options.controls?.cut?.("n.lease.acquired")'))
  expect(peer).toContain('if (taken.type === "free") return { type: "off", peer: fixed(unproved!) } as const')
})

test("K's copy plans: the wired sequences pass; a changed operand, moved copy or second copy is refused", () => {
  const copies = ["h-copy-owner", "h-nh10", "h-nh10-exposed"] as const
  for (const suite of copies) {
    const plan = selectedPlan(suite)
    expect(copyCase(plan.case)).toBe(true)
    expect(() => validateCopy(plan)).not.toThrow()
  }
  expect(plannedCrash("K-FI-NH10 exposed")).toEqual({ home: "a", cut: "k.claim.after-commit" })
  // The copy taken before its source stopped.
  expect(() => validateCopy(changed("K-FI-NH10", (steps) => {
    const copy = at(steps, (step) => step.step === "copy")
    const [moved] = steps.splice(copy, 1)
    steps.splice(at(steps, (step) => step.step === "stop" && step.home === "a"), 0, moved!)
  }))).toThrow()
  // A second copy.
  expect(() => validateCopy(changed("K-FI-END-COPY-OWNER", (steps) => {
    steps.splice(at(steps, (step) => step.step === "copy") + 1, 0, { step: "copy", from: "b", to: "copy" } as Step)
  }))).toThrow()
  // The holder's cue changed back to the copy's caller wording.
  expect(() => validateCopy(changed("K-FI-NH10", (steps) => {
    const index = at(steps, (step) => step.step === "reply" && step.home === "copy" && step.to === COPY_CLOSED)
    steps[index] = { ...steps[index], to: "this home is a copy of another" } as Step
  }))).toThrow()
  // A count's expected text changed.
  expect(() => validateCopy(changed("K-FI-NH10 exposed", (steps) => {
    const index = at(steps, (step) => step.step === "notices" && step.as === "reserved")
    steps[index] = { ...steps[index], contains: "reserved it" } as Step
  }))).toThrow()
  // The copy plans stay outside the downgrade and other families.
  expect(() => validateCopy(plans["K-FI-R1H2"] as Plan)).toThrow()
  expect(() => validateDowngrade(plans["K-FI-NH10"] as Plan)).toThrow()
})

test("K's slice-8 plans: the wired sequences pass; a changed operand, mode or order is refused", () => {
  const suites = ["h-s83", "h-nh12c", "h-nh12c-control", "h-nh12f", "h-barrier-commit", "h-barrier-interrupt"] as const
  for (const suite of suites) {
    const plan = selectedPlan(suite)
    expect(slice8Case(plan.case)).toBe(true)
    expect(plannedCrash(plan.case)).toBeUndefined()
    expect(() => validateSlice8(plan)).not.toThrow()
  }
  // NH12 (c)'s shortened open-relationship check moved to its default (a setting the step projection names).
  expect(() => validateSlice8(changed("K-FI-NH12 (c)", (steps) => {
    const index = at(steps, (step) => step.step === "start")
    steps[index] = { step: "start", home: "a", boot: { listenerOff: true } } as Step
  }))).toThrow()
  // BARRIER commit (K's 1d0c78f0c6): its first helper put in the background, its retry made conditional, the retry
  // moved before the admission cut is reached (back under the decision's hold), or the admission arm dropped.
  expect(() => validateSlice8(changed("K-FI-NH7 / BARRIER / H2a: commit", (steps) => {
    const index = at(steps, (step) => step.step === "helper" && step.as === "helper")
    steps[index] = { step: "helper", home: "b", action: "retire", as: "helper", background: true } as Step
  }))).toThrow()
  expect(() => validateSlice8(changed("K-FI-NH7 / BARRIER / H2a: commit", (steps) => {
    const index = at(steps, (step) => step.step === "helper" && step.as === "helper.retried")
    steps[index] = { step: "helper", home: "b", action: "retire", as: "helper.retried", when: { fact: "helper.result", is: "busy" } } as Step
  }))).toThrow()
  expect(() => validateSlice8(changed("K-FI-NH7 / BARRIER / H2a: commit", (steps) => {
    const [retry] = steps.splice(at(steps, (step) => step.step === "helper" && step.as === "helper.retried"), 1)
    steps.splice(at(steps, (step) => step.step === "release" && step.cut === "k.tx.before-commit"), 0, retry!)
  }))).toThrow()
  expect(() => validateSlice8(changed("K-FI-NH7 / BARRIER / H2a: commit", (steps) => {
    steps.splice(at(steps, (step) => step.step === "arm" && step.cut.cut === "il.admit.after-enqueue"), 1)
  }))).toThrow()
  // BARRIER interrupt: B's boot without K's empty retry steps (a setup operand, in the behaviour digest).
  expect(() => validateSlice8({ ...plans["K-FI-NH7 / BARRIER / H2a: interrupt"],
    setup: { ...plans["K-FI-NH7 / BARRIER / H2a: interrupt"].setup, b: { state: "linked", boot: { settings: { peer: { retryEveryMs: 600_000 } } } } },
  } as Plan)).toThrow()
  // NH12 (f): B's close cue narrowed back to the report-first text alone.
  expect(() => validateSlice8(changed("K-FI-NH12 (f)", (steps) => {
    const index = at(steps, (step) => step.step === "reply" && step.home === "b" && step.to === "was stopped")
    steps[index] = { ...steps[index], to: "was stopped on" } as Step
  }))).toThrow()
  // S83's offline read of B moved after B's boot (no longer a reading before B learns the end).
  expect(() => validateSlice8(changed("K-FI-S83", (steps) => {
    const [read] = steps.splice(at(steps, (step) => step.step === "read" && step.as === "b.before"), 1)
    steps.splice(at(steps, (step) => step.step === "start" && step.home === "b") + 1, 0, read!)
  }))).toThrow()
  // NH12 (f)'s Stop moved to the other session, and the interrupt side's arm made a hold.
  expect(() => validateSlice8(changed("K-FI-NH12 (f)", (steps) => {
    const index = at(steps, (step) => step.step === "stop-session")
    steps[index] = { step: "stop-session", home: "a", session: "a.h1" } as Step
  }))).toThrow()
  expect(() => validateSlice8(changed("K-FI-NH7 / BARRIER / H2a: interrupt", (steps) => {
    const index = at(steps, (step) => step.step === "arm")
    steps[index] = { step: "arm", home: "a", cut: { cut: "k.tx.before-commit", action: "hold", fire: "once" } } as Step
  }))).toThrow()
  // The projection names each helper's mode and condition, and each boot's listener and settings.
  expect(slice8Steps(plans["K-FI-NH7 / BARRIER / H2a: commit"] as Plan)).toContain("helper:b:retire:helper.retried")
  expect(slice8Steps(plans["K-FI-NH7 / BARRIER / H2a: commit"] as Plan)).not.toContain("helper:b:retire:helper:background")
  expect(slice8Steps({ ...plans["K-FI-NH7 / BARRIER / H2a: commit"], steps: [{ step: "helper", home: "b", action: "retire", as: "helper", background: true }] } as Plan))
    .toEqual(["helper:b:retire:helper:background"])
  expect(slice8Steps(plans["K-FI-NH12 (f)"] as Plan)).toContain("start:a:listener-off")
  // The family stays separate from the copy and downgrade families.
  expect(() => validateSlice8(plans["K-FI-NH10"] as Plan)).toThrow()
  expect(() => validateCopy(plans["K-FI-S83"] as Plan)).toThrow()
  expect(slice8Case("K-FI-NH10")).toBe(false)
})
test("a downgrade plan's behaviour-bearing operands are all checked; only its documentary reasons may differ", () => {
  // The message body, its recipient session, the scripted reply's tool, a reply's text and a poll's bound each change
  // behaviour the native writer or the model acts on, though the step-by-step projection reads the same.
  const call = (steps: Step[]) => at(steps, (step) => step.step === "call" && step.tool === "interlink")
  const mutants: [Parameters<typeof changed>[0], (steps: Step[]) => void][] = [
    ["K-FI-NH4 (p)", (steps) => { const index = call(steps); const step = steps[index] as Extract<Step, { step: "call" }>
      steps[index] = { ...step, args: { ...step.args, prompt: "Fixture NH4 other" } } }],
    ["K-FI-NH4 (p)", (steps) => { const index = call(steps); const step = steps[index] as Extract<Step, { step: "call" }>
      steps[index] = { ...step, args: { ...step.args, sessionID: { session: "a.caller" } } } }],
    ["K-CTL-6", (steps) => { const index = at(steps, (step) => step.step === "reply" && step.to === "Fixture CTL6 busy")
      const step = steps[index] as Extract<Step, { step: "reply" }>
      steps[index] = { ...step, with: { text: "Fixture CTL6 busy other" } } }],
    ["K-FI-R1H2", (steps) => { const index = at(steps, (step) => step.step === "reply" && "tool" in step.with)
      const step = steps[index] as Extract<Step, { step: "reply" }>
      steps[index] = { ...step, with: { ...step.with, tool: "session_status" } as never } }],
    ["K-FI-R1H2 done", (steps) => { const index = at(steps, (step) => step.step === "until" && step.as === "b.done")
      const step = steps[index] as Extract<Step, { step: "until" }>
      steps[index] = { ...step, within: 1 } }],
  ]
  for (const [name, mutate] of mutants) expect(() => validateDowngrade(changed(name, mutate))).toThrow("behaviour-bearing")
  expect(() => validateDowngrade(changed("K-FI-NH4 (p)", (steps) => {
    const index = steps.findLastIndex((step) => step.step === "elapse")
    steps[index] = { ...steps[index], why: "A reworded documentary reason" } as Step
  }))).not.toThrow()
})