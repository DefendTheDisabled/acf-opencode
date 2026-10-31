import { describe, expect } from "bun:test"
import { Job } from "@opencode/core/job"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { SessionSchema } from "@opencode/core/session/schema"
import { Deferred, Effect, Fiber } from "effect"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(Job.node))
const recovery = {
  kind: "subagent" as const,
  parentSessionID: SessionSchema.ID.make("ses_hold_parent"),
  childSessionID: SessionSchema.ID.make("ses_hold_child"),
  agent: "partner",
  description: "held child",
}

describe("cache-hold Job liveness (CP-ocp-082 B)", () => {
  for (const terminal of ["completed", "error", "cancelled"] as const)
    it.effect(`sync registration and ${terminal} wake without a delivery change`, () =>
      Effect.gen(function* () {
        const jobs = yield* Job.Service
        const release = yield* Deferred.make<void>()
        const version = jobs.liveVersion()
        const delivery = jobs.version()
        const started = yield* jobs
          .liveChanged(version)
          .pipe(Effect.andThen(jobs.live), Effect.forkScoped({ startImmediately: true }))
        const attached = yield* jobs.attach({
          id: "sync-child",
          type: "subagent",
          recovery,
          run: Deferred.await(release).pipe(
            Effect.andThen(terminal === "error" ? Effect.fail("child failed") : Effect.succeed("done")),
          ),
        })
        expect(attached.type).toBe("started")
        if (attached.type !== "started") return
        expect(yield* Fiber.join(started)).toMatchObject([{ status: "running", recovery }])
        expect(jobs.liveVersion()).toBe(version + 1)
        expect(jobs.version()).toBe(delivery)
        yield* jobs.ready(attached.info.id, attached.generation, 0)
        expect(jobs.liveVersion()).toBe(version + 1)
        const ended = yield* jobs
          .liveChanged(version + 1)
          .pipe(Effect.andThen(jobs.live), Effect.forkScoped({ startImmediately: true }))
        if (terminal === "cancelled") yield* jobs.cancel(attached.info.id)
        if (terminal !== "cancelled") yield* Deferred.succeed(release, undefined)
        expect(yield* Fiber.join(ended)).toEqual([])
        expect((yield* attached.outcome).status).toBe(terminal)
        expect(jobs.liveVersion()).toBe(version + 2)
        yield* jobs.cancel(attached.info.id)
        expect(jobs.liveVersion()).toBe(version + 2)
        expect(jobs.version()).toBe(delivery)
      }),
    )

  it.effect("coalesced transitions advance the separate version; joins and nonrecoverable jobs do not", () =>
    Effect.gen(function* () {
      const jobs = yield* Job.Service
      const version = jobs.liveVersion()
      yield* jobs.start({ id: "ordinary", type: "test", run: Effect.succeed("done") })
      yield* jobs.wait({ id: "ordinary" })
      expect(jobs.liveVersion()).toBe(version)
      yield* jobs.start({ id: "child", type: "subagent", recovery, run: Effect.never })
      yield* jobs.start({ id: "child", type: "subagent", recovery, run: Effect.die("must join") })
      expect(jobs.liveVersion()).toBe(version + 1)
      yield* jobs.cancel("child")
      yield* jobs.start({ id: "child", type: "subagent", recovery, background: true, run: Effect.never })
      yield* jobs.liveChanged(version)
      expect(jobs.liveVersion()).toBe(version + 3)
      expect(yield* jobs.live).toMatchObject([{ status: "running", recovery }])
      yield* jobs.cancel("child")
      expect(jobs.liveVersion()).toBe(version + 4)
      expect(jobs.version()).toBeGreaterThan(0)
    }),
  )

  // M0: delivery changes on the job table (a mark, an acknowledgement) are not liveness transitions.
  it.effect("delivery marks and acknowledgement advance only the delivery version", () =>
    Effect.gen(function* () {
      const jobs = yield* Job.Service
      const started = yield* jobs.start({
        id: "child",
        type: "subagent",
        recovery,
        background: true,
        run: Effect.succeed("done"),
      })
      yield* jobs.wait({ id: "child" })
      const notificationID = started.notificationID
      if (notificationID === undefined) return yield* Effect.die("background record missing")
      const version = jobs.liveVersion()
      const delivery = jobs.version()
      yield* jobs.mark({ notificationID }, { evidence: true })
      expect(jobs.version()).toBe(delivery + 1)
      yield* jobs.completeBackground(notificationID)
      expect(jobs.version()).toBe(delivery + 2)
      expect(jobs.liveVersion()).toBe(version)
      expect(yield* jobs.pendingBackground).toEqual([])
    }),
  )
})
