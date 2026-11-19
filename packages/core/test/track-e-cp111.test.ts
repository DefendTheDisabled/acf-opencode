// CP-ocp-111 P4: a subagent's message to its parent inside the parent's one run, over the Track E harness (real
// Session, Job, SubagentJob, SessionExecution/runner and subagent tool over a scripted model), with the enabled
// Interlink service in the graph. The message is admitted through the service's own `deliver`, as the tool's last step
// does; the tool's entry checks are proved in test/acf/interlink/parent.test.ts. The two coordinator records below show
// the native mechanisms §2.3 rests on: the first-failure rescue, and the disclosed R1b route.
import { describe, expect } from "bun:test"
import { eq, sql } from "drizzle-orm"
import { Deferred, Effect, Exit, Fiber, Layer, Stream } from "effect"
import { TestLLM } from "@opencode/ai/testing"
import type { LLMRequest } from "@opencode/ai"
import { InterlinkIdentity } from "@opencode/core/acf/interlink/identity"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunCoordinator } from "@opencode/core/session/run-coordinator"
import { SessionInboxTable } from "@opencode/core/session/sql"
import { testEffect } from "./lib/effect"
import {
  Controls,
  callTool,
  hangUntil,
  newWorld,
  probe,
  say,
  sleep,
  starts,
  textsOf,
  until,
  wrapUp,
  type Responder,
  type WorldType,
} from "./track-e-harness"

const it = testEffect(Layer.empty)
const ON = { experimental: { subagent_depth: 4, subagent_attached_return: true } }
const LABEL = "[Interlink message"
const ANSWER = "Z: C's answer with G's result"
const REPLY = "M: C's reply to G's message"

/** The text of the request's last user-role message. */
const lastUser = (request: LLMRequest) => {
  const message = request.messages.filter((item) => item.role === "user").at(-1)
  return (message?.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("\n")
}

/**
 * C answers whichever input it read last: a reply to G's message when the message is the latest user input, otherwise
 * its answer with G's result. With an identical script, the order the inputs are read in decides C's last reply.
 */
const decide: Responder = ({ request }) => {
  const text = lastUser(request)
  return text.lastIndexOf(LABEL) > text.lastIndexOf("G-final") ? say(REPLY) : say(ANSWER)
}

/** G's turn: waits at `g`, sends its parent C one message, then answers `G-final`. */
const messageThenAnswer = (
  controls: Controls,
  world: { current?: WorldType },
  t: { idOf: (label: string) => string | undefined },
  delivery: "steer" | "queue",
): TestLLM.Response =>
  Stream.unwrap(
    Effect.gen(function* () {
      yield* controls.signal("g")
      yield* controls.hold("g")
      const w = world.current!
      const from = t.idOf("G")!
      const session = yield* w.rt.store.get(from as never)
      yield* w.rt
        .interlink!.deliver({
          kind: "message",
          sender: {
            sessionID: from as never,
            messageID: SessionMessage.ID.create(),
            callID: "call_g_message",
            identity: InterlinkIdentity.stored(session!),
          },
          recipient: t.idOf("C")! as never,
          prompt: "a question from G while it works",
          delivery,
          child: true,
        })
        .pipe(Effect.orDie)
      return Stream.fromIterable(TestLLM.text("G-final", `g-final-${delivery}-${Math.random()}`))
    }),
  )

const toolResult = (w: WorldType, key: string, n: number) =>
  (w.rt.script.requests.find((request) => request.key === key && request.n === n)?.rendered ?? [])
    .filter((line) => line.includes("tool-result:subagent"))
    .join("\n")

describe("CP-ocp-111 P4: one run, the parent's own result", () => {
  for (const delivery of ["steer", "queue"] as const)
    it.live(
      `background child: its message and its result pending together; ${delivery === "steer" ? "steer (the design): C's answer is selected" : "queue (the mutant): C's reply to the message is selected"}`,
      () =>
        probe(`P4-${delivery}`, (t) =>
          Effect.gen(function* () {
            const controls = new Controls()
            const world: { current?: WorldType } = {}
            const w: WorldType = yield* newWorld({
              trace: t,
              controls,
              config: ON,
              wake: true,
              interlink: true,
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
                  // C is busy in a model call while G's message and G's result arrive.
                  () =>
                    Stream.unwrap(
                      Effect.gen(function* () {
                        yield* controls.signal("c")
                        yield* controls.hold("c")
                        return Stream.fromIterable(TestLLM.text("Y: waiting for G", `y-${Math.random()}`))
                      }),
                    ),
                  decide,
                  decide,
                ],
                G: [() => messageThenAnswer(controls, world, t, delivery)],
              },
            })
            world.current = w
            yield* until("C busy and G at its message", () =>
              Effect.sync(() => controls.hasReached("c") && controls.hasReached("g")),
            )
            yield* controls.release("g")
            const C = t.idOf("C")!
            yield* until("G's message and G's result both waiting for C", () =>
              w.rt.sessions.inbox(C as never).pipe(
                Effect.map((items) => items.filter((item) => item.type === "synthetic").length === 2),
                Effect.orDie,
              ),
            )
            yield* controls.release("c")
            yield* until("R final", () => Effect.sync(() => textsOf(t, "R").includes("R-final")))
            yield* wrapUp(w.rt, ["R", "C", "G"])
            const result = toolResult(w, "R", 1)
            // C's last finished reply is the result; earlier finals are bundled before it as earlier answers.
            const final = result.slice(result.indexOf("Final answer:"))
            if (delivery === "steer") {
              expect(result).toContain(ANSWER)
              expect(result).not.toContain(REPLY)
              expect(starts(t, "C")).toBe(1)
            }
            if (delivery === "queue") {
              // The defect steer avoids: the reply to the message, read after G's result, became C's result.
              expect(final).toContain(REPLY)
              expect(final).not.toContain(ANSWER)
            }
            // C read the message in both arms, within its one run.
            expect(
              w.rt.script.requests.some(
                (request) => request.key === "C" && request.rendered.some((line) => line.includes(LABEL)),
              ),
            ).toBe(true)
          }),
        ),
      60_000,
    )

  it.live(
    "synchronous child: its message is read after its result returns, in the same run; C's last reply is selected",
    () =>
      probe("P4-sync", (t) =>
        Effect.gen(function* () {
          const controls = new Controls()
          const world: { current?: WorldType } = {}
          const w: WorldType = yield* newWorld({
            trace: t,
            controls,
            config: ON,
            wake: true,
            interlink: true,
            rootPrompt: "[[R]] delegate to C in the foreground",
            steps: {
              R: [
                () => callTool("subagent", { agent: "reviewer", description: "child C", prompt: "[[C]] use G" }),
                () => say("R-final"),
              ],
              C: [
                () => callTool("subagent", { agent: "reviewer", description: "grandchild G", prompt: "[[G]] work" }),
                decide,
                decide,
              ],
              G: [() => messageThenAnswer(controls, world, t, "steer")],
            },
          })
          world.current = w
          yield* until("G at its message", () => Effect.sync(() => controls.hasReached("g")))
          yield* controls.release("g")
          yield* until("R final", () => Effect.sync(() => textsOf(t, "R").includes("R-final")))
          yield* wrapUp(w.rt, ["R", "C", "G"])
          // C's request after the call carries G's result (the call's own result) and then the message.
          const after = w.rt.script.requests.find((request) => request.key === "C" && request.n === 1)!.rendered
          const resultAt = after.findIndex((line) => line.includes("tool-result:subagent") && line.includes("G-final"))
          const messageAt = after.findIndex((line) => line.includes(LABEL))
          expect(resultAt).toBeGreaterThanOrEqual(0)
          expect(messageAt).toBeGreaterThan(resultAt)
          expect(toolResult(w, "R", 1)).toContain(REPLY)
          expect(starts(t, "C")).toBe(1)
        }),
      ),
    60_000,
  )
})

describe("CP-ocp-111 §2.3: the native mechanisms on the real coordinator", () => {
  /** A drain that holds its first turn at `release`, then ends it as `end` says. */
  const fixture = (end: Effect.Effect<void, string>) =>
    Effect.gen(function* () {
      const inbox: string[] = []
      const read: string[] = []
      const state = { drains: 0 }
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const coordinator = yield* SessionRunCoordinator.make<string, string>({
        drain: () =>
          Effect.gen(function* () {
            state.drains++
            while (inbox.length > 0) read.push(inbox.shift()!)
            if (state.drains !== 1) return
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
            return yield* end
          }),
      })
      return { inbox, read, state, entered, release, coordinator }
    })

  it.effect(
    "first-failure rescue: a failed turn with a wake pending registers a successor before its run settles",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture(Effect.fail("provider error"))
        const run = yield* f.coordinator.run("parent").pipe(Effect.exit, Effect.forkChild)
        yield* Deferred.await(f.entered)
        f.inbox.push("child message")
        yield* f.coordinator.wake("parent")
        yield* Deferred.succeed(f.release, undefined)
        const exit = yield* Fiber.join(run)
        expect(Exit.isFailure(exit)).toBe(true)
        // `settle` started the successor before resolving the failed execution, so a run that checks for an active
        // execution at that point (`runOf`'s failure-path quiesce) finds and awaits it.
        expect(yield* f.coordinator.isActive("parent")).toBe(true)
        yield* f.coordinator.run("parent")
        expect(f.read).toEqual(["child message"])
        expect(f.state.drains).toBe(2)
      }),
  )

  for (const arm of ["self", "external", "none"] as const)
    it.effect(
      `R1b record: an interrupt-only end of the turn, ${arm === "self" ? "by the runner itself with a wake pending, starts a successor no caller awaits" : arm === "external" ? "by the coordinator's interrupt, claims the wake (control)" : "with no wake pending, starts nothing (control)"}`,
      () =>
        Effect.gen(function* () {
          const f = yield* fixture(Effect.interrupt)
          const run = yield* f.coordinator.run("parent").pipe(Effect.exit, Effect.forkChild)
          yield* Deferred.await(f.entered)
          if (arm !== "none") {
            f.inbox.push("child message")
            yield* f.coordinator.wake("parent")
          }
          if (arm === "external") yield* f.coordinator.interrupt("parent")
          yield* Deferred.succeed(f.release, undefined)
          const exit = yield* Fiber.join(run)
          // The caller sees the turn's interruption in every arm.
          expect(Exit.isFailure(exit)).toBe(true)
          yield* f.coordinator.awaitIdle("parent")
          // A disclosed residual (§2.3 R1b, §5.4): a later native fix flips the `self` arm to one drain.
          expect(f.state.drains).toBe(arm === "self" ? 2 : 1)
          expect(f.read).toEqual(arm === "self" ? ["child message"] : [])
        }),
    )
})

// CP-ocp-111 P6 (Associate-GPT's audit, C111-C-S03): a subagent parent C actually held on its background child G
// (attached return on), over the real runner and coordinator. The boot stage overruns its bound (`bootStageMs` -1), so it
// admits a lost input while C is already held and every Job change of the schedule has been observed; it collects C
// instead of waking it, and `afterRecovery`'s final wake must ring C's bell. C must read the message before G completes,
// with the Job registry unchanged and in its one execution. Controls: the same message sent live, and a parent whose
// run has finished, which `afterRecovery` must not start. The unrecovered and stopping controls are parent.test.ts's.
describe("CP-ocp-111 P6 on the real coordinator: a held parent and the boot stage", () => {
  const HELD = "C: holding while G works"
  const READ = "C: read G's message"
  const FINAL = "C-final"

  /** C answers its child's message when that is its newest input, otherwise gives its final answer. */
  const answer: Responder = ({ request }) => {
    const text = lastUser(request)
    return text.lastIndexOf(LABEL) > text.lastIndexOf("G-final") ? say(READ) : say(FINAL)
  }

  /** G's message to C, admitted as `interlink_parent`'s last step admits it. */
  const message = (w: WorldType, from: string, to: string) =>
    Effect.gen(function* () {
      const session = yield* w.rt.store.get(from as never)
      return yield* w.rt
        .interlink!.deliver({
          kind: "message",
          sender: {
            sessionID: from as never,
            messageID: SessionMessage.ID.create(),
            callID: `call_${Math.random()}`,
            identity: InterlinkIdentity.stored(session!),
          },
          recipient: to as never,
          prompt: "a message to the held parent",
          delivery: "steer",
          child: true,
        })
        .pipe(Effect.orDie)
    })

  /** A crash after the row and before its admission: the native input gone, the row pending and from before this boot. */
  const lose = (w: WorldType, id: string) =>
    Effect.gen(function* () {
      const db = w.rt.database.db
      yield* db
        .delete(SessionInboxTable)
        .where(eq(SessionInboxTable.id, id as never))
        .run()
        .pipe(Effect.orDie)
      yield* db
        .update(InterlinkSql.InterlinkTable)
        .set({
          admitted: "pending",
          enqueued_seq: null,
          time_admitted: null,
          time_created: sql`${InterlinkSql.InterlinkTable.time_created} - 60000`,
        })
        .where(eq(InterlinkSql.InterlinkTable.id, id as never))
        .run()
        .pipe(Effect.orDie)
    })

  const requestsOf = (w: WorldType, key: string) => w.rt.script.requests.filter((request) => request.key === key)
  const readMessage = (w: WorldType) =>
    requestsOf(w, "C").some((request) => request.rendered.some((line) => line.includes(LABEL)))
  const inInbox = (w: WorldType, session: string, id: string) =>
    w.rt.sessions.inbox(session as never).pipe(
      Effect.map((items) => items.some((item) => item.id === id)),
      Effect.orDie,
    )

  const world = (t: Parameters<Parameters<typeof probe>[1]>[0], controls: Controls, held: boolean) =>
    newWorld({
      trace: t,
      controls,
      config: ON,
      wake: true,
      interlink: { bootStageMs: -1 },
      rootPrompt: "[[R]] delegate to C in the foreground",
      steps: {
        R: [
          () => callTool("subagent", { agent: "reviewer", description: "child C", prompt: "[[C]] start G and wait" }),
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
          () => hangUntil(controls, "c", TestLLM.text(HELD, `held-${Math.random()}`)),
          answer,
          answer,
        ],
        G: [() => (held ? hangUntil(controls, "g", TestLLM.text("G-final", `g-${Math.random()}`)) : say("G-final"))],
      },
    })

  for (const mode of ["boot", "live"] as const)
    it.live(
      `a parent held on its background child reads ${mode === "boot" ? "an input the overrunning boot stage admitted, once afterRecovery rings it" : "a live message (control)"}, before the child completes`,
      () =>
        probe(`P6-${mode}`, (t) =>
          Effect.gen(function* () {
            const controls = new Controls()
            const w: WorldType = yield* world(t, controls, true)
            yield* until("C in its second call, G running", () =>
              Effect.sync(() => controls.hasReached("c") && controls.hasReached("g")),
            )
            const C = t.idOf("C")!
            const G = t.idOf("G")!
            const lost = mode === "boot" ? (yield* message(w, G, C)).id : undefined
            // Admitted while C was busy (its bell recorded), then lost as a crash between the row and its input would.
            if (lost !== undefined) yield* lose(w, lost)
            yield* controls.release("c")
            yield* until("C ended its turn", () => Effect.sync(() => textsOf(t, "C").includes(HELD)))
            // C now holds its run for G: active, its Job running, and the schedule's Job changes all observed.
            yield* sleep(300)
            expect(yield* w.rt.execution.isActive(C as never)).toBe(true)
            expect((yield* w.rt.jobs.get(C))?.status).toBe("running")
            const calls = requestsOf(w, "C").length
            const version = w.rt.jobs.version()
            if (lost !== undefined) {
              const boot = yield* w.rt.interlink!.boot
              expect(boot.complete).toBe(false)
              yield* until("the stage re-admitted the input", () => inInbox(w, C, lost))
              // Collected, not woken: the hold sees neither its bell nor a Job change, so C does not read it yet.
              yield* sleep(300)
              expect(requestsOf(w, "C").length).toBe(calls)
              // The stage collected C for afterRecovery (the set boot returned is the one its stage fills).
              expect(boot.wakes.has(C as never)).toBe(true)
              yield* w.rt.interlink!.afterRecovery(boot)
            }
            if (lost === undefined) yield* message(w, G, C)
            yield* until("C read the message", () => Effect.sync(() => readMessage(w)), 5_000)
            // Read before G completed, with the Job registry unchanged.
            expect(textsOf(t, "G")).not.toContain("G-final")
            expect((yield* w.rt.jobs.get(G))?.status).toBe("running")
            expect(w.rt.jobs.version()).toBe(version)
            yield* until("C answered the message", () => Effect.sync(() => textsOf(t, "C").includes(READ)))
            yield* controls.release("g")
            yield* until("R final", () => Effect.sync(() => textsOf(t, "R").includes("R-final")))
            yield* wrapUp(w.rt, ["R", "C", "G"])
            // One execution of C, and its final answer, after G's result, is the run's result.
            expect(starts(t, "C")).toBe(1)
            expect(toolResult(w, "R", 1)).toContain(FINAL)
          }),
        ),
      60_000,
    )

  it.live(
    "a parent whose run has finished is not started by afterRecovery; the input stays stored (control)",
    () =>
      probe("P6-finished", (t) =>
        Effect.gen(function* () {
          const controls = new Controls()
          const w: WorldType = yield* world(t, controls, false)
          yield* until("C in its second call", () => Effect.sync(() => controls.hasReached("c")))
          yield* controls.release("c")
          yield* until("R final", () => Effect.sync(() => textsOf(t, "R").includes("R-final")))
          yield* wrapUp(w.rt, ["R", "C", "G"])
          const C = t.idOf("C")!
          const G = t.idOf("G")!
          expect((yield* w.rt.jobs.get(C))?.status).not.toBe("running")
          const calls = requestsOf(w, "C").length
          const before = starts(t, "C")
          const lost = (yield* message(w, G, C)).id
          yield* lose(w, lost)
          const boot = yield* w.rt.interlink!.boot
          yield* until("the stage re-admitted the input", () => inInbox(w, C, lost))
          yield* w.rt.interlink!.afterRecovery(boot)
          yield* sleep(300)
          expect(starts(t, "C")).toBe(before)
          expect(requestsOf(w, "C").length).toBe(calls)
          expect(yield* inInbox(w, C, lost)).toBe(true)
        }),
      ),
    60_000,
  )
})
