// Author: Associate-GPT 2026-10-22T20:04-05:00. Draft for CP-065 slice-3 review at 5c5bef5459.
// Edited by: Partner-Opus 2026-10-22T20:58-05:00 - adopted into the repository as the slice-3 audit's counterexamples and controls (M1-M3, S1, S2).
import { describe, expect } from "bun:test"
import { Effect, Fiber, Layer, Stream } from "effect"
import { AIError, LLMEvent } from "@opencode/ai"
import { TestLLM } from "@opencode/ai/testing"
import { classifyProviderFailure } from "../../ai/src/provider-error"
import { Agent } from "@opencode/core/agent"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionEvent } from "@opencode/core/session/event"
import { MessageDecodeError } from "@opencode/core/session/error"
import { SubagentCompletion } from "@opencode/core/session/subagent-completion"
import { Money } from "@opencode/schema/money"
import { testEffect } from "./lib/effect"
import { Controls, gatedSay, newWorld, parentModel, probe, quiesce, say, until, type WorldType } from "./track-e-harness"

const it = testEffect(Layer.empty)
const ON = { experimental: { subagent_depth: 4, subagent_attached_return: true } }
const OFF = { experimental: { subagent_depth: 4 } }
let ordinal = 0
const truncated = (text: string) => {
  const id = `aud3-cut-${ordinal++}`
  return TestLLM.complete({ reason: { normalized: "length" } }, LLMEvent.textStart({ id }), LLMEvent.textDelta({ id, text }), LLMEvent.textEnd({ id }))
}
const notices = (w: WorldType) => Effect.gen(function* () {
  const rows: any[] = [...(yield* w.rt.sessions.inbox(w.root.id)), ...(yield* w.rt.store.messages({ sessionID: w.root.id, order: "asc" }))]
  return rows.filter((r) => r.type === "synthetic").map((r) => ({ text: String(r.text ?? r.payload?.text ?? ""), metadata: r.metadata ?? r.payload?.metadata }))
}).pipe(Effect.orDie)
const errorNotice = (w: WorldType) => until("error notice", () => notices(w).pipe(Effect.map((rows) => rows.find((r) => r.metadata?.source === "subagent" && r.metadata?.state === "error"))))

describe("aud3 C-5 policy-error carrier", () => {
  for (const mode of ["finish", "typed"] as const) it.live(`refused content stays out of the ${mode} carrier`, () => probe(`aud3-policy-${mode}`, (t) => Effect.gen(function* () {
    const marker = `REFUSED-CONTENT-${mode}`
    const response = () => {
      const id = `aud3-policy-${ordinal++}`
      if (mode === "finish") return TestLLM.complete({ reason: { normalized: "content-filter" } }, LLMEvent.textStart({ id }), LLMEvent.textDelta({ id, text: marker }), LLMEvent.textEnd({ id }))
      const reason = classifyProviderFailure({ message: "blocked by content filtering policy", rawBody: JSON.stringify({ error: { code: "content_filter", message: "blocked by content filtering policy" } }) })
      expect(reason._tag).toBe("ContentPolicy")
      // The native OpenAI Chat parser emits this typed failure for an error frame after text chunks (1015-1025).
      return Stream.concat(Stream.fromIterable(TestLLM.text(marker, id).slice(0, 4)), Stream.fail(new AIError({ reason })))
    }
    const w = yield* newWorld({ trace: t, config: OFF, rootPrompt: "[[R]] parent", steps: { C: [response] } })
    yield* w.call({ agent: "reviewer", description: "C", prompt: "[[C]] work", background: true }, `policy-${mode}`)
    const result = yield* errorNotice(w)
    console.log("AUD3 policy", mode, result.text)
    expect(result.text).not.toContain(marker)
  })), 20_000)
})

const ended = (w: WorldType, child: any, text: string) => Effect.gen(function* () {
  const id = SessionMessage.ID.create()
  yield* w.rt.bus.publish(SessionEvent.Step.Started, { sessionID: child, assistantMessageID: id, agent: Agent.ID.make("reviewer"), model: parentModel, started: 0 })
  yield* w.rt.bus.publish(SessionEvent.Text.Started, { sessionID: child, assistantMessageID: id, ordinal: 0 })
  yield* w.rt.bus.publish(SessionEvent.Text.Ended, { sessionID: child, assistantMessageID: id, ordinal: 0, text })
  yield* w.rt.bus.publish(SessionEvent.Step.Ended, { sessionID: child, assistantMessageID: id, finish: "stop", cost: Money.USD.zero, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } })
  return id
})

describe("aud3 C-5 exhausted recovery", () => {
  for (const mode of ["on", "off", "sent"] as const) it.live(`exhausted recovery keeps the ${mode} delivery disposition`, () => probe(`aud3-exhaust-${mode}`, (t) => Effect.gen(function* () {
    const w = yield* newWorld({ trace: t, config: mode === "off" ? OFF : ON, rootPrompt: "[[R]] parent", steps: {} })
    const child = yield* w.rt.sessions.create({ parentID: w.root.id, title: "C", agent: Agent.ID.make("reviewer") })
    const prompt = yield* w.rt.sessions.prompt({ sessionID: child.id, text: "[[C]] original task", resume: false })
    yield* w.rt.bus.publish(SessionEvent.InboxDelivered, { sessionID: child.id, inboxID: prompt.id })
    const first = "FIRST-OWED-ANSWER"
    const last = `SECOND-OWED-ANSWER:${"Z".repeat(5_000)}:SECOND-END`
    yield* ended(w, child.id, first)
    const followup = yield* w.rt.sessions.prompt({ sessionID: child.id, text: "[[C]] follow-up", resume: false })
    yield* w.rt.bus.publish(SessionEvent.InboxDelivered, { sessionID: child.id, inboxID: followup.id })
    const reply = yield* ended(w, child.id, last)
    if (mode === "sent") yield* w.rt.sessions.synthetic({ sessionID: w.root.id, id: SubagentCompletion.earlyID(reply), text: SubagentCompletion.notice({ kind: "subagent", childSessionID: child.id, parentSessionID: w.root.id, agent: "reviewer", description: "C" }, "completed", last), resume: false, metadata: { source: "subagent", childID: child.id, reply, state: "completed" } })
    yield* w.rt.store.claim(child.id)
    for (let i = 0; i < 10; i++) yield* w.rt.store.countResume(child.id)
    const notificationID = SessionMessage.ID.create()
    yield* w.rt.kv.set(`job.background/${notificationID}`, { id: child.id, notificationID, status: "running", recovery: { kind: "subagent", childSessionID: child.id, parentSessionID: w.root.id, agent: "reviewer", description: "C", since: -1, debt: [], recovered: [] } })
    yield* w.rt.restart.resumeSuspendedSessions
    const result = yield* errorNotice(w)
    expect(result.text).toContain("the server restarted repeatedly")
    expect(w.rt.script.count("C")).toBe(0)
    console.log("AUD3 exhaustion", { mode, first: result.text.includes(first), lastFull: result.text.includes(last), lastPrefix: result.text.includes("SECOND-OWED-ANSWER"), body: result.text })
    if (mode === "off") {
      expect(result.text).not.toContain(first)
      expect(result.text).toContain("code points omitted")
      return
    }
    expect(result.text).toContain(first)
    if (mode === "sent") expect(result.text).not.toContain("SECOND-OWED-ANSWER")
    if (mode === "on") expect(result.text).toContain(last)
  })), 20_000)
})

describe("aud3 C-5 formatter read failure", () => {
  for (const mode of ["typed", "defect"] as const) it.live(`the known drain cause survives a ${mode} transcript read`, () => probe(`aud3-report-${mode}`, (t) => Effect.gen(function* () {
    const w = yield* newWorld({ trace: t, config: OFF, rootPrompt: "[[R]] parent", steps: { C: [() => truncated("one"), () => truncated("two"), () => truncated("three")] } })
    const child = yield* w.rt.sessions.create({ parentID: w.root.id, title: "C", agent: Agent.ID.make("reviewer") })
    const messages = w.rt.store.messages
    let fired = false
    ;(w.rt.store as any).messages = (input: any) => Effect.gen(function* () {
      if (input.sessionID === child.id && !fired && !(yield* w.rt.execution.isActive(child.id))) {
        fired = true
        if (mode === "typed") return yield* Effect.fail(new MessageDecodeError({ sessionID: child.id, messageID: SessionMessage.ID.create() }))
        return yield* Effect.die(new Error("AUD3_REPORT_QUERY_DEFECT"))
      }
      return yield* messages(input)
    })
    yield* Effect.addFinalizer(() => Effect.sync(() => { (w.rt.store as any).messages = messages }))
    yield* w.call({ agent: "reviewer", description: "C", sessionID: child.id, prompt: "[[C]] work", background: true }, `report-${mode}`)
    const result = yield* errorNotice(w)
    console.log("AUD3 report", { mode, fired, body: result.text })
    expect(fired).toBe(true)
    expect(result.text).toContain("Response still truncated")
  })), 20_000)
})

describe("aud3 C-5 failed drain handoff", () => {
  it.live("a supplemental accepted during failure formatting retains an outcome route", () => probe("aud3-failure-join", (t) => Effect.gen(function* () {
    const controls = new Controls()
    const w = yield* newWorld({ trace: t, controls, config: OFF, rootPrompt: "[[R]] parent", steps: { C: [() => truncated("one"), () => truncated("two"), () => truncated("three"), () => gatedSay(controls, "p2", "P2-FINAL-ANSWER")] } })
    const child = yield* w.rt.sessions.create({ parentID: w.root.id, title: "C", agent: Agent.ID.make("reviewer") })
    const messages = w.rt.store.messages
    let fired = false
    ;(w.rt.store as any).messages = (input: any) => Effect.gen(function* () {
      if (input.sessionID === child.id && !fired && !(yield* w.rt.execution.isActive(child.id))) {
        fired = true
        yield* controls.signal("format")
        yield* controls.hold("format")
      }
      return yield* messages(input)
    })
    yield* Effect.addFinalizer(() => Effect.sync(() => { (w.rt.store as any).messages = messages }).pipe(Effect.andThen(controls.release("format")), Effect.andThen(controls.release("p2"))))
    yield* w.call({ agent: "reviewer", description: "C", sessionID: child.id, prompt: "[[C]] first", background: true }, "first")
    yield* controls.reached("format")
    const attach = w.rt.jobs.attach
    ;(w.rt.jobs as any).attach = (input: any) => attach(input).pipe(Effect.tap(() => input.id === child.id ? controls.signal("second-attached") : Effect.void))
    yield* Effect.addFinalizer(() => Effect.sync(() => { (w.rt.jobs as any).attach = attach }))
    const second = yield* w.call({ agent: "reviewer", description: "C", sessionID: child.id, prompt: "[[C]] second", background: true }, "second").pipe(Effect.forkChild)
    yield* controls.reached("second-attached")
    yield* controls.release("format")
    const received = yield* Fiber.join(second)
    yield* controls.reached("p2")
    yield* errorNotice(w)
    const old = yield* w.rt.jobs.get(child.id)
    yield* controls.release("p2")
    yield* quiesce(w.rt)
    const results = yield* notices(w)
    console.log("AUD3 failure join", { receipt: received.metadata, jobWhileP2: old?.status, notices: results })
    expect(results.some((r) => r.text.includes("P2-FINAL-ANSWER"))).toBe(true)
  })), 20_000)
})

describe("aud3 C-5 no-visible-text fidelity", () => {
  for (const whitespace of [false, true]) it.live(`a ${whitespace ? "whitespace-only" : "empty"} reply keeps the earlier failure facts`, () => probe(`aud3-blank-${whitespace}`, (t) => Effect.gen(function* () {
    const w = yield* newWorld({ trace: t, config: OFF, rootPrompt: "[[R]] parent", steps: { C: [() => truncated("PREVIOUS-FAILURE-PARTIAL"), () => say(whitespace ? " \n\t" : "")] } })
    yield* w.call({ agent: "reviewer", description: "C", prompt: "[[C]] work", background: true }, `blank-${whitespace}`)
    const result = yield* until("completed notice", () => notices(w).pipe(Effect.map((rows) => rows.find((r) => r.metadata?.source === "subagent" && r.metadata?.state === "completed"))))
    console.log("AUD3 no-visible-text", { whitespace, body: result.text })
    expect(result.text).toContain(SubagentCompletion.EARLIER_FAILURE)
  })), 20_000)
})
