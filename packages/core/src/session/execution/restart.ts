export * as SessionRestart from "./restart.js"

import { Cause, Context, Effect, Layer, Option, Schema } from "effect"
import { isReadonlyArrayNonEmpty } from "effect/Array"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { ID } from "@opencode/schema/shell"
import { FSUtil } from "@opencode/util/fs-util"
import { BlobStore } from "../../blob-store.js"
import { Bus } from "../../bus.js"
import { Database } from "../../database/database.js"
import { Environment } from "../../environment/index.js"
import { Instance } from "../../instance/service.js"
import { Job } from "../../job.js"
import { CodeModeJob } from "../../codemode/job.js"
import { Session } from "../../session.js"
import { Shell } from "../../shell.js"
import { ShellTool } from "../../tool/plugin/shell.js"
import { VideoGenerateTool } from "../../tool/plugin/video-generate.js"
import { VideoGeneration } from "../../video-generation.js"
import { SessionEvent } from "../event.js"
import { SessionExecution } from "../execution.js"
import { SessionHistory } from "../history.js"
import { SessionRunnerLLM } from "../runner/llm.js"
import { SessionSchema } from "../schema.js"
import { SessionStore } from "../store.js"
import { SyntheticConflictError } from "../error.js"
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

type Notices = Pick<Session.Interface, "synthetic">

// One sweep's wake rules for recovered subagent results: `suspended` holds parents not woken while the sweep runs
// (#63367); `held` is true while a parent held after a failed cleanup (review B5) must not be woken, also after the
// sweep, until an admitted continuation runs it.
type Sweep = {
  readonly suspended: ReadonlySet<SessionSchema.ID>
  readonly held: (parent: SessionSchema.ID) => Effect.Effect<boolean>
}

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
      // ACF: CP-ocp-065 (subagents) and CP-ocp-083 (attached commands) take SubagentJob's shared delivery path.
      const subagents = yield* SubagentJob.Service
      const instances = yield* Instance.Service
      const db = (yield* Database.Service).db
      const scope = yield* Effect.scope
      const maxAttempts = options?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS

      const wake = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
        const owner = yield* store.get(sessionID)
        if (owner && !owner.revert) yield* execution.wake(sessionID)
      })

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

      // `refused` names why a running video can't be saved after the restart (its folder is gone by default).
      const restartMessage = (
        background: Job.Background,
        recovery: Exclude<Job.Recovery, { kind: "subagent" }>,
        refused = "its project folder no longer exists",
      ) => {
        if (recovery.kind === "codemode") return CodeModeJob.notice(background)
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
        if (recovery.kind === "video") {
          const body =
            background.status === "running"
              ? `Video request for ${recovery.path} couldn't be saved after the server restarted: ${refused}.`
              : state === "completed"
                ? (background.output ?? `Video request finished. Saved video: ${recovery.path}.`)
                : state === "error"
                  ? (background.error ?? `Video request failed for ${recovery.path}.`)
                  : `Video request for ${recovery.path} was cancelled.`
          return {
            description: "Video generation",
            text: VideoGenerateTool.notice({ id: background.id, state, body }),
            metadata: { source: VideoGenerateTool.name, jobID: background.id, state, path: recovery.path },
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
            source: "generate_image",
            jobID: background.id,
            state,
            path: recovery.path,
          },
        }
      }

      const recoverToolJob = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Exclude<Job.Recovery, { kind: "subagent" }>,
        refused?: string,
      ) {
        const delivered = yield* sessions
          .synthetic({
            id: background.notificationID,
            sessionID: recovery.sessionID,
            ...restartMessage(background, recovery, refused),
            // Restart notices must not revive idle owners of long-lived background tools.
            // Interrupted executions resume separately after their notices are admitted.
            resume: false,
          })
          .pipe(
            Effect.as(true),
            // The owner may be deleted after the pending row was read; the notice is owed
            // to nobody, so acknowledge the row instead of failing the whole sweep.
            Effect.catchTag("Session.NotFoundError", () => Effect.succeed(true)),
            // Retain the owner's row: the conflict proves another item already owns the ID,
            // so deleting it would lose the notice without admitting anything.
            Effect.catchTag("Session.SyntheticConflictError", (error) =>
              Effect.logWarning("Failed to admit recovered tool notification due to ID conflict", {
                notificationID: background.notificationID,
                sessionID: recovery.sessionID,
                error,
              }).pipe(Effect.as(false)),
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning("Unexpected failure delivering recovered tool notification", {
                    notificationID: background.notificationID,
                    sessionID: recovery.sessionID,
                    cause,
                  }).pipe(Effect.as(false)),
            ),
          )
        if (!delivered) return
        yield* jobs.completeBackground(background.notificationID)
      })

      // The video service keeps polling a running video itself, here or in another server, so the tool's wait, copy and
      // notice just continue. Without the session's Location it is reported as lost.
      // ACF (review B5): the video is written only through the environment its path was checked in at submission, at
      // that path. If the session's files are now in another environment, or the record does not name one (video
      // jobs are new in this merge, so no older ACF record lacks it legitimately), the video is reported as not saved
      // instead of written where nobody checked the path.
      const recoverVideoJob = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "video" }>,
        notices: Notices,
      ) {
        if (background.status !== "running") return yield* recoverToolJob(background, recovery)
        const session = yield* store.get(recovery.sessionID)
        const services = session
          ? yield* Effect.all([
              Effect.serviceOption(VideoGeneration.Service),
              Effect.serviceOption(BlobStore.Service),
              Effect.serviceOption(FSUtil.Service),
              Effect.serviceOption(Environment.Service),
            ]).pipe(
              Effect.map((found) => Option.all(found)),
              instances.provide(session),
              Effect.catchTag("FileSystem.DirectoryNotFoundError", () => Effect.succeed(Option.none())),
            )
          : Option.none()
        if (Option.isNone(services)) return yield* recoverToolJob(background, recovery)
        const [videos, blobs, fs, environment] = services.value
        if (recovery.environment === undefined)
          return yield* recoverToolJob(
            background,
            recovery,
            "its record does not name the environment its path was checked in",
          )
        if (recovery.environment !== environment.id)
          return yield* recoverToolJob(
            background,
            recovery,
            "the session's files are now in another environment than the one its path was checked in",
          )
        yield* VideoGenerateTool.track({
          jobs,
          sessions: notices,
          videos,
          blobs,
          fs,
          files: environment.files,
          scope,
          notificationID: background.notificationID,
          sessionID: recovery.sessionID,
          videoID: recovery.videoID,
          path: recovery.path,
          environment: recovery.environment,
        })
      })

      // The Shell of a session's Location, booted so it takes back the commands the daemon still runs for it.
      const shellOf = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
        const session = yield* store.get(sessionID)
        if (!session) return undefined
        return yield* Effect.serviceOption(Shell.Service).pipe(
          instances.provide(session),
          Effect.map(Option.getOrUndefined),
          // The session's directory is gone: its commands are reported like any lost background work.
          Effect.catchTag("FileSystem.DirectoryNotFoundError", () => Effect.succeed(undefined)),
        )
      })

      // A shell job the previous server left running is watched again if its command is still known (running or
      // finished during the restart); otherwise it is reported as lost.
      const recoverShellJob = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "shell" }>,
        notices: Notices,
        reattached: Set<string>,
      ) {
        const shell = background.status === "running" ? yield* shellOf(recovery.sessionID) : undefined
        const info =
          shell && Schema.is(ID)(recovery.shellID)
            ? yield* shell.get(recovery.shellID).pipe(Effect.option)
            : Option.none()
        if (!shell || Option.isNone(info)) return yield* recoverToolJob(background, recovery)
        reattached.add(info.value.id)
        yield* ShellTool.reattach({
          shell,
          jobs,
          sessions: notices,
          sessionID: recovery.sessionID,
          info: info.value,
          notificationID: background.notificationID,
        })
      })

      // A server that stopped (shut down or killed) during a foreground shell call leaves the call unsettled, its
      // command still running in the daemon. Settle the call as moved to the background and watch the command.
      const runningShellCalls = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
        return (yield* SessionHistory.incompleteAssistants(db, sessionID)).flatMap((message) =>
          message.type === "assistant"
            ? message.content.flatMap((part) =>
                part.type === "tool" && part.name === ShellTool.name && part.state.status === "running"
                  ? [{ assistantMessageID: message.id, part }]
                  : [],
              )
            : [],
        )
      })

      // ACF: CP-ocp-065/083. Inside a delegated run, a foreground shell call the restart cut keeps v2.2.5's
      // behavior rather than moving to the background, where its result would arrive after the helper's run and
      // strand the helper's reply (the Nov 28 pattern). Its command, which the shell daemon may still run, is
      // stopped; the call itself is then settled as interrupted with the session's other stale calls, by this sweep,
      // before a recovered child resumes (the runner's own settling at resume then finds nothing left).
      // A call whose command the helper had already put in the background is not a foreground command, though its
      // tool part may still show running (the crash came between writing the background record and settling the
      // call): its durable record, in `backgrounded`, is the authority. Its call is settled as moved to the
      // background, the result it was about to return; the record pass owns the command (a detached one is watched
      // again, an attached one delivered), so it is neither stopped nor reattached here.
      const settleHelperCalls = Effect.fnUntraced(function* (
        sessionID: SessionSchema.ID,
        backgrounded: ReadonlySet<string>,
      ) {
        const calls = yield* runningShellCalls(sessionID)
        if (calls.length === 0) return
        const shell = yield* shellOf(sessionID)
        if (!shell) return
        yield* Effect.forEach(
          calls,
          Effect.fnUntraced(function* (call) {
            const info = yield* shell.byToolCall({
              sessionID,
              assistantMessageID: call.assistantMessageID,
              callID: call.part.id,
            })
            if (!info) return
            if (!backgrounded.has(info.id)) {
              // A command that exited meanwhile needs no stop; any other failure is the cleanup's to retry.
              if (info.status === "running")
                yield* shell.stop(info.id, "killed").pipe(Effect.catchTag("Shell.NotFoundError", () => Effect.void))
              return
            }
            const result = ShellTool.backgroundToolResult(info)
            if (!isReadonlyArrayNonEmpty(result.content)) return
            yield* bus.publish(SessionEvent.Tool.Success, {
              sessionID,
              assistantMessageID: call.assistantMessageID,
              id: call.part.id,
              content: result.content,
              metadata: result.metadata,
              executed: call.part.executed === true,
            })
          }),
          { discard: true },
        )
      })

      const settleBackgroundedCalls = Effect.fnUntraced(function* (
        sessionID: SessionSchema.ID,
        notices: Notices,
        reattached: ReadonlySet<string>,
      ) {
        const calls = yield* runningShellCalls(sessionID)
        if (calls.length === 0) return
        const shell = yield* shellOf(sessionID)
        if (!shell) return
        yield* Effect.forEach(
          calls,
          Effect.fnUntraced(function* (call) {
            const info = yield* shell.byToolCall({
              sessionID,
              assistantMessageID: call.assistantMessageID,
              callID: call.part.id,
            })
            if (!info) return
            const result = ShellTool.backgroundToolResult(info)
            if (!isReadonlyArrayNonEmpty(result.content)) return
            yield* bus.publish(SessionEvent.Tool.Success, {
              sessionID,
              assistantMessageID: call.assistantMessageID,
              id: call.part.id,
              content: result.content,
              metadata: result.metadata,
              executed: call.part.executed === true,
            })
            // Backgrounded but stopped before the call was settled: its job row was already reattached (and, for a
            // command that already finished, may even be done).
            if (reattached.has(info.id)) return
            yield* ShellTool.reattach({ shell, jobs, sessions: notices, sessionID, info })
          }),
          { discard: true },
        )
      })

      // ACF: CP-ocp-083. An attached command's outcome takes the shared delivery path its subagent's hold waits for;
      // it is never rerun or reattached. A command the shell daemon still runs is stopped first, so the delivered
      // "cancelled because the server restarted" is true.
      const recoverAttachedCommand = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "shell" }>,
      ) {
        if (background.status === "running") {
          const shell = yield* shellOf(recovery.sessionID)
          if (shell && Schema.is(ID)(recovery.shellID))
            yield* shell.stop(recovery.shellID, "killed").pipe(Effect.ignore)
        }
        yield* subagents.recoverCommand(background, restartMessage(background, recovery))
      })

      // ACF: CP-ocp-065 C-4: the shared delivery path (already-admitted acknowledgement, evidence marks, retries).
      // Restart's suspended set decides the wake: a parent whose attempt is not yet counted, or whose budget is
      // spent, is not woken; the notice waits for its next run. A held parent's result is a stored notice, as with
      // its `abandoned` mark, also if writing that mark failed (review B5).
      const notifySubagent = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "subagent" }>,
        sweep: Sweep,
        result: Pick<Job.Background, "status" | "output" | "error"> & Pick<Job.Info, "generation" | "cause">,
      ) {
        yield* subagents.deliver({
          ...result,
          recovery,
          notificationID: background.notificationID,
          resume: sweep.suspended.has(recovery.parentSessionID) ? false : undefined,
          held: sweep.held(recovery.parentSessionID),
          marks: Job.recordMarks(background),
        })
      })

      // CP-ocp-065 audit F5: when other work already holds the child, this run cannot resume. Its caller is told so,
      // rather than left waiting on a record nobody delivers or handed the other work's outcome.
      const superseded = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "subagent" }>,
        sweep: Sweep,
      ) {
        if ((yield* jobs.get(recovery.childSessionID))?.notificationID === background.notificationID) return
        yield* notifySubagent(background, recovery, sweep, { status: "cancelled", cause: SUPERSEDED })
      })

      // Settles what a subagent record can settle now (a replayed outcome, a superseded or exhausted run) and returns
      // true for a running child whose restart attempt is counted and which the sweep starts later (#63367).
      const prepareSubagent = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "subagent" }>,
        sweep: Sweep,
      ): Effect.fn.Return<boolean> {
        const child = yield* store.get(recovery.childSessionID)
        if (!child || child.parentID !== recovery.parentSessionID || !(yield* store.get(recovery.parentSessionID))) {
          yield* jobs.completeBackground(background.notificationID)
          return false
        }
        if (background.status !== "running") {
          // Only upstream's per-idle report writer stamps `outstanding`, which ACF does not wire (V2-17). A completed
          // row with work still listed is the report upstream renders as `state="running"` (subagent-completion.ts
          // `deliver`): an interim report from a home that ran it, not a finished answer. It is retired, since
          // replaying it would hand the caller a progress note as the helper's result. An error or cancelled row is a
          // real outcome of the run even with work listed, as upstream renders it, and replays below.
          if (background.status === "completed" && (recovery.outstanding?.length ?? 0) > 0) {
            yield* Effect.logWarning("Retired an upstream interim subagent report at restart").pipe(
              Effect.annotateLogs({
                notificationID: background.notificationID,
                parentSessionID: recovery.parentSessionID,
                childSessionID: recovery.childSessionID,
              }),
            )
            yield* jobs.completeBackground(background.notificationID)
            return false
          }
          yield* notifySubagent(background, recovery, sweep, background)
          return false
        }
        if (yield* execution.isActive(recovery.childSessionID)) {
          yield* superseded(background, recovery, sweep)
          return false
        }
        if (!(yield* prepareResume(recovery.childSessionID))) {
          // CP-ocp-065 C-5: the shared failure report of a failed run (slice-3 audit M3).
          yield* notifySubagent(background, recovery, sweep, {
            status: "error",
            error: yield* subagents.exhausted(recovery, EXHAUSTED_CAUSE),
          })
          return false
        }
        return true
      })

      // The recovered run uses the same sealed whole-run loop and run-bounded selection as a launched one. Its
      // observer is bound to the recovered generation (M3); the sweep's rules decide the wake of its early answers
      // and of its final one alike.
      const startSubagent = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "subagent" }>,
        sweep: Sweep,
      ) {
        const accepted = yield* subagents.recover(background, recovery)
        if (accepted === undefined) return yield* superseded(background, recovery, sweep)
        yield* subagents.observe(recovery, accepted, {
          resume: () => (sweep.suspended.has(recovery.parentSessionID) ? false : undefined),
          held: sweep.held(recovery.parentSessionID),
        })
      })

      // One record that cannot be settled (a notice ID another item already holds, a database defect) keeps its row
      // for the next boot and never stops the others' recovery (as upstream's sweep). Interrupts pass.
      const contained = <A, E, R>(
        background: Job.Background,
        effect: Effect.Effect<A, E, R>,
      ): Effect.Effect<A | undefined, never, R> =>
        effect.pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt
            const kind = background.recovery.kind
            return Effect.logWarning(
              Cause.squash(cause) instanceof SyntheticConflictError
                ? `Failed to admit recovered ${kind} notification due to ID conflict`
                : `Recovered ${kind} record could not be settled; it is kept for the next boot`,
            ).pipe(
              Effect.annotateLogs({ notificationID: background.notificationID, cause: Cause.pretty(cause) }),
              Effect.as(undefined),
            )
          }),
        )

      return Service.of({
        resumeSuspendedSessions: Effect.gen(function* () {
          const active = yield* execution.active
          const pending = yield* jobs.pendingBackground
          const children = pending.flatMap((background) =>
            background.status === "running" && background.recovery.kind === "subagent"
              ? [background.recovery.childSessionID]
              : [],
          )
          // Commands with a durable background record: the helper itself put them in the background.
          const backgrounded = new Set(
            pending.flatMap((background) => (background.recovery.kind === "shell" ? [background.recovery.shellID] : [])),
          )
          // Early notices wait for recovery's accounting, including Sessions that exhaust their budget.
          const suspended = new Set(
            [...(yield* store.listSuspended()), ...children].filter((sessionID) => !active.has(sessionID)),
          )
          // ACF: CP-ocp-065 C-6: every claimed child not owned by a running background record is released: a
          // foreground subagent whose caller's call ended with the crash, or a child driven directly. Nothing
          // resumes it, so its foreground commands are stopped and its stale tool calls settled now, and results
          // owed to it are marked `abandoned`: they are delivered as evidence unless its caller continues it first.
          // This also covers upstream's release of orphaned children, of a cancelled child's leftover claim and of
          // Code Mode `agent()` children; upstream's resumption of directly driven children (#63415) does not apply.
          // Each claim is cleared only once its cleanup is done, so a second crash in between leaves it for the next
          // sweep; a child whose cleanup fails keeps its claim and is not resumed here. The results owed to it are
          // marked first (review B5): a crash after the release but before the marks would leave a later sweep blind
          // to the owner, and a descendant's result would then wake it.
          const released = new Set(yield* store.childClaims(children))
          // Children held after a failed cleanup (review B5): a released child whose cleanup failed (below), or a
          // recovered child whose cut commands could not be stopped or whose calls could not be settled (further
          // down). None is resumed over a command that may still run; its claim stays for the next boot, results owed
          // to it are marked as abandoned, and no recovered result wakes it until an admitted continuation runs it
          // (a slot only reserved for one does not count: its admission may fail). This in-memory hold decides the
          // wake for every recovered result (a reattached command, a video, a recovered subagent's early and final
          // answers), so a failed write of the durable mark cannot authorize a turn; the marks serve the replay.
          const unsettled = new Set<SessionSchema.ID>()
          const held = (parent: SessionSchema.ID) =>
            Effect.suspend(() =>
              unsettled.has(parent) ? jobs.admitted(parent).pipe(Effect.map((admitted) => !admitted)) : Effect.succeed(false),
            )
          const sweep: Sweep = { suspended, held }
          // Results owed to a child this sweep does not resume are marked `abandoned`, so none wakes it while nothing
          // runs it; once its caller continues it (its Job runs again) they wake it as before. A failed write is logged
          // here and fails the caller's cleanup.
          const abandon = (owner: SessionSchema.ID) =>
            Effect.forEach(
              pending.filter(
                (background) => background.recovery.kind === "subagent" && background.recovery.parentSessionID === owner,
              ),
              (background) => jobs.mark({ notificationID: background.notificationID }, { abandoned: true }),
              { discard: true },
            ).pipe(
              Effect.tapCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.void
                  : Effect.logWarning("Results owed to a held subagent could not be marked as abandoned").pipe(
                      Effect.annotateLogs({ owner, cause: Cause.pretty(cause) }),
                    ),
              ),
            )
          yield* Effect.forEach(
            released,
            (child) =>
              abandon(child).pipe(
                Effect.andThen(settleHelperCalls(child, backgrounded)),
                Effect.andThen(SessionRunnerLLM.settleStaleTools(store, bus, child)),
                Effect.andThen(store.release(child)),
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.interrupt
                    : Effect.sync(() => unsettled.add(child)).pipe(
                        Effect.andThen(
                          Effect.logWarning("Released subagent could not be settled; its claim is kept for the next boot"),
                        ),
                        Effect.annotateLogs({ child, cause: Cause.pretty(cause) }),
                      ),
                ),
              ),
            { discard: true },
          )
          const records = pending.map((background) =>
            background.recovery.kind === "subagent" && released.has(background.recovery.parentSessionID)
              ? { ...background, abandoned: true }
              : background,
          )

          const state = { defer: true }
          const wakes = new Set<SessionSchema.ID>()
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              state.defer = false
              yield* Effect.forEach(wakes, (sessionID) => Effect.ignoreCause(wake(sessionID)), { discard: true })
              // Async observers consult this set at delivery; later completions wake parents normally.
              suspended.clear()
            }),
          )
          // Hold notice wakes until every suspended session has counted its attempt, so a woken
          // child cannot settle mid-sweep and wake its parent past that budget.
          const notices: Notices = {
            synthetic: (input) =>
              sessions.synthetic({ ...input, resume: false }).pipe(
                Effect.tap(() =>
                  Effect.gen(function* () {
                    if (suspended.has(input.sessionID)) return
                    // Review B5: a held helper is not woken by the result of work recovered for it (a reattached
                    // command, a video), also after the sweep; the result waits in its inbox (`held` above).
                    if (yield* held(input.sessionID)) return
                    if (!state.defer) return yield* wake(input.sessionID)
                    wakes.add(input.sessionID)
                  }),
                ),
                Effect.uninterruptible,
              ),
          }
          // A record of other work than the running slot is still this sweep's to settle (CP-ocp-065 audit F5).
          const recoverable = Effect.fnUntraced(function* (background: Job.Background) {
            const current = yield* jobs.get(background.id)
            return !(
              current?.status === "running" &&
              (background.recovery.kind !== "subagent" || current.notificationID === background.notificationID)
            )
          })
          // Shell and tool outcomes first, then calls a killed server left unsettled, and only then recovered children,
          // whose first resume would otherwise fail their own unsettled shell calls.
          const reattached = new Set<string>()
          yield* Effect.forEach(
            records,
            (background) =>
              contained(
                background,
                Effect.gen(function* () {
                  const recovery = background.recovery
                  if (recovery.kind === "subagent" || !(yield* recoverable(background))) return
                  if (recovery.kind === "shell" && recovery.attach === true)
                    return yield* recoverAttachedCommand(background, recovery)
                  if (recovery.kind === "shell")
                    return yield* recoverShellJob(background, recovery, notices, reattached)
                  if (recovery.kind === "video") return yield* recoverVideoJob(background, recovery, notices)
                  yield* recoverToolJob(background, recovery)
                }),
              ),
            { discard: true },
          )
          // Released children's calls were settled above. A recovered child's run is a live delegated run: its cut
          // foreground commands are stopped and its calls settled as interrupted, as for a released child, before it
          // resumes. Any other suspended session (a top-level one) takes upstream's move to the background (#62978).
          const recovering = new Set(children)
          // Adds recovered children whose cleanup fails to `unsettled` (declared with the released children above).
          yield* Effect.forEach(
            [...suspended].filter((sessionID) => !released.has(sessionID)),
            (sessionID) =>
              recovering.has(sessionID)
                ? // Contained like the released children above: one child's failure does not stop the others.
                  settleHelperCalls(sessionID, backgrounded).pipe(
                    Effect.andThen(SessionRunnerLLM.settleStaleTools(store, bus, sessionID)),
                    Effect.catchCause((cause) =>
                      Cause.hasInterruptsOnly(cause)
                        ? Effect.interrupt
                        : Effect.sync(() => unsettled.add(sessionID)).pipe(
                            Effect.andThen(
                              Effect.logWarning(
                                "Recovered subagent's tool calls could not be settled; it is not resumed and is kept for the next boot",
                              ),
                            ),
                            Effect.annotateLogs({ sessionID, cause: Cause.pretty(cause) }),
                            // A failed mark write is logged by `abandon`; the hold still keeps its results from waking it.
                            Effect.andThen(abandon(sessionID).pipe(Effect.ignoreCause)),
                          ),
                    ),
                  )
                : settleBackgroundedCalls(sessionID, notices, reattached).pipe(
                    Effect.catch((error) =>
                      Effect.logWarning("failed to settle backgrounded shell calls", { sessionID, error }),
                    ),
                  ),
            { discard: true },
          )
          // Subagent records: replays, superseded and exhausted runs settle now; running children only count their
          // attempt. They start after every other suspended Session has counted its own (#63367).
          const resumable: Array<{
            readonly background: Job.Background
            readonly recovery: Extract<Job.Recovery, { kind: "subagent" }>
          }> = []
          yield* Effect.forEach(
            records,
            (background) =>
              contained(
                background,
                Effect.gen(function* () {
                  const recovery = background.recovery
                  if (recovery.kind !== "subagent" || !(yield* recoverable(background))) return
                  // Its attempt is not counted and nothing starts it: the next boot retries its cleanup.
                  if (background.status === "running" && unsettled.has(recovery.childSessionID)) return
                  if (yield* prepareSubagent(background, recovery, sweep)) resumable.push({ background, recovery })
                }),
              ),
            { discard: true },
          )

          // Background completion can wake a parent, so inspect local ownership only after recovery. Account for
          // every claimed execution before starting any of them, leaving running jobs to SubagentJob; a released
          // child whose cleanup failed keeps its claim and is not resumed.
          const resumed = yield* execution.active
          const direct = yield* Effect.filter(
            (yield* store.listSuspended()).filter(
              (sessionID) => !resumed.has(sessionID) && !recovering.has(sessionID) && !released.has(sessionID),
            ),
            (sessionID) => prepareResume(sessionID),
          )
          yield* Effect.forEach(
            direct,
            Effect.fnUntraced(function* (sessionID) {
              suspended.delete(sessionID)
              yield* execution.resume(sessionID).pipe(Effect.ignore, Effect.forkIn(scope))
            }),
            { concurrency: "unbounded", discard: true },
          )

          // Start recovered children only now: their answers, early and final, wake parents, so each parent's
          // restart attempt must already be counted. A parent still suspended here (its budget spent) is not woken while
          // the sweep runs; once it ends (the set is cleared), later answers wake it normally, as in B and upstream.
          yield* Effect.forEach(
            resumable,
            ({ background, recovery }) =>
              contained(
                background,
                startSubagent(background, recovery, sweep).pipe(
                  Effect.ensuring(Effect.sync(() => suspended.delete(recovery.childSessionID))),
                ),
              ),
            { discard: true },
          )
        }).pipe(Effect.scoped),
      })
    }),
  )

export const node = makeGlobalNode({
  service: Service,
  layer: layer(),
  deps: [
    SessionStore.node,
    SessionExecution.node,
    Bus.node,
    Job.node,
    Session.node,
    SubagentJob.node,
    Instance.node,
    Database.node,
    Shell.daemonNode,
  ],
})
