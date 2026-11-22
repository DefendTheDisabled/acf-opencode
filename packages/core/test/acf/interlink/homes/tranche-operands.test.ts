import { expect, test } from "bun:test"
import { firstTaskPrompt } from "../../../../../cli/script/interlink-homes-first-prompt"
import { failureFact, foundSession, initialCases, initialSuite, listenerLossSide, outcomeItem, plannedCrash, receiverCrashCut, resolvePlanArgs,
  selectedPlan, selectedSide, stoppedReservation, wakeBoot, windowPlan } from "./tranche-operands"

test("the H carrier selects only wired plans and rejects unwired case surfaces", () => {
  for (const name of Object.keys(initialCases)) {
    expect(initialSuite(name)).toBe(true)
    if (!initialSuite(name)) throw new Error("Expected the commissioned suite")
    expect(selectedPlan(name).case).toBe(initialCases[name])
  }
  expect(initialSuite("K-T-COLLECTOR")).toBe(false)
  expect(initialSuite("K-FI-S74")).toBe(false)
  expect(initialSuite("copy")).toBe(false)
  expect(() => selectedSide("copy")).toThrow("does not commission")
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
