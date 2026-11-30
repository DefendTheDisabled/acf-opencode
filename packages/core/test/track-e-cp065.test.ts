// CP-ocp-065 slices 1-2 (attached return always on since CP-ocp-117), over the Track E harness (real Session, Job,
// SessionExecution/runner, restart and subagent tool over a scripted model). Tests are named after CP-065 §8.2.
// Author: Partner-Opus 2026-10-22T14:10-05:00.
import { describe, expect } from "bun:test"
import { Effect, Fiber, Layer } from "effect"
import { SubagentCompletion } from "@opencode/core/session/subagent-completion"
import { testEffect } from "./lib/effect"
import {
  Controls,
  callTool,
  childOf,
  gatedSay,
  inboxOf,
  newWorld,
  probe,
  quiesce,
  receipt,
  say,
  sayWithHook,
  starts,
  textsOf,
  until,
  wrapUp,
  type WorldType,
} from "./track-e-harness"

const it = testEffect(Layer.empty)

const ON = { experimental: { subagent_depth: 4 } }
const cause = (id: string) => `stopped by a stop request to ${id}`

// Synthetic rows admitted into a session, from the database (inbox, then transcript), in admission order.
const notices = (w: WorldType, id: string) =>
  Effect.gen(function* () {
    const pending = (yield* w.rt.sessions.inbox(id as never)).flatMap((item: any) =>
      item.type === "synthetic" ? [{ ...item.payload, at: Number(item.time?.created ?? 0) }] : [],
    )
    const read = (yield* w.rt.sessions.context(id as never)).flatMap((message: any) =>
      message.type === "synthetic"
        ? [{ text: message.text, metadata: message.metadata, at: Number(message.time?.created ?? 0) }]
        : [],
    )
    return [...read, ...pending].toSorted((a: any, b: any) => a.at - b.at)
  }).pipe(Effect.orDie)
const settledNot = (w: WorldType, id: string) =>
  w.rt.jobs.get(id).pipe(Effect.map((info: any) => info === undefined || info.status !== "running"))
const stored = (payload: any) => payload?.metadata?.stored_notice
const toolResults = (w: WorldType, key: string, n: number) =>
  (w.rt.script.requests.find((request: any) => request.key === key && request.n === n)?.rendered ?? []).filter(
    (line: string) => line.includes("tool-result:subagent"),
  )

describe("CP-ocp-065 (switch on)", () => {
  // T-1: R -> C (foreground) -> G (background). R receives C's real answer Z, not its yield Y; G's notice is read
  // inside C's held run, in one busy period, with no extra forced request.
  it.live(
    "T-1: the foreground result is C's answer after G, in one held run",
    () =>
      probe("T-1", (t) =>
        Effect.gen(function* () {
          const controls = new Controls()
          const w: WorldType = yield* newWorld({
            trace: t,
            controls,
            config: ON,
            wake: true,
            rootPrompt: "[[R]] delegate to C in the foreground",
            steps: {
              R: [
                () => callTool("subagent", { agent: "reviewer", description: "child C", prompt: "[[C]] use G" }),
                () => say("R-final"),
              ],
              C: [
                () =>
                  callTool("subagent", {
                    agent: "reviewer",
                    description: "grandchild G",
                    prompt: "[[G]] long work",
                    background: true,
                  }),
                () => say("Y: waiting for G"),
                () => say("Z: C's answer with G's result"),
              ],
              G: [() => gatedSay(controls, "g", "G-final")],
            },
          })
          yield* until("C holding after its yield", () =>
            Effect.gen(function* () {
              const C = t.idOf("C")
              return C !== undefined && textsOf(t, "C").some((x) => x.startsWith("Y:")) && (yield* w.rt.execution.isActive(C as never))
            }),
          )
          // Holding: C is active (Stop, subagents tab and revert-busy see it running) and R has no result yet.
          expect(w.rt.script.count("R")).toBe(1)
          yield* controls.release("g")
          yield* until("R final", () => Effect.sync(() => textsOf(t, "R").includes("R-final")))
          yield* wrapUp(w.rt, ["R", "C", "G"])
          const result = toolResults(w, "R", 1).join("\n")
          expect(result).toContain("Z: C's answer with G's result")
          expect(result).not.toContain("Y: waiting")
          expect(starts(t, "C")).toBe(1)
          expect(w.rt.script.count("C")).toBe(3)
          expect(yield* notices(w, w.root.id)).toHaveLength(0)
        }),
      ),
    60_000,
  )

  // T-2: a server-endpoint Stop of a holding C cancels C and G; G's notice into C is evidence; R receives the cause;
  // C runs no orphan turn; C holds the stop summary.
  it.live(
    "T-2: Stop while holding stops the branch, with evidence and a summary",
    () =>
      probe("T-2", (t) =>
        Effect.gen(function* () {
          const controls = new Controls()
          const w: WorldType = yield* newWorld({
            trace: t,
            controls,
            config: ON,
            wake: true,
            rootPrompt: "[[R]] delegate to C in the foreground",
            steps: {
              R: [
                () => callTool("subagent", { agent: "reviewer", description: "child C", prompt: "[[C]] use G" }),
                () => say("R-after-stop"),
              ],
              C: [
                () =>
                  callTool("subagent", {
                    agent: "reviewer",
                    description: "grandchild G",
                    prompt: "[[G]] long work",
                    background: true,
                  }),
                () => say("Y: waiting for G"),
              ],
              G: [() => gatedSay(controls, "g", "G-final (never)")],
            },
          })
          yield* until("C holding", () =>
            Effect.gen(function* () {
              const C = t.idOf("C")
              return C !== undefined && textsOf(t, "C").some((x) => x.startsWith("Y:")) && (yield* w.rt.execution.isActive(C as never))
            }),
          )
          const C = t.idOf("C")!
          const G = t.idOf("G")!
          const stopped = yield* w.rt.subagents.stop(C as never, { resume: true })
          // The request returns only after the branch has settled (M5).
          expect(stopped).toBe(true)
          expect(yield* settledNot(w, G)).toBe(true)
          expect(yield* w.rt.execution.isActive(G as never)).toBe(false)
          yield* until("R continues", () => Effect.sync(() => textsOf(t, "R").includes("R-after-stop")))
          yield* wrapUp(w.rt, ["R", "C", "G"])
          const result = toolResults(w, "R", 1).join("\n")
          expect(result).toContain(`Subagent cancelled (sessionID: ${C}): ${cause(C)}`)
          const intoC: any[] = yield* notices(w, C)
          const fromG = intoC.find((payload: any) => payload.metadata?.childID === G)
          expect(stored(fromG)).toMatchObject({ producer: "subagent" })
          const summary = intoC.find((payload: any) => stored(payload)?.producer === "subagent-stop")
          expect(summary?.text).toContain(`sessionID ${G}): cancelled`)
          expect(summary?.text).toContain("The branch stop finished.")
          expect(starts(t, "C")).toBe(1)
          expect(w.rt.script.count("C")).toBe(2)
        }),
      ),
    60_000,
  )

  // T-2b: a direct low-level interrupt of C stops C natively, without a branch stop: G keeps running.
  it.live(
    "T-2b: a low-level interrupt does not branch-stop",
    () =>
      probe("T-2b", (t) =>
        Effect.gen(function* () {
          const controls = new Controls()
          const w: WorldType = yield* newWorld({
            trace: t,
            controls,
            config: ON,
            wake: true,
            rootPrompt: "[[R]] delegate to C in the foreground",
            steps: {
              R: [
                () => callTool("subagent", { agent: "reviewer", description: "child C", prompt: "[[C]] use G" }),
                () => say("R-after"),
              ],
              C: [
                () =>
                  callTool("subagent", {
                    agent: "reviewer",
                    description: "grandchild G",
                    prompt: "[[G]] long work",
                    background: true,
                  }),
                () => say("Y: waiting for G"),
              ],
              G: [() => gatedSay(controls, "g", "G-final")],
            },
          })
          yield* until("C holding", () =>
            Effect.gen(function* () {
              const C = t.idOf("C")
              return C !== undefined && textsOf(t, "C").some((x) => x.startsWith("Y:")) && (yield* w.rt.execution.isActive(C as never))
            }),
          )
          const C = t.idOf("C")!
          const G = t.idOf("G")!
          yield* w.rt.sessions.interrupt(C as never)
          yield* until("R continues", () => Effect.sync(() => textsOf(t, "R").includes("R-after")))
          expect((yield* w.rt.jobs.get(G))?.status).toBe("running")
          yield* controls.release("g")
          yield* quiesce(w.rt)
          expect((yield* notices(w, C)).some((payload: any) => stored(payload)?.producer === "subagent-stop")).toBe(false)
        }),
      ),
    60_000,
  )

  // T-2c: a Stop of an idle root R stops its async child (DD-1 A); the request returns after it settles; R holds one
  // summary and the child's notice as evidence, and R is not woken.
  it.live(
    "T-2c: Stop of an idle root stops its async subagents and does not wake it",
    () =>
      probe("T-2c", (t) =>
        Effect.gen(function* () {
          const controls = new Controls()
          const w: WorldType = yield* newWorld({
            trace: t,
            controls,
            config: ON,
            wake: true,
            rootPrompt: "[[R]] launch C asynchronously",
            steps: {
              R: [
                () =>
                  callTool("subagent", {
                    agent: "reviewer",
                    description: "child C",
                    prompt: "[[C]] long work",
                    background: true,
                  }),
                () => say("R: launched C"),
              ],
              C: [() => gatedSay(controls, "c", "C-final (never)")],
            },
          })
          yield* until("R idle with C running", () =>
            Effect.gen(function* () {
              const C = t.idOf("C")
              return (
                C !== undefined &&
                textsOf(t, "R").includes("R: launched C") &&
                !(yield* w.rt.execution.isActive(w.root.id)) &&
                controls.hasReached("c")
              )
            }),
          )
          const C = t.idOf("C")!
          const before = w.rt.script.count("R")
          const stopped = yield* w.rt.subagents.stop(w.root.id, { resume: true })
          expect(stopped).toBe(true)
          expect(yield* settledNot(w, C)).toBe(true)
          yield* quiesce(w.rt)
          expect(w.rt.script.count("R")).toBe(before)
          const intoR: any[] = yield* notices(w, w.root.id)
          expect(intoR.filter((payload: any) => stored(payload)?.producer === "subagent-stop")).toHaveLength(1)
          const fromC = intoR.find((payload: any) => payload.metadata?.childID === C)
          expect(fromC?.text).toContain(cause(w.root.id))
          expect(stored(fromC)).toMatchObject({ producer: "subagent" })
          // Nothing is owed or pending afterwards.
          expect(yield* w.rt.jobs.pendingBackground).toEqual([])
        }),
      ),
    60_000,
  )

  // T-2d (M6): an admitted, unread subagent notice cannot restart a stopped session under resume:true; a person's
  // steer still resumes it (counter-control).
  for (const steer of [false, true])
    it.live(
      `T-2d: Stop with resume:true ${steer ? "resumes for a person's steer" : "does not restart on an old result"}`,
      () =>
        probe(`T-2d-${steer ? "steer" : "result"}`, (t) =>
          Effect.gen(function* () {
            const controls = new Controls()
            const w: WorldType = yield* newWorld({
              trace: t,
              controls,
              config: ON,
              wake: true,
              rootPrompt: "[[R]] launch C, then wait in a tool",
              steps: {
                R: [
                  () =>
                    callTool("subagent", {
                      agent: "reviewer",
                      description: "child C",
                      prompt: "[[C]] quick",
                      background: true,
                    }),
                  () => callTool("probe_wait", { label: "r" }),
                  () => say("R-resumed"),
                ],
                C: [() => say("C-done")],
              },
            })
            yield* controls.reached("r")
            yield* until("C's notice admitted into R", () => notices(w, w.root.id).pipe(Effect.map((list: any[]) => list.length >= 1)))
            if (steer) yield* w.rt.sessions.prompt({ sessionID: w.root.id, text: "[[R]] a person's steer" }).pipe(Effect.orDie)
            const before = w.rt.script.count("R")
            yield* w.rt.subagents.stop(w.root.id, { resume: true })
            yield* quiesce(w.rt)
            expect(w.rt.script.count("R")).toBe(steer ? before + 1 : before)
            if (!steer) expect((yield* inboxOf(w.rt, w.root.id)).some((item: any) => item.metadata?.source === "subagent")).toBe(true)
          }),
        ),
      60_000,
    )

  // T-2d (queue; promise trace PT-4): a person's prompt queued for the next turn (v2.4.3's `queue` delivery) does not
  // resume a stopped session under resume:true, and nothing else starts a turn for it: it stays pending for the
  // session's next real turn. Counter-control: the same prompt sent as a steer resumes (T-2d steer, above).
  it.live(
    "T-2d: Stop with resume:true does not restart for a prompt queued for the next turn",
    () =>
      probe("T-2d-queue", (t) =>
        Effect.gen(function* () {
          const controls = new Controls()
          const w: WorldType = yield* newWorld({
            trace: t,
            controls,
            config: ON,
            wake: true,
            rootPrompt: "[[R]] launch C, then wait in a tool",
            steps: {
              R: [
                () =>
                  callTool("subagent", {
                    agent: "reviewer",
                    description: "child C",
                    prompt: "[[C]] quick",
                    background: true,
                  }),
                () => callTool("probe_wait", { label: "r" }),
                () => say("R-resumed"),
              ],
              C: [() => say("C-done")],
            },
          })
          yield* controls.reached("r")
          yield* until("C's notice admitted into R", () =>
            notices(w, w.root.id).pipe(Effect.map((list: any[]) => list.length >= 1)),
          )
          yield* w.rt.sessions
            .prompt({ sessionID: w.root.id, text: "[[R]] a person's queued prompt", delivery: "queue" })
            .pipe(Effect.orDie)
          const before = w.rt.script.count("R")
          yield* w.rt.subagents.stop(w.root.id, { resume: true })
          yield* quiesce(w.rt)
          expect(w.rt.script.count("R")).toBe(before)
          expect(
            (yield* inboxOf(w.rt, w.root.id)).filter((item: any) => item.delivery === "queue" && item.type === "user"),
          ).toHaveLength(1)
        }),
      ),
    60_000,
  )

  // T-2f (CR-01 re-check trace): a sub-helper G is stopped on its own (a client Job cancel of G alone) while its
  // helper C holds for it. G's cancellation is G's own result, owed to C: it is not evidence, so C's run stays held
  // until it is admitted, reads it as ordinary input and answers after it. So nothing of G's arrives after C's final,
  // C runs no turn after that final, and R receives exactly one result for C: C's answer, not its yield. A later Stop
  // of R still reaches what is left in its branch, its async helper K, and wakes nothing.
  it.live(
    "T-2f: a sub-helper stopped on its own is read in its helper's held run; nothing follows the helper's final",
    () =>
      probe("T-2f", (t) =>
        Effect.gen(function* () {
          const controls = new Controls()
          const w: WorldType = yield* newWorld({
            trace: t,
            controls,
            config: ON,
            wake: true,
            rootPrompt: "[[R]] launch K, then delegate to C in the foreground",
            steps: {
              R: [
                () =>
                  callTool("subagent", {
                    agent: "reviewer",
                    description: "helper K",
                    prompt: "[[K]] long work",
                    background: true,
                  }),
                () => callTool("subagent", { agent: "reviewer", description: "child C", prompt: "[[C]] use G" }),
                () => say("R-final"),
              ],
              C: [
                () =>
                  callTool("subagent", {
                    agent: "reviewer",
                    description: "grandchild G",
                    prompt: "[[G]] long work",
                    background: true,
                  }),
                () => say("Y: waiting for G"),
                () => say("Z: C's answer after G was cancelled"),
                () => say("C-AFTER-FINAL (must not run)"),
              ],
              G: [() => gatedSay(controls, "g", "G-final (never)")],
              K: [() => gatedSay(controls, "k", "K-final (never)")],
            },
          })
          yield* until("C holding for G, K running", () =>
            Effect.gen(function* () {
              const C = t.idOf("C")
              return (
                C !== undefined &&
                textsOf(t, "C").some((x) => x.startsWith("Y:")) &&
                (yield* w.rt.execution.isActive(C as never)) &&
                controls.hasReached("g") &&
                controls.hasReached("k")
              )
            }),
          )
          const C = t.idOf("C")!
          const G = t.idOf("G")!
          const K = t.idOf("K")!
          expect(w.rt.script.count("R")).toBe(2)

          // A Job cancel of G alone: a branch Stop of G, not of C.
          yield* w.rt.subagents.cancel(G as never)
          expect(yield* settledNot(w, G)).toBe(true)
          yield* until("R final", () => Effect.sync(() => textsOf(t, "R").includes("R-final")))
          // Room for a wrong wake of C to start a turn after its final.
          yield* Effect.sleep("200 millis")
          expect(yield* w.rt.execution.isActive(C as never)).toBe(false)
          // G's cancellation reached C once, as ordinary input C read in its held run.
          const fromG = (yield* notices(w, C)).filter((payload: any) => payload.metadata?.childID === G)
          expect(fromG).toHaveLength(1)
          expect(fromG[0]?.text).toContain(cause(G))
          expect(stored(fromG[0])).toBeUndefined()
          expect(yield* inboxOf(w.rt, C as never)).toEqual([])
          // One run of C, which answered after reading it; no turn after that final.
          expect(starts(t, "C")).toBe(1)
          expect(w.rt.script.count("C")).toBe(3)
          expect(textsOf(t, "C").some((x) => x.startsWith("C-AFTER-FINAL"))).toBe(false)
          // R received C's result once, as its call's result: C's answer, not its yield; and no notice about C.
          expect(w.rt.script.count("R")).toBe(3)
          const results = toolResults(w, "R", 2).filter((line) => line.includes(C))
          expect(results).toHaveLength(1)
          expect(results[0]).toContain("Z: C's answer after G was cancelled")
          expect(results[0]).not.toContain("Y: waiting")
          expect(
            (yield* notices(w, w.root.id)).filter((payload: any) => payload.metadata?.childID === C),
          ).toEqual([])

          // R's Stop still reaches what is left in its branch, and wakes nothing.
          expect((yield* w.rt.jobs.get(K))?.status).toBe("running")
          expect(yield* w.rt.subagents.stop(w.root.id, { resume: true })).toBe(true)
          expect(yield* settledNot(w, K)).toBe(true)
          yield* quiesce(w.rt)
          expect(w.rt.script.count("R")).toBe(3)
          expect(w.rt.script.count("C")).toBe(3)
          const fromK = (yield* notices(w, w.root.id)).filter((payload: any) => payload.metadata?.childID === K)
          expect(fromK).toHaveLength(1)
          expect(fromK[0]?.text).toContain(cause(w.root.id))
          expect(yield* w.rt.jobs.pendingBackground).toEqual([])
        }),
      ),
    60_000,
  )

  // T-4 (DD-2 B): a follow-up joins the async run; the answer A0 finished before it is sent at once as its own
  // notice; the final notice carries A1 alone.
  it.live(
    "T-4 async: the earlier answer arrives early, the final alone",
    () =>
      probe("T-4-async", (t) =>
        Effect.gen(function* () {
          let parentID = ""
          const w: WorldType = yield* newWorld({
            trace: t,
            config: ON,
            rootPrompt: "[[R]] you launched C; wait",
            steps: {
              C: [
                () =>
                  sayWithHook(
                    "A0: first answer",
                    Effect.gen(function* () {
                      const child = (yield* w.rt.sessions.list({ parentID: parentID as never }).pipe(Effect.orDie)).data[0]
                      const joined = yield* w.call(
                        { agent: "reviewer", description: "follow", prompt: "[[C]] task two", sessionID: child!.id },
                        "call-follow",
                      )
                      t.note("join-receipt", receipt(joined))
                    }),
                  ),
                () => say("A1: second answer"),
              ],
            },
          })
          parentID = w.root.id
          const launch = yield* w.call(
            { agent: "reviewer", description: "child C", prompt: "[[C]] task one", background: true },
            "call-launch",
          )
          const C = childOf(launch)
          yield* until("two notices into R", () => notices(w, w.root.id).pipe(Effect.map((list: any[]) => list.length >= 2)))
          yield* quiesce(w.rt)
          // S1: the follow-up omitted `background` but joined an async run: an async supplemental receipt.
          expect((t.notes["join-receipt"] as any)?.metadata).toMatchObject({ status: "running", receipt: "joined-async" })
          const intoR: any[] = yield* notices(w, w.root.id)
          expect(intoR).toHaveLength(2)
          expect(intoR[0].metadata).toMatchObject({ source: "subagent", childID: C })
          expect(intoR[0].metadata.reply).toBeDefined()
          expect(intoR[0].text).toContain(SubagentCompletion.EARLY_HEADING)
          expect(intoR[0].text).toContain("A0: first answer")
          expect(intoR[1].text).toContain("A1: second answer")
          expect(intoR[1].text).not.toContain("A0: first answer")
          expect(intoR[1].text).not.toContain(SubagentCompletion.EARLIER_HEADING)
        }),
      ),
    60_000,
  )

  // Audit S2: when the check for A0's early send fails, A1 must not be sent early ahead of it; both are bundled,
  // in order, into the final result.
  it.live(
    "T-4 async: a failed early check bundles later answers in order",
    () =>
      probe("T-4-async-failed-check", (t) =>
        Effect.gen(function* () {
          let parentID = ""
          let failed = false
          const follow = (prompt: string, label: string, inject: boolean) =>
            Effect.gen(function* () {
              const child = (yield* w.rt.sessions.list({ parentID: parentID as never }).pipe(Effect.orDie)).data[0]!
              if (inject) {
                const original = w.rt.store.messages
                ;(w.rt.store as any).messages = (input: any) =>
                  !failed && input.sessionID === child.id && input.afterSeq !== undefined
                    ? Effect.sync(() => {
                        failed = true
                      }).pipe(Effect.andThen(Effect.die(new Error("injected early-check read failure"))))
                    : original(input)
              }
              yield* w.call({ agent: "reviewer", description: "follow", prompt, sessionID: child.id }, label)
            })
          const w: WorldType = yield* newWorld({
            trace: t,
            config: ON,
            rootPrompt: "[[R]] you launched C; wait",
            steps: {
              C: [
                () => sayWithHook("A0: first answer", follow("[[C]] task two", "call-follow-1", true)),
                () => sayWithHook("A1: second answer", follow("[[C]] task three", "call-follow-2", false)),
                () => say("A2: third answer"),
              ],
            },
          })
          parentID = w.root.id
          yield* w.call(
            { agent: "reviewer", description: "child C", prompt: "[[C]] task one", background: true },
            "call-launch",
          )
          yield* until("a notice into R", () => notices(w, w.root.id).pipe(Effect.map((list: any[]) => list.length >= 1)))
          yield* quiesce(w.rt)
          expect(failed).toBe(true)
          const intoR: any[] = yield* notices(w, w.root.id)
          expect(intoR).toHaveLength(1)
          const text: string = intoR[0].text
          expect(text).toContain(SubagentCompletion.EARLIER_HEADING)
          expect(text.indexOf("A0: first answer")).toBeLessThan(text.indexOf("A1: second answer"))
          expect(text.indexOf("A1: second answer")).toBeLessThan(text.indexOf("A2: third answer"))
        }),
      ),
    60_000,
  )

  // T-4 sync: a person's prompt joins the running foreground call; its result carries A0 under the earlier-answers
  // heading, then A1 under the final-answer heading (chronological).
  it.live(
    "T-4 sync: earlier answers are bundled, oldest first",
    () =>
      probe("T-4-sync", (t) =>
        Effect.gen(function* () {
          const w: WorldType = yield* newWorld({
            trace: t,
            config: ON,
            wake: true,
            rootPrompt: "[[R]] delegate to C in the foreground",
            steps: {
              R: [
                () => callTool("subagent", { agent: "reviewer", description: "child C", prompt: "[[C]] task one" }),
                () => say("R-final"),
              ],
              C: [
                () =>
                  sayWithHook(
                    "A0: first answer",
                    Effect.gen(function* () {
                      const C = t.idOf("C")!
                      yield* w.rt.sessions.prompt({ sessionID: C as never, text: "[[C]] a person's follow-up" }).pipe(Effect.orDie, Effect.asVoid)
                    }),
                  ),
                () => say("A1: second answer"),
              ],
            },
          })
          yield* until("R final", () => Effect.sync(() => textsOf(t, "R").includes("R-final")))
          yield* quiesce(w.rt)
          const result = toolResults(w, "R", 1).join("\n")
          const earlier = result.indexOf(SubagentCompletion.EARLIER_HEADING)
          const a0 = result.indexOf("A0: first answer")
          const final = result.indexOf(SubagentCompletion.FINAL_HEADING)
          const a1 = result.indexOf("A1: second answer")
          expect(earlier).toBeGreaterThanOrEqual(0)
          expect(earlier < a0 && a0 < final && final < a1).toBe(true)
          expect(yield* notices(w, w.root.id)).toHaveLength(0)
        }),
      ),
    60_000,
  )

  // T-2e (M5) and T-12 launch-during-stop: a target whose cleanup is held keeps the Stop request pending; meanwhile a
  // launch from an idle session beneath the stopped one is refused (C-2 step 1).
  it.live(
    "T-2e: Stop waits for closure; a launch beneath a stopping session is refused",
    () =>
      probe("T-2e", (t) =>
        Effect.gen(function* () {
          const controls = new Controls()
          const w: WorldType = yield* newWorld({
            trace: t,
            controls,
            config: ON,
            wake: true,
            rootPrompt: "[[R]] launch D and C",
            steps: {
              R: [
                () => callTool("subagent", { agent: "reviewer", description: "child D", prompt: "[[D]] quick", background: true }),
                () => callTool("subagent", { agent: "reviewer", description: "child C", prompt: "[[C]] slow", background: true }),
                () => say("R: launched"),
              ],
              C: [() => callTool("probe_wait", { label: "c!" })],
              D: [() => say("D-done")],
            },
          })
          yield* controls.reached("c!")
          yield* until("D finished and R idle", () =>
            Effect.gen(function* () {
              const D = t.idOf("D")
              return (
                D !== undefined &&
                (yield* w.rt.jobs.get(D))?.status !== "running" &&
                textsOf(t, "R").includes("R: launched") &&
                !(yield* w.rt.execution.isActive(w.root.id))
              )
            }),
          )
          const C = t.idOf("C")!
          const D = t.idOf("D")!
          const stop = yield* w.rt.subagents.stop(w.root.id).pipe(Effect.forkChild({ startImmediately: true }))
          yield* controls.reached("c!-cleanup")
          yield* Effect.sleep(50)
          expect(stop.pollUnsafe()).toBeUndefined()
          const late = yield* w.call(
            { agent: "reviewer", description: "late", prompt: "[[G]] late", background: true },
            "call-late",
            D,
          )
          expect(JSON.stringify(receipt(late))).toContain("Caller is stopping; subagent not started")
          expect(t.idOf("G")).toBeUndefined()
          yield* controls.release("c!-cleanup")
          expect(yield* Fiber.join(stop)).toBe(true)
          expect(yield* settledNot(w, C)).toBe(true)
          expect(yield* w.rt.execution.isActive(C as never)).toBe(false)
          yield* quiesce(w.rt)
        }),
      ),
    60_000,
  )
})