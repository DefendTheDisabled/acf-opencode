// Track E, P1 (U-12): per-answer delivery when two prompts reach one busy child. Investigation only; see track-e-harness.ts.
// Author: Assistant-Sonnet 2026-10-22T11:30-05:00. The assertions pin the OBSERVED behaviour at f471ab6826 (all three
// source-reading predictions were confirmed); a later failure means the behaviour changed, not that a probe is wrong.
//
// The parent R launches child C with `background: true` through the real `subagent` tool, then steers C with a second
// `subagent` call that carries C's sessionID. C runs on the real runner over a scripted LLM. Observed: every tool result
// returned to the parent, every message admitted into the parent, job snapshots, and every LLM request C and R receive.
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { testEffect } from "./lib/effect"
import {
  callTool,
  childOf,
  contextOf,
  inboxOf,
  jobSnapshot,
  newWorld,
  probe,
  quiesce,
  receipt,
  say,
  sayWithHook,
  until,
  type Trace,
  type WorldType,
} from "./track-e-harness"

const it = testEffect(Layer.empty)

const events = (t: Trace, type: string) => t.entries.filter((entry) => entry.kind === `rt:${type}`)
const dataOf = (entry: Record<string, unknown>) => (entry.data ?? {}) as any
const executionStarts = (t: Trace, label: string) =>
  events(t, "session.execution.started").filter((entry) => dataOf(entry).sessionID === label).length
const syntheticsInto = (t: Trace, label: string) =>
  events(t, "session.inbox.enqueued").filter(
    (entry) => dataOf(entry).sessionID === label && dataOf(entry).item?.type === "synthetic",
  )

const waitForNotifications = (t: Trace, label: string, count: number) =>
  until(`${count} synthetic notification(s) admitted into ${label}`, () =>
    Effect.sync(() => syntheticsInto(t, label).length >= count),
  )

const finish = (w: any, t: Trace, C: string) =>
  Effect.gen(function* () {
    yield* quiesce(w.rt)
    t.note("R-context", yield* contextOf(w.rt, w.root.id))
    t.note("C-context", yield* contextOf(w.rt, C))
    t.note("llm-request-counts", Object.fromEntries(w.rt.script.counts))
    t.note(
      "R-requests",
      w.rt.script.requests.filter((request: any) => request.key === "R").map((request: any) => ({ n: request.n, rendered: request.rendered })),
    )
    t.note(
      "C-requests",
      w.rt.script.requests.filter((request: any) => request.key === "C").map((request: any) => ({ n: request.n, rendered: request.rendered })),
    )
    t.note("jobs-final", { C: yield* jobSnapshot(w.rt, C), pendingBackground: yield* w.rt.jobs.pendingBackground })
  })

describe("Track E P1 (U-12): two prompts into one busy child", () => {
  // P1(a): steer C while it is inside a tool-call step. The steer is admitted by a foreground or a background call.
  for (const steerBackground of [true, false]) {
    it.live(
      `P1a: steer while C is in a tool-call step (steer call background=${steerBackground})`,
      () =>
        probe(`P1a-bg-${steerBackground}`, (t) =>
          Effect.gen(function* () {
            const w: WorldType = yield* newWorld({
              trace: t,
              rootPrompt: "[[R]] you launched child C in the background; wait for its notifications",
              steps: {
                C: [
                  () => callTool("probe_wait", { label: "w1" }),
                  () => say("ANSWER-A: one answer for task one and the steer"),
                ],
              },
            })
            const launch = yield* w.call(
              { agent: "reviewer", description: "child C", prompt: "[[C]] task one", background: true },
              "call-launch",
            )
            const C = childOf(launch)
            t.label(C, "C")
            t.note("launch-receipt", receipt(launch))
            yield* w.controls.reached("w1")
            t.add("mark", { what: "C is inside the probe_wait tool call", job: yield* jobSnapshot(w.rt, C) })
            const steer = yield* w.call(
              {
                agent: "reviewer",
                description: "steer",
                prompt: "[[C]] task two: the steer",
                sessionID: C,
                ...(steerBackground ? { background: true } : {}),
              },
              "call-steer",
            )
            t.note("steer-receipt", receipt(steer))
            t.add("mark", {
              what: "after the steer call returned",
              job: yield* jobSnapshot(w.rt, C),
              cInbox: yield* inboxOf(w.rt, C),
            })
            yield* w.controls.release("w1")
            yield* waitForNotifications(t, "R", 1)
            yield* finish(w, t, C)
            const requestC1 = w.rt.script.requests.find((request) => request.key === "C" && request.n === 1)
            const verdicts = {
              steerReturnedRunningReceipt: (steer as any).metadata?.status === "running",
              notificationsIntoParent: syntheticsInto(t, "R").length,
              cLlmRequests: w.rt.script.count("C"),
              cBusyPeriods: executionStarts(t, "C"),
              cRequest1HasToolResult: requestC1?.rendered.some((line) => line.includes("probe_wait finished:w1")) ?? false,
              cRequest1HasSteerText: requestC1?.rendered.some((line) => line.includes("task two: the steer")) ?? false,
              parentTurns: w.rt.script.count("R"),
            }
            t.note("verdicts", verdicts)
            expect(verdicts).toEqual({
              steerReturnedRunningReceipt: true,
              notificationsIntoParent: 1,
              cLlmRequests: 2,
              cBusyPeriods: 1,
              cRequest1HasToolResult: true,
              cRequest1HasSteerText: true,
              parentTurns: 1,
            })
          }),
        ),
      60_000,
    )
  }

  // P1(b): C has produced a complete final-answer step A0 (finish stop) but its busy period has not ended when the steer is admitted.
  it.live(
    "P1b: steer admitted while the final answer A0 streams (same busy period)",
    () =>
      probe("P1b", (t) =>
        Effect.gen(function* () {
          let parentID = ""
          const w: WorldType = yield* newWorld({
            trace: t,
            rootPrompt: "[[R]] you launched child C in the background; wait for its notifications",
            steps: {
              C: [
                () =>
                  sayWithHook(
                    "A0-text: first final answer",
                    Effect.gen(function* () {
                      // Runs inside the provider while A0 streams; the parent steers C right now.
                      const child = (yield* w.rt.sessions.list({ parentID: parentID as never }).pipe(Effect.orDie)).data[0]
                      t.add("hook", { what: "steering C from inside the provider while A0 streams", child: child?.id })
                      const steer = yield* w.call(
                        {
                          agent: "reviewer",
                          description: "steer",
                          prompt: "[[C]] task two: steer admitted during A0",
                          sessionID: child!.id,
                          background: true,
                        },
                        "call-steer",
                      )
                      t.note("steer-receipt", receipt(steer))
                    }),
                  ),
                () => say("A1-text: second final answer, after the steer"),
              ],
            },
          })
          parentID = w.root.id
          const launch = yield* w.call(
            { agent: "reviewer", description: "child C", prompt: "[[C]] task one", background: true },
            "call-launch",
          )
          const C = childOf(launch)
          t.label(C, "C")
          t.note("launch-receipt", receipt(launch))
          yield* waitForNotifications(t, "R", 1)
          yield* finish(w, t, C)
          const notices = syntheticsInto(t, "R")
          const noticeText = JSON.stringify(notices.map((entry) => entry.fullText))
          const cAssistantTexts = ((t.notes["C-context"] as any[]) ?? [])
            .filter((message) => message.type === "assistant")
            .map((message) => message.content?.[0]?.text)
          // What R's model was given, across all of its requests (two notices may share one request).
          const parentInput = w.rt.script.requests
            .filter((request) => request.key === "R")
            .flatMap((request) => request.rendered)
            .join("\n")
          const verdicts = {
            steerReturnedRunningReceipt: (t.notes["steer-receipt"] as any)?.metadata?.status === "running",
            notificationsIntoParent: notices.length,
            noticeMentionsA0: noticeText.includes("A0-text"),
            noticeMentionsA1: noticeText.includes("A1-text"),
            cTranscriptAssistantTexts: cAssistantTexts,
            cLlmRequests: w.rt.script.count("C"),
            cBusyPeriods: executionStarts(t, "C"),
          }
          t.note("verdicts", verdicts)
          // ACF: CP-ocp-117. Stock delivery lost A0 here (one notice, A1 only). With the async subagent protocol always
          // on, A0 reaches R as an early answer and A1 follows: two notices, in that order, and both reach R's model.
          expect(verdicts).toEqual({
            steerReturnedRunningReceipt: true,
            notificationsIntoParent: 2,
            noticeMentionsA0: true,
            noticeMentionsA1: true,
            cTranscriptAssistantTexts: ["A0-text: first final answer", "A1-text: second final answer, after the steer"],
            cLlmRequests: 2,
            cBusyPeriods: 1,
          })
          const [first, second] = notices.map((entry) => String(entry.fullText))
          expect(first).toContain("A0-text")
          expect(first).not.toContain("A1-text")
          expect(second).toContain("A1-text")
          expect(parentInput).toContain("A0-text")
          expect(parentInput).toContain("A1-text")
          expect(parentInput.indexOf("A0-text")).toBeLessThan(parentInput.indexOf("A1-text"))
        }),
      ),
    60_000,
  )

  // P1(c): control. The steer is admitted after C's job settled and its first notification was delivered.
  it.live(
    "P1c: control, steer after the job settled (two generations, two notifications)",
    () =>
      probe("P1c", (t) =>
        Effect.gen(function* () {
          const w: WorldType = yield* newWorld({
            trace: t,
            rootPrompt: "[[R]] you launched child C in the background; wait for its notifications",
            steps: { C: [() => say("A0-text: first final answer"), () => say("A1-text: second final answer")] },
          })
          const launch = yield* w.call(
            { agent: "reviewer", description: "child C", prompt: "[[C]] task one", background: true },
            "call-launch",
          )
          const C = childOf(launch)
          t.label(C, "C")
          t.note("launch-receipt", receipt(launch))
          yield* waitForNotifications(t, "R", 1)
          yield* quiesce(w.rt)
          t.add("mark", { what: "after notification 1 and quiescence", job: yield* jobSnapshot(w.rt, C) })
          const steer = yield* w.call(
            {
              agent: "reviewer",
              description: "follow up",
              prompt: "[[C]] task two: follow-up after the job settled",
              sessionID: C,
              background: true,
            },
            "call-followup",
          )
          t.note("followup-receipt", receipt(steer))
          yield* waitForNotifications(t, "R", 2)
          yield* finish(w, t, C)
          const notices = syntheticsInto(t, "R")
          const verdicts = {
            notificationsIntoParent: notices.length,
            noticeTexts: notices.map((entry) => entry.fullText),
            cLlmRequests: w.rt.script.count("C"),
            cBusyPeriods: executionStarts(t, "C"),
            parentTurns: w.rt.script.count("R"),
          }
          t.note("verdicts", verdicts)
          expect(verdicts.notificationsIntoParent).toBe(2)
          expect(verdicts.cBusyPeriods).toBe(2)
          expect(verdicts.cLlmRequests).toBe(2)
          expect(verdicts.parentTurns).toBe(2)
          expect(String(verdicts.noticeTexts[0])).toContain("A0-text")
          expect(String(verdicts.noticeTexts[1])).toContain("A1-text")
        }),
      ),
    60_000,
  )
})
