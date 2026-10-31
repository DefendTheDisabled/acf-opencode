// CP-ocp-065 unit tests: run-bounded selection and the answer rule (C-2), the Job launch gate and generation binding
// (C-2, M3, T-12), and the coordinator's armed hold (C-1, T-12). Author: Partner-Opus 2026-10-22T14:15-05:00.
import { describe, expect } from "bun:test"
import { DateTime, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Database } from "@opencode/core/database/database"
import { Job } from "@opencode/core/job"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunCoordinator } from "@opencode/core/session/run-coordinator"
import { SessionSchema } from "@opencode/core/session/schema"
import { SubagentCompletion } from "@opencode/core/session/subagent-completion"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"
import { interceptJobWrites } from "./track-e-harness"

const jobsIt = testEffect(AppNodeBuilder.build(LayerNode.group([Job.node, Database.node])))
const it = testEffect(Layer.empty)

// Minimal transcript rows (only the fields the selection reads).
const at = DateTime.makeUnsafe(0)
let n = 0
const id = () => SessionMessage.ID.make(`msg_unit_${String(n++).padStart(4, "0")}`)
const user = (): any => ({ id: id(), type: "user", text: "prompt", time: { created: at } })
const reply = (text: string, finish = "stop"): any => ({
  id: id(),
  type: "assistant",
  finish,
  content: [{ type: "text", text }],
  time: { created: at, completed: at },
})
const launch = (child: string, notificationID?: string): any => ({
  id: id(),
  type: "assistant",
  finish: "tool-calls",
  time: { created: at, completed: at },
  content: [
    {
      type: "tool",
      id: "call",
      name: "subagent",
      state: {
        status: "completed",
        input: {},
        content: [{ type: "text", text: "receipt" }],
        metadata: { sessionID: child, status: "running", receipt: "started", ...(notificationID ? { notificationID } : {}) },
      },
      time: { created: at },
    },
  ],
})
const result = (child: string, messageID?: string, extra: Record<string, unknown> = {}): any => ({
  id: messageID === undefined ? id() : SessionMessage.ID.make(messageID),
  type: "synthetic",
  text: "<subagent>",
  metadata: { source: "subagent", childID: child, ...extra },
  time: { created: at },
})

describe("CP-ocp-065 selection and the answer rule", () => {
  it.effect("a reply before its launched work's result is a yield; after it, an answer", () =>
    Effect.sync(() => {
      const yieldReply = reply("Y: waiting")
      const answer = reply("Z: done")
      const run = [user(), launch("G", "msg_g1"), yieldReply, result("G", "msg_g1"), answer]
      const answers = SubagentCompletion.eligibility(run)
      expect(answers.get(yieldReply.id)).toBe(false)
      expect(answers.get(answer.id)).toBe(true)
      // A follow-up after the yield does not make it an answer: it is never bundled.
      const selected = SubagentCompletion.select([...run.slice(0, 3), user(), ...run.slice(3)])
      expect(selected.result?.id).toBe(answer.id)
      expect(selected.earlier).toEqual([])
    }),
  )

  it.effect("an older completion of the same child never satisfies a newer launch (M2 exact identity)", () =>
    Effect.sync(() => {
      const r = reply("R: claims done")
      // G's earlier run's notice arrives after G's new launch.
      const run = [user(), launch("G", "msg_new"), result("G", "msg_old"), r]
      expect(SubagentCompletion.eligibility(run).get(r.id)).toBe(false)
      // A receipt from an earlier build (no notificationID) matches the first unmatched completion of that child.
      const legacy = reply("R: legacy")
      expect(SubagentCompletion.eligibility([user(), launch("G"), result("G"), legacy]).get(legacy.id)).toBe(true)
      // Early-answer notices are never results.
      const early = reply("R: early only")
      const run2 = [user(), launch("G"), result("G", undefined, { reply: "msg_x" }), early]
      expect(SubagentCompletion.eligibility(run2).get(early.id)).toBe(false)
    }),
  )

  // Audit F2: a launch made before the run, still owed as it began, makes the run's waiting replies yields.
  it.effect("launch debt carried into a run keeps its replies yields until the owed result arrives", () =>
    Effect.sync(() => {
      const waiting = reply("C: still waiting for G")
      const answer = reply("C: G is done")
      const debt = [{ notificationID: "msg_g_old" }]
      const run = [user(), waiting, result("G", "msg_g_old"), answer]
      const answers = SubagentCompletion.eligibility(run, debt)
      expect(answers.get(waiting.id)).toBe(false)
      expect(answers.get(answer.id)).toBe(true)
      // Without the debt the same run would leak the waiting reply as an answer (the audit counterexample).
      expect(SubagentCompletion.eligibility(run).get(waiting.id)).toBe(true)
      expect(SubagentCompletion.select([...run.slice(0, 2), user(), ...run.slice(2)], debt).earlier).toEqual([])
      // A launch counted in the debt and also seen in the run (made as the run began) is one launch.
      const again = reply("C: done")
      expect(
        SubagentCompletion.eligibility([user(), launch("G", "msg_g_new"), result("G", "msg_g_new"), again], [
          { notificationID: "msg_g_new" },
        ]).get(again.id),
      ).toBe(true)
    }),
  )

  it.effect("truncated output is not a finished reply; unknown is", () =>
    Effect.sync(() => {
      expect(SubagentCompletion.final(reply("cut", "length"))).toBe(false)
      expect(SubagentCompletion.final(reply("refused", "content-filter"))).toBe(false)
      expect(SubagentCompletion.final(reply("ok", "unknown"))).toBe(true)
    }),
  )

  it.effect("the payload is chronological: earlier answers oldest first, then the final answer", () =>
    Effect.sync(() => {
      const a0 = reply("A0")
      const a1 = reply("A1")
      const a2 = reply("A2")
      const selected = SubagentCompletion.select([user(), a0, user(), a1, user(), a2])
      expect(selected.earlier.map((message) => message.id)).toEqual([a0.id, a1.id])
      const body = SubagentCompletion.compose({ ...selected, undelivered: [], sessionID: "ses_c" })
      expect(body).toBe(
        [
          SubagentCompletion.EARLIER_HEADING,
          `1. Message ${a0.id}:\nA0`,
          `2. Message ${a1.id}:\nA1`,
          "",
          SubagentCompletion.FINAL_HEADING,
          "A2",
        ].join("\n"),
      )
      expect(SubagentCompletion.compose({ result: a2, earlier: [], undelivered: [], sessionID: "ses_c" })).toBe("A2")
      expect(SubagentCompletion.compose({ result: undefined, earlier: [], undelivered: [], sessionID: "s" })).toBe(
        SubagentCompletion.NO_TEXT_RUN,
      )
    }),
  )

  it.effect("an exhausted delivery opens the result with an Incomplete header naming both sessions", () =>
    Effect.sync(() => {
      const body = SubagentCompletion.compose({
        result: reply("B's last reply"),
        earlier: [],
        undelivered: [
          { kind: "subagent", parentSessionID: "ses_b" as never, childSessionID: "ses_g" as never, agent: "x", description: "grandchild" },
        ],
        sessionID: "ses_b",
      })
      expect(body.startsWith("Incomplete: the result of async subagent grandchild (sessionID ses_g)")).toBe(true)
      expect(body).toContain("continue this agent (sessionID ses_b) and ask it to continue ses_g")
      expect(body).toContain(`${SubagentCompletion.LAST_REPLY}\nB's last reply`)
    }),
  )
})

const recovery = (child: string) => ({
  kind: "subagent" as const,
  parentSessionID: SessionSchema.ID.make("ses_unit_parent"),
  childSessionID: SessionSchema.ID.make(child),
  agent: "explore",
  description: "unit",
})

describe("CP-ocp-065 Job launch gate and generations", () => {
  jobsIt.live("a started generation is not joinable until ready; a second starter waits, then joins (N3)", () =>
    Effect.gen(function* () {
      const jobs = yield* Job.Service
      const hold = yield* Deferred.make<void>()
      const first = yield* jobs.attach({ id: "ses_gate", type: "subagent", recovery: recovery("ses_gate"), run: Deferred.await(hold).pipe(Effect.as("done")) })
      expect(first.type).toBe("started")
      if (first.type !== "started") return
      const second = yield* jobs.attach({ id: "ses_gate", type: "subagent", recovery: recovery("ses_gate"), run: Effect.succeed("never") })
      expect(second.type).toBe("wait")
      if (second.type !== "wait") return
      const waiting = yield* second.until.pipe(Effect.forkChild({ startImmediately: true }))
      yield* Effect.yieldNow
      expect(waiting.pollUnsafe()).toBeUndefined()
      yield* jobs.ready("ses_gate", first.generation, 7)
      yield* Fiber.join(waiting)
      const joined = yield* jobs.attach({ id: "ses_gate", type: "subagent", recovery: recovery("ses_gate"), run: Effect.succeed("never") })
      expect(joined).toMatchObject({ type: "joined", generation: first.generation, background: false })
      // Seal waits for the joiner's reservation; a released reservation lets it finish.
      const sealing = yield* jobs.seal("ses_gate", first.generation).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Effect.yieldNow
      expect(sealing.pollUnsafe()).toBeUndefined()
      // A starter during the seal waits for settlement rather than joining.
      const late = yield* jobs.attach({ id: "ses_gate", type: "subagent", recovery: recovery("ses_gate"), run: Effect.succeed("x") })
      expect(late.type).toBe("wait")
      yield* jobs.release("ses_gate", first.generation)
      yield* Fiber.join(sealing)
      yield* Deferred.succeed(hold, undefined)
      expect((yield* first.outcome).status).toBe("completed")
    }),
  )

  // Confirmation N1: the gate opens only once the record is written. A failed readiness write leaves it closed, so
  // a waiting starter is not released into the doomed generation and a new starter still waits.
  jobsIt.live("a failed readiness write leaves the launch gate closed (N1)", () =>
    Effect.gen(function* () {
      const jobs = yield* Job.Service
      const database = yield* Database.Service
      const hold = yield* Deferred.make<void>()
      const first = yield* jobs.attach({ id: "ses_n1", type: "subagent", recovery: recovery("ses_n1"), background: true, run: Deferred.await(hold).pipe(Effect.as("n1")) })
      if (first.type !== "started") return yield* Effect.die("expected start")
      const second = yield* jobs.attach({ id: "ses_n1", type: "subagent", recovery: recovery("ses_n1"), run: Effect.succeed("never") })
      if (second.type !== "wait") return yield* Effect.die("expected wait")
      const waiting = yield* second.until.pipe(Effect.forkChild({ startImmediately: true }))
      const failing = yield* interceptJobWrites(database, (write) => write.params.includes("ses_n1"), () =>
        Effect.die(new Error("injected readiness write failure")),
      )
      const exit = yield* jobs.ready("ses_n1", first.generation, 3).pipe(Effect.exit, Effect.ensuring(failing.restore))
      expect(exit._tag).toBe("Failure")
      // The failure was injected at the readiness record's own write, and nothing else was taken.
      expect(failing.seen.map((write) => write.sql.slice(0, 17))).toEqual(['insert into "job"'])
      yield* Effect.yieldNow
      expect(waiting.pollUnsafe()).toBeUndefined()
      expect((yield* jobs.attach({ id: "ses_n1", type: "subagent", recovery: recovery("ses_n1"), run: Effect.succeed("never") })).type).toBe("wait")
      yield* Deferred.succeed(hold, undefined)
      yield* first.outcome
    }),
  )

  jobsIt.live("consumers bound to a generation do not touch a later one (M3)", () =>
    Effect.gen(function* () {
      const jobs = yield* Job.Service
      const one = yield* jobs.attach({ id: "ses_gen", type: "subagent", recovery: recovery("ses_gen"), run: Effect.succeed("one") })
      if (one.type !== "started") return yield* Effect.die("expected start")
      yield* jobs.ready("ses_gen", one.generation, 0)
      expect((yield* one.outcome).output).toBe("one")
      const hold = yield* Deferred.make<void>()
      const two = yield* jobs.attach({ id: "ses_gen", type: "subagent", recovery: recovery("ses_gen"), run: Deferred.await(hold).pipe(Effect.as("two")) })
      if (two.type !== "started") return yield* Effect.die("expected a second start")
      yield* jobs.ready("ses_gen", two.generation, 1)
      expect(two.generation).toBeGreaterThan(one.generation)
      // Generation 1's waiter, block, background and cancel see only generation 1.
      expect((yield* one.outcome).output).toBe("one")
      expect(yield* jobs.block({ id: "ses_gen", sessionID: SessionSchema.ID.make("ses_unit_parent"), generation: one.generation })).toBeUndefined()
      expect(yield* jobs.background("ses_gen", { generation: one.generation })).toBeUndefined()
      expect(yield* jobs.cancel("ses_gen", { generation: one.generation })).toBeUndefined()
      expect((yield* jobs.get("ses_gen"))?.status).toBe("running")
      yield* Deferred.succeed(hold, undefined)
      expect((yield* two.outcome).output).toBe("two")
    }),
  )

  // Audit F11: a background generation is background from registration, but its recoverable record is written
  // only once its initial prompt is admitted (`ready`); an unadmitted generation that fails leaves no record.
  jobsIt.live("a background launch writes its notice record once its initial admission succeeds", () =>
    Effect.gen(function* () {
      const jobs = yield* Job.Service
      const hold = yield* Deferred.make<void>()
      const started = yield* jobs.attach({
        id: "ses_bg",
        type: "subagent",
        recovery: recovery("ses_bg"),
        background: true,
        run: Deferred.await(hold).pipe(Effect.as("bg")),
      })
      if (started.type !== "started") throw new Error("expected a new generation")
      expect(started.info.notificationID).toBeDefined()
      const records = () =>
        jobs.pendingBackground.pipe(Effect.map((all) => all.filter((record) => record.id === "ses_bg")))
      expect(yield* records()).toHaveLength(0)
      yield* jobs.mark({ id: "ses_bg", generation: started.generation }, { cause: "kept" })
      expect(yield* records()).toHaveLength(0)
      yield* jobs.ready("ses_bg", started.generation, 7, ["msg_owed"])
      const written = yield* records()
      expect(written).toHaveLength(1)
      expect(written[0]).toMatchObject({ status: "running", cause: "kept", recovery: { since: 7, debt: ["msg_owed"] } })
      yield* Deferred.succeed(hold, undefined)

      const failing = yield* jobs.attach({
        id: "ses_bg2",
        type: "subagent",
        recovery: recovery("ses_bg2"),
        background: true,
        run: Effect.fail(new Error("admission failed")),
      })
      if (failing.type !== "started") throw new Error("expected a new generation")
      expect((yield* failing.outcome).status).toBe("error")
      expect((yield* jobs.pendingBackground).filter((record) => record.id === "ses_bg2")).toHaveLength(0)
    }),
  )
})

describe("CP-ocp-065 coordinator hold (C-1, T-12)", () => {
  const policy = (decide: (key: string) => Effect.Effect<SessionRunCoordinator.Hold>) => {
    const state = { version: 0, signal: Deferred.makeUnsafe<void>() }
    const bump = () => {
      state.version++
      const signal = state.signal
      state.signal = Deferred.makeUnsafe<void>()
      Deferred.doneUnsafe(signal, Exit.void)
    }
    const changed = (since: number): Effect.Effect<void> =>
      Effect.suspend(() => (state.version > since ? Effect.void : Deferred.await(state.signal).pipe(Effect.andThen(changed(since)))))
    return { bump, hold: { version: () => state.version, changed, decide: (key: string) => decide(key) } }
  }

  it.live("a wake during the decision drains again instead of ending", () =>
    Effect.gen(function* () {
      let drains = 0
      let coordinator: SessionRunCoordinator.Coordinator<string, never> | undefined
      let decisions = 0
      const p = policy(() =>
        Effect.gen(function* () {
          decisions++
          // A delivery lands while the policy reads state.
          if (decisions === 1) yield* coordinator!.wake("s")
          return "end" as const
        }),
      )
      coordinator = yield* SessionRunCoordinator.make<string, never>({ drain: () => Effect.sync(() => drains++), hold: p.hold })
      yield* coordinator.run("s")
      expect(drains).toBe(2)
    }),
  )

  it.live("a version change during the decision re-decides before ending (R1 residual)", () =>
    Effect.gen(function* () {
      let decisions = 0
      const p = policy(() =>
        Effect.sync(() => {
          decisions++
          if (decisions === 1) p.bump()
          return "end" as const
        }),
      )
      const coordinator = yield* SessionRunCoordinator.make<string, never>({ drain: () => Effect.void, hold: p.hold })
      yield* coordinator.run("s")
      expect(decisions).toBe(2)
    }),
  )

  it.live("a waiting hold is released by a wake (doorbell) and by a version change", () =>
    Effect.gen(function* () {
      for (const by of ["wake", "version"] as const) {
        let drains = 0
        let owed = true
        const p = policy(() => Effect.sync(() => (owed ? ("wait" as const) : ("end" as const))))
        const coordinator = yield* SessionRunCoordinator.make<string, never>({
          drain: () => Effect.sync(() => drains++),
          hold: p.hold,
        })
        const run = yield* coordinator.run("s").pipe(Effect.forkChild({ startImmediately: true }))
        yield* Effect.sleep(20)
        expect(run.pollUnsafe()).toBeUndefined()
        expect(yield* coordinator.isActive("s")).toBe(true)
        owed = false
        if (by === "wake") yield* coordinator.wake("s")
        if (by === "version") p.bump()
        yield* Fiber.join(run)
        expect(drains).toBe(by === "wake" ? 2 : 1)
      }
    }),
  )

  it.live("an interrupt ends a waiting hold", () =>
    Effect.gen(function* () {
      const p = policy(() => Effect.succeed("wait" as const))
      const coordinator = yield* SessionRunCoordinator.make<string, never, "user">({ drain: () => Effect.void, hold: p.hold })
      const run = yield* coordinator.run("s").pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
      yield* Effect.sleep(20)
      expect(yield* coordinator.interrupt("s", "user")).toBe(true)
      const exit = yield* Fiber.join(run)
      expect(Exit.isFailure(exit)).toBe(true)
      yield* coordinator.awaitIdle("s")
      expect(yield* coordinator.isActive("s")).toBe(false)
    }),
  )
})
