// Track E, P2 (U-13): the attached-return gap. Investigation only; see track-e-harness.ts.
// Author: Assistant-Sonnet 2026-10-22T11:50-05:00.
//
// R is the root. R foreground-calls child C through its own real turn (scripted model emits a `subagent` tool call); C
// launches grandchild G with `background: true`; G's provider blocks on a latch. Observed: what R's model receives, what is
// admitted into each session, every LLM request each session makes, Job and claim state, and execution terminals.
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { testEffect } from "./lib/effect"
import {
  Controls,
  callTool,
  gatedSay,
  hangUntil,
  newWorld,
  probe,
  quiesce,
  say,
  snap,
  starts,
  syntheticsInto,
  terminals,
  textsOf,
  until,
  wrapUp,
} from "./track-e-harness"

const it = testEffect(Layer.empty)

const runningHas = (mark: any, label: string) =>
  ((mark?.runningBackground ?? []) as Array<{ child?: string }>).some((entry) => entry.child === label)

describe("Track E P2 (U-13): attached-return gap", () => {
  // ACF: CP-ocp-117. P2-base pinned the stock gap itself (upstream #48826): R's foreground call returned C's yield Y,
  // and C's later answer Z reached R by no path. The async subagent protocol, now always on, closes that gap, so the
  // probe can no longer observe it; its fixed behaviour is pinned in track-e-cp065.test.ts.

  // Variant (prediction 3 and 4): R is interrupted while C is mid-turn and blocked and G runs in the background.
  it.live(
    "P2-interrupt-R: R's interrupt cancels C but not G; G's notice then wakes C into an orphan turn",
    () =>
      probe("P2-interrupt-R", (t) =>
        Effect.gen(function* () {
          const controls = new Controls()
          const w = yield* newWorld({
            trace: t,
            controls,
            wake: true,
            rootPrompt: "[[R]] delegate to child C in the foreground and use its answer",
            steps: {
              R: [
                () =>
                  callTool("subagent", {
                    agent: "reviewer",
                    description: "child C",
                    prompt: "[[C]] launch G in the background, then keep working",
                  }),
                () => say("R-after: R's next request (should not happen)"),
              ],
              C: [
                () =>
                  callTool("subagent", {
                    agent: "reviewer",
                    description: "grandchild G",
                    prompt: "[[G]] do the long work",
                    background: true,
                  }),
                () => hangUntil(controls, "c-hold"),
                () => say("Z-orphan: C's turn after G's notice"),
              ],
              G: [() => gatedSay(controls, "g-hold", "G-final: G's result")],
            },
          })
          yield* controls.reached("c-hold")
          yield* controls.reached("g-hold")
          yield* snap(w.rt, "before interrupting R: R blocked on foreground C; C mid-turn (second request held); G running")
          const accepted = yield* w.rt.sessions.interrupt(w.root.id)
          t.note("interrupt-R-accepted", accepted)
          yield* until("R and C interrupted", () =>
            Effect.sync(
              () =>
                terminals(t, "R").some((x) => x.kind === "interrupted") &&
                terminals(t, "C").some((x) => x.kind === "interrupted"),
            ),
          )
          yield* quiesce(w.rt, 15_000, ["G"])
          yield* snap(w.rt, "after R's interrupt settled; G not yet released", {
            gProviderBlocked: controls.hasReached("g-hold") && !controls.latch("g-hold").releasedFlag,
          })
          const cRequestsBefore = w.rt.script.count("C")
          yield* controls.release("g-hold")
          yield* until("C's orphan turn", () => Effect.sync(() => textsOf(t, "C").some((x) => x.startsWith("Z-orphan"))))
          yield* wrapUp(w.rt, ["R", "C", "G"])
          const after: any = t.entries.find(
            (entry) => entry.kind === "mark" && String(entry.what).startsWith("after R's interrupt settled"),
          )
          const c2 = w.rt.script.requests.find((request: any) => request.key === "C" && request.n === 2)
          const verdicts = {
            prediction3_rInterruptAccepted: accepted,
            prediction3_cInterrupted: terminals(t, "C"),
            prediction3_rTerminals: terminals(t, "R"),
            prediction3_gKeptRunning: runningHas(after, "G") && after?.gProviderBlocked === true,
            prediction4_cOrphanTurnAfterGNotice: w.rt.script.count("C") === cRequestsBefore + 1,
            prediction4_cOrphanRequestHasGNotice:
              c2?.rendered.some((line: string) => line.includes("<subagent") && line.includes("G-final")) ?? false,
            rLlmRequests: w.rt.script.count("R"),
            syntheticsIntoR: syntheticsInto(t, "R").length,
            syntheticsIntoC: syntheticsInto(t, "C").map((entry) => entry.fullText),
            cExecutionStarts: starts(t, "C"),
          }
          t.note("verdicts", verdicts)
          expect(verdicts).toMatchObject({
            prediction3_rInterruptAccepted: true,
            prediction3_gKeptRunning: true,
            prediction4_cOrphanTurnAfterGNotice: true,
            prediction4_cOrphanRequestHasGNotice: true,
            rLlmRequests: 1,
            syntheticsIntoR: 0,
            cExecutionStarts: 2,
          })
          expect(verdicts.prediction3_cInterrupted).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "interrupted", reason: "user" })]))
          expect(verdicts.prediction3_rTerminals).toMatchObject([{ kind: "interrupted", reason: "user" }])
        }),
      ),
    60_000,
  )

  // Variant: C is interrupted directly while it is backgrounded (R launched it with background: true and ended its turn).
  it.live(
    "P2-interrupt-C: direct interrupt of backgrounded C: cancel notice wakes R; G keeps running and later wakes C",
    () =>
      probe("P2-interrupt-C", (t) =>
        Effect.gen(function* () {
          const controls = new Controls()
          const w = yield* newWorld({
            trace: t,
            controls,
            wake: true,
            rootPrompt: "[[R]] delegate to child C in the background",
            steps: {
              R: [
                () =>
                  callTool("subagent", {
                    agent: "reviewer",
                    description: "child C",
                    prompt: "[[C]] launch G in the background, then keep working",
                    background: true,
                  }),
                () => say("R-waiting: I launched C and end my turn"),
                () => say("R-after-notice: R's turn after C's notice"),
              ],
              C: [
                () =>
                  callTool("subagent", {
                    agent: "reviewer",
                    description: "grandchild G",
                    prompt: "[[G]] do the long work",
                    background: true,
                  }),
                () => hangUntil(controls, "c-hold"),
                () => say("Z-orphan: C's turn after G's notice"),
              ],
              G: [() => gatedSay(controls, "g-hold", "G-final: G's result")],
            },
          })
          yield* controls.reached("c-hold")
          yield* controls.reached("g-hold")
          yield* until("R ended its turn", () => Effect.sync(() => textsOf(t, "R").some((x) => x.startsWith("R-waiting"))))
          yield* quiesce(w.rt, 15_000, ["C", "G"])
          yield* snap(w.rt, "before interrupting C: R idle; C backgrounded and mid-turn; G backgrounded")
          const cID = t.idOf("C")!
          const accepted = yield* w.rt.sessions.interrupt(cID as never)
          t.note("interrupt-C-accepted", accepted)
          yield* until("R's turn after C's cancel notice", () =>
            Effect.sync(() => textsOf(t, "R").some((x) => x.startsWith("R-after-notice"))),
          )
          yield* quiesce(w.rt, 15_000, ["G"])
          yield* snap(w.rt, "after C's interrupt and R's follow-up turn settled; G not yet released", {
            gProviderBlocked: controls.hasReached("g-hold") && !controls.latch("g-hold").releasedFlag,
          })
          const cRequestsBefore = w.rt.script.count("C")
          yield* controls.release("g-hold")
          yield* until("C's orphan turn", () => Effect.sync(() => textsOf(t, "C").some((x) => x.startsWith("Z-orphan"))))
          yield* wrapUp(w.rt, ["R", "C", "G"])
          const after: any = t.entries.find(
            (entry) => entry.kind === "mark" && String(entry.what).startsWith("after C's interrupt"),
          )
          const verdicts = {
            cInterruptAccepted: accepted,
            cTerminals: terminals(t, "C"),
            rNotices: syntheticsInto(t, "R").map((entry) => ({ text: entry.fullText, metadata: (entry as any).data?.item?.payload?.metadata })),
            rWokenByNotice: starts(t, "R") === 2,
            gKeptRunning: runningHas(after, "G") && after?.gProviderBlocked === true,
            cOrphanTurnAfterGNotice: w.rt.script.count("C") === cRequestsBefore + 1,
            syntheticsIntoC: syntheticsInto(t, "C").map((entry) => entry.fullText),
            rLlmRequests: w.rt.script.count("R"),
            cExecutionStarts: starts(t, "C"),
          }
          t.note("verdicts", verdicts)
          expect(verdicts).toMatchObject({
            cInterruptAccepted: true,
            rWokenByNotice: true,
            gKeptRunning: true,
            cOrphanTurnAfterGNotice: true,
            rLlmRequests: 3,
            cExecutionStarts: 2,
          })
          expect(verdicts.cTerminals).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "interrupted", reason: "user" })]))
          expect(verdicts.rNotices).toHaveLength(1)
          expect(String(verdicts.rNotices[0]?.text)).toContain('state="cancelled"')
          expect(String(verdicts.rNotices[0]?.text)).toContain("Subagent cancelled")
        }),
      ),
    60_000,
  )
})
