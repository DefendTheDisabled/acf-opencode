// CP-ocp-122: the session-only interrupt (`SubagentJob.interrupt`), the TUI's first press when subagents run under the
// session, beside the branch stop (`SubagentJob.stop`) it leaves for the second press. Over the Track E harness.
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { testEffect } from "./lib/effect"
import {
  Controls,
  callTool,
  gatedSay,
  hangUntil,
  inboxOf,
  newWorld,
  probe,
  quiesce,
  say,
  textsOf,
  until,
  type WorldType,
} from "./track-e-harness"

const it = testEffect(Layer.empty)

const ON = { experimental: { subagent_depth: 4 } }

// Stored notices the branch stop's summary writes into the stopped session, from its inbox and transcript.
const summaries = (w: WorldType, id: string) =>
  Effect.gen(function* () {
    const pending = (yield* w.rt.sessions.inbox(id as never)).flatMap((item: any) =>
      item.type === "synthetic" ? [item.payload] : [],
    )
    const read = (yield* w.rt.sessions.context(id as never)).flatMap((message: any) =>
      message.type === "synthetic" ? [message] : [],
    )
    return [...read, ...pending].filter(
      (payload: any) => payload?.metadata?.stored_notice?.producer === "subagent-stop",
    )
  }).pipe(Effect.orDie)

const running = (w: WorldType, id: string) =>
  w.rt.jobs.get(id).pipe(Effect.map((info: any) => info?.status === "running"))

describe("CP-ocp-122 session-only interrupt", () => {
  // The pair: the same busy root with an async child, interrupted alone or stopped with its branch.
  for (const mode of ["interrupt", "stop"] as const)
    it.live(
      `${mode}: ${mode === "interrupt" ? "the child keeps running and its result wakes the root" : "the child is stopped and nothing wakes the root"}`,
      () =>
        probe(`cp122-${mode}`, (t) =>
          Effect.gen(function* () {
            const controls = new Controls()
            const w: WorldType = yield* newWorld({
              trace: t,
              controls,
              config: ON,
              wake: true,
              rootPrompt: "[[R]] launch C asynchronously, then keep working",
              steps: {
                R: [
                  () =>
                    callTool("subagent", {
                      agent: "reviewer",
                      description: "child C",
                      prompt: "[[C]] long work",
                      background: true,
                    }),
                  () => hangUntil(controls, "r"),
                  () => say("R: woke for C"),
                ],
                C: [() => gatedSay(controls, "c", "C-final")],
              },
            })
            yield* controls.reached("r")
            yield* controls.reached("c")
            const C = t.idOf("C")!
            expect(yield* w.rt.execution.isActive(w.root.id)).toBe(true)
            const before = w.rt.script.count("R")

            const result =
              mode === "interrupt"
                ? yield* w.rt.subagents.interrupt(w.root.id, { resume: true })
                : yield* w.rt.subagents.stop(w.root.id, { resume: true })
            expect(result).toBe(true)
            yield* until("R idle", () => w.rt.execution.isActive(w.root.id).pipe(Effect.map((active) => !active)))

            if (mode === "interrupt") {
              // The child is untouched, and the root carries no stop summary.
              expect(yield* running(w, C)).toBe(true)
              expect(yield* summaries(w, w.root.id)).toHaveLength(0)
              // V2-17: the child's result is delivered and wakes the idle root.
              yield* controls.release("c")
              yield* until("R woken by C's result", () => Effect.succeed(textsOf(t, "R").includes("R: woke for C")))
              expect(w.rt.script.count("R")).toBe(before + 1)
              yield* quiesce(w.rt)
              return
            }

            // Control: the branch stop ends the child, writes its summary and wakes nothing.
            expect(yield* running(w, C)).toBe(false)
            expect(yield* summaries(w, w.root.id)).toHaveLength(1)
            yield* controls.release("c")
            yield* quiesce(w.rt)
            expect(w.rt.script.count("R")).toBe(before)
          }),
        ),
      60_000,
    )

  // The two presses in order: the session alone, then the branch stop on the now idle root before the child finishes.
  // The child stops, the root gets one summary, and the child's release afterwards wakes nothing.
  it.live(
    "interrupt then stop: the second press stops the child the first left running, once",
    () =>
      probe("cp122-two-presses", (t) =>
        Effect.gen(function* () {
          const controls = new Controls()
          const w: WorldType = yield* newWorld({
            trace: t,
            controls,
            config: ON,
            wake: true,
            rootPrompt: "[[R]] launch C asynchronously, then keep working",
            steps: {
              R: [
                () =>
                  callTool("subagent", {
                    agent: "reviewer",
                    description: "child C",
                    prompt: "[[C]] long work",
                    background: true,
                  }),
                () => hangUntil(controls, "r"),
                () => say("R: woke for C"),
              ],
              C: [() => gatedSay(controls, "c", "C-final")],
            },
          })
          yield* controls.reached("r")
          yield* controls.reached("c")
          const C = t.idOf("C")!
          const before = w.rt.script.count("R")

          expect(yield* w.rt.subagents.interrupt(w.root.id, { resume: true })).toBe(true)
          yield* until("R idle", () => w.rt.execution.isActive(w.root.id).pipe(Effect.map((active) => !active)))
          expect(yield* running(w, C)).toBe(true)
          expect(yield* summaries(w, w.root.id)).toHaveLength(0)

          yield* w.rt.subagents.stop(w.root.id, { resume: true })
          yield* until("C stopped", () => running(w, C).pipe(Effect.map((value) => !value)))
          expect(yield* summaries(w, w.root.id)).toHaveLength(1)
          yield* controls.release("c")
          yield* quiesce(w.rt)
          expect(w.rt.script.count("R")).toBe(before)
          expect(textsOf(t, "R")).not.toContain("R: woke for C")
          expect(yield* summaries(w, w.root.id)).toHaveLength(1)
        }),
      ),
    60_000,
  )

  // Upstream's resume, unlike the branch stop's (M6): with resume:true, a subagent result already queued restarts the
  // root, as a person's steer does; without resume nothing restarts it (the control).
  for (const pending of ["result", "steer", "no resume"] as const)
    it.live(
      `interrupt ${pending === "no resume" ? "without resume leaves a queued result for later" : `with resume:true restarts the root for a queued ${pending === "steer" ? "steer" : "subagent result"}`}`,
      () =>
        probe(`cp122-resume-${pending.replace(" ", "-")}`, (t) =>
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
            yield* until("C's result queued for R", () =>
              inboxOf(w.rt, w.root.id).pipe(
                Effect.map((list: any[]) => list.some((item) => item.metadata?.source === "subagent")),
              ),
            )
            if (pending === "steer")
              yield* w.rt.sessions.prompt({ sessionID: w.root.id, text: "[[R]] a person's steer" }).pipe(Effect.orDie)
            const before = w.rt.script.count("R")
            expect(
              yield* w.rt.subagents.interrupt(w.root.id, pending === "no resume" ? undefined : { resume: true }),
            ).toBe(true)
            yield* quiesce(w.rt)
            expect(w.rt.script.count("R")).toBe(pending === "no resume" ? before : before + 1)
            if (pending === "no resume")
              expect((yield* inboxOf(w.rt, w.root.id)).some((item: any) => item.metadata?.source === "subagent")).toBe(
                true,
              )
          }),
        ),
      60_000,
    )

  // A subagent the root waits on is interrupted with it (upstream's tool interrupt: no resume, its call cancelled), but
  // its own asynchronous subagent keeps running, and that result later wakes it with no caller waiting: the first
  // press's form of the case ACF-CHANGES lists under known limits. The branch stop (control) ends all three.
  for (const mode of ["interrupt", "stop"] as const)
    it.live(
      `${mode}: a waited-on child's own async subagent ${mode === "interrupt" ? "keeps running and later wakes it, not the root" : "is stopped with it and wakes nothing"}`,
      () =>
        probe(`cp122-waited-${mode}`, (t) =>
          Effect.gen(function* () {
            const controls = new Controls()
            const w: WorldType = yield* newWorld({
              trace: t,
              controls,
              config: ON,
              wake: true,
              rootPrompt: "[[R]] wait on C",
              steps: {
                R: [
                  () => callTool("subagent", { agent: "reviewer", description: "child C", prompt: "[[C]] launch G" }),
                  () => say("R: woke"),
                ],
                C: [
                  () =>
                    callTool("subagent", {
                      agent: "reviewer",
                      description: "grandchild G",
                      prompt: "[[G]] long work",
                      background: true,
                    }),
                  () => hangUntil(controls, "c"),
                  () => say("C: woke for G"),
                ],
                G: [() => gatedSay(controls, "g", "G-final")],
              },
            })
            yield* controls.reached("c")
            yield* controls.reached("g")
            const C = t.idOf("C")!
            const G = t.idOf("G")!
            const root = w.rt.script.count("R")

            const result =
              mode === "interrupt"
                ? yield* w.rt.subagents.interrupt(w.root.id, { resume: true })
                : yield* w.rt.subagents.stop(w.root.id, { resume: true })
            expect(result).toBe(true)
            yield* until("C idle", () => w.rt.execution.isActive(C as never).pipe(Effect.map((active) => !active)))
            expect(yield* running(w, C)).toBe(false)
            expect(yield* running(w, G)).toBe(mode === "interrupt")

            yield* controls.release("g")
            if (mode === "interrupt")
              yield* until("C woken by G's result", () => Effect.succeed(textsOf(t, "C").includes("C: woke for G")))
            yield* quiesce(w.rt)
            expect(textsOf(t, "C").includes("C: woke for G")).toBe(mode === "interrupt")
            expect(w.rt.script.count("R")).toBe(root)
          }),
        ),
      60_000,
    )

  // With no subagents, the interrupt ends a busy root and is a no-op for an idle one, and writes no summary.
  it.live(
    "interrupt without subagents: a busy root stops, an idle root is a no-op",
    () =>
      probe("cp122-alone", (t) =>
        Effect.gen(function* () {
          const controls = new Controls()
          const w: WorldType = yield* newWorld({
            trace: t,
            controls,
            config: ON,
            wake: true,
            rootPrompt: "[[R]] work",
            steps: { R: [() => hangUntil(controls, "r")] },
          })
          yield* controls.reached("r")
          expect(yield* w.rt.subagents.interrupt(w.root.id)).toBe(true)
          yield* quiesce(w.rt)
          expect(yield* w.rt.execution.isActive(w.root.id)).toBe(false)
          expect(yield* w.rt.subagents.interrupt(w.root.id)).toBe(false)
          expect(yield* summaries(w, w.root.id)).toHaveLength(0)
        }),
      ),
    60_000,
  )
})
