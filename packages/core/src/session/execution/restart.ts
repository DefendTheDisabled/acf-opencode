export * as SessionRestart from "./restart.js"

import { Cause, Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Bus } from "../../bus.js"
import { Job } from "../../job.js"
import { Session } from "../../session.js"
import { SessionEvent } from "../event.js"
import { SessionExecution } from "../execution.js"
import { SessionRunnerLLM } from "../runner/llm.js"
import { SessionSchema } from "../schema.js"
import { SessionStore } from "../store.js"
import { ImageNotice } from "../../image/notice.js"
import { ShellResult } from "../../shell/result.js"
import { SubagentJob } from "../subagent-job.js"

const CONTINUE_AFTER_SERVER_RESTART =
  "The server restarted while you were working. Continue from where you left off without repeating completed work."

const SUPERSEDED = "the server restarted, and other work already held this subagent before its run could resume"

const RESUME_EXHAUSTED = {
  type: "aborted",
  message: "Execution was interrupted repeatedly and will not be resumed automatically.",
} as const

const EXHAUSTED_CAUSE = "the server restarted repeatedly during this run; it will not be resumed automatically"

export interface Options {
  /**
   * Times a single turn may be resumed before it is terminalized instead.
   * The counter is durable and only a terminal event resets it, so a turn
   * that keeps dying cannot crash-loop across restarts. Turns that complete
   * never accumulate: the budget is per-turn, not per-session.
   */
  readonly maxAttempts?: number
}

const DEFAULT_MAX_ATTEMPTS = 10

export interface Interface {
  /**
   * Resumes Sessions whose execution claim was never released — turns orphaned
   * by a process that died without teardown, or interrupted by a graceful
   * shutdown (which preserves the claim on purpose). The claim is never
   * cleared here: only a terminal event releases it, so a death anywhere in
   * the resume path leaves the same orphaned claim for the next boot.
   */
  readonly resumeSuspendedSessions: Effect.Effect<void>
}

/**
 * Recovery for orphaned executions. Claims are written at turn start by
 * SessionExecution, so this sweep needs no cooperation from the previous
 * process: crash, SIGKILL, isolate eviction, and graceful restart all leave
 * the same durable signature.
 *
 * Recovery is at-least-once: local coordination prevents concurrent drains,
 * not repeated external side effects after a crash.
 *
 * The sweep assumes every orphaned claim's owner is dead. The managed-server
 * protocol guarantees this: a successor is only spawned after the previous
 * process is confirmed dead (client service `kill`/`evict` poll the PID), the
 * registration lock admits one managed server at a time, and unregistered
 * servers sharing the database never sweep. The service is inert until called
 * — the managed server invokes it at boot; embedders may call it from their
 * own start-up.
 */
export class Service extends Context.Service<Service, Interface>()("@opencode/SessionRestart") {}

export const layer = (options?: Options) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const store = yield* SessionStore.Service
      const execution = yield* SessionExecution.Service
      const bus = yield* Bus.Service
      const jobs = yield* Job.Service
      const sessions = yield* Session.Service
      const subagents = yield* SubagentJob.Service
      const scope = yield* Effect.scope
      const maxAttempts = options?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS

      const prepareResume = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
        // Durable before the resume runs, so a crash inside the resumed turn is
        // counted by the next sweep and the budget cannot be dodged.
        const attempts = yield* store.countResume(sessionID)
        if (attempts === undefined) return false
        if (attempts > maxAttempts) {
          // Terminalize instead: the release hook clears the claim and resets the
          // counter atomically with the terminal event.
          yield* bus.publish(
            SessionEvent.Execution.Failed,
            { sessionID, error: RESUME_EXHAUSTED },
            { commit: () => store.release(sessionID) },
          )
          return false
        }
        yield* bus.publish(SessionEvent.Synthetic, {
          sessionID,
          text: CONTINUE_AFTER_SERVER_RESTART,
          description: "Continuing after restart",
          metadata: { notice: "restart" },
        })
        return true
      })

      const restartMessage = (
        background: Job.Background,
        recovery: Exclude<Job.Recovery, { kind: "subagent" }>,
      ) => {
        const state = background.status === "running" ? "cancelled" : background.status
        if (recovery.kind === "shell") {
          const text =
            background.status === "running"
              ? "Command cancelled because the server restarted"
              : state === "completed"
                ? (background.output ?? "Command completed")
                : state === "error"
                  ? (background.error ?? "Command failed")
                  : "Command cancelled"
          return {
            description: recovery.command,
            ...ShellResult.notification({
              jobID: background.id,
              shellID: recovery.shellID,
              command: recovery.command,
              state,
              text,
            }),
          }
        }
        const body =
          background.status === "running"
            ? `Image request for ${recovery.path} was cancelled because the server restarted.`
            : state === "completed"
              ? (background.output ?? `Image request finished. Saved image: ${recovery.path} (${recovery.model}).`)
              : state === "error"
                ? (background.error ?? `Image request failed for ${recovery.path}.`)
                : `Image request for ${recovery.path} was cancelled.`
        return {
          description: "Image generation",
          text: ImageNotice.text({ id: background.id, state, body }),
          metadata: {
            source: "experimental_image_generate",
            jobID: background.id,
            state,
            path: recovery.path,
          },
        }
      }

      const recoverToolJob = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Exclude<Job.Recovery, { kind: "subagent" }>,
      ) {
        const message = restartMessage(background, recovery)
        // CP-ocp-083: an attached command's outcome takes the shared delivery path; it is never rerun.
        if (recovery.kind === "shell" && recovery.attach === true)
          return yield* subagents.recoverCommand(background, message)
        yield* sessions
          .synthetic({
            id: background.notificationID,
            sessionID: recovery.sessionID,
            ...message,
            // Restart notices must not revive idle owners of long-lived background tools.
            // Interrupted executions resume separately after their notices are admitted.
            resume: false,
          })
          .pipe(
            Effect.catchTag("Session.NotFoundError", () => Effect.void),
            Effect.orDie,
          )
        yield* jobs.completeBackground(background.notificationID)
      })

      const recoverSubagent = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "subagent" }>,
        suspended: ReadonlySet<SessionSchema.ID>,
      ) {
        const child = yield* store.get(recovery.childSessionID)
        if (!child || child.parentID !== recovery.parentSessionID || !(yield* store.get(recovery.parentSessionID))) {
          yield* jobs.completeBackground(background.notificationID)
          return
        }

        // CP-ocp-065 C-4: the shared delivery path (already-admitted acknowledgement, evidence marks, retries).
        const notify = Effect.fnUntraced(function* (
          result: Pick<Job.Background, "status" | "output" | "error"> & Pick<Job.Info, "generation" | "cause">,
        ) {
          yield* subagents.deliver({
            ...result,
            recovery,
            notificationID: background.notificationID,
            resume: suspended.has(recovery.parentSessionID) ? false : undefined,
            marks: Job.recordMarks(background),
          })
        })

        if (background.status !== "running") {
          yield* notify(background)
          return
        }
        // CP-ocp-065 audit F5: when other work already holds the child, this run cannot resume. Its caller is told
        // so, rather than left waiting on a record nobody delivers or handed the other work's outcome.
        const superseded = Effect.gen(function* () {
          if ((yield* jobs.get(recovery.childSessionID))?.notificationID === background.notificationID) return
          yield* notify({ status: "cancelled", cause: SUPERSEDED })
        })
        if (yield* execution.isActive(recovery.childSessionID)) return yield* superseded
        if (!(yield* prepareResume(recovery.childSessionID))) {
          // CP-ocp-065 C-5: the shared failure report of a failed run (slice-3 audit M3).
          yield* notify({ status: "error", error: yield* subagents.exhausted(recovery, EXHAUSTED_CAUSE) })
          return
        }

        // The recovered run uses the same sealed whole-run loop and run-bounded selection as a launched one.
        // Its observer is bound to the recovered generation (M3); restart's suspended set decides the wake.
        const accepted = yield* subagents.recover(background, recovery)
        if (accepted === undefined) return yield* superseded
        yield* subagents.observe(recovery, accepted, {
          resume: () => (suspended.has(recovery.parentSessionID) ? false : undefined),
        })
      })

      return Service.of({
        resumeSuspendedSessions: Effect.gen(function* () {
          const active = yield* execution.active
          const pending = yield* jobs.pendingBackground
          const children = pending.flatMap((background) =>
            background.status === "running" && background.recovery.kind === "subagent"
              ? [background.recovery.childSessionID]
              : [],
          )
          // Early notices wait for recovery's accounting, including Sessions that exhaust their budget.
          const suspended = new Set(
            [...(yield* store.listSuspended()), ...children].filter((sessionID) => !active.has(sessionID)),
          )
          // CP-ocp-065 C-6: a released child is a foreground subagent whose caller's call ended with the crash. Its
          // stale tool calls are settled now, since nothing resumes it, and results owed to it are marked
          // `abandoned`: they are delivered as evidence unless its caller continues it first.
          const released = new Set(yield* store.releaseChildClaims(children))
          // A child that cannot be settled, by a typed error or a database defect, does not stop the others' recovery.
          yield* Effect.forEach(
            released,
            (child) =>
              SessionRunnerLLM.settleStaleTools(store, bus, child).pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.interrupt
                    : Effect.logWarning("Released subagent's tool calls could not be settled").pipe(
                        Effect.annotateLogs({ child, cause: Cause.pretty(cause) }),
                      ),
                ),
              ),
            { discard: true },
          )
          yield* Effect.forEach(
            pending.filter(
              (background) =>
                background.recovery.kind === "subagent" && released.has(background.recovery.parentSessionID),
            ),
            (background) => jobs.mark({ notificationID: background.notificationID }, { abandoned: true }),
            { discard: true },
          )
          yield* Effect.forEach(
            // Admit shell outcomes before a recovered child can start its first model request.
            pending
              .map((background) =>
                background.recovery.kind === "subagent" && released.has(background.recovery.parentSessionID)
                  ? { ...background, abandoned: true }
                  : background,
              )
              .toSorted((a, b) => Number(a.recovery.kind === "subagent") - Number(b.recovery.kind === "subagent")),
            Effect.fnUntraced(function* (background) {
              const recovery = background.recovery
              const current = yield* jobs.get(background.id)
              // A subagent record of other work than the running slot is still this sweep's to settle (audit F5).
              if (
                current?.status === "running" &&
                (recovery.kind !== "subagent" || current.notificationID === background.notificationID)
              )
                return
              if (recovery.kind !== "subagent") return yield* recoverToolJob(background, recovery)
              yield* recoverSubagent(background, recovery, suspended)
            }),
            { discard: true },
          )

          // Background completion can wake a parent, so inspect local ownership only after recovery.
          const resumed = yield* execution.active
          yield* Effect.forEach(
            (yield* store.listSuspended()).filter((sessionID) => !resumed.has(sessionID)),
            (sessionID) =>
              execution
                .resume(sessionID)
                .pipe(Effect.ignore, Effect.forkIn(scope), Effect.when(prepareResume(sessionID))),
            { concurrency: "unbounded", discard: true },
          )
          // Async observers consult this set at delivery; later completions wake parents normally.
          suspended.clear()
        }),
      })
    }),
  )

export const node = makeGlobalNode({
  service: Service,
  layer: layer(),
  deps: [SessionStore.node, SessionExecution.node, Bus.node, Job.node, Session.node, SubagentJob.node],
})
