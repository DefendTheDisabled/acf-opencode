// CP-ocp-115 §30: K-FI-S74's live inputs derived again from stopped evidence, with the review's controls run through
// the S74 proof itself: a history row before its own hook's end, a prompt queued (not yet delivered) at the probe, a
// hook ending before the probe's fence, an unequal live input, and an earlier admission.
import { expect, test } from "bun:test"
import type { FirstTaskPromptEvent } from "../../../../../cli/script/interlink-homes-first-prompt"
import { s74Timing, type S74TimingInput } from "./s74-timing"
import { pairGuard, timedOutcome, type StoredTimes, type WatchRecord } from "./stopped-times"

// One wall timeline (offset 0 everywhere): child monotonic = wall - 1 000 000 000 000.
const BASE = 1_000_000_000_000
const series = Array.from({ length: 3_001 }, (_, tick) => ({ at: BASE + tick * 20, offset: BASE }))
const watch: WatchRecord = { started: BASE, ended: BASE + 60_000, samples: series.length, everyMs: 20, recordMs: 3, blindMs: 250,
  maxGapMs: 20, steps: [], blind: [], series }
const at = (ms: number) => ({ at: BASE + ms, mono: ms })
const local = { item: "msg_local", recipient: "ses_local" }
const peer = { item: "msg_peer", recipient: "ses_peer" }
const event = (start: { item: string; recipient: string }, phase: "entered" | "elapsed", ms: number): FirstTaskPromptEvent =>
  ({ type: "s74-first-prompt", phase, item: start.item, session: start.recipient, text: "x", ...at(ms) })

function input(change: (value: { events: FirstTaskPromptEvent[]; firstUser: Map<string, { id: string; time: number; seq: number }>;
  live: Record<string, unknown>; fences: S74TimingInput["fences"]; beforeInputs: Set<string>; peerSession: { at: number };
  localAdmitted: { at: number } }) => void = () => {}): S74TimingInput {
  // Native hook enters at 2 s, ends at 22 s; release at 8 s; peer hook 8.04-28.04 s; linked probe 9 s, after probes 34-35 s.
  const events = [event(local, "entered", 2_000), event(peer, "entered", 8_040), event(local, "elapsed", 22_000), event(peer, "elapsed", 28_040)]
  const firstUser = new Map([
    [local.recipient, { id: local.item, time: BASE + 22_010, seq: 2 }],
    [peer.recipient, { id: peer.item, time: BASE + 28_050, seq: 2 }],
  ])
  const live: Record<string, unknown> = { "local.held.prompted": false, "local.linked.prompted": false, "peer.held.exists": false, "peer.linked.exists": true,
    "local.after.prompted": true, "peer.after.exists": true, "peer.after.prompted": true }
  const fences = { localHeld: at(7_000), localLinked: at(9_010) }
  const beforeInputs = new Set<string>(["msg_caller"])
  const peerSession = { at: BASE + 8_030 }
  const localAdmitted = { at: BASE + 22_005 }
  change({ events, firstUser, live, fences, beforeInputs, peerSession, localAdmitted })
  const stored: StoredTimes = {
    sessions: new Map([[peer.recipient, peerSession.at], [local.recipient, BASE - 5_000]]),
    firstUser, messages: new Map(), nextAssistant: new Map(),
    kernel: new Map([[peer.item, { created_at: BASE + 8_030, time_created: BASE - 9_000, time_admitted: BASE + 28_045 }],
      [local.item, { created_at: BASE - 5_000, time_created: BASE - 6_000, time_admitted: localAdmitted.at }]]),
    inputs: new Map([[local.item, [{ where: "history" as const, session: local.recipient }]], [peer.item, [{ where: "history" as const, session: peer.recipient }]]]),
  }
  return {
    events, local, peer, stored, fences, live,
    before: { sessions: new Set([local.recipient]), inputs: beforeInputs },
    stamps: { release: BASE + 8_000, peerHeld: BASE + 7_500, peerLinked: BASE + 8_900, localAfter: BASE + 34_000, peerAfter: BASE + 35_000 },
    clocks: { guards: [pairGuard("child", events)], watch },
  }
}

const labels = (result: ReturnType<typeof s74Timing>) => Object.fromEntries(result.facts.map((fact) => [fact.fact, fact.label]))
const derived = (result: ReturnType<typeof s74Timing>) => Object.fromEntries(result.derived.map((fact) => [fact.name, fact.label]))

test("the positive case: every order settled and every derived K input equal to its live value", () => {
  const result = s74Timing(input())
  expect(Object.values(labels(result)).every((label) => label === "stopped-timed")).toBe(true)
  expect(Object.values(derived(result)).every((label) => label === "equal")).toBe(true)
  expect(result.facts.find((fact) => fact.fact.startsWith("native start's hook ended after the local.linked"))).toMatchObject({ basis: "monotonic", margin: 12_990 })
})

test("a stored history row earlier than its own hook's end voids the clock for that item", () => {
  const result = s74Timing(input(({ firstUser }) => firstUser.set(local.recipient, { id: local.item, time: BASE + 21_999, seq: 2 })))
  expect(labels(result)["native first prompt delivered after its own hook ended"]).toBe("inconclusive")
  expect(derived(result)["local.after.prompted"]).toBe("inconclusive")
  const { failed, unsettled } = timedOutcome(result.facts)
  expect(failed).toEqual([])
  expect(unsettled.map((fact) => fact.fact)).toEqual(["native first prompt delivered after its own hook ended"])
})

test("a prompt queued at the probe but delivered after it settles nothing and is never called a contradiction", () => {
  const result = s74Timing(input(({ firstUser, events }) => {
    // Hook ends at 33.9 s, delivery at 34.5 s, after the 34 s probe that saw it queued.
    events.splice(2, 1, event(local, "elapsed", 33_900))
    firstUser.set(local.recipient, { id: local.item, time: BASE + 34_500, seq: 2 })
  }))
  expect(labels(result)["native first prompt delivered before local.after"]).toBe("inconclusive")
  expect(derived(result)["local.after.prompted"]).toBe("inconclusive")
  expect(timedOutcome(result.facts).failed).toEqual([])
})

test("a hook that ended before the linked probe's fence does not establish absence at linked", () => {
  const result = s74Timing(input(({ fences }) => Object.assign(fences, { localLinked: at(22_500) })))
  expect(labels(result)["native start's hook ended after the local.linked probe"]).toBe("inconclusive")
  expect(derived(result)["local.linked.prompted"]).toBe("inconclusive")
})

test("a live input unequal to its stopped derivation is a finding", () => {
  const result = s74Timing(input(({ live }) => { live["local.linked.prompted"] = true }))
  expect(derived(result)["local.linked.prompted"]).toBe("different")
})

test("peer.linked: the peer session's stored creation must precede the held reading that saw it", () => {
  // Made at 8.03 s, read at 8.9 s: stopped-timed and equal (the positive case above).
  expect(labels(s74Timing(input()))["peer session created before peer.linked was issued"]).toBe("stopped-timed")
  // A session stored as made at 9.5 s, after the 8.9 s read that saw it: not settled, and the derived input is not equal.
  const late = s74Timing(input(({ peerSession }) => { peerSession.at = BASE + 9_500 }))
  expect(labels(late)["peer session created before peer.linked was issued"]).not.toBe("stopped-timed")
  expect(derived(late)["peer.linked.exists"]).not.toBe("equal")
  // The reviewer's boundary: the read issued at 8.9 s, the session made at 8.95 s during it, and the read answered
  // absent. That miss is unsettled, never a contradiction or a finding.
  const during = s74Timing(input(({ peerSession, live }) => {
    peerSession.at = BASE + 8_950
    live["peer.linked.exists"] = false
  }))
  expect(derived(during)["peer.linked.exists"]).toBe("inconclusive")
  expect(timedOutcome(during.facts).failed).toEqual([])
})

test("the native row's time_admitted no longer bears on S74 (K's 884ff9bb98): an early stamp changes no fact", () => {
  const early = s74Timing(input(({ localAdmitted }) => { localAdmitted.at = BASE + 1_000 }))
  expect(labels(early)).toEqual(labels(s74Timing(input())))
  expect(early.facts.some((fact) => fact.fact.includes("admitted"))).toBe(false)
})

test("an earlier admission, or a peer session made before the restarted boot, refuses the proof", () => {
  expect(() => s74Timing(input(({ beforeInputs }) => beforeInputs.add(local.item)))).toThrow("FINDING")
  expect(() => s74Timing(input(({ events }) => events.push(event(local, "elapsed", 23_000))))).toThrow("one elapsed event")
})
