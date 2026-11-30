import type { FileSystem } from "@opencode/core/filesystem"
import { describe, expect, test } from "bun:test"
import { AIError, TransportError } from "@opencode/ai/effect"
import { Money } from "@opencode/schema/money"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { Instance } from "@opencode/core/instance/service"
import { Job } from "@opencode/core/job"
import { KV } from "@opencode/core/kv"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import type { LocationServices } from "@opencode/core/location-services"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { AttachedReturn } from "@opencode/core/session/attached-return"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionNotice } from "@opencode/core/session/notice"
import type { Info as InboxInfo } from "@opencode/schema/session-inbox"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionInboxTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { Shell } from "@opencode/core/shell"
import { BlobStore } from "@opencode/core/blob-store"
import { Environment } from "@opencode/core/environment/index"
import { VideoGeneration } from "@opencode/core/video-generation"
import { VideoID } from "@opencode/schema/generate"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { tmpdirScoped } from "./fixture/tmpdir"
import { Agent } from "@opencode/core/agent"
import { ID } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { daemonShells } from "./fixture/shell-daemon"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Logger, Schedule, Scope, Stream } from "effect"
import { eq } from "drizzle-orm"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, SessionStore.node, SessionInbox.node, Job.node, KV.node, Session.node]),
  ),
)

describe("SessionExecution lifecycle", () => {
  test("classifies success and typed failure terminals", () => {
    expect(SessionExecution.terminal(Exit.succeed(undefined))).toEqual({ type: "succeeded" })
    expect(
      SessionExecution.terminal(
        Exit.fail(
          new AIError({
            reason: new TransportError({ message: "Disconnected", transport: "http", operation: "request" }),
          }),
        ),
      ),
    ).toEqual({ type: "failed", error: { type: "provider.transport", message: "Disconnected" } })
  })

  test("defaults owner-scope interruption to shutdown and preserves explicit reasons", () => {
    const interrupted = Effect.runSyncExit(Effect.interrupt)
    expect(SessionExecution.terminal(interrupted)).toEqual({ type: "interrupted", reason: "shutdown" })
    expect(SessionExecution.terminal(interrupted, "user")).toEqual({ type: "interrupted", reason: "user" })
  })

  // ACF: CP-ocp-065 C-6. Upstream resumes a claimed child no record owns (#63415). ACF releases it instead: it cannot
  // tell such a child from a foreground subagent whose caller's call ended with the crash, whose resumed reply would
  // reach no caller. Adapted from upstream's "resumes a directly driven child after execution teardown".
  it.effect("releases a directly driven child after execution teardown instead of resuming it", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const parent = Session.ID.make("ses_recover_parent")
      const child = Session.ID.make("ses_recover_child")
      const idle = Session.ID.make("ses_recover_idle")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child, idle], { parent_id: parent })
      const scope = yield* Scope.fork(yield* Effect.scope)
      const running = yield* Deferred.make<void>()
      const before = yield* buildExecution(scope, () =>
        Deferred.succeed(running, undefined).pipe(Effect.andThen(Effect.never)),
      )
      yield* Context.get(before, SessionExecution.Service).resume(child).pipe(Effect.forkIn(scope))
      yield* Deferred.await(running)
      yield* Scope.close(scope, Exit.void)
      expect((yield* claims(database))[child]).toBe(true)

      const drained: Session.ID[] = []
      const after = yield* buildExecution(yield* Scope.fork(yield* Effect.scope), ({ sessionID }) =>
        Effect.sync(() => void drained.push(sessionID)),
      )
      const restart = Context.get(after, SessionRestart.Service)
      yield* restart.resumeSuspendedSessions
      yield* Context.get(after, SessionExecution.Service).awaitIdle(child)
      yield* restart.resumeSuspendedSessions
      expect((yield* store.context(child)).filter((message) => message.type === "synthetic")).toEqual([])
      expect(drained).toEqual([])
      expect(yield* claims(database)).toEqual({ [parent]: false, [child]: false, [idle]: false })
    }),
  )

  it.effect("leaves a child parked when its parent is gone or its restart budget is exhausted", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const parent = Session.ID.make("ses_child_budget_parent")
      const exhausted = Session.ID.make("ses_child_budget_exhausted")
      const orphan = Session.ID.make("ses_child_budget_orphan")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [exhausted], { parent_id: parent, time_suspended: Date.now(), resume_attempts: 2 })
      yield* seedSessions(database, [orphan], { parent_id: Session.ID.make("ses_deleted"), time_suspended: Date.now() })
      const drained: Session.ID[] = []
      const context = yield* buildExecution(
        yield* Scope.fork(yield* Effect.scope),
        ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)),
        { maxAttempts: 2 },
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* Effect.forEach([exhausted, orphan], Context.get(context, SessionExecution.Service).awaitIdle)
      expect(drained).toEqual([])
      expect(yield* claims(database)).toEqual({ [parent]: false, [exhausted]: false, [orphan]: false })
      expect(yield* attempts(database, exhausted)).toBe(0)
    }),
  )

  // ACF: CP-ocp-065 C-6, adapted. Upstream's store lists claimed children too (for its direct-child resume, #63415);
  // ACF's sweep releases every claimed child no running record owns before it lists Sessions to resume, so only
  // top-level Sessions remain for the root claim sweep.
  it.effect("the sweep only resumes claimed top-level Sessions", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const parent = Session.ID.make("ses_recover_parent")
      const child = Session.ID.make("ses_recover_child")
      const idle = Session.ID.make("ses_recover_idle")
      yield* seedSessions(database, [parent], { time_suspended: Date.now() })
      yield* seedSessions(database, [idle])
      // Children recover through background Job records, never through the root claim sweep.
      yield* seedSessions(database, [child], { time_suspended: Date.now(), parent_id: parent })

      expect((yield* store.listSuspended()).toSorted()).toEqual([parent, child].toSorted())

      // The sweep clears orphaned child claims outright; parents keep theirs.
      yield* store.releaseChildClaims([])
      expect(yield* claims(database)).toEqual({ [parent]: true, [child]: false, [idle]: false })
      expect(yield* store.listSuspended()).toEqual([parent])
    }),
  )

  it.effect("claims at execution start, releases on completion, and preserves through teardown", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const interrupted = Session.ID.make("ses_claim_interrupted")
      const completed = Session.ID.make("ses_claim_completed")
      yield* seedSessions(database, [interrupted, completed])

      // Each drain signals once it runs; the claim commits before the drain starts.
      const interruptedRunning = yield* Deferred.make<void>()
      const completedRunning = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID }) =>
        sessionID === completed
          ? Deferred.succeed(completedRunning, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Deferred.succeed(interruptedRunning, undefined).pipe(Effect.andThen(Effect.never)),
      )
      const execution = Context.get(context, SessionExecution.Service)
      const completedActive = execution.isActive(completed)
      expect(yield* completedActive).toBe(false)
      yield* execution.resume(interrupted).pipe(Effect.forkScoped)
      const completing = yield* execution.resume(completed).pipe(Effect.forkIn(scope))
      yield* Deferred.await(interruptedRunning)
      yield* Deferred.await(completedRunning)

      // The write-ahead claim exists WHILE the turns run — no shutdown hook involved.
      expect(yield* claims(database)).toEqual({ [interrupted]: true, [completed]: true })
      expect(yield* completedActive).toBe(true)
      expect(yield* execution.isActive(interrupted)).toBe(true)

      // A drain that finishes on its own releases its claim.
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(completing)
      yield* execution.awaitIdle(completed)
      expect((yield* claims(database))[completed]).toBe(false)
      expect(yield* completedActive).toBe(false)
      expect(yield* execution.isActive(interrupted)).toBe(true)

      // Teardown interruption (graceful twin of an unclean death) preserves the claim
      // for the next server start.
      yield* Scope.close(scope, Exit.void)
      expect((yield* claims(database))[interrupted]).toBe(true)
      expect(yield* execution.isActive(interrupted)).toBe(false)
    }),
  )

  it.effect("a user interrupt releases the claim so the turn never resurrects", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_claim_user_cancel")
      yield* seedSessions(database, [sessionID])

      const draining = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () =>
        Deferred.succeed(draining, undefined).pipe(Effect.andThen(Effect.never)),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.resume(sessionID).pipe(Effect.forkScoped)
      yield* Deferred.await(draining)
      expect((yield* claims(database))[sessionID]).toBe(true)

      expect(yield* execution.interrupt(sessionID)).toBeTrue()
      yield* execution.awaitIdle(sessionID)
      expect((yield* claims(database))[sessionID]).toBe(false)
    }),
  )

  it.effect("tells the drain once the user stopped it", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_interruption_user")
      yield* seedSessions(database, [sessionID])
      const draining = yield* Deferred.make<(() => string | undefined) | undefined>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, (input) =>
        Deferred.succeed(draining, input.interruption).pipe(Effect.andThen(Effect.never)),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.resume(sessionID).pipe(Effect.forkScoped)
      const reason = yield* Deferred.await(draining)
      // Teardown interrupts without a reason, so only a user's stop reads as one.
      expect(reason?.()).toBeUndefined()
      yield* execution.interrupt(sessionID)
      expect(reason?.()).toBe("user")
      yield* execution.awaitIdle(sessionID)
    }),
  )

  it.effect("reports an idle interrupt as a no-op", () =>
    Effect.gen(function* () {
      const sessionID = Session.ID.make("ses_idle_cancel")
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () => Effect.never)
      const execution = Context.get(context, SessionExecution.Service)

      expect(yield* execution.interrupt(sessionID)).toBeFalse()
      expect(yield* execution.active).not.toContain(sessionID)
      expect(yield* execution.isActive(sessionID)).toBe(false)
    }),
  )

  it.effect("does not resume a user-cancelled background child whose notification was not admitted", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const parent = Session.ID.make("ses_cancelled_background_parent")
      const child = Session.ID.make("ses_cancelled_background_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })

      const running = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const jobs = yield* Job.make.pipe(Scope.provide(scope))
      const context = yield* buildExecution(
        scope,
        () => Deferred.succeed(running, undefined).pipe(Effect.andThen(Effect.never)),
        undefined,
        jobs,
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "general",
          description: "Cancelled inspection",
        },
        run: execution.resume(child).pipe(Effect.as("unused")),
      })
      yield* jobs.background(child)
      yield* Deferred.await(running)
      expect(yield* execution.interrupt(child)).toBeTrue()
      yield* execution.awaitIdle(child)
      expect(yield* claims(database)).toEqual({ [parent]: false, [child]: false })
      // ACF: V2-17. Upstream's settle hook reports a user cancel as soon as the busy period settles. ACF's report belongs
      // to SubagentJob's observer, which a job started directly (as here) does not have; so the crash case upstream
      // reproduces by deleting the admitted notice is simply this state: the child is idle, nothing was admitted, and
      // only the durable cancelled record remains.
      expect((yield* SessionInbox.list(database.db, parent)).filter((item) => item.type === "synthetic")).toEqual([])
      expect((yield* jobs.pendingBackground).map((record) => record.status)).toEqual(["cancelled"])
      yield* Scope.close(scope, Exit.void)

      const restartedScope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(restartedScope, Exit.void))
      const restartedJobs = yield* Job.make.pipe(Scope.provide(restartedScope))
      const drained: Session.ID[] = []
      const restarted = yield* buildExecution(
        restartedScope,
        ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)),
        undefined,
        restartedJobs,
      )
      yield* Context.get(restarted, SessionRestart.Service).resumeSuspendedSessions
      yield* Context.get(restarted, SessionExecution.Service).awaitIdle(parent)
      expect(drained).toEqual([parent])
      expect(yield* SessionInbox.list(database.db, parent)).toMatchObject([
        { payload: { text: expect.stringContaining("Subagent cancelled"), metadata: { state: "cancelled" } } },
      ])
      expect(yield* restartedJobs.pendingBackground).toEqual([])
    }),
  )

  it.effect("honors a job cancellation persisted before its child could release the claim", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_cancel_parent")
      const child = Session.ID.make("ses_cancel_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, time_suspended: Date.now(), resume_attempts: 1 })
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          childSessionID: child,
          parentSessionID: parent,
          agent: "general",
          description: "Inspect",
        },
        background: true,
        run: Effect.never,
      })
      yield* jobs.cancel(child)
      const scope = yield* Scope.fork(yield* Effect.scope)
      const restarted = yield* Job.make.pipe(Scope.provide(scope))
      const drained: Session.ID[] = []
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)),
        undefined,
        restarted,
      )
      const restart = Context.get(context, SessionRestart.Service)
      yield* restart.resumeSuspendedSessions
      yield* Context.get(context, SessionExecution.Service).awaitIdle(parent)
      yield* restart.resumeSuspendedSessions
      expect(drained).toEqual([parent])
      expect(yield* SessionInbox.list(database.db, parent)).toMatchObject([
        { payload: { metadata: { state: "cancelled" } } },
      ])
      expect((yield* claims(database))[child]).toBe(false)
      expect(yield* attempts(database, child)).toBe(0)
    }),
  )

  it.effect("starts every claimed execution without waiting for earlier drains to finish", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionIDs = Array.from({ length: 5 }, (_, index) => Session.ID.make(`ses_resume_concurrent_${index}`))
      yield* seedSessions(database, sessionIDs, { time_suspended: Date.now() })

      const fourStarted = yield* Deferred.make<void>()
      const started: Session.ID[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID }) =>
        Effect.sync(() => {
          started.push(sessionID)
          if (started.length === 4) Deferred.doneUnsafe(fourStarted, Effect.void)
        }).pipe(Effect.andThen(Effect.never)),
      )
      const execution = Context.get(context, SessionExecution.Service)
      const restart = Context.get(context, SessionRestart.Service)
      yield* restart.resumeSuspendedSessions.pipe(Effect.forkIn(scope))
      yield* Deferred.await(fourStarted)

      expect([...(yield* execution.active)].toSorted()).toEqual(sessionIDs.toSorted())
    }),
  )

  it.effect("resumes each claimed Session at most once", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const first = Session.ID.make("ses_resume_first")
      const second = Session.ID.make("ses_resume_second")
      yield* seedSessions(database, [first, second], { time_suspended: Date.now() })

      const drained: string[] = []
      const bothDraining = yield* Deferred.make<void>()
      const continued: SessionEvent.Synthetic[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID }) =>
        Effect.sync(() => {
          drained.push(sessionID)
          if (drained.length === 2) Deferred.doneUnsafe(bothDraining, Effect.void)
        }),
      )
      const execution = Context.get(context, SessionExecution.Service)
      const restart = Context.get(context, SessionRestart.Service)
      yield* bus.project(SessionEvent.Synthetic, (event) => Effect.sync(() => void continued.push(event)))

      // The sweep forks resumed drains, so completion is observed through the executions.
      yield* restart.resumeSuspendedSessions
      yield* Deferred.await(bothDraining)
      yield* Effect.forEach([first, second], execution.awaitIdle, { discard: true })
      expect(drained.toSorted()).toEqual([first, second])
      expect(continued.map((event) => event.data).toSorted((a, b) => a.sessionID.localeCompare(b.sessionID))).toEqual(
        [first, second].map((sessionID) => ({
          sessionID,
          text: "The server restarted while you were working. Continue from where you left off without repeating completed work.",
          description: "Continuing after restart",
          metadata: { notice: "restart" },
        })),
      )
      // Drains completed naturally, so claims are released and counters reset.
      expect(yield* claims(database)).toEqual({ [first]: false, [second]: false })
      expect(yield* attempts(database, first)).toBe(0)

      yield* restart.resumeSuspendedSessions
      expect(drained.length).toBe(2)
      expect(continued.length).toBe(2)
      yield* Scope.close(scope, Exit.void)
    }),
  )

  it.effect("terminalizes a turn that exhausts its resume budget instead of crash-looping", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const sessionID = Session.ID.make("ses_resume_exhausted")
      // A claim from a dead process, already resumed twice without completing.
      yield* seedSessions(database, [sessionID], { time_suspended: Date.now(), resume_attempts: 2 })

      const drained: string[] = []
      const failures: SessionEvent.Execution.Failed[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID: id }) => Effect.sync(() => void drained.push(id)), {
        maxAttempts: 2,
      })
      const restart = Context.get(context, SessionRestart.Service)
      yield* bus.project(SessionEvent.Execution.Failed, (event) => Effect.sync(() => void failures.push(event)))

      yield* restart.resumeSuspendedSessions
      expect(drained).toEqual([])
      expect(failures.map((event) => event.data.error.type)).toEqual(["aborted"])
      // The terminal released the claim and reset the counter atomically.
      expect(yield* claims(database)).toEqual({ [sessionID]: false })
      expect(yield* attempts(database, sessionID)).toBe(0)
    }),
  )

  it.effect("counts every resume durably and never consumes the claim it recovers", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_resume_counted")
      yield* seedSessions(database, [sessionID], { time_suspended: Date.now() })

      const draining = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      // The drain never terminalizes (mirrors a process that will die mid-turn).
      const context = yield* buildExecution(scope, () =>
        Deferred.succeed(draining, undefined).pipe(Effect.andThen(Effect.never)),
      )
      const restart = Context.get(context, SessionRestart.Service)
      yield* restart.resumeSuspendedSessions.pipe(Effect.forkIn(scope))
      yield* Deferred.await(draining)

      // The attempt is durable before the drain runs, and the claim is held
      // throughout: a crash anywhere in the resume path leaves both intact.
      expect(yield* attempts(database, sessionID)).toBe(1)
      expect((yield* claims(database))[sessionID]).toBe(true)

      // Teardown (a graceful shutdown's interrupt) preserves both, so the next
      // boot counts attempt 2 against the same turn.
      yield* Scope.close(scope, Exit.void)
      expect((yield* claims(database))[sessionID]).toBe(true)
      expect(yield* attempts(database, sessionID)).toBe(1)
    }),
  )

  it.effect("the sweep leaves Sessions already draining in this process untouched", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const sessionID = Session.ID.make("ses_resume_local_active")
      yield* seedSessions(database, [sessionID])

      const draining = yield* Deferred.make<void>()
      const continued: SessionEvent.Synthetic[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () =>
        Deferred.succeed(draining, undefined).pipe(Effect.andThen(Effect.never)),
      )
      const execution = Context.get(context, SessionExecution.Service)
      const restart = Context.get(context, SessionRestart.Service)
      yield* bus.project(SessionEvent.Synthetic, (event) => Effect.sync(() => void continued.push(event)))

      // A live local turn holds a claim; the sweep must not count, continue, or terminalize it.
      yield* execution.resume(sessionID).pipe(Effect.forkScoped)
      yield* Deferred.await(draining)
      yield* restart.resumeSuspendedSessions

      expect(continued).toEqual([])
      expect(yield* attempts(database, sessionID)).toBe(0)
      expect((yield* claims(database))[sessionID]).toBe(true)
    }),
  )
})

describe("SessionRestart background recovery", () => {
  it.effect("keeps shell owners idle until a user prompt delivers recovered notices exactly once", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const jobs = yield* Job.Service
      const bus = yield* Bus.Service
      const parent = Session.ID.make("ses_background_recovery_parent")
      const child = Session.ID.make("ses_background_recovery_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })
      yield* seedBackground(jobs, parent, [
        { id: "sh_background_orphan", shellID: "sh_background_orphan", command: "sleep 60" },
      ])
      yield* seedBackground(jobs, child, [{ id: "call-child-shell", shellID: "sh_child_orphan", command: "sleep 30" }])

      expect(yield* store.listSuspended()).toEqual([])
      expect(yield* jobs.pendingBackground).toHaveLength(2)

      const drained: Session.ID[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          Effect.sync(() => void drained.push(sessionID)).pipe(
            Effect.andThen(SessionInbox.promote(database.db, bus, sessionID, "steer")),
            Effect.asVoid,
          ),
        undefined,
        restarted,
      )
      const restart = Context.get(context, SessionRestart.Service)
      const execution = Context.get(context, SessionExecution.Service)
      yield* restart.resumeSuspendedSessions
      yield* Effect.forEach([parent, child], execution.awaitIdle, { discard: true })

      expect(drained).toEqual([])
      expect(yield* SessionInbox.list(database.db, parent)).toHaveLength(1)
      expect(yield* SessionInbox.list(database.db, child)).toHaveLength(1)
      expect(yield* restarted.pendingBackground).toEqual([])
      yield* restart.resumeSuspendedSessions
      expect(drained).toEqual([])
      expect(yield* SessionInbox.list(database.db, parent)).toHaveLength(1)
      expect(yield* SessionInbox.list(database.db, child)).toHaveLength(1)

      yield* seedInbox(database, parent, ["steer"])
      yield* seedInbox(database, child, ["steer"])
      yield* execution.wake(parent)
      yield* execution.wake(child)
      yield* Effect.forEach([parent, child], execution.awaitIdle, { discard: true })
      expect(drained.toSorted()).toEqual([parent, child].toSorted())
      expect((yield* store.context(parent)).filter((message) => message.type === "synthetic")).toMatchObject([
        {
          type: "synthetic",
          description: "sleep 60",
          text: expect.stringContaining("server restarted"),
          metadata: {
            source: "shell",
            jobID: "sh_background_orphan",
            shellID: "sh_background_orphan",
            state: "cancelled",
          },
        },
      ])
      expect((yield* store.context(child)).filter((message) => message.type === "synthetic")).toMatchObject([
        {
          type: "synthetic",
          metadata: {
            source: "shell",
            jobID: "call-child-shell",
            shellID: "sh_child_orphan",
            state: "cancelled",
          },
        },
      ])
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
      expect(yield* SessionInbox.list(database.db, child)).toEqual([])
      expect(yield* claims(database)).toEqual({ [parent]: false, [child]: false })
      expect(yield* restarted.pendingBackground).toEqual([])

      yield* restart.resumeSuspendedSessions
      expect(drained).toHaveLength(2)
      expect((yield* store.context(parent)).filter((message) => message.type === "synthetic")).toHaveLength(1)
      expect((yield* store.context(child)).filter((message) => message.type === "synthetic")).toHaveLength(1)
    }),
  )

  it.live("counts a suspended parent's restart attempt before its shell-woken child can wake it", () =>
    Effect.gen(function* () {
      const db = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_shell_wake_budget_parent")
      const child = Session.ID.make("ses_shell_wake_budget_child")
      yield* seedSessions(db, [parent], { time_suspended: Date.now(), resume_attempts: 1 })
      yield* seedSessions(db, [child], { parent_id: parent })
      const daemon = yield* daemonShells()
      const [finished, other] = yield* daemon.withShell("/project", (shell) =>
        Effect.all([
          shell.create({ shell: "/bin/sh", command: "finished", cwd: "/tmp" }),
          shell.create({ shell: "/bin/sh", command: "still running", cwd: "/tmp" }),
        ]),
      )
      yield* seedBackground(jobs, child, [{ id: finished.id, shellID: finished.id, command: "finished" }])
      yield* seedBackground(jobs, parent, [{ id: other.id, shellID: other.id, command: "still running" }])
      daemon.daemon.exit(1, 0)
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Scope.provide(scope))
      const shell = yield* daemon.openShell("/project").pipe(Scope.provide(scope))
      const store = yield* SessionStore.Service
      const firstRootDrain = yield* Deferred.make<number | undefined>()
      const bus = yield* Bus.Service
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          Effect.gen(function* () {
            yield* SessionInbox.promote(db.db, bus, sessionID, "steer")
            if (sessionID === parent) {
              yield* Deferred.succeed(firstRootDrain, yield* attempts(db, parent))
              return
            }
            const assistantMessageID = SessionMessage.ID.create()
            yield* bus.publish(SessionEvent.Step.Started, {
              sessionID,
              assistantMessageID,
              agent: Agent.ID.make("build"),
              model: { id: ID.make("fake-model"), providerID: Provider.ID.make("fake") },
              started: 0,
            })
            yield* bus.publish(SessionEvent.Text.Started, { sessionID, assistantMessageID, ordinal: 1 })
            yield* bus.publish(SessionEvent.Text.Ended, {
              sessionID,
              assistantMessageID,
              ordinal: 1,
              text: "Shell done",
            })
            yield* bus.publish(SessionEvent.Step.Ended, {
              sessionID,
              assistantMessageID,
              finish: "stop",
              cost: Money.USD.make(0),
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            })
          }),
        { maxAttempts: 2 },
        restarted,
        {
          ...shell,
          // If the finished shell already woke its child, let that drain settle mid-sweep.
          get: (id) =>
            id === other.id ? execution.awaitIdle(child).pipe(Effect.andThen(shell.get(id))) : shell.get(id),
        },
      )
      const execution: SessionExecution.Interface = Context.get(context, SessionExecution.Service)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      expect(yield* Deferred.await(firstRootDrain)).toBe(2)
      yield* execution.awaitIdle(child)
      yield* execution.awaitIdle(parent)
      // ACF: V2-17. A child with no subagent job (driven directly, here woken by its shell) reports nothing to its
      // parent when it goes idle; only a subagent call's run returns an answer. The budget assertion above is upstream's.
      expect((yield* store.context(parent)).filter((message) => message.type === "synthetic")).toMatchObject([
        { metadata: { notice: "restart" } },
      ])
      expect(
        (yield* store.context(parent)).filter(
          (message) => message.type === "synthetic" && message.metadata?.source === "subagent",
        ),
      ).toEqual([])
    }),
  )

  it.live("watches shell jobs whose commands survived the restart", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const jobs = yield* Job.Service
      const bus = yield* Bus.Service
      const parent = Session.ID.make("ses_background_shell_survived")
      yield* seedSessions(database, [parent])
      const daemon = yield* daemonShells()
      const before = yield* daemon.withShell("/project", (shell) =>
        Effect.gen(function* () {
          const running = yield* shell.create({ shell: "/bin/sh", command: "running", cwd: "/tmp" })
          const finished = yield* shell.create({ shell: "/bin/sh", command: "finished", cwd: "/tmp" })
          return { running, finished }
        }),
      )
      yield* seedBackground(jobs, parent, [
        { id: before.running.id, shellID: before.running.id, command: "running" },
        { id: before.finished.id, shellID: before.finished.id, command: "finished" },
      ])
      // The finished command ended while no server watched it.
      daemon.daemon.output(2, "done\n")
      daemon.daemon.exit(2, 0)

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const shell = yield* daemon.openShell("/project").pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => SessionInbox.promote(database.db, bus, sessionID, "steer").pipe(Effect.asVoid),
        undefined,
        restarted,
        shell,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      const notices = Effect.gen(function* () {
        return (yield* store.context(parent)).filter(
          (message) => message.type === "synthetic" && message.metadata?.source === "shell",
        )
      })
      while ((yield* notices).length < 1) yield* Effect.sleep(5)
      expect(yield* notices).toMatchObject([
        {
          text: expect.stringContaining("done"),
          metadata: { source: "shell", shellID: before.finished.id, state: "completed", exit: 0 },
        },
      ])
      expect((yield* restarted.get(before.running.id))?.status).toBe("running")
      expect((yield* restarted.pendingBackground).map((item) => item.id)).toEqual([before.running.id])

      daemon.daemon.exit(1, 2)
      while ((yield* notices).length < 2) yield* Effect.sleep(5)
      expect((yield* notices)[1]).toMatchObject({
        text: expect.stringContaining("Exit code: 2"),
        metadata: { source: "shell", shellID: before.running.id, state: "completed", exit: 2 },
      })
      expect(yield* restarted.pendingBackground).toEqual([])
    }),
  )

  it.live("settles a shell call a killed server left running as moved to the background", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const bus = yield* Bus.Service
      const parent = Session.ID.make("ses_background_shell_killed")
      yield* seedSessions(database, [parent], { time_suspended: Date.now() })
      const assistantMessageID = SessionMessage.ID.create()
      yield* bus.publish(SessionEvent.Step.Started, {
        sessionID: parent,
        assistantMessageID,
        agent: Agent.ID.make("build"),
        model: { id: ID.make("fake-model"), providerID: Provider.ID.make("fake") },
        started: 0,
      })
      yield* bus.publish(SessionEvent.Tool.Input.Started, {
        sessionID: parent,
        assistantMessageID,
        id: "call-shell",
        name: "shell",
      })
      yield* bus.publish(SessionEvent.Tool.Called, {
        sessionID: parent,
        assistantMessageID,
        id: "call-shell",
        input: { command: "sleep 60" },
        executed: false,
      })
      const daemon = yield* daemonShells()
      const info = yield* daemon.withShell("/project", (shell) =>
        shell.create({
          shell: "/bin/sh",
          command: "sleep 60",
          cwd: "/tmp",
          timeout: 120_000,
          waited: true,
          toolCall: { sessionID: parent, assistantMessageID, callID: "call-shell" },
        }),
      )
      // A call waits on it, so its deadline is not kept: taking it over never times it out.
      expect(daemon.daemon.processes[0]?.pipe?.metadata).not.toHaveProperty("timeoutDeadline")

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const shell = yield* daemon.openShell("/project").pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => SessionInbox.promote(database.db, bus, sessionID, "steer").pipe(Effect.asVoid),
        undefined,
        restarted,
        shell,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      const [assistant] = (yield* store.context(parent)).filter((message) => message.type === "assistant")
      expect(assistant?.type === "assistant" ? assistant.content : []).toMatchObject([
        {
          type: "tool",
          id: "call-shell",
          state: {
            status: "completed",
            content: [
              {
                type: "text",
                text: `Command moved to the background (shell ID: ${info.id}).\nPID: ${info.pid}\nOutput is streaming to: ${info.file}`,
              },
              { type: "text", text: expect.stringContaining("You will be notified automatically") },
            ],
          },
        },
      ])
      expect((yield* restarted.get(info.id))?.status).toBe("running")
      expect(daemon.signals(1)).toEqual([])

      daemon.daemon.exit(1, 0)
      const notices = Effect.gen(function* () {
        return (yield* store.context(parent)).filter(
          (message) => message.type === "synthetic" && message.metadata?.source === "shell",
        )
      })
      while ((yield* notices).length < 1) yield* Effect.sleep(5)
      expect((yield* notices)[0]).toMatchObject({ metadata: { source: "shell", shellID: info.id, state: "completed" } })
    }),
  )

  for (const exited of [false, true])
    it.live(
      `reattaches once a ${exited ? "finished" : "running"} shell a killed server backgrounded without settling its call`,
      () =>
        Effect.gen(function* () {
          const database = yield* Database.Service
          const store = yield* SessionStore.Service
          const bus = yield* Bus.Service
          const jobs = yield* Job.Service
          const parent = Session.ID.make(`ses_background_shell_unsettled_${exited}`)
          yield* seedSessions(database, [parent], { time_suspended: Date.now() })
          const assistantMessageID = yield* seedShellCall(bus, parent, "call-shell")
          const daemon = yield* daemonShells()
          const info = yield* daemon.withShell("/project", (shell) =>
            shell.create({
              shell: "/bin/sh",
              command: "work",
              cwd: "/tmp",
              waited: true,
              toolCall: { sessionID: parent, assistantMessageID, callID: "call-shell" },
            }),
          )
          // The old server persisted the background job, then died before the step recorded the call's result.
          yield* seedBackground(jobs, parent, [{ id: info.id, shellID: info.id, command: "work" }])
          const [row] = yield* jobs.pendingBackground
          if (exited) {
            daemon.daemon.output(1, "finished output\n")
            daemon.daemon.exit(1, 0)
          }

          const scope = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
          const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
          const shell = yield* daemon.openShell("/project").pipe(Effect.provideService(Scope.Scope, scope))
          const context = yield* buildExecution(
            scope,
            ({ sessionID }) => SessionInbox.promote(database.db, bus, sessionID, "steer").pipe(Effect.asVoid),
            undefined,
            restarted,
            shell,
          )
          yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

          expect(yield* shellCallState(store, parent)).toMatchObject({ status: "completed" })
          const notices = shellNotices(store, parent)
          // A finished command's result is admitted during recovery, before any session resumes.
          if (exited)
            expect((yield* SessionInbox.list(database.db, parent)).length + (yield* notices).length).toBeGreaterThan(0)
          if (!exited) {
            expect((yield* restarted.pendingBackground).map((item) => item.notificationID)).toEqual([
              row?.notificationID,
            ])
            daemon.daemon.exit(1, 0)
          }
          while ((yield* notices).length < 1) yield* Effect.sleep(5)
          yield* Effect.sleep(50)
          expect(yield* notices).toMatchObject([{ id: row?.notificationID, metadata: { shellID: info.id } }])
          if (exited) expect(yield* notices).toMatchObject([{ text: expect.stringContaining("finished output") }])
          expect(yield* restarted.pendingBackground).toEqual([])
        }),
    )

  // ACF: CP-ocp-065/083. Adapted from upstream's version, where the recovered child's cut foreground command moves to
  // the background (#62978) and is reattached. A recovered child's run is a live delegated run, so the command is
  // stopped and the call settles as interrupted before the child resumes: its result cannot arrive after the
  // helper's run and strand the helper's reply (the November 28 lost return). Top-level: the test above.
  it.live("stops a recovered child's cut command and settles its call as interrupted before it resumes", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const bus = yield* Bus.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_background_shell_child_parent")
      const child = Session.ID.make("ses_background_shell_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, time_suspended: Date.now() })
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Inspect recovery",
        },
        run: Effect.never,
      })
      yield* jobs.background(child)
      const assistantMessageID = yield* seedShellCall(bus, child, "call-child-shell")
      const daemon = yield* daemonShells()
      const info = yield* daemon.withShell("/project", (shell) =>
        shell.create({
          shell: "/bin/sh",
          command: "child work",
          cwd: "/tmp",
          waited: true,
          toolCall: { sessionID: child, assistantMessageID, callID: "call-child-shell" },
        }),
      )

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const shell = yield* daemon.openShell("/project").pipe(Effect.provideService(Scope.Scope, scope))
      // ACF: captured at the child's first drain, so a stop sent only after the resume cannot pass (review S2).
      const seen = yield* Deferred.make<{ readonly state: unknown; readonly signalled: number }>()
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          sessionID === child
            ? shellCallState(store, child).pipe(
                Effect.flatMap((state) => Deferred.succeed(seen, { state, signalled: daemon.signals(1).length })),
              )
            : Effect.void,
        undefined,
        restarted,
        shell,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      const first = yield* Deferred.await(seen).pipe(Effect.timeout("2 seconds"))
      expect(first.state).toMatchObject({
        status: "error",
        error: { type: "aborted", message: "Tool execution interrupted: shell" },
      })
      // The stop of this exact command (the daemon's only process) was sent before the child resumed.
      expect(first.signalled).toBeGreaterThan(0)
      expect(daemon.daemon.processes).toHaveLength(1)
      // Not reattached as background work: no job owns it.
      expect(yield* restarted.get(info.id)).toBeUndefined()
      expect((yield* restarted.pendingBackground).filter((row) => row.recovery.kind === "shell")).toEqual([])
    }),
  )

  // ACF: CP-ocp-065 C-6 with upstream's surviving commands (#62978). A claimed child no running record owns (a
  // foreground subagent whose caller's call ended with the crash) is released, not resumed: its cut command is
  // stopped and its call settled as interrupted by the sweep itself.
  it.live("stops a released child's cut command and settles its call as interrupted without resuming it", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const bus = yield* Bus.Service
      const parent = Session.ID.make("ses_released_shell_child_parent")
      const child = Session.ID.make("ses_released_shell_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, time_suspended: Date.now() })
      const assistantMessageID = yield* seedShellCall(bus, child, "call-released-shell")
      const daemon = yield* daemonShells()
      const info = yield* daemon.withShell("/project", (shell) =>
        shell.create({
          shell: "/bin/sh",
          command: "child work",
          cwd: "/tmp",
          waited: true,
          toolCall: { sessionID: child, assistantMessageID, callID: "call-released-shell" },
        }),
      )

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const shell = yield* daemon.openShell("/project").pipe(Effect.provideService(Scope.Scope, scope))
      const drained: Session.ID[] = []
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)),
        undefined,
        restarted,
        shell,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      expect(yield* shellCallState(store, child)).toMatchObject({
        status: "error",
        error: { type: "aborted", message: "Tool execution interrupted: shell" },
      })
      expect(yield* restarted.get(info.id)).toBeUndefined()
      while (daemon.signals(1).length === 0) yield* Effect.sleep(5)
      expect(drained).toEqual([])
      expect((yield* claims(database))[child]).toBe(false)
    }),
  )

  // ACF: review B5. A helper's own background command, recorded before the crash but with its call not yet settled, is
  // not a cut foreground command: its record is the authority. On both child routes it keeps running, its call
  // settles as moved to the background, and the record pass watches it again.
  for (const route of ["recovered", "released"] as const)
    it.live(`leaves a ${route} child's own background command running and settles its call as moved`, () =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const store = yield* SessionStore.Service
        const bus = yield* Bus.Service
        const jobs = yield* Job.Service
        const parent = Session.ID.make(`ses_helper_background_${route}_parent`)
        const child = Session.ID.make(`ses_helper_background_${route}_child`)
        yield* seedSessions(database, [parent])
        yield* seedSessions(database, [child], { parent_id: parent, time_suspended: Date.now() })
        if (route === "recovered") {
          yield* jobs.start({
            id: child,
            type: "subagent",
            recovery: {
              kind: "subagent",
              parentSessionID: parent,
              childSessionID: child,
              agent: "explore",
              description: "Inspect recovery",
            },
            run: Effect.never,
          })
          yield* jobs.background(child)
        }
        const assistantMessageID = yield* seedShellCall(bus, child, "call-helper-background")
        const daemon = yield* daemonShells()
        const info = yield* daemon.withShell("/project", (shell) =>
          shell.create({
            shell: "/bin/sh",
            command: "helper work",
            cwd: "/tmp",
            toolCall: { sessionID: child, assistantMessageID, callID: "call-helper-background" },
          }),
        )
        // The helper ran it with `background: true` (no attach): the old server wrote its record, then died.
        yield* seedBackground(jobs, child, [{ id: info.id, shellID: info.id, command: "helper work" }])

        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
        const shell = yield* daemon.openShell("/project").pipe(Effect.provideService(Scope.Scope, scope))
        const seen = yield* Deferred.make<unknown>()
        const context = yield* buildExecution(
          scope,
          ({ sessionID }) =>
            sessionID === child
              ? shellCallState(store, child).pipe(Effect.flatMap((state) => Deferred.succeed(seen, state)))
              : Effect.void,
          undefined,
          restarted,
          shell,
        )
        yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
        const state = route === "recovered" ? yield* Deferred.await(seen).pipe(Effect.timeout("2 seconds")) : undefined
        expect(state ?? (yield* shellCallState(store, child))).toMatchObject({ status: "completed" })
        expect(daemon.signals(1)).toEqual([])
        expect((yield* restarted.get(info.id))?.status).toBe("running")
        if (route === "released") expect((yield* claims(database))[child]).toBe(false)
        // The command's completion is still delivered to the helper, by its record's notice.
        daemon.daemon.exit(1, 0)
        const notices = shellNotices(store, child)
        while ((yield* notices).length + (yield* SessionInbox.list(database.db, child)).length < 1)
          yield* Effect.sleep(5)
      }),
    )

  // ACF: review B5. A released child's claim is cleared only after its cleanup: when the cleanup fails (a second crash
  // in between is the same), the claim is kept and the child is not resumed; the next sweep finishes the cleanup.
  it.live("keeps a released child's claim when its cleanup fails and finishes it on the next sweep", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const bus = yield* Bus.Service
      const parent = Session.ID.make("ses_released_retry_parent")
      const child = Session.ID.make("ses_released_retry_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, time_suspended: Date.now() })
      const assistantMessageID = yield* seedShellCall(bus, child, "call-released-retry")
      const daemon = yield* daemonShells()
      yield* daemon.withShell("/project", (shell) =>
        shell.create({
          shell: "/bin/sh",
          command: "child work",
          cwd: "/tmp",
          waited: true,
          toolCall: { sessionID: child, assistantMessageID, callID: "call-released-retry" },
        }),
      )
      const sweep = (failing: boolean) =>
        Effect.gen(function* () {
          const scope = yield* Scope.make()
          const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
          const shell = yield* daemon.openShell("/project").pipe(Effect.provideService(Scope.Scope, scope))
          const drained: Session.ID[] = []
          const context = yield* buildExecution(
            scope,
            ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)),
            undefined,
            restarted,
            failing ? { ...shell, stop: () => Effect.die(new Error("cleanup cut")) } : shell,
          )
          yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
          yield* Scope.close(scope, Exit.void)
          return drained
        })
      expect(yield* sweep(true)).toEqual([])
      // Not settled and not released: the next sweep still owns its cleanup.
      expect(yield* shellCallState(store, child)).toMatchObject({ status: "running" })
      expect((yield* claims(database))[child]).toBe(true)
      expect(daemon.signals(1)).toEqual([])
      expect(yield* sweep(false)).toEqual([])
      expect(yield* shellCallState(store, child)).toMatchObject({
        status: "error",
        error: { type: "aborted", message: "Tool execution interrupted: shell" },
      })
      while (daemon.signals(1).length === 0) yield* Effect.sleep(5)
      expect((yield* claims(database))[child]).toBe(false)
    }),
  )

  // ACF: review B5. A recovered child whose cut command cannot be stopped is not resumed over it: its record and
  // claim stay for the next boot, which stops the command and settles the call before the child's first drain. An
  // independent healthy claim resumes in the same sweep.
  it.live("does not resume a recovered child whose cut command could not be stopped", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const bus = yield* Bus.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_unstopped_parent")
      const child = Session.ID.make("ses_unstopped_child")
      const healthy = Session.ID.make("ses_unstopped_healthy")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [healthy], { time_suspended: Date.now() })
      yield* seedSessions(database, [child], { parent_id: parent, time_suspended: Date.now() })
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Inspect recovery",
        },
        run: Effect.never,
      })
      yield* jobs.background(child)
      const assistantMessageID = yield* seedShellCall(bus, child, "call-unstopped")
      const daemon = yield* daemonShells()
      yield* daemon.withShell("/project", (shell) =>
        shell.create({
          shell: "/bin/sh",
          command: "child work",
          cwd: "/tmp",
          waited: true,
          toolCall: { sessionID: child, assistantMessageID, callID: "call-unstopped" },
        }),
      )
      const sweep = (failing: boolean) =>
        Effect.gen(function* () {
          const scope = yield* Scope.make()
          const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
          const shell = yield* daemon.openShell("/project").pipe(Effect.provideService(Scope.Scope, scope))
          const drained: Session.ID[] = []
          const first = yield* Deferred.make<{ readonly state: unknown; readonly signalled: number }>()
          const healthyDrained = yield* Deferred.make<void>()
          const context = yield* buildExecution(
            scope,
            ({ sessionID }) =>
              Effect.gen(function* () {
                drained.push(sessionID)
                if (sessionID === healthy) yield* Deferred.succeed(healthyDrained, undefined)
                if (sessionID !== child) return
                const state = yield* shellCallState(store, child)
                yield* Deferred.succeed(first, { state, signalled: daemon.signals(1).length })
              }),
            undefined,
            restarted,
            failing ? { ...shell, stop: () => Effect.die(new Error("stop cut")) } : shell,
          )
          yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
          return { scope, restarted, drained, first, healthyDrained }
        })

      const one = yield* sweep(true)
      yield* Deferred.await(one.healthyDrained).pipe(Effect.timeout("2 seconds"))
      // Room for a wrongly started child to reach its first drain.
      yield* Effect.sleep("100 millis")
      expect(one.drained).not.toContain(child)
      expect(yield* shellCallState(store, child)).toMatchObject({ status: "running" })
      expect(daemon.signals(1)).toEqual([])
      expect((yield* claims(database))[child]).toBe(true)
      expect((yield* one.restarted.pendingBackground).filter((row) => row.id === child)).toMatchObject([
        { status: "running" },
      ])
      yield* Scope.close(one.scope, Exit.void)

      const two = yield* sweep(false)
      const seen = yield* Deferred.await(two.first).pipe(Effect.timeout("2 seconds"))
      expect(seen.state).toMatchObject({
        status: "error",
        error: { type: "aborted", message: "Tool execution interrupted: shell" },
      })
      expect(seen.signalled).toBeGreaterThan(0)
      yield* Scope.close(two.scope, Exit.void)
    }),
  )

  // ACF: review B5 (third review's repro). The held helper's owed descendant is itself recovered in the same sweep. Its
  // re-registration keeps the `abandoned` mark the sweep wrote, so its final reaches the helper once and wakes nothing
  // while the helper's cut command still runs.
  it.live("a held helper's recovered descendant keeps its no-wake mark, and its final does not wake the helper", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_held_marks_parent")
      const child = Session.ID.make("ses_held_marks_child")
      const descendant = Session.ID.make("ses_held_marks_descendant")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, time_suspended: Date.now() })
      yield* seedSessions(database, [descendant], { parent_id: child, time_suspended: Date.now() })
      for (const [owner, helper] of [
        [parent, child],
        [child, descendant],
      ] as const) {
        yield* jobs.start({
          id: helper,
          type: "subagent",
          recovery: { kind: "subagent", parentSessionID: owner, childSessionID: helper, agent: "explore", description: helper },
          run: Effect.never,
        })
        yield* jobs.background(helper)
      }
      const owed = (yield* jobs.pendingBackground).find((row) => row.id === descendant)
      if (!owed) return yield* Effect.die("missing descendant record")
      const assistantMessageID = yield* seedShellCall(bus, child, "call-cut")
      const daemon = yield* daemonShells()
      const cut = yield* daemon.withShell("/project", (daemonShell) =>
        daemonShell.create({
          shell: "/bin/sh",
          command: "cut foreground",
          cwd: "/tmp",
          waited: true,
          toolCall: { sessionID: child, assistantMessageID, callID: "call-cut" },
        }),
      )
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const shell = yield* daemon.openShell("/project").pipe(Effect.provideService(Scope.Scope, scope))
      const drained: Session.ID[] = []
      const descendantStarted = yield* Deferred.make<void>()
      const descendantFinish = yield* Deferred.make<void>()
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          sessionID === descendant
            ? Deferred.succeed(descendantStarted, undefined).pipe(Effect.andThen(Deferred.await(descendantFinish)))
            : Effect.sync(() => void drained.push(sessionID)),
        undefined,
        restarted,
        { ...shell, stop: (id, reason) => (id === cut.id ? Effect.die(new Error("foreground stop failed")) : shell.stop(id, reason)) },
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* Deferred.await(descendantStarted).pipe(Effect.timeout("2 seconds"))
      expect(drained).not.toContain(child)
      // The descendant's re-registration kept the mark the sweep wrote for the held helper.
      expect((yield* restarted.pendingBackground).find((row) => row.notificationID === owed.notificationID)?.abandoned).toBe(true)

      yield* Deferred.succeed(descendantFinish, undefined)
      yield* Effect.gen(function* () {
        while ((yield* restarted.pendingBackground).some((row) => row.notificationID === owed.notificationID))
          yield* Effect.sleep(5)
      }).pipe(Effect.timeout("2 seconds"))
      expect((yield* SessionInbox.list(database.db, child)).filter((row) => row.id === owed.notificationID)).toHaveLength(1)
      // Room for a wrong wake to reach the helper's first drain.
      yield* Effect.sleep("100 millis")
      yield* Context.get(context, SessionExecution.Service).awaitIdle(child).pipe(Effect.timeout("2 seconds"))
      expect((yield* shell.get(cut.id)).status).toBe("running")
      expect(drained).not.toContain(child)
    }),
  )

  // ACF: review B5 (third review). The same held helper, with its recovered descendant's earlier answer: the
  // descendant answered before the crash and reads a queued follow-up as it resumes, so its earlier answer goes to the
  // held helper at once. It is delivered there once and, like the final, wakes nothing while the cut command runs.
  it.live("a held helper's recovered descendant's earlier answer reaches it without waking it", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const bus = yield* Bus.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_held_early_parent")
      const child = Session.ID.make("ses_held_early_child")
      const descendant = Session.ID.make("ses_held_early_descendant")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, time_suspended: Date.now() })
      yield* seedSessions(database, [descendant], { parent_id: child, time_suspended: Date.now() })
      const since = yield* store.lastSeq(descendant)
      for (const [owner, helper] of [
        [parent, child],
        [child, descendant],
      ] as const) {
        yield* jobs.start({
          id: helper,
          type: "subagent",
          recovery: {
            kind: "subagent",
            parentSessionID: owner,
            childSessionID: helper,
            agent: "explore",
            description: helper,
            ...(helper === descendant ? { since } : {}),
          },
          run: Effect.never,
        })
        yield* jobs.background(helper)
      }
      // The follow-up queued for the descendant before the crash, not yet read.
      yield* seedInbox(database, descendant, ["steer"])
      const assistantMessageID = yield* seedShellCall(bus, child, "call-cut")
      const daemon = yield* daemonShells()
      const cut = yield* daemon.withShell("/project", (daemonShell) =>
        daemonShell.create({
          shell: "/bin/sh",
          command: "cut foreground",
          cwd: "/tmp",
          waited: true,
          toolCall: { sessionID: child, assistantMessageID, callID: "call-cut" },
        }),
      )
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const shell = yield* daemon.openShell("/project").pipe(Effect.provideService(Scope.Scope, scope))
      const drained: Session.ID[] = []
      const watched = yield* Deferred.make<void>()
      const earlyRead = yield* Deferred.make<void>()
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          sessionID === descendant
            ? Effect.gen(function* () {
                if (yield* Deferred.isDone(earlyRead)) return
                // Once the earlier-answer watcher exists: the descendant's answer, then the queued follow-up is read.
                yield* Deferred.await(watched)
                const reply = SessionMessage.ID.create()
                yield* bus.publish(SessionEvent.Step.Started, {
                  sessionID: descendant,
                  assistantMessageID: reply,
                  agent: Agent.ID.make("explore"),
                  model: { id: ID.make("fake-model"), providerID: Provider.ID.make("fake") },
                  started: 0,
                })
                yield* bus.publish(SessionEvent.Text.Started, { sessionID: descendant, assistantMessageID: reply, ordinal: 0 })
                yield* bus.publish(SessionEvent.Text.Ended, {
                  sessionID: descendant,
                  assistantMessageID: reply,
                  ordinal: 0,
                  text: "DESCENDANT-EARLY",
                })
                yield* bus.publish(SessionEvent.Step.Ended, {
                  sessionID: descendant,
                  assistantMessageID: reply,
                  finish: "stop",
                  cost: Money.USD.zero,
                  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                })
                yield* SessionInbox.promote(database.db, bus, descendant, "steer")
                yield* Deferred.succeed(earlyRead, undefined)
              })
            : Effect.sync(() => void drained.push(sessionID)),
        undefined,
        restarted,
        { ...shell, stop: (id, reason) => (id === cut.id ? Effect.die(new Error("foreground stop failed")) : shell.stop(id, reason)) },
      )
      const subagents = Context.get(context, SubagentJob.Service)
      const observe = subagents.observe
      Object.assign(subagents, {
        observe: ((recovery, accepted, options) =>
          observe(recovery, accepted, options).pipe(
            Effect.ensuring(recovery.childSessionID === descendant ? Deferred.succeed(watched, undefined) : Effect.void),
          )) satisfies typeof observe,
      })
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* Deferred.await(earlyRead).pipe(Effect.timeout("2 seconds"))
      const early = yield* SessionInbox.list(database.db, child).pipe(
        Effect.map((inbox) =>
          inbox.filter((item) => item.type === "synthetic" && item.payload.text.includes("DESCENDANT-EARLY")),
        ),
        Effect.repeat({ until: (items) => items.length > 0, schedule: Schedule.spaced("5 millis") }),
        Effect.timeout("2 seconds"),
      )
      expect(early).toHaveLength(1)
      expect(early[0]?.type === "synthetic" ? early[0].payload.text : "").toContain("Reply written before your follow-up")
      // Room for a wrong wake to reach the helper's first drain.
      yield* Effect.sleep("100 millis")
      yield* Context.get(context, SessionExecution.Service).awaitIdle(child).pipe(Effect.timeout("2 seconds"))
      expect((yield* shell.get(cut.id)).status).toBe("running")
      expect(drained).not.toContain(child)
    }),
  )

  // ACF: review B5 (third review). The same hold for the separate video consumer: a held helper's running video is
  // continued and saved, and its notice reaches the helper without waking it while the cut command runs.
  it.live("a recovered video's result reaches a held helper without waking it", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_held_video_parent")
      const child = Session.ID.make("ses_held_video_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, time_suspended: Date.now() })
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: { kind: "subagent", parentSessionID: parent, childSessionID: child, agent: "explore", description: "Held helper" },
        run: Effect.never,
      })
      yield* jobs.background(child)
      const videoID = VideoID.create()
      yield* jobs.start({
        id: videoID,
        type: "generate_video",
        recovery: { kind: "video", sessionID: child, path: "/work/held.mp4", videoID, environment: Environment.localID },
        run: Effect.never,
      })
      yield* jobs.background(videoID)
      const record = (yield* jobs.pendingBackground).find((row) => row.id === videoID)
      if (!record) return yield* Effect.die("missing video record")
      const assistantMessageID = yield* seedShellCall(bus, child, "call-cut")
      const daemon = yield* daemonShells()
      const cut = yield* daemon.withShell("/project", (daemonShell) =>
        daemonShell.create({
          shell: "/bin/sh",
          command: "cut foreground",
          cwd: "/tmp",
          waited: true,
          toolCall: { sessionID: child, assistantMessageID, callID: "call-cut" },
        }),
      )

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const shell = yield* daemon.openShell("/project").pipe(Effect.provideService(Scope.Scope, scope))
      const directory = (yield* tmpdirScoped("opencode-video-held-")).path
      const storage = yield* Layer.buildWithScope(
        AppNodeBuilder.build(LayerNode.group([BlobStore.node, FSUtil.node]), [
          Global.node.replace(Global.layerWith({ data: directory, config: directory })),
        ]),
        scope,
      )
      const blob = yield* Context.get(storage, BlobStore.Service).write(Stream.make(Uint8Array.of(7, 8, 9)))
      // The video finishes once the sweep is over.
      const finished = yield* Deferred.make<void>()
      const videos = VideoGeneration.Service.of({
        start: () => Effect.die("a recovered video must not be submitted again"),
        get: () => Effect.die("unused"),
        wait: (id) => Deferred.await(finished).pipe(Effect.as({ id, status: "completed", blobs: [blob] })),
        cancel: () => Effect.die("unused"),
      })
      const driver = Environment.makeMemoryDriver()
      const location = Layer.mergeAll(
        Layer.succeed(Environment.Service, Environment.make(Environment.localID, driver)),
        Layer.succeed(VideoGeneration.Service, videos),
        Layer.succeedContext(storage),
      )
      const drained: Session.ID[] = []
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)),
        undefined,
        restarted,
        { ...shell, stop: (id, reason) => (id === cut.id ? Effect.die(new Error("foreground stop failed")) : shell.stop(id, reason)) },
        location,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      expect(drained).not.toContain(child)
      yield* Deferred.succeed(finished, undefined)
      yield* Effect.gen(function* () {
        while ((yield* restarted.pendingBackground).some((row) => row.notificationID === record.notificationID))
          yield* Effect.sleep(5)
      }).pipe(Effect.timeout("2 seconds"))
      const texts = (yield* SessionInbox.list(database.db, child)).flatMap((item) =>
        item.type === "synthetic" ? [item.payload.text] : [],
      )
      expect(texts.filter((text) => text.includes("Saved video: /work/held.mp4"))).toHaveLength(1)
      expect((yield* Environment.makeFiles(driver).read("/work/held.mp4")).bytes).toEqual(Uint8Array.of(7, 8, 9))
      yield* Effect.sleep("100 millis")
      yield* Context.get(context, SessionExecution.Service).awaitIdle(child).pipe(Effect.timeout("2 seconds"))
      expect((yield* shell.get(cut.id)).status).toBe("running")
      expect(drained).not.toContain(child)
    }),
  )

  // ACF: review B5 (fourth review's repro, adapted from the reviewer's probe). The held helper's results wait in its
  // inbox. A continuation of it that is reserved but not yet admitted does not lift the hold: the reattached command's
  // result, arriving meanwhile, wakes nothing, and when that admission fails the hold stays and the result is queued
  // once. Without a continuation, the next boot cleans up first and then resumes the helper, which takes the queued
  // results in order, once.
  for (const scenario of ["rejected continuation", "safe next boot"] as const) {
    it.live(`a held helper's queued results: ${scenario}`, () =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const store = yield* SessionStore.Service
        const bus = yield* Bus.Service
        const jobs = yield* Job.Service
        const parent = Session.ID.make("ses_hold_parent")
        const child = Session.ID.make("ses_hold_child")
        const inner = Session.ID.make("ses_hold_inner")
        yield* seedSessions(database, [parent])
        yield* seedSessions(database, [child], { parent_id: parent, time_suspended: Date.now() })
        yield* seedSessions(database, [inner], { parent_id: child })
        const recovery = {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Held helper",
        } as const
        yield* jobs.start({ id: child, type: "subagent", recovery, run: Effect.never })
        yield* jobs.background(child)
        // A finished result of the helper's own subagent, still owed to it.
        const evidenceID = SessionMessage.ID.create()
        yield* jobs.recordSubagentReport({
          notificationID: evidenceID,
          status: "completed",
          output: "DESCENDANT-RESULT",
          recovery: { ...recovery, parentSessionID: child, childSessionID: inner, description: "Held helper's descendant" },
        })
        const message = yield* seedShellCall(bus, child, "hold-cut")
        const daemon = yield* daemonShells()
        const cut = yield* daemon.withShell("/project", (shell) =>
          shell.create({
            shell: "/bin/sh",
            command: "cut foreground",
            cwd: "/tmp",
            waited: true,
            toolCall: { sessionID: child, assistantMessageID: message, callID: "hold-cut" },
          }),
        )
        const independent = yield* daemon.withShell("/project", (shell) =>
          shell.create({ shell: "/bin/sh", command: "independent background", cwd: "/tmp" }),
        )
        yield* seedBackground(jobs, child, [{ id: independent.id, shellID: independent.id, command: "independent background" }])
        const marker = (yield* jobs.pendingBackground).find((row) => row.id === independent.id)
        if (!marker) return yield* Effect.die("missing independent record")
        const expected = [evidenceID, marker.notificationID]
        const queued = SessionInbox.list(database.db, child).pipe(
          Effect.map((rows) => rows.map((row) => row.id).filter((id) => expected.includes(id))),
        )
        const stored = store.messages({ sessionID: child, order: "asc" }).pipe(
          Effect.map((rows) => rows.filter((row) => row.type === "synthetic" && expected.includes(row.id)).map((row) => row.id)),
        )

        const sweep = (failing: boolean) =>
          Effect.gen(function* () {
            const scope = yield* Scope.make()
            yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
            const registry = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
            const shell = yield* daemon.openShell("/project").pipe(Effect.provideService(Scope.Scope, scope))
            const drained: { state: unknown; signalled: number; projected: readonly string[] }[] = []
            const seen = yield* Deferred.make<void>()
            const context = yield* buildExecution(
              scope,
              ({ sessionID, promotable }) =>
                sessionID === child
                  ? Effect.gen(function* () {
                      const state = yield* shellCallState(store, child)
                      const signalled = daemon.signals(1).length
                      // Core's own promotion into the transcript, as a real drain does.
                      yield* SessionInbox.promotion(database.db, bus, child, promotable ?? "input")
                      drained.push({ state, signalled, projected: yield* stored })
                      yield* Deferred.succeed(seen, undefined)
                    })
                  : Effect.void,
              undefined,
              registry,
              failing
                ? { ...shell, stop: (id, reason) => (id === cut.id ? Effect.die(new Error("foreground stop failed")) : shell.stop(id, reason)) }
                : shell,
            )
            yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
            return {
              scope,
              registry,
              shell,
              drained,
              seen,
              execution: Context.get(context, SessionExecution.Service),
              subagents: Context.get(context, SubagentJob.Service),
            }
          })
        const first = yield* sweep(true)
        expect(first.drained).toEqual([])
        expect(yield* queued).toEqual([evidenceID])

        const refuse = yield* Deferred.make<void>()
        yield* Effect.addFinalizer(() => Deferred.succeed(refuse, undefined))
        const attempt =
          scenario === "rejected continuation"
            ? yield* Effect.gen(function* () {
                const entered = yield* Deferred.make<void>()
                const result = yield* first.subagents
                  .launch({
                    recovery,
                    background: true,
                    admit: Deferred.succeed(entered, undefined).pipe(
                      Effect.andThen(Deferred.await(refuse)),
                      Effect.andThen(Effect.fail(new Error("not admitted"))),
                    ),
                  })
                  .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
                yield* Deferred.await(entered).pipe(Effect.timeout("2 seconds"))
                // Reserved, not admitted: the registry shows it running.
                expect((yield* first.registry.get(child))?.status).toBe("running")
                expect(yield* first.registry.admitted(child)).toBe(false)
                return result
              })
            : undefined

        // The independent command finishes; its result is delivered to the held helper.
        daemon.daemon.exit(2, 0)
        yield* Effect.gen(function* () {
          while ((yield* first.registry.pendingBackground).some((row) => row.notificationID === marker.notificationID))
            yield* Effect.sleep(5)
        }).pipe(Effect.timeout("2 seconds"))
        yield* Effect.sleep("100 millis")
        yield* first.execution.awaitIdle(child).pipe(Effect.timeout("2 seconds"))
        expect((yield* first.shell.get(cut.id)).status).toBe("running")
        expect(first.drained).toEqual([])

        if (attempt !== undefined) {
          yield* Deferred.succeed(refuse, undefined)
          expect((yield* Fiber.join(attempt))._tag).toBe("Failure")
          yield* Effect.sleep("50 millis")
          // The hold stays, and the result is queued once.
          expect([...(yield* queued), ...(yield* stored)].filter((id) => id === marker.notificationID)).toEqual([
            marker.notificationID,
          ])
          expect(first.drained).toEqual([])
          expect((yield* first.shell.get(cut.id)).status).toBe("running")
          return
        }

        expect(yield* queued).toEqual(expected)
        expect(yield* stored).toEqual([])
        expect((yield* claims(database))[child]).toBe(true)
        yield* Scope.close(first.scope, Exit.void)
        // The next boot, with no caller continuation: cleanup first, then the helper takes both results, once each.
        const later = yield* sweep(false)
        yield* Deferred.await(later.seen).pipe(Effect.timeout("2 seconds"))
        yield* later.execution.awaitIdle(child).pipe(Effect.timeout("2 seconds"))
        expect(later.drained).toHaveLength(1)
        expect(later.drained[0]?.state).toMatchObject({ status: "error", error: { type: "aborted" } })
        expect(later.drained[0]?.signalled).toBeGreaterThan(0)
        expect(later.drained[0]?.projected).toEqual(expected)
        expect(yield* queued).toEqual([])
        expect(yield* stored).toEqual(expected)
      }),
    )
  }

  // ACF: review B5 (fifth review's repro, adapted from the reviewer's probe). A claimed helper that no surviving run owns
  // is released after a restart, its foreground command stopped first. When that cleanup fails, the helper is held as a
  // recovered one is: its claim stays and no recovered result wakes it, so the independent command's result, arriving
  // after the sweep, waits in its inbox with the cut command still running. When the cleanup succeeds, the same result
  // is delivered and wakes it normally, and its first drain sees the command stopped and the call settled.
  for (const scenario of ["failed cleanup", "cleanup succeeds"] as const) {
    it.live(`a released helper's independent result after the sweep: ${scenario}`, () =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const store = yield* SessionStore.Service
        const bus = yield* Bus.Service
        const jobs = yield* Job.Service
        const parent = Session.ID.make("ses_released_hold_parent")
        const child = Session.ID.make("ses_released_hold_child")
        const inner = Session.ID.make("ses_released_hold_inner")
        yield* seedSessions(database, [parent])
        yield* seedSessions(database, [child], { parent_id: parent, time_suspended: Date.now() })
        yield* seedSessions(database, [inner], { parent_id: child })
        const recovery = {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Released helper",
        } as const
        // A finished result of the helper's own subagent, still owed to it. The helper itself has no recoverable Job.
        const evidenceID = SessionMessage.ID.create()
        yield* jobs.recordSubagentReport({
          notificationID: evidenceID,
          status: "completed",
          output: "DESCENDANT-RESULT",
          recovery: { ...recovery, parentSessionID: child, childSessionID: inner, description: "Released helper's descendant" },
        })
        const message = yield* seedShellCall(bus, child, "released-cut")
        const daemon = yield* daemonShells()
        const cut = yield* daemon.withShell("/project", (shell) =>
          shell.create({
            shell: "/bin/sh",
            command: "cut foreground",
            cwd: "/tmp",
            waited: true,
            toolCall: { sessionID: child, assistantMessageID: message, callID: "released-cut" },
          }),
        )
        const independent = yield* daemon.withShell("/project", (shell) =>
          shell.create({ shell: "/bin/sh", command: "independent background", cwd: "/tmp" }),
        )
        yield* seedBackground(jobs, child, [{ id: independent.id, shellID: independent.id, command: "independent background" }])
        const marker = (yield* jobs.pendingBackground).find((row) => row.id === independent.id)
        if (!marker) return yield* Effect.die("missing independent record")
        expect((yield* jobs.pendingBackground).find((row) => row.id === child)).toBeUndefined()
        const expected = [evidenceID, marker.notificationID]
        const queued = SessionInbox.list(database.db, child).pipe(
          Effect.map((rows) => rows.map((row) => row.id).filter((id) => expected.includes(id))),
        )
        const stored = store.messages({ sessionID: child, order: "asc" }).pipe(
          Effect.map((rows) => rows.filter((row) => row.type === "synthetic" && expected.includes(row.id)).map((row) => row.id)),
        )

        const failing = scenario === "failed cleanup"
        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        const registry = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
        const shell = yield* daemon.openShell("/project").pipe(Effect.provideService(Scope.Scope, scope))
        const drained: { state: unknown; signalled: number; projected: readonly string[] }[] = []
        const context = yield* buildExecution(
          scope,
          ({ sessionID, promotable }) =>
            sessionID === child
              ? Effect.gen(function* () {
                  const state = yield* shellCallState(store, child)
                  const signalled = daemon.signals(1).length
                  yield* SessionInbox.promotion(database.db, bus, child, promotable ?? "input")
                  drained.push({ state, signalled, projected: yield* stored })
                })
              : Effect.void,
          undefined,
          registry,
          failing
            ? { ...shell, stop: (id, reason) => (id === cut.id ? Effect.die(new Error("foreground stop failed")) : shell.stop(id, reason)) }
            : shell,
        )
        const execution = Context.get(context, SessionExecution.Service)
        yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
        expect(drained).toEqual([])
        expect(yield* queued).toEqual([evidenceID])
        expect(Boolean((yield* claims(database))[child])).toBe(failing)
        expect((yield* shell.get(independent.id)).status).toBe("running")

        // The independent command finishes after the sweep; its result is delivered once.
        daemon.daemon.exit(2, 0)
        yield* Effect.gen(function* () {
          while ((yield* registry.pendingBackground).some((row) => row.notificationID === marker.notificationID))
            yield* Effect.sleep(5)
        }).pipe(Effect.timeout("2 seconds"))
        yield* Effect.sleep("100 millis")
        yield* execution.awaitIdle(child).pipe(Effect.timeout("2 seconds"))
        expect([...(yield* queued), ...(yield* stored)].filter((id) => id === marker.notificationID)).toEqual([
          marker.notificationID,
        ])
        if (failing) {
          expect(drained).toEqual([])
          expect((yield* shell.get(cut.id)).status).toBe("running")
          expect(daemon.signals(1)).toHaveLength(0)
          expect(yield* queued).toEqual(expected)
          expect(Boolean((yield* claims(database))[child])).toBe(true)
          return
        }
        expect(drained).toHaveLength(1)
        expect(drained[0]?.state).toMatchObject({ status: "error", error: { type: "aborted" } })
        expect(drained[0]?.signalled).toBeGreaterThan(0)
        expect(drained[0]?.projected).toEqual(expected)
        expect(yield* queued).toEqual([])
      }),
    )
  }

  // ACF: review B5 (sixth review's repro, adapted from the reviewer's probe). Writing the `abandoned` mark of a held
  // helper's owed result fails, and its recovered descendant answers after the sweep, earlier or finally. The restart's
  // own hold still decides the wake: the answer is stored once in the helper's inbox as a stored notice, nothing drains
  // the helper, its cut command runs on unsignalled and its claim stays for the next boot. A recovered helper is held
  // because its stop fails; a released helper's cleanup ends at the failed write, before its stop. The control: with
  // the mark written and the helper's continuation admitted, the descendant's answer is ordinary input and the helper
  // takes it in its next drain.
  const markWriteHold = (input: {
    readonly owner: "recovered" | "released"
    readonly reply: "early" | "final"
    readonly write: "failed" | "persisted"
  }) =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const bus = yield* Bus.Service
      const jobs = yield* Job.Service
      const tag = `${input.owner}_${input.reply}_${input.write}`
      const caller = Session.ID.make(`ses_mark_caller_${tag}`)
      const child = Session.ID.make(`ses_mark_helper_${tag}`)
      const descendant = Session.ID.make(`ses_mark_descendant_${tag}`)
      yield* seedSessions(database, [caller])
      yield* seedSessions(database, [child], { parent_id: caller, time_suspended: Date.now() })
      yield* seedSessions(database, [descendant], { parent_id: child, time_suspended: Date.now() })
      const since = yield* store.lastSeq(descendant)
      const helper = {
        kind: "subagent",
        parentSessionID: caller,
        childSessionID: child,
        agent: "explore",
        description: "Held helper",
      } as const
      const register = (recovery: Extract<Job.Recovery, { kind: "subagent" }>) =>
        jobs
          .start({ id: recovery.childSessionID, type: "subagent", recovery, run: Effect.never })
          .pipe(Effect.andThen(jobs.background(recovery.childSessionID)))
      if (input.owner === "recovered") yield* register(helper)
      yield* register({
        kind: "subagent",
        parentSessionID: child,
        childSessionID: descendant,
        agent: "explore",
        description: "Held helper's descendant",
        since,
      })
      const owed = (yield* jobs.pendingBackground).find((row) => row.id === descendant)
      if (!owed) return yield* Effect.die("missing descendant record")
      expect(Boolean((yield* jobs.pendingBackground).find((row) => row.id === child))).toBe(input.owner === "recovered")
      // The follow-up queued for the descendant before the crash: reading it as it resumes sends its earlier answer.
      if (input.reply === "early") yield* seedInbox(database, descendant, ["steer"])
      const message = yield* seedShellCall(bus, child, "mark-cut")
      const daemon = yield* daemonShells()
      const cut = yield* daemon.withShell("/project", (daemonShell) =>
        daemonShell.create({
          shell: "/bin/sh",
          command: "cut foreground",
          cwd: "/tmp",
          waited: true,
          toolCall: { sessionID: child, assistantMessageID: message, callID: "mark-cut" },
        }),
      )
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const real = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const shell = yield* daemon.openShell("/project").pipe(Effect.provideService(Scope.Scope, scope))
      // Only the descendant's `abandoned` mark is written through the fault; the other registry operations are real.
      let marked = 0
      const registry: Job.Interface = {
        ...real,
        mark: (key, marks) =>
          "notificationID" in key && key.notificationID === owed.notificationID && marks.abandoned === true
            ? Effect.sync(() => void marked++).pipe(
                Effect.andThen(
                  input.write === "failed" ? Effect.die(new Error("abandoned mark write failed")) : real.mark(key, marks),
                ),
              )
            : real.mark(key, marks),
      }
      let stops = 0
      const watched = yield* Deferred.make<void>()
      const answered = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      const continuing = yield* Deferred.make<void>()
      const proceed = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() =>
        Deferred.succeed(finish, undefined).pipe(Effect.andThen(Deferred.succeed(proceed, undefined))),
      )
      const drained: { state: unknown; signalled: number }[] = []
      const context = yield* buildExecution(
        scope,
        ({ sessionID, promotable }) => {
          if (sessionID === descendant)
            return Effect.gen(function* () {
              if (yield* Deferred.isDone(answered)) return
              // Once its observer watches it: the earlier answer and the queued follow-up, or the final answer.
              yield* Deferred.await(watched)
              if (input.reply === "early") {
                const reply = SessionMessage.ID.create()
                yield* bus.publish(SessionEvent.Step.Started, {
                  sessionID: descendant,
                  assistantMessageID: reply,
                  agent: Agent.ID.make("explore"),
                  model: { id: ID.make("fake-model"), providerID: Provider.ID.make("fake") },
                  started: 0,
                })
                yield* bus.publish(SessionEvent.Text.Started, { sessionID: descendant, assistantMessageID: reply, ordinal: 0 })
                yield* bus.publish(SessionEvent.Text.Ended, {
                  sessionID: descendant,
                  assistantMessageID: reply,
                  ordinal: 0,
                  text: "DESCENDANT-EARLY",
                })
                yield* bus.publish(SessionEvent.Step.Ended, {
                  sessionID: descendant,
                  assistantMessageID: reply,
                  finish: "stop",
                  cost: Money.USD.zero,
                  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                })
                yield* SessionInbox.promote(database.db, bus, descendant, "steer")
              }
              yield* Deferred.succeed(answered, undefined)
              yield* Deferred.await(finish)
            })
          if (sessionID !== child) return Effect.void
          return Effect.gen(function* () {
            drained.push({ state: yield* shellCallState(store, child), signalled: daemon.signals(1).length })
            yield* SessionInbox.promotion(database.db, bus, child, promotable ?? "input")
            // The control's continuation keeps running until the descendant's answer has been delivered.
            if (input.write === "persisted" && drained.length === 1)
              yield* Deferred.succeed(continuing, undefined).pipe(Effect.andThen(Deferred.await(proceed)))
          })
        },
        undefined,
        registry,
        {
          ...shell,
          stop: (id, reason) =>
            id !== cut.id
              ? shell.stop(id, reason)
              : Effect.sync(() => void stops++).pipe(
                  Effect.andThen(
                    input.owner === "recovered" ? Effect.die(new Error("foreground stop failed")) : shell.stop(id, reason),
                  ),
                ),
        },
      )
      const subagents = Context.get(context, SubagentJob.Service)
      const observe = subagents.observe
      Object.assign(subagents, {
        observe: ((recovery, accepted, options) =>
          observe(recovery, accepted, options).pipe(
            Effect.ensuring(recovery.childSessionID === descendant ? Deferred.succeed(watched, undefined) : Effect.void),
          )) satisfies typeof observe,
      })
      const execution = Context.get(context, SessionExecution.Service)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* Deferred.await(answered).pipe(Effect.timeout("2 seconds"))
      expect(marked).toBe(1)
      expect(stops).toBe(input.owner === "released" && input.write === "failed" ? 0 : 1)
      expect(Boolean((yield* real.marks({ notificationID: owed.notificationID }))?.abandoned)).toBe(
        input.write === "persisted",
      )
      expect((yield* claims(database))[child]).toBe(true)
      expect(drained).toEqual([])
      expect(yield* real.admitted(child)).toBe(false)

      if (input.write === "persisted") {
        // The caller continues the helper; its run is admitted and stays running.
        yield* subagents.launch({ recovery: helper, background: true, admit: Effect.void })
        yield* Deferred.await(continuing).pipe(Effect.timeout("2 seconds"))
        expect(yield* real.admitted(child)).toBe(true)
      }
      const answer = (item: InboxInfo) =>
        item.type === "synthetic" &&
        (input.reply === "early" ? item.payload.text.includes("DESCENDANT-EARLY") : item.id === owed.notificationID)
      if (input.reply === "final") {
        yield* Deferred.succeed(finish, undefined)
        yield* Effect.gen(function* () {
          while ((yield* real.pendingBackground).some((row) => row.notificationID === owed.notificationID))
            yield* Effect.sleep(5)
        }).pipe(Effect.timeout("2 seconds"))
      }
      const delivered = yield* SessionInbox.list(database.db, child).pipe(
        Effect.map((inbox) => inbox.filter(answer)),
        Effect.repeat({ until: (items) => items.length > 0, schedule: Schedule.spaced("5 millis") }),
        Effect.timeout("2 seconds"),
      )
      expect(delivered).toHaveLength(1)
      const id = delivered[0]!.id
      const projected = store
        .messages({ sessionID: child, order: "asc" })
        .pipe(Effect.map((rows) => rows.filter((row) => row.id === id)))

      if (input.write === "failed") {
        // Room for a wrong wake to reach the helper's first drain.
        yield* Effect.sleep("100 millis")
        yield* execution.awaitIdle(child).pipe(Effect.timeout("2 seconds"))
        expect({
          drained,
          cut: (yield* shell.get(cut.id)).status,
          signalled: daemon.signals(1).length,
          claimed: (yield* claims(database))[child],
        }).toEqual({ drained: [], cut: "running", signalled: 0, claimed: true })
        // Queued once, as a stored notice, as the written mark would have made it.
        expect(SessionNotice.pending(delivered[0]!)).toBe(true)
        expect((yield* SessionInbox.list(database.db, child)).filter((item) => item.id === id)).toHaveLength(1)
        expect(yield* projected).toEqual([])
        return
      }
      // Ordinary input for the running continuation, taken in its next drain.
      expect(SessionNotice.pending(delivered[0]!)).toBe(false)
      yield* Deferred.succeed(proceed, undefined)
      yield* Effect.gen(function* () {
        while ((yield* projected).length === 0) yield* Effect.sleep(5)
      }).pipe(Effect.timeout("2 seconds"))
      yield* execution.awaitIdle(child).pipe(Effect.timeout("2 seconds"))
      expect(yield* projected).toHaveLength(1)
      expect(drained).toHaveLength(2)
      expect((yield* SessionInbox.list(database.db, child)).filter((item) => item.id === id)).toEqual([])
    })
  for (const owner of ["recovered", "released"] as const) {
    for (const reply of ["early", "final"] as const) {
      it.live(`a held helper's descendant ${reply} answer after a failed mark write: ${owner}`, () =>
        markWriteHold({ owner, reply, write: "failed" }),
      )
    }
  }
  it.live("a held helper's continuation takes its descendant's answer once the mark is written", () =>
    markWriteHold({ owner: "recovered", reply: "final", write: "persisted" }),
  )

  // ACF: review B5 (third review's repro). An independent background command of the held helper is reattached and runs
  // on; its result is delivered to the helper, but does not wake it while its cut foreground command still runs.
  it.live("a reattached command's result reaches a held helper without waking it", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const bus = yield* Bus.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_held_shell_parent")
      const child = Session.ID.make("ses_held_shell_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, time_suspended: Date.now() })
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: { kind: "subagent", parentSessionID: parent, childSessionID: child, agent: "explore", description: "Held helper" },
        run: Effect.never,
      })
      yield* jobs.background(child)
      const assistantMessageID = yield* seedShellCall(bus, child, "call-cut")
      const daemon = yield* daemonShells()
      const cut = yield* daemon.withShell("/project", (shell) =>
        shell.create({
          shell: "/bin/sh",
          command: "cut foreground",
          cwd: "/tmp",
          waited: true,
          toolCall: { sessionID: child, assistantMessageID, callID: "call-cut" },
        }),
      )
      const detached = yield* daemon.withShell("/project", (shell) =>
        shell.create({ shell: "/bin/sh", command: "independent background", cwd: "/tmp" }),
      )
      yield* seedBackground(jobs, child, [{ id: detached.id, shellID: detached.id, command: "independent background" }])
      const record = (yield* jobs.pendingBackground).find((row) => row.id === detached.id)
      if (!record) return yield* Effect.die("missing detached record")

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const shell = yield* daemon.openShell("/project").pipe(Effect.provideService(Scope.Scope, scope))
      const drained: Session.ID[] = []
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)),
        undefined,
        restarted,
        { ...shell, stop: (id, reason) => (id === cut.id ? Effect.die(new Error("foreground stop failed")) : shell.stop(id, reason)) },
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      expect((yield* restarted.get(detached.id))?.status).toBe("running")
      expect(yield* shellCallState(store, child)).toMatchObject({ status: "running" })
      expect((yield* claims(database))[child]).toBe(true)
      expect(drained).not.toContain(child)

      // The reattached command finishes after the sweep; its result is delivered and acknowledged.
      daemon.daemon.exit(2, 0)
      yield* Effect.gen(function* () {
        while ((yield* restarted.pendingBackground).some((row) => row.notificationID === record.notificationID))
          yield* Effect.sleep(5)
      }).pipe(Effect.timeout("2 seconds"))
      expect((yield* SessionInbox.list(database.db, child)).some((row) => row.id === record.notificationID)).toBe(true)
      yield* Effect.sleep("100 millis")
      yield* Context.get(context, SessionExecution.Service).awaitIdle(child).pipe(Effect.timeout("2 seconds"))
      expect((yield* shell.get(cut.id)).status).toBe("running")
      expect(drained).not.toContain(child)
    }),
  )

  // ACF: review B5. Results owed to a released child are marked before its claim is cleared. A crash at the marks
  // (here the marks fail) leaves the claim, so the next sweep still knows the owner: it marks the result, which is
  // delivered to the child once without waking it, and only then releases the claim.
  it.live("marks a released child's owed results before clearing its claim", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_owed_released_parent")
      const owner = Session.ID.make("ses_owed_released_owner")
      const descendant = Session.ID.make("ses_owed_released_descendant")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [owner], { parent_id: parent, time_suspended: Date.now() })
      yield* seedSessions(database, [descendant], { parent_id: owner })
      yield* jobs.start({
        id: descendant,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: owner,
          childSessionID: descendant,
          agent: "explore",
          description: "Owed descendant",
        },
        run: Effect.never,
      })
      yield* jobs.background(descendant)
      const sweep = (failing: boolean) =>
        Effect.gen(function* () {
          const scope = yield* Scope.make()
          const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
          const drained: Session.ID[] = []
          // The recovered descendant's run ends only when the test lets it.
          const finish = yield* Deferred.make<void>()
          const context = yield* buildExecution(
            scope,
            ({ sessionID }) =>
              sessionID === descendant ? Deferred.await(finish) : Effect.sync(() => void drained.push(sessionID)),
            undefined,
            failing ? { ...restarted, mark: () => Effect.die(new Error("crash at the marks")) } : restarted,
          )
          yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions.pipe(Effect.exit)
          return { scope, restarted, drained, finish }
        })

      // The marks fail: the claim must still be there (released before the marks, a crash here loses the owner).
      const one = yield* sweep(true)
      expect((yield* claims(database))[owner]).toBe(true)
      yield* Scope.close(one.scope, Exit.void)

      const two = yield* sweep(false)
      expect((yield* two.restarted.pendingBackground).filter((row) => row.id === descendant)).toMatchObject([
        { abandoned: true },
      ])
      expect((yield* claims(database))[owner]).toBe(false)
      // The descendant finishes: its result reaches the released owner as evidence and does not wake it.
      yield* Deferred.succeed(two.finish, undefined)
      yield* Effect.gen(function* () {
        while ((yield* SessionInbox.list(database.db, owner)).length === 0) yield* Effect.sleep(5)
      }).pipe(Effect.timeout("2 seconds"))
      yield* Effect.sleep("100 millis")
      expect(two.drained).not.toContain(owner)
      yield* Scope.close(two.scope, Exit.void)
    }),
  )

  // ACF: review B3. An attached command's recovered notice whose ID another item already holds keeps its record for
  // the next boot and never aborts the sweep; a healthy claim later in the same sweep still resumes.
  it.effect("retains an attached command's record when its notice admission conflicts", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const admission = yield* SessionInbox.Service
      const jobs = yield* Job.Service
      const sessions = yield* Session.Service
      const owner = Session.ID.make("ses_attached_conflict_owner")
      const healthy = Session.ID.make("ses_attached_conflict_healthy")
      yield* seedSessions(database, [owner])
      yield* seedSessions(database, [healthy], { time_suspended: Date.now() })
      yield* jobs.start({
        id: "sh_attached_conflict",
        type: "shell",
        recovery: {
          kind: "shell",
          sessionID: owner,
          shellID: "sh_attached_conflict",
          command: "attached work",
          attach: true,
        },
        run: Effect.succeed("done"),
      })
      yield* jobs.wait({ id: "sh_attached_conflict" })
      yield* jobs.background("sh_attached_conflict")
      const marker = (yield* jobs.pendingBackground)[0]
      if (!marker) return yield* Effect.die("background record missing")
      yield* admission.admit({
        id: marker.notificationID,
        sessionID: owner,
        item: { type: "user", payload: { text: "User input" }, delivery: "steer" },
      })

      const warnings: string[] = []
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(String(message))
      })
      const drained: Session.ID[] = []
      const healthyDrained = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID }) =>
        Effect.sync(() => void drained.push(sessionID)).pipe(
          Effect.andThen(sessionID === healthy ? Deferred.succeed(healthyDrained, undefined) : Effect.void),
        ),
      )
      const exit = yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions.pipe(
        Effect.provide(Logger.layer([logger])),
        Effect.exit,
      )
      expect(Exit.isSuccess(exit)).toBe(true)
      yield* Deferred.await(healthyDrained)
      expect(drained).toEqual([healthy])
      expect(warnings.join("\n")).toContain("Failed to admit recovered shell notification due to ID conflict")
      expect((yield* jobs.pendingBackground).map((record) => record.notificationID)).toEqual([marker.notificationID])
      expect(yield* sessions.inbox(owner)).toMatchObject([{ type: "user", payload: { text: "User input" } }])
    }),
  )

  it.effect("preserves locally running background work", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_background_existing_parent")
      yield* seedSessions(database, [parent])
      yield* seedBackground(jobs, parent, [{ id: "call-running-shell", shellID: "sh_running", command: "sleep 60" }])

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () => Effect.void)
      const restart = Context.get(context, SessionRestart.Service)
      yield* restart.resumeSuspendedSessions

      expect((yield* store.context(parent)).filter((message) => message.type === "synthetic")).toEqual([])
      expect(yield* jobs.get("call-running-shell")).toMatchObject({ status: "running" })
      expect(yield* jobs.pendingBackground).toHaveLength(1)
    }),
  )

  it.effect("wakes the owner for a silent shell failure persisted before its completion notification", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const sessionID = Session.ID.make("ses_background_completed_shell")
      yield* seedSessions(database, [sessionID])
      const complete = yield* Deferred.make<string>()
      yield* jobs.start({
        id: "call-completed-shell",
        type: "shell",
        recovery: {
          kind: "shell",
          sessionID,
          shellID: "sh_completed",
          command: "exit 7",
        },
        run: Deferred.await(complete),
      })
      yield* jobs.background("call-completed-shell")
      yield* Deferred.succeed(complete, "Exited with code 7")
      yield* jobs.wait({ id: "call-completed-shell" })

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const drained: Session.ID[] = []
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)),
        undefined,
        restarted,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* Context.get(context, SessionExecution.Service).awaitIdle(sessionID)

      expect(drained).toEqual([])
      const inbox = yield* SessionInbox.list(database.db, sessionID)
      expect(inbox).toMatchObject([
        {
          type: "synthetic",
          payload: {
            text: '<background-result kind="shell" id="call-completed-shell" state="completed" command="exit 7">\nExited with code 7\n</background-result>',
          },
        },
      ])
      expect(inbox[0]).toHaveProperty("payload.metadata", {
        source: "shell",
        jobID: "call-completed-shell",
        shellID: "sh_completed",
        state: "completed",
      })
      expect(yield* restarted.pendingBackground).toEqual([])
    }),
  )

  it.effect("delivers an image outcome persisted before its notification, and cancels one still running", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const sessionID = Session.ID.make("ses_background_image")
      yield* seedSessions(database, [sessionID])
      const recovery = (path: string) => ({ kind: "image" as const, sessionID, path, model: "test/painter" })
      yield* jobs.start({
        id: "image_done",
        type: "generate_image",
        recovery: recovery("/tmp/done.png"),
        run: Effect.succeed("Image request finished. Saved image: /tmp/done.png (test/painter)."),
      })
      yield* jobs.background("image_done")
      yield* jobs.wait({ id: "image_done" })
      yield* jobs.start({
        id: "image_running",
        type: "generate_image",
        recovery: recovery("/tmp/running.png"),
        run: Effect.never,
      })
      yield* jobs.background("image_running")

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(scope, () => Effect.void, undefined, restarted)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      const inbox = yield* SessionInbox.list(database.db, sessionID)
      expect(inbox.map((item) => (item.type === "synthetic" ? item.payload.text : undefined)).toSorted()).toEqual([
        '<background-result kind="image" id="image_done" state="completed">\nImage request finished. Saved image: /tmp/done.png (test/painter).\n</background-result>',
        '<background-result kind="image" id="image_running" state="cancelled">\nImage request for /tmp/running.png was cancelled because the server restarted.\n</background-result>',
      ])
      expect(yield* restarted.pendingBackground).toEqual([])
    }),
  )

  // M0: native images join the record union without becoming ACF attached debt, and local running work stays untouched.
  it.effect("leaves locally running tool work alone and never counts an image as owed to its session", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const sessionID = Session.ID.make("ses_background_image_local")
      yield* seedSessions(database, [sessionID])
      yield* jobs.start({
        id: "image_local",
        type: "experimental_image_generate",
        recovery: { kind: "image", sessionID, path: "/tmp/local.png", model: "test/painter" },
        run: Effect.never,
      })
      yield* jobs.background("image_local")
      yield* jobs.start({
        id: "shell_attached",
        type: "shell",
        recovery: { kind: "shell", sessionID, shellID: "sh_attached", command: "sleep 60", attach: true },
        run: Effect.never,
      })
      yield* jobs.background("shell_attached")
      // Only the explicitly attached command is owed to its session (CP-ocp-083); the image is not.
      expect((yield* AttachedReturn.outstanding(jobs, database.db, sessionID)).map((record) => record.id)).toEqual([
        "shell_attached",
      ])

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () => Effect.void)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      expect(yield* SessionInbox.list(database.db, sessionID)).toEqual([])
      expect((yield* jobs.pendingBackground).map((record) => record.id).toSorted()).toEqual([
        "image_local",
        "shell_attached",
      ])
      yield* jobs.cancelSession(sessionID)
    }),
  )

  // ACF (review B5): the record names the environment its path was checked in (here the local one, as the session's).
  it.live("waits again for a running video after a restart, then saves it and delivers the notice", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const sessionID = Session.ID.make("ses_background_video")
      yield* seedSessions(database, [sessionID])
      const videoID = VideoID.create()
      yield* jobs.start({
        id: videoID,
        type: "generate_video",
        recovery: { kind: "video", sessionID, path: "/tmp/running.mp4", videoID, environment: Environment.localID },
        run: Effect.never,
      })
      yield* jobs.background(videoID)

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const directory = (yield* tmpdirScoped("opencode-video-restart-")).path
      const storage = yield* Layer.buildWithScope(
        AppNodeBuilder.build(LayerNode.group([BlobStore.node, FSUtil.node]), [
          Global.node.replace(Global.layerWith({ data: directory, config: directory })),
        ]),
        scope,
      )
      const blob = yield* Context.get(storage, BlobStore.Service).write(Stream.make(Uint8Array.of(1, 2, 3)))
      // The video service resumed polling on its own; the tool's recovery only waits on the video ID.
      const waited: VideoID[] = []
      const videos = VideoGeneration.Service.of({
        start: () => Effect.die("a recovered video must not be submitted again"),
        get: () => Effect.die("unused"),
        wait: (id) => Effect.sync(() => waited.push(id)).pipe(Effect.as({ id, status: "completed", blobs: [blob] })),
        cancel: () => Effect.die("unused"),
      })
      const driver = Environment.makeMemoryDriver()
      const files = Environment.makeFiles(driver)
      const location = Layer.mergeAll(
        Layer.succeed(Environment.Service, Environment.make(Environment.localID, driver)),
        Layer.succeed(VideoGeneration.Service, videos),
        Layer.succeedContext(storage),
      )
      const context = yield* buildExecution(scope, () => Effect.void, undefined, restarted, undefined, location)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      yield* restarted.wait({ id: videoID })
      const texts = yield* SessionInbox.list(database.db, sessionID).pipe(
        Effect.map((inbox) => inbox.map((item) => (item.type === "synthetic" ? item.payload.text : ""))),
        Effect.repeat({ until: (texts) => texts.length === 1, schedule: Schedule.spaced("5 millis") }),
        Effect.timeout("10 seconds"),
      )
      expect(texts).toEqual([
        `<background-result kind="video" id="${videoID}" state="completed">\nVideo request finished. Saved video: /tmp/running.mp4.\n</background-result>`,
      ])
      expect(waited).toEqual([videoID])
      expect((yield* files.read("/tmp/running.mp4")).bytes).toEqual(Uint8Array.of(1, 2, 3))
    }),
  )

  // ACF (review B5): a restart writes a video only through the environment its path was checked in at submission, at
  // that path. Two in-memory file drivers hold the same path: the session's placement is unchanged (the record's
  // environment is the session's, so the video is saved there), or it moved (the session's files are now in another
  // environment, so nothing is written anywhere and the caller is told). A record that names no environment is refused
  // too: video jobs are new in this merge, so no older ACF record lacks it legitimately.
  for (const placement of ["unchanged", "moved", "unnamed"] as const) {
    it.live(`a running video recovered with ${placement} placement ${placement === "unchanged" ? "is saved through its environment" : "is refused with a notice and written nowhere"}`, () =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const jobs = yield* Job.Service
        const sessionID = Session.ID.make(`ses_video_${placement}`)
        yield* seedSessions(database, [sessionID])
        const videoID = VideoID.create()
        const path = "/work/clip.mp4"
        const submitted = Environment.ID.make("env_submitted")
        yield* jobs.start({
          id: videoID,
          type: "generate_video",
          recovery: {
            kind: "video",
            sessionID,
            path,
            videoID,
            ...(placement === "unnamed" ? {} : { environment: submitted }),
          },
          run: Effect.never,
        })
        yield* jobs.background(videoID)

        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
        const directory = (yield* tmpdirScoped("opencode-video-placement-")).path
        const storage = yield* Layer.buildWithScope(
          AppNodeBuilder.build(LayerNode.group([BlobStore.node, FSUtil.node]), [
            Global.node.replace(Global.layerWith({ data: directory, config: directory })),
          ]),
          scope,
        )
        const blob = yield* Context.get(storage, BlobStore.Service).write(Stream.make(Uint8Array.of(4, 5, 6)))
        const waited: VideoID[] = []
        const videos = VideoGeneration.Service.of({
          start: () => Effect.die("a recovered video must not be submitted again"),
          get: () => Effect.die("unused"),
          wait: (id) => Effect.sync(() => waited.push(id)).pipe(Effect.as({ id, status: "completed", blobs: [blob] })),
          cancel: () => Effect.die("unused"),
        })
        // The environment the path was checked in, and another one holding the same path.
        const original = Environment.makeMemoryDriver()
        const other = Environment.makeMemoryDriver()
        const current =
          placement === "moved"
            ? Environment.make(Environment.ID.make("env_moved"), other)
            : Environment.make(submitted, original)
        const location = Layer.mergeAll(
          Layer.succeed(Environment.Service, current),
          Layer.succeed(VideoGeneration.Service, videos),
          Layer.succeedContext(storage),
        )
        const context = yield* buildExecution(scope, () => Effect.void, undefined, restarted, undefined, location)
        yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
        if (placement === "unchanged") yield* restarted.wait({ id: videoID })

        const texts = yield* SessionInbox.list(database.db, sessionID).pipe(
          Effect.map((inbox) => inbox.map((item) => (item.type === "synthetic" ? item.payload.text : ""))),
          Effect.repeat({ until: (texts) => texts.length === 1, schedule: Schedule.spaced("5 millis") }),
          Effect.timeout("10 seconds"),
        )
        const exists = (driver: Environment.MemoryDriver) =>
          Environment.makeFiles(driver)
            .read(path)
            .pipe(
              Effect.as(true),
              Effect.catch(() => Effect.succeed(false)),
            )
        if (placement === "unchanged") {
          expect(texts).toEqual([
            `<background-result kind="video" id="${videoID}" state="completed">\nVideo request finished. Saved video: ${path}.\n</background-result>`,
          ])
          expect(waited).toEqual([videoID])
          expect((yield* Environment.makeFiles(original).read(path)).bytes).toEqual(Uint8Array.of(4, 5, 6))
          expect(yield* exists(other)).toBe(false)
          return
        }
        const reason =
          placement === "moved"
            ? "the session's files are now in another environment than the one its path was checked in"
            : "its record does not name the environment its path was checked in"
        expect(texts).toEqual([
          `<background-result kind="video" id="${videoID}" state="cancelled">\nVideo request for ${path} couldn't be saved after the server restarted: ${reason}.\n</background-result>`,
        ])
        expect(waited).toEqual([])
        expect(yield* exists(original)).toBe(false)
        expect(yield* exists(other)).toBe(false)
        expect(yield* restarted.pendingBackground).toEqual([])
      }),
    )
  }

  for (const delivered of [false, true]) {
    it.effect(`does not duplicate a shell notification already ${delivered ? "delivered" : "admitted"}`, () =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const bus = yield* Bus.Service
        const jobs = yield* Job.Service
        const sessions = yield* Session.Service
        const sessionID = Session.ID.make("ses_shell_notification_retry")
        yield* seedSessions(database, [sessionID])
        yield* seedBackground(jobs, sessionID, [
          { id: "call-shell-notified", shellID: "sh_notified", command: "echo done" },
        ])
        const background = (yield* jobs.pendingBackground)[0]
        if (!background) return yield* Effect.die("background record missing")
        yield* sessions.synthetic({
          id: background.notificationID,
          sessionID,
          text: "Command already completed",
          metadata: { source: "shell", shellID: "sh_notified", state: "completed" },
          resume: false,
        })
        if (delivered) yield* SessionInbox.promote(database.db, bus, sessionID, "steer")

        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
        const context = yield* buildExecution(scope, () => Effect.void, undefined, restarted)
        yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

        expect(yield* restarted.pendingBackground).toEqual([])
        expect(yield* SessionInbox.list(database.db, sessionID)).toHaveLength(delivered ? 0 : 1)
        yield* SessionInbox.promote(database.db, bus, sessionID, "steer")
        const messages = (yield* sessions.messages({ sessionID })).filter((message) => message.type !== "idle")
        expect(messages).toMatchObject([
          {
            id: background.notificationID,
            type: "synthetic",
            text: "Command already completed",
            metadata: { state: "completed" },
          },
        ])
      }),
    )
  }

  it.effect("acknowledges recovery markers when their owning session is deleted", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const sessionID = Session.ID.make("ses_background_deleted")
      yield* seedSessions(database, [sessionID])
      yield* seedBackground(jobs, sessionID, [{ id: "call-deleted-shell", shellID: "sh_deleted", command: "sleep 60" }])
      yield* database.db.delete(SessionTable).where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie)

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(scope, () => Effect.void, undefined, restarted)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      expect(yield* restarted.pendingBackground).toEqual([])
    }),
  )

  it.effect("delivers cancellation at the resumed parent's next step", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const store = yield* SessionStore.Service
      const bus = yield* Bus.Service
      const parent = Session.ID.make("ses_background_claimed_parent")
      yield* seedSessions(database, [parent], { time_suspended: Date.now() })
      yield* seedBackground(jobs, parent, [{ id: "call-claimed-shell", shellID: "sh_claimed", command: "sleep 60" }])

      const observed = yield* Deferred.make<string[]>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          SessionInbox.promote(database.db, bus, sessionID, "steer").pipe(
            Effect.andThen(store.context(sessionID)),
            Effect.orDie,
            Effect.flatMap((messages) =>
              Deferred.succeed(
                observed,
                messages.filter((message) => message.type === "synthetic").map((message) => message.text),
              ),
            ),
            Effect.asVoid,
          ),
        undefined,
        restarted,
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      expect(yield* Deferred.await(observed)).toEqual([
        "The server restarted while you were working. Continue from where you left off without repeating completed work.",
        expect.stringContaining("Command cancelled because the server restarted"),
      ])
      yield* execution.awaitIdle(parent)
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
      expect((yield* claims(database))[parent]).toBe(false)
    }),
  )

  it.effect("does not bypass a claimed owner's restart budget for a shell notice", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const sessionID = Session.ID.make("ses_shell_recovery_exhausted")
      yield* seedSessions(database, [sessionID], { time_suspended: Date.now(), resume_attempts: 2 })
      yield* seedBackground(jobs, sessionID, [
        { id: "call-exhausted-shell", shellID: "sh_exhausted", command: "sleep 60" },
      ])

      const drained: Session.ID[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Scope.provide(scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)),
        { maxAttempts: 2 },
        restarted,
      )
      const restart = Context.get(context, SessionRestart.Service)
      const execution = Context.get(context, SessionExecution.Service)
      yield* restart.resumeSuspendedSessions
      yield* execution.awaitIdle(sessionID)

      expect(drained).toEqual([])
      expect(yield* claims(database)).toEqual({ [sessionID]: false })
      expect(yield* attempts(database, sessionID)).toBe(0)
      expect(yield* SessionInbox.list(database.db, sessionID)).toMatchObject([
        { payload: { metadata: { source: "shell", state: "cancelled" } } },
      ])
      expect(yield* restarted.pendingBackground).toEqual([])
      yield* restart.resumeSuspendedSessions
      expect(drained).toEqual([])
    }),
  )

  for (const shellFirst of [false, true]) {
  // CP-ocp-065 C-4 (T-6): a transient admission failure is retried; exhausted retries mark the record evidence and
  // exhausted, and a later replay admits it as a stored notice that never wakes the parent.
  for (const failures of [1, Number.POSITIVE_INFINITY])
    it.live(`C-4: delivery with ${failures === 1 ? "one transient failure" : "exhausted retries"}`, () =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const jobs = yield* Job.Service
        const sessions = yield* Session.Service
        const parent = Session.ID.make(`ses_c4_parent_${failures === 1 ? "one" : "all"}`)
        const child = Session.ID.make(`ses_c4_child_${failures === 1 ? "one" : "all"}`)
        yield* seedSessions(database, [parent])
        yield* seedSessions(database, [child], { parent_id: parent })
        yield* jobs.start({
          id: child,
          type: "subagent",
          recovery: { kind: "subagent", parentSessionID: parent, childSessionID: child, agent: "explore", description: "C-4" },
          run: Effect.succeed("C-4 result"),
        })
        yield* jobs.wait({ id: child })
        yield* jobs.background(child)
        let attempts = 0
        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        const context = yield* buildExecution(scope, () => Effect.void, undefined, undefined, undefined, undefined, (admit) =>
          Effect.suspend(() => (attempts++ < failures ? Effect.die(new Error("SQLITE_BUSY")) : admit)),
        )
        yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
        const inbox = yield* sessions.inbox(parent)
        if (failures === 1) {
          expect(attempts).toBe(2)
          expect(inbox).toHaveLength(1)
          expect(yield* jobs.pendingBackground).toEqual([])
          return
        }
        expect(attempts).toBe(4)
        expect(inbox).toHaveLength(0)
        expect(yield* jobs.pendingBackground).toMatchObject([{ evidence: true, exhausted: true }])
        // Replay after restart: admitted passively as evidence, then acknowledged.
        const replay = yield* buildExecution(scope, () => Effect.die("an evidence notice must not wake the parent"))
        yield* Context.get(replay, SessionRestart.Service).resumeSuspendedSessions
        const replayed = yield* sessions.inbox(parent)
        expect(replayed).toHaveLength(1)
        expect(replayed[0]).toMatchObject({ type: "synthetic", payload: { metadata: { stored_notice: { producer: "subagent" } } } })
        expect(yield* jobs.pendingBackground).toEqual([])
      }),
    )

  for (const resumeAttempts of [1, 2]) {
      it.effect(
        `recovers a child's shell ${shellFirst ? "before" : "after"} its job record without bypassing attempt ${resumeAttempts + 1}`,
        () =>
          Effect.gen(function* () {
            const database = yield* Database.Service
            const jobs = yield* Job.Service
            const bus = yield* Bus.Service
            const store = yield* SessionStore.Service
            const parent = Session.ID.make("ses_shell_child_parent")
            const child = Session.ID.make("ses_shell_child")
            yield* seedSessions(database, [parent])
            yield* seedSessions(database, [child], {
              parent_id: parent,
              time_suspended: Date.now(),
              resume_attempts: resumeAttempts,
            })
            const shell = seedBackground(jobs, child, [
              { id: "call-child-shell", shellID: "sh_child", command: "sleep 60" },
            ])
            if (shellFirst) yield* shell
            yield* jobs.start({
              id: child,
              type: "subagent",
              recovery: {
                kind: "subagent",
                parentSessionID: parent,
                childSessionID: child,
                agent: "explore",
                description: "Inspect recovery",
              },
              run: Effect.never,
            })
            yield* jobs.background(child)
            if (!shellFirst) yield* shell
            expect((yield* jobs.pendingBackground).map((job) => job.recovery.kind)).toEqual(
              shellFirst ? ["shell", "subagent"] : ["subagent", "shell"],
            )

            const observed = yield* Deferred.make<{ attempts: number | undefined; notices: string[] }>()
            const release = yield* Deferred.make<void>()
            const parentWoken = yield* Deferred.make<void>()
            const drained: Session.ID[] = []
            const scope = yield* Scope.make()
            yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
            const restarted = yield* Job.make.pipe(Scope.provide(scope))
            const context = yield* buildExecution(
              scope,
              ({ sessionID }) =>
                Effect.gen(function* () {
                  drained.push(sessionID)
                  yield* SessionInbox.promote(database.db, bus, sessionID, "steer")
                  if (sessionID === parent) {
                    yield* Deferred.succeed(parentWoken, undefined)
                    return
                  }
                  yield* Deferred.succeed(observed, {
                    attempts: yield* attempts(database, sessionID),
                    notices: (yield* store.context(sessionID))
                      .filter((message) => message.type === "synthetic")
                      .map((message) => message.text),
                  })
                  yield* Deferred.await(release)
                }),
              { maxAttempts: 2 },
              restarted,
            )
            const restart = Context.get(context, SessionRestart.Service)
            const execution = Context.get(context, SessionExecution.Service)
            yield* restart.resumeSuspendedSessions

            if (resumeAttempts < 2) {
              expect(yield* Deferred.await(observed)).toEqual({
                attempts: 2,
                notices: [
                  expect.stringContaining("The server restarted while you were working"),
                  expect.stringContaining("Command cancelled because the server restarted"),
                ],
              })
              expect(drained).toEqual([child])
              expect(yield* execution.active).not.toContain(parent)
              expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
            }
            yield* Deferred.succeed(release, undefined)
            yield* Deferred.await(parentWoken)
            yield* Effect.forEach([parent, child], execution.awaitIdle, { discard: true })
            expect(drained).toEqual(resumeAttempts < 2 ? [child, parent] : [parent])
            expect((yield* store.context(parent)).filter((message) => message.type === "synthetic")).toMatchObject([
              { metadata: { source: "subagent", childID: child, state: resumeAttempts < 2 ? "completed" : "error" } },
            ])
            expect(yield* claims(database)).toEqual({ [parent]: false, [child]: false })
            expect(yield* attempts(database, child)).toBe(0)
            expect(yield* restarted.pendingBackground).toEqual([])

            yield* restart.resumeSuspendedSessions
            expect(drained).toHaveLength(resumeAttempts < 2 ? 2 : 1)
          }),
      )
    }
  }

  it.effect("resumes a background subagent and notifies its parent exactly once", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_subagent_recovery_parent")
      const child = Session.ID.make("ses_subagent_recovery_child")
      const unrelated = Session.ID.make("ses_subagent_unrelated_child")
      yield* seedSessions(database, [parent], { time_suspended: Date.now(), resume_attempts: 1 })
      yield* seedSessions(database, [child], { parent_id: parent, time_suspended: Date.now() })
      yield* seedSessions(database, [unrelated], { parent_id: parent })
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Inspect recovery",
        },
        run: Effect.never,
      })
      yield* jobs.background(child)

      const resumed = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const parentResumed = yield* Deferred.make<void>()
      const parentWoken = yield* Deferred.make<void>()
      const drained: Session.ID[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          Effect.gen(function* () {
            drained.push(sessionID)
            if (sessionID === child) {
              yield* Deferred.succeed(resumed, undefined)
              yield* Deferred.await(release)
              return
            }
            yield* Deferred.succeed(
              drained.filter((id) => id === parent).length === 1 ? parentResumed : parentWoken,
              undefined,
            )
          }),
        undefined,
        restarted,
      )
      const restart = Context.get(context, SessionRestart.Service)
      const execution = Context.get(context, SessionExecution.Service)
      yield* restart.resumeSuspendedSessions
      yield* Deferred.await(resumed)
      yield* Deferred.await(parentResumed)
      yield* execution.awaitIdle(parent)

      yield* restart.resumeSuspendedSessions
      expect(drained.toSorted()).toEqual([child, parent].toSorted())
      expect(yield* claims(database)).toEqual({ [parent]: false, [child]: true, [unrelated]: false })
      expect(yield* attempts(database, child)).toBe(1)
      expect(yield* restarted.get(child)).toMatchObject({ status: "running" })

      yield* Deferred.succeed(release, undefined)
      yield* Deferred.await(parentWoken)
      expect(drained.filter((id) => id === child)).toHaveLength(1)
      expect(drained.filter((id) => id === parent)).toHaveLength(2)
      expect(yield* SessionInbox.list(database.db, parent)).toMatchObject([
        {
          payload: {
            description: "Inspect recovery",
            metadata: { source: "subagent", childID: child, agent: "explore", state: "completed" },
          },
        },
      ])
      expect(yield* restarted.pendingBackground).toEqual([])
      yield* restart.resumeSuspendedSessions
      expect(yield* SessionInbox.list(database.db, parent)).toHaveLength(1)
    }),
  )

  it.effect("delivers a subagent result persisted before restart without rerunning the child", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_subagent_completed_parent")
      const child = Session.ID.make("ses_subagent_completed_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })
      const complete = yield* Deferred.make<string>()
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Completed inspection",
        },
        run: Deferred.await(complete),
      })
      yield* jobs.background(child)
      const output = "Example from the docs:\n\nBackground work still running:\n- shell (sh_1): bun test"
      yield* Deferred.succeed(complete, output)
      yield* jobs.wait({ id: child })

      const parentWoken = yield* Deferred.make<void>()
      const drained: Session.ID[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          Effect.sync(() => void drained.push(sessionID)).pipe(
            Effect.andThen(Deferred.succeed(parentWoken, undefined)),
          ),
        undefined,
        restarted,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* Deferred.await(parentWoken)

      expect(drained).toEqual([parent])
      // ACF: V2-17. The replay takes ACF's `<subagent>` notice; the body, metadata and no-rerun checks are upstream's.
      // The body quotes "Background work still running" literally: an ACF final, not an interim report (no
      // `outstanding` on its record).
      expect(yield* SessionInbox.list(database.db, parent)).toMatchObject([
        {
          payload: {
            text: `<subagent sessionID="${child}" state="completed" description="Completed inspection">\n${output}\n</subagent>`,
            metadata: { state: "completed" },
          },
        },
      ])
      expect(yield* restarted.pendingBackground).toEqual([])
    }),
  )

  // ACF: V2-17. Upstream replays its per-idle report row; only that unwired writer stamps `outstanding`, so a row with
  // work still listed is an interim report from a home that ran it. ACF retires it at boot: replaying it as the helper's
  // result would hand the caller a progress note as a finished answer (the test above is the genuine-final control).
  it.effect("retires an upstream interim report row at boot without delivering it or waking the parent", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_outbox_parent")
      const child = Session.ID.make("ses_outbox_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })
      yield* jobs.recordSubagentReport({
        notificationID: SessionMessage.ID.create(),
        status: "completed",
        output: "Started tests",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Outbox inspection",
          outstanding: [{ kind: "shell", sessionID: child, shellID: "sh_1", command: "bun test" }],
        },
      })

      const drained: Session.ID[] = []
      const warnings: string[] = []
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(String(message))
      })
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)),
        undefined,
        restarted,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions.pipe(
        Effect.provide(Logger.layer([logger])),
      )
      yield* Context.get(context, SessionExecution.Service).awaitIdle(parent)

      expect(drained).toEqual([])
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
      expect(warnings.join("\n")).toContain("Retired an upstream interim subagent report at restart")
      expect(yield* restarted.pendingBackground).toEqual([])
    }),
  )

  // ACF: V2-17. The retirement's confusable control: upstream writes `outstanding` on error rows too, but renders them
  // as the run's failure (`state="error"`), not as progress. Such a row is a real outcome and replays to the caller.
  it.effect("replays an upstream error report row with work listed as the helper's failure", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_outbox_error_parent")
      const child = Session.ID.make("ses_outbox_error_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })
      yield* jobs.recordSubagentReport({
        notificationID: SessionMessage.ID.create(),
        status: "error",
        error: "Child run failed: provider refused",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Outbox failure",
          outstanding: [{ kind: "shell", sessionID: child, shellID: "sh_1", command: "bun test" }],
        },
      })

      const parentWoken = yield* Deferred.make<void>()
      const drained: Session.ID[] = []
      const warnings: string[] = []
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(String(message))
      })
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          Effect.sync(() => void drained.push(sessionID)).pipe(
            Effect.andThen(Deferred.succeed(parentWoken, undefined)),
          ),
        undefined,
        restarted,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions.pipe(
        Effect.provide(Logger.layer([logger])),
      )
      yield* Deferred.await(parentWoken)

      expect(drained).toEqual([parent])
      const inbox = yield* SessionInbox.list(database.db, parent)
      expect(inbox).toHaveLength(1)
      const text = String((inbox[0]?.payload as { text?: unknown } | undefined)?.text)
      expect(text).toContain(`<subagent sessionID="${child}" state="error"`)
      expect(text).toContain("Child run failed: provider refused")
      expect(warnings.join("\n")).not.toContain("Retired an upstream interim subagent report at restart")
      expect(yield* restarted.pendingBackground).toEqual([])
    }),
  )

  it.effect("wakes the parent of an admitted report if the restart sweep fails afterward", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const bus = yield* Bus.Service
      const parent = Session.ID.make("ses_failed_sweep_parent")
      const child = Session.ID.make("ses_failed_sweep_child")
      const root = Session.ID.make("ses_failed_sweep_root")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })
      yield* seedSessions(database, [root], { time_suspended: Date.now() })
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Inspect",
        },
        background: true,
        run: Effect.succeed("Recovered result"),
      })
      yield* jobs.wait({ id: child })

      // The completed report is admitted before recovery publishes the unrelated root's restart notice.
      const failure = new Error("failed to project restart notice")
      yield* bus.project(SessionEvent.Synthetic, () => Effect.die(failure))
      const scope = yield* Scope.fork(yield* Effect.scope)
      const drained: Session.ID[] = []
      const context = yield* buildExecution(scope, ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)))
      const exit = yield* Effect.exit(Context.get(context, SessionRestart.Service).resumeSuspendedSessions)
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(failure)
      expect(yield* jobs.pendingBackground).toEqual([])
      yield* Context.get(context, SessionExecution.Service).awaitIdle(parent)
      expect(drained).toEqual([parent])
    }),
  )

  it.effect("reconciles an outbox row whose notification was already delivered", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const jobs = yield* Job.Service
      const sessions = yield* Session.Service
      const parent = Session.ID.make("ses_outbox_delivered_parent")
      const child = Session.ID.make("ses_outbox_delivered_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })
      const notificationID = SessionMessage.ID.create()
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Delivered inspection",
        },
        notificationID,
        background: true,
        run: Effect.succeed("Recovered result"),
      })
      yield* jobs.wait({ id: child })
      // Crash after delivery but before the outbox row was cleared.
      yield* sessions.synthetic({
        id: notificationID,
        sessionID: parent,
        text: "Original completion",
        resume: false,
      })
      yield* SessionInbox.promote(database.db, bus, parent, "steer")
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(scope, () => Effect.void, undefined, restarted)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      expect(yield* restarted.pendingBackground).toEqual([])
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
      const messages = (yield* sessions.messages({ sessionID: parent })).filter((message) => message.type !== "idle")
      expect(messages).toMatchObject([{ id: notificationID, type: "synthetic", text: "Original completion" }])
    }),
  )

  it.effect("retains a subagent completion marker when synthetic admission conflicts", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const admission = yield* SessionInbox.Service
      const jobs = yield* Job.Service
      const sessions = yield* Session.Service
      const parent = Session.ID.make("ses_completion_conflict_parent")
      const child = Session.ID.make("ses_completion_conflict_child")
      const healthy = Session.ID.make("ses_completion_conflict_healthy")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })
      yield* seedSessions(database, [healthy], { time_suspended: Date.now() })
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Completed inspection",
        },
        run: Effect.succeed("Recovered result"),
      })
      yield* jobs.wait({ id: child })
      yield* jobs.background(child)
      const marker = (yield* jobs.pendingBackground)[0]
      if (!marker) return yield* Effect.die("background record missing")
      yield* admission.admit({
        id: marker.notificationID,
        sessionID: parent,
        item: { type: "user", payload: { text: "User input" }, delivery: "steer" },
      })

      const warnings: string[] = []
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(String(message))
      })
      const drained: Session.ID[] = []
      const healthyDrained = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID }) =>
        Effect.sync(() => void drained.push(sessionID)).pipe(
          Effect.andThen(sessionID === healthy ? Deferred.succeed(healthyDrained, undefined) : Effect.void),
        ),
      )
      const execution = Context.get(context, SessionExecution.Service)
      const exit = yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions.pipe(
        Effect.provide(Logger.layer([logger])),
        Effect.exit,
      )
      // The conflict is logged and its marker retained, but it never aborts the sweep.
      expect(Exit.isSuccess(exit)).toBe(true)
      yield* Deferred.await(healthyDrained)
      yield* execution.awaitIdle(healthy)
      expect(drained).toEqual([healthy])
      expect((yield* claims(database))[healthy]).toBe(false)
      expect(warnings.join("\n")).toContain("Failed to admit recovered subagent notification due to ID conflict")
      expect(yield* jobs.pendingBackground).toEqual([marker])
      expect(yield* sessions.inbox(parent)).toMatchObject([{ type: "user", payload: { text: "User input" } }])
    }),
  )

  for (const resumeAttempts of [1, 2]) {
    it.effect(`honors a suspended parent's restart budget after ${resumeAttempts} attempts before notifying it`, () =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const bus = yield* Bus.Service
        const jobs = yield* Job.Service
        const parent = Session.ID.make("ses_subagent_budget_parent")
        const children = [
          Session.ID.make("ses_subagent_budget_child_1"),
          Session.ID.make("ses_subagent_budget_child_2"),
        ]
        yield* seedSessions(database, [parent], { time_suspended: Date.now(), resume_attempts: resumeAttempts })
        yield* seedSessions(database, children, { parent_id: parent })
        const complete = yield* Deferred.make<string>()
        for (const child of children) {
          yield* jobs.start({
            id: child,
            type: "subagent",
            recovery: {
              kind: "subagent",
              parentSessionID: parent,
              childSessionID: child,
              agent: "explore",
              description: "Completed inspection",
            },
            run: Deferred.await(complete),
          })
          yield* jobs.background(child)
        }
        yield* Deferred.succeed(complete, "Recovered result")
        yield* Effect.forEach(children, (id) => jobs.wait({ id }), { discard: true })

        const draining = yield* Deferred.make<number | undefined>()
        const release = yield* Deferred.make<void>()
        const drained: Session.ID[] = []
        const continued: Session.ID[] = []
        yield* bus.project(SessionEvent.Synthetic, (event) =>
          Effect.sync(() => void continued.push(event.data.sessionID)),
        )
        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        const restarted = yield* Job.make.pipe(Scope.provide(scope))
        const context = yield* buildExecution(
          scope,
          ({ sessionID }) =>
            Effect.gen(function* () {
              drained.push(sessionID)
              yield* Deferred.succeed(draining, yield* attempts(database, sessionID))
              yield* Deferred.await(release)
            }),
          { maxAttempts: 2 },
          restarted,
        )
        const restart = Context.get(context, SessionRestart.Service)
        const execution = Context.get(context, SessionExecution.Service)
        yield* restart.resumeSuspendedSessions

        if (resumeAttempts < 2) {
          expect(yield* Deferred.await(draining)).toBe(2)
          expect(drained).toEqual([parent])
          expect(continued).toEqual([parent])
          yield* Deferred.succeed(release, undefined)
          yield* execution.awaitIdle(parent)
        }
        if (resumeAttempts === 2) {
          expect(drained).toEqual([])
          expect(continued).toEqual([])
        }
        expect((yield* claims(database))[parent]).toBe(false)
        expect(yield* attempts(database, parent)).toBe(0)
        expect(yield* SessionInbox.list(database.db, parent)).toHaveLength(2)
        expect(yield* restarted.pendingBackground).toEqual([])
        yield* restart.resumeSuspendedSessions
        expect(drained).toHaveLength(resumeAttempts < 2 ? 1 : 0)
      }),
    )
  }

  it.effect("terminalizes a recovered subagent that exhausts its resume budget", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_subagent_exhausted_parent")
      const child = Session.ID.make("ses_subagent_exhausted_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, time_suspended: Date.now(), resume_attempts: 2 })
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Exhausted inspection",
        },
        run: Effect.never,
      })
      yield* jobs.background(child)

      const parentWoken = yield* Deferred.make<void>()
      const drained: Session.ID[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          Effect.sync(() => void drained.push(sessionID)).pipe(
            Effect.andThen(Deferred.succeed(parentWoken, undefined)),
          ),
        { maxAttempts: 2 },
        restarted,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* Deferred.await(parentWoken)

      expect(drained).toEqual([parent])
      expect((yield* claims(database))[child]).toBe(false)
      expect(yield* SessionInbox.list(database.db, parent)).toMatchObject([
        {
          payload: {
            text: expect.stringContaining("will not be resumed automatically"),
            metadata: { source: "subagent", childID: child, state: "error" },
          },
        },
      ])
      expect(yield* restarted.pendingBackground).toEqual([])
    }),
  )

  it.effect("charges a suspended parent's restart attempt before a fast child can wake it", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_restart_order_parent")
      const child = Session.ID.make("ses_restart_order_child")
      yield* seedSessions(database, [parent], { time_suspended: Date.now(), resume_attempts: 1 })
      yield* seedSessions(database, [child], { parent_id: parent, time_suspended: Date.now() })
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Fast inspection",
        },
        background: true,
        run: Effect.never,
      })

      const trace: string[] = []
      yield* bus.project(SessionEvent.Synthetic, (event) =>
        Effect.sync(() => void trace.push(`continue:${event.data.sessionID}`)),
      )

      const childStarted = yield* Deferred.make<number | undefined>()
      const childSawParentContinue = yield* Deferred.make<boolean>()
      const gate = yield* Deferred.make<void>()
      let parentDrains = 0
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          Effect.gen(function* () {
            if (sessionID === child) {
              // The child settles immediately; it must already observe the parent's counted attempt.
              trace.push("child")
              yield* Deferred.succeed(childStarted, yield* attempts(database, parent))
              yield* Deferred.succeed(childSawParentContinue, trace.includes(`continue:${parent}`))
              return
            }
            parentDrains += 1
            yield* Deferred.await(gate)
          }),
        { maxAttempts: 2 },
        restarted,
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      expect(yield* Deferred.await(childStarted)).toBe(2)
      expect(yield* Deferred.await(childSawParentContinue)).toBe(true)
      expect(trace.indexOf(`continue:${parent}`)).toBeLessThan(trace.indexOf("child"))

      yield* Deferred.succeed(gate, undefined)
      yield* Effect.forEach([child, parent], execution.awaitIdle, { discard: true })
      expect(parentDrains).toBeGreaterThanOrEqual(1)
      // The report still arrives normally after the parent's own restart accounting.
      expect(yield* SessionInbox.list(database.db, parent)).toMatchObject([
        { payload: { metadata: { source: "subagent", childID: child, state: "completed" } } },
      ])
      expect(yield* claims(database)).toEqual({ [parent]: false, [child]: false })
      expect(yield* restarted.pendingBackground).toEqual([])
    }),
  )
})

describe("SessionExecution interrupt continuation", () => {
  it.effect("resumes only steering input after an interrupt with continue", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_continue_steer")
      yield* seedSessions(database, [sessionID])
      yield* seedInbox(database, sessionID, ["steer", "queue"])

      const draining = yield* Deferred.make<void>()
      const drains: Array<{ at?: SessionRunner.Position; promotable?: SessionInbox.Promotable }> = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, (input) =>
        Effect.suspend(() => {
          drains.push({ at: input.at, promotable: input.promotable })
          if (drains.length > 1) return Effect.void
          return Deferred.succeed(draining, undefined).pipe(Effect.andThen(Effect.never))
        }),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.resume(sessionID).pipe(Effect.forkScoped)
      yield* Deferred.await(draining)

      yield* execution.interrupt(sessionID, { resume: true })
      yield* execution.awaitIdle(sessionID)

      // The successor drain is steer-scoped: queued next-turn work stays parked.
      expect(drains).toEqual([
        { at: { _tag: "Fresh", forced: true }, promotable: "input" },
        { at: { _tag: "Fresh", forced: false }, promotable: "steer" },
      ])
    }),
  )

  it.effect("stays parked after an interrupt with continue when only queued work remains", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_continue_parked")
      yield* seedSessions(database, [sessionID])
      yield* seedInbox(database, sessionID, ["queue"])

      const draining = yield* Deferred.make<void>()
      const drains: Array<SessionInbox.Promotable | undefined> = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, (input) =>
        Effect.suspend(() => {
          drains.push(input.promotable)
          return Deferred.succeed(draining, undefined).pipe(Effect.andThen(Effect.never))
        }),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.resume(sessionID).pipe(Effect.forkScoped)
      yield* Deferred.await(draining)

      yield* execution.interrupt(sessionID, { resume: true })
      yield* execution.awaitIdle(sessionID)

      expect(drains).toEqual(["input"])
      expect(yield* execution.active).toEqual(new Set())
    }),
  )

  it.effect("an idle interrupt with continue resumes pending steers", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_continue_idle")
      yield* seedSessions(database, [sessionID])
      yield* seedInbox(database, sessionID, ["steer"])

      const drains: Array<{ at?: SessionRunner.Position; promotable?: SessionInbox.Promotable }> = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, (input) =>
        Effect.sync(() => void drains.push({ at: input.at, promotable: input.promotable })),
      )
      const execution = Context.get(context, SessionExecution.Service)

      yield* execution.interrupt(sessionID, { resume: true })
      yield* execution.awaitIdle(sessionID)

      expect(drains).toEqual([{ at: { _tag: "Fresh", forced: false }, promotable: "steer" }])
    }),
  )

  it.effect("an idle interrupt with continue does not wake for a waiting stored notice (CP-ocp-060)", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_continue_notice")
      yield* seedSessions(database, [sessionID])
      yield* database.db
        .insert(SessionInboxTable)
        .values({
          id: SessionMessage.ID.create(),
          session_id: sessionID,
          type: "synthetic",
          payload: { text: "notice", metadata: { stored_notice: { producer: "test", key: "k", kind: "event" } } },
          delivery: "steer",
          enqueued_seq: 1,
        })
        .run()
        .pipe(Effect.orDie)

      const drains: Array<{ at?: SessionRunner.Position; promotable?: SessionInbox.Promotable }> = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, (input) =>
        Effect.sync(() => void drains.push({ at: input.at, promotable: input.promotable })),
      )
      const execution = Context.get(context, SessionExecution.Service)

      yield* execution.interrupt(sessionID, { resume: true })
      yield* execution.awaitIdle(sessionID)

      expect(drains).toEqual([])
    }),
  )

  // CP-ocp-060 T-15 (review A9): restart recovery forces a claimed turn's drain even when only a stored notice
  // waits, publishes upstream's restart continuation, and releases the claim; an idle root holding only a notice is
  // never swept into work. The runner side (one request carrying the notice after a forced drain) is the T-15
  // scenario in session-runner.test.ts.
  it.effect(
    "restart recovery resumes a claimed root with a waiting notice once, and never an idle notice-only root",
    () =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const bus = yield* Bus.Service
        const claimed = Session.ID.make("ses_restart_notice_claimed")
        const idle = Session.ID.make("ses_restart_notice_idle")
        yield* seedSessions(database, [claimed], { time_suspended: Date.now() })
        yield* seedSessions(database, [idle])
        const notices = [claimed, idle].map((sessionID) => ({
          id: SessionMessage.ID.create(),
          session_id: sessionID,
          type: "synthetic" as const,
          payload: {
            text: `notice for ${sessionID}`,
            metadata: { stored_notice: { producer: "test", key: "k", kind: "event" } },
          },
          delivery: "steer" as const,
          enqueued_seq: 1,
        }))
        yield* database.db.insert(SessionInboxTable).values(notices).run().pipe(Effect.orDie)

        const drains: Array<{ sessionID: Session.ID; at?: SessionRunner.Position; promotable?: SessionInbox.Promotable }> = []
        const drained = yield* Deferred.make<void>()
        const continued: SessionEvent.Synthetic[] = []
        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        const context = yield* buildExecution(scope, (input) =>
          Effect.sync(() => {
            drains.push({ sessionID: input.sessionID, at: input.at, promotable: input.promotable })
            Deferred.doneUnsafe(drained, Effect.void)
          }),
        )
        const execution = Context.get(context, SessionExecution.Service)
        const restart = Context.get(context, SessionRestart.Service)
        yield* bus.project(SessionEvent.Synthetic, (event) => Effect.sync(() => void continued.push(event)))

        yield* restart.resumeSuspendedSessions
        yield* Deferred.await(drained)
        yield* Effect.forEach([claimed, idle], execution.awaitIdle, { discard: true })

        // Forced, so the runner sends the turn although its only waiting item is a notice (which never wakes).
        // ACF: upstream's runner input carries the forced fresh start as `at` (was B's `force: true`).
        expect(drains).toEqual([{ sessionID: claimed, at: { _tag: "Fresh", forced: true }, promotable: "input" }])
        expect(continued.map((event) => event.data.sessionID)).toEqual([claimed])
        expect(continued[0]?.data.metadata).toEqual({ notice: "restart" })
        expect(yield* claims(database)).toEqual({ [claimed]: false, [idle]: false })
        expect(yield* attempts(database, claimed)).toBe(0)
        // Neither notice was consumed by recovery itself.
        const waiting = yield* database.db
          .select({ id: SessionInboxTable.id })
          .from(SessionInboxTable)
          .all()
          .pipe(Effect.orDie)
        expect(waiting.map((row) => row.id).toSorted()).toEqual(notices.map((notice) => notice.id).toSorted())

        // A second sweep finds no claim left.
        yield* restart.resumeSuspendedSessions
        expect(drains).toHaveLength(1)
        yield* Scope.close(scope, Exit.void)
      }),
  )

  it.effect("an interrupt with continue resumes a queued compaction next in line", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_continue_compaction")
      yield* seedSessions(database, [sessionID])
      yield* seedInbox(database, sessionID, [{ delivery: "queue", type: "compaction" }])

      const draining = yield* Deferred.make<void>()
      const drains: Array<{ at?: SessionRunner.Position; promotable?: SessionInbox.Promotable }> = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, (input) =>
        Effect.suspend(() => {
          drains.push({ at: input.at, promotable: input.promotable })
          if (drains.length > 1) return Effect.void
          return Deferred.succeed(draining, undefined).pipe(Effect.andThen(Effect.never))
        }),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.resume(sessionID).pipe(Effect.forkScoped)
      yield* Deferred.await(draining)

      yield* execution.interrupt(sessionID, { resume: true })
      yield* execution.awaitIdle(sessionID)

      // Control work is housekeeping, not next-turn input: continue runs it.
      expect(drains).toEqual([
        { at: { _tag: "Fresh", forced: true }, promotable: "input" },
        { at: { _tag: "Fresh", forced: false }, promotable: "steer" },
      ])
    }),
  )

  it.effect("keeps a control item parked behind a queued prompt on continue", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_continue_control_behind")
      yield* seedSessions(database, [sessionID])
      yield* seedInbox(database, sessionID, ["queue", { delivery: "queue", type: "compaction" }])

      const drains: Array<{ at?: SessionRunner.Position; promotable?: SessionInbox.Promotable }> = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, (input) =>
        Effect.sync(() => void drains.push({ at: input.at, promotable: input.promotable })),
      )
      const execution = Context.get(context, SessionExecution.Service)

      yield* execution.interrupt(sessionID, { resume: true })
      yield* execution.awaitIdle(sessionID)

      // The queued prompt is next in line; the compaction behind it waits its turn.
      expect(drains).toEqual([])
    }),
  )
})

function seedBackground(
  jobs: Job.Interface,
  sessionID: Session.ID,
  background: ReadonlyArray<{ readonly id: string; readonly shellID: string; readonly command: string }>,
) {
  return Effect.forEach(
    background,
    (job) =>
      Effect.gen(function* () {
        yield* jobs.start({
          id: job.id,
          type: "shell",
          recovery: { kind: "shell", sessionID, shellID: job.shellID, command: job.command },
          run: Effect.never,
        })
        yield* jobs.background(job.id)
      }),
    { discard: true },
  )
}

/** Plain deliveries seed user prompts; objects seed control items. */
function seedInbox(
  database: Database.Service["Service"],
  sessionID: Session.ID,
  items: ReadonlyArray<
    SessionInbox.Delivery | { readonly delivery: SessionInbox.Delivery; readonly type: "compaction" }
  >,
) {
  return database.db
    .insert(SessionInboxTable)
    .values(
      items.map((item, index) => {
        const entry = typeof item === "string" ? { delivery: item, type: "user" as const } : item
        return {
          id: SessionMessage.ID.create(),
          session_id: sessionID,
          type: entry.type,
          payload: entry.type === "user" ? { text: "queued prompt" } : {},
          delivery: entry.delivery,
          enqueued_seq: index + 1,
        }
      }),
    )
    .run()
    .pipe(Effect.orDie)
}

function seedSessions(
  database: Database.Service["Service"],
  sessionIDs: ReadonlyArray<Session.ID>,
  values: Partial<Pick<typeof SessionTable.$inferInsert, "time_suspended" | "resume_attempts" | "parent_id">> = {},
) {
  return Effect.gen(function* () {
    yield* database.db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* database.db
      .insert(SessionTable)
      .values(
        sessionIDs.map((id) => ({
          id,
          project_id: Project.ID.global,
          slug: id,
          directory: "/project",
          title: id,
          version: "test",
          ...values,
        })),
      )
      .run()
      .pipe(Effect.orDie)
  })
}

function claims(database: Database.Service["Service"]) {
  return database.db
    .select({ id: SessionTable.id, claimed: SessionTable.time_suspended })
    .from(SessionTable)
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) => Object.fromEntries(rows.map((row) => [row.id, row.claimed !== null]))),
    )
}

function attempts(database: Database.Service["Service"], sessionID: Session.ID) {
  return database.db
    .select({ attempts: SessionTable.resume_attempts })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((row) => row?.attempts),
    )
}

/** Builds the local execution layer plus the restart actions against the test harness services. */
function buildExecution(
  scope: Scope.Closeable,
  drain: (
    input: Parameters<SessionRunner.Interface["drain"]>[0],
  ) => Effect.Effect<void, SessionRunner.RunError, SessionInbox.Service>,
  options?: SessionRestart.Options,
  overrideJobs?: Job.Interface,
  shell?: Shell.Interface,
  // Extra Location services, such as those a recovered video job continues with.
  extra?: Layer.Layer<never>,
  // ACF: CP-ocp-065 C-4. Wraps parent-notice admission, e.g. to inject transient failures (last, after upstream's).
  wrap?: (effect: Effect.Effect<SessionMessage.ID, never>) => Effect.Effect<SessionMessage.ID, never>,
) {
  return Effect.gen(function* () {
    const database = yield* Database.Service
    const bus = yield* Bus.Service
    const store = yield* SessionStore.Service
    const jobs = overrideJobs ?? (yield* Job.Service)
    const sessions = yield* Session.Service
    const inbox = yield* SessionInbox.Service
    const sessionLayer = Layer.effect(
      Session.Service,
      Effect.gen(function* () {
        const execution = yield* SessionExecution.Service
        return Session.Service.of({
          ...sessions,
          synthetic: (input) => {
            const admit = sessions
              .synthetic({ ...input, resume: false })
              .pipe(Effect.tap(() => (input.resume === false ? Effect.void : execution.wake(input.sessionID))))
            return wrap === undefined ? admit : (wrap(admit as never) as unknown as typeof admit)
          },
        })
      }),
    )
    const runner = Layer.succeed(
      SessionRunner.Service,
      SessionRunner.Service.of({
        drain: (input) =>
          drain(input).pipe(
            Effect.provideService(SessionInbox.Service, inbox),
            Effect.as(SessionRunner.DrainResult.Complete()),
          ),
      }),
    )
    const locations = Layer.effect(
      LocationServiceMap.Service,
      LocationServiceMap.make(
        () =>
          // The local execution test only needs the Session runner (and the Shell, if given) from the Location graph.
          // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
          Layer.mergeAll(
            runner,
            shell ? Layer.succeed(Shell.Service, shell) : Layer.empty,
            extra ?? Layer.empty,
          ) as unknown as Layer.Layer<LocationServices, FileSystem.DirectoryNotFoundError>,
      ),
    )
    return yield* Layer.buildWithScope(
      SessionRestart.layer(options).pipe(
        Layer.provideMerge(SubagentJob.layer({ retry: [1, 1, 1] })),
        Layer.provideMerge(sessionLayer),
        Layer.provideMerge(Layer.fresh(SessionExecution.layer)),
        Layer.provide(Layer.succeed(Database.Service, database)),
        Layer.provide(Layer.succeed(Bus.Service, bus)),
        Layer.provide(Layer.succeed(SessionStore.Service, store)),
        Layer.provide(Layer.succeed(Job.Service, jobs)),
        Layer.provide(
          Layer.succeed(
            Shell.Daemon,
            Shell.Daemon.of({
              at: () => Effect.die("the harness has no daemon registry"),
              watch: (effect) => effect.pipe(Effect.ignore, Effect.forkIn(scope), Effect.asVoid),
              handoffPrepared: () => false,
            }),
          ),
        ),
        Layer.provide(Layer.succeed(SessionInbox.Service, inbox)),
        // Do not reuse the outer harness's selector with its already-captured Location map.
        Layer.provide(
          AppNodeBuilder.build(Instance.node, [LocationServiceMap.node.replace(locations)]).pipe(Layer.fresh),
        ),
      ),
      scope,
    )
  })
}

/** Records a shell call the model made that is still running, as a killed server leaves it. */
function seedShellCall(bus: Bus.Interface, sessionID: Session.ID, callID: string) {
  return Effect.gen(function* () {
    const assistantMessageID = SessionMessage.ID.create()
    yield* bus.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID,
      agent: Agent.ID.make("build"),
      model: { id: ID.make("fake-model"), providerID: Provider.ID.make("fake") },
      started: 0,
    })
    yield* bus.publish(SessionEvent.Tool.Input.Started, { sessionID, assistantMessageID, id: callID, name: "shell" })
    yield* bus.publish(SessionEvent.Tool.Called, {
      sessionID,
      assistantMessageID,
      id: callID,
      input: { command: "work" },
      executed: false,
    })
    return assistantMessageID
  })
}

function shellCallState(store: SessionStore.Interface, sessionID: Session.ID) {
  return store.context(sessionID).pipe(
    Effect.map((messages) =>
      messages.flatMap((message) =>
        message.type === "assistant"
          ? message.content.flatMap((part) => (part.type === "tool" ? [part.state] : []))
          : [],
      ),
    ),
    Effect.map((states) => states[0]),
  )
}

function shellNotices(store: SessionStore.Interface, sessionID: Session.ID) {
  return store
    .context(sessionID)
    .pipe(
      Effect.map((messages) =>
        messages.filter((message) => message.type === "synthetic" && message.metadata?.source === "shell"),
      ),
    )
}
