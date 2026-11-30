export * as SubagentJob from "./subagent-job.js"

import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, PubSub, Schema, Scope, Semaphore, Stream } from "effect"
import { Node } from "@opencode/util/effect/app-node"
import type { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { Instance } from "../instance/service.js"
import { Job } from "../job.js"
import { Session } from "../session.js"
import { AttachedReturn } from "./attached-return.js"
import { SyntheticConflictError } from "./error.js"
import { SessionEvent } from "./event.js"
import { SessionExecution } from "./execution.js"
import { SessionInbox } from "./inbox.js"
import { SessionMessage } from "./message.js"
import { SessionNotice } from "./notice.js"
import { SessionSchema } from "./schema.js"
import { SessionStore } from "./store.js"
import { SubagentCompletion } from "./subagent-completion.js"

// CP-ocp-065. Adapts v2's subagent Job lifecycle to the ACF delegation contract:
// - C-2 launch handshake: the child's generation is registered (or joined with a reservation) before its prompt is
//   admitted, so a child never works on a prompt before its Job exists; a run seals itself before its result is
//   chosen, and the result is taken from that run only. Every consumer is bound to the accepted generation.
// - C-4 delivery dispositions: already-admitted notices are only acknowledged; failures are retried, and an
//   exhausted delivery is marked and reported in the waiting parent's result.
// - DD-2 B (lead decision from the maintainer's direction): an answer finished just before a follow-up is read is sent to an
//   async caller at once; an unsent answer is bundled into the end-of-run result, in transcript order.
// - C-3 branch stop: a stop request stops the stopped session's live branch top-down, waits for it to settle and
//   stores a summary; its notices become evidence.

type Recovery = Extract<Job.Recovery, { kind: "subagent" }>
type CommandNotice = { readonly text: string; readonly metadata: Record<string, unknown> }

export class CallerStoppingError extends Schema.TaggedError<CallerStoppingError>()(
  "SubagentJob.CallerStoppingError",
  { sessionID: SessionSchema.ID },
) {}

/** A run that ended in failure; its message is the formatted result its caller receives (CP-ocp-065 C-5). */
export class RunFailedError extends Schema.TaggedError<RunFailedError>()("SubagentJob.RunFailedError", {
  body: Schema.String,
}) {
  override get message() {
    return this.body
  }
}

/** A launch's accepted generation and the effect awaiting that generation's outcome (fidelity M3). */
export type Accepted = {
  readonly type: "started" | "joined"
  readonly info: Job.Info
  readonly generation: number
  readonly outcome: Effect.Effect<Job.Info>
  /** The accepted generation's mode: for a join, the running call's. */
  readonly background: boolean
}

export type DeliverInput = Pick<Job.Info, "status" | "output" | "error"> & {
  readonly recovery: Recovery
  readonly notificationID?: SessionMessage.ID
  readonly resume?: boolean
  /**
   * Read with the disposition: true while the parent is held (restart, review B5) and must not be woken. The notice is
   * then a stored notice, as under an `abandoned` mark, whether or not that mark could be written.
   */
  readonly held?: Effect.Effect<boolean>
  readonly generation?: number
  readonly cause?: string
  /** Record marks, for a record with no entry in this process. */
  readonly marks?: Job.Marks
}

export type ObserveOptions = {
  /**
   * Read at each delivery: false while the parent must not be woken (restart's accounting); the notice is then
   * admitted for the parent's next run.
   */
  readonly resume?: () => boolean | undefined
  /** As `DeliverInput.held`, for the generation's early answers and its final one. */
  readonly held?: Effect.Effect<boolean>
}

export interface Interface {
  /**
   * Registers or joins the child's generation around the prompt admission `admit`, which must not wake. A new
   * generation started with `background` is a background generation from the outset.
   */
  readonly launch: <E>(input: {
    readonly recovery: Recovery
    readonly admit: Effect.Effect<unknown, E>
    readonly background?: boolean
  }) => Effect.Effect<Accepted, E | CallerStoppingError>
  /** Watches a background generation: early answers and its completion notice. Once per generation. */
  readonly observe: (
    recovery: Recovery,
    accepted: Pick<Accepted, "generation" | "outcome">,
    options?: ObserveOptions,
  ) => Effect.Effect<void>
  /** Restarts a recovered running child's generation in the background; the caller observes it. */
  readonly recover: (background: Job.Background, recovery: Recovery) => Effect.Effect<Accepted | undefined>
  /** The shared delivery path for a settled generation's notice. */
  readonly deliver: (input: DeliverInput) => Effect.Effect<void>
  /** CP-ocp-083: observe before background publication; the handoff reports full inline delivery on every exit. */
  readonly command: (input: {
    readonly id: string
    readonly generation: number
    readonly recovery: Extract<Job.Recovery, { kind: "shell" }>
    readonly handoff: Deferred.Deferred<boolean>
    readonly notice: (info: Job.Info) => Effect.Effect<CommandNotice>
  }) => Effect.Effect<boolean>
  readonly recoverCommand: (background: Job.Background, notice: CommandNotice) => Effect.Effect<void>
  /**
   * A stop request (server Stop endpoint): interrupt natively and stop the live branch. With `generation`, the stop is
   * of that run of the session only: when the session's running job is no longer that generation, nothing is stopped
   * and it returns false.
   */
  readonly stop: (
    sessionID: SessionSchema.ID,
    options?: { readonly resume?: boolean; readonly generation?: number },
  ) => Effect.Effect<boolean>
  /**
   * A client's cancel of one job (`experimental.job.cancel`, upstream #60698). A running subagent's job is the
   * subagent's branch, so it is stopped as `stop` stops it, bound to the run the cancel looked up; any other job is
   * cancelled.
   */
  readonly cancel: (id: string) => Effect.Effect<void>
  /**
   * CP-ocp-122: interrupts only the session's own execution, natively. The subagents under it keep running and their
   * results are delivered and wake it as usual. A later `stop` closes the branch.
   */
  readonly interrupt: (sessionID: SessionSchema.ID, options?: { readonly resume?: boolean }) => Effect.Effect<boolean>
  /** Whether the session's status line reports no attached async subagents left (CP-ocp-066 C-1). */
  readonly zero: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
  /** The failure report of a recorded run that will not be resumed (C-5; restart exhaustion). */
  readonly exhausted: (recovery: Recovery, cause: string) => Effect.Effect<string>
  /** CP-ocp-103: registers the one Stop extension. With none registered, every path is native. */
  readonly extend: (extension: Extension) => Effect.Effect<void>
  /** CP-ocp-103: whether the session, or an ancestor, is under a stop intent (the native predicate). */
  readonly stopped: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
  /** CP-ocp-103: runs the effect under the delivery lock native deliveries and stop intents take. */
  readonly withDeliveryLock: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  /**
   * The parents a subagent's result was admitted to without a wake (`deliver`): a stored notice, a stop or a staged
   * revert that blocked the wake, or a caller that asked for none. No turn of the parent follows from that result, so
   * the phone push watcher reads this to send a finished turn it held for the result (V2-17, review CR-03).
   */
  readonly unwoken: Stream.Stream<SessionSchema.ID>
}

/**
 * CP-ocp-103: what a native Stop calls into (ACF native Interlink, 2.8). `captureStop` reads the stopped session's own
 * work; it takes no lock or gate and writes nothing, and is `undefined` when there is none. Its `commit` is one
 * conditional transaction that takes no lock, and yields the follow-up the Stop forks. A failure is logged and the
 * native path continues; an interruption propagates.
 */
export interface Extension {
  readonly captureStop: (sessionID: SessionSchema.ID) => Effect.Effect<StopCapture | undefined>
}

export interface StopCapture {
  readonly commit: Effect.Effect<Effect.Effect<void>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SubagentJob") {}

export interface Options {
  /** Delays in milliseconds before each delivery retry (C-4). */
  readonly retry?: ReadonlyArray<number>
}

const RETRY = [1_000, 4_000, 15_000]
const ROUNDS = 3

/** One run: where it began, whether early sends stopped, and the async launches still owed as it began (F2). */
type Run = {
  since?: number
  blocked: boolean
  debt: ReadonlyArray<SubagentCompletion.Launch>
  /** Launches a recovered run still owes with no recorded receipt, counted from its restart notice. */
  recovered: ReadonlyArray<SubagentCompletion.Launch>
}
type Intent = {
  readonly id: string
  readonly cause: string
  readonly epoch: number
  /** Notice ids of the durable records outstanding when the stop began. */
  readonly records: ReadonlySet<string>
  /** Done when the stop has finished: a successor run of the stopped session starts only then (review B1). */
  readonly done: Deferred.Deferred<void>
}
type Target = {
  readonly session: SessionSchema.ID
  readonly depth: number
  readonly job?: Job.Live
  readonly record?: Job.Background
  /** The outcome the target's run reached, for the stop summary. */
  readonly outcome?: Job.Status
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

const make = (options?: Options) =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const jobs = yield* Job.Service
    const execution = yield* SessionExecution.Service
    const store = yield* SessionStore.Service
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const scope = yield* Scope.Scope
    // Jobs and their completion observers outlive the plugin that launched them.
    // Fork with the global context too, rather than retaining the caller's location.
    const context = yield* Effect.context<never>()
    const retry = options?.retry ?? RETRY
    // Observed generations, run marks and early-answer watchers by `${child}:${generation}`; process-local.
    const observed = new Set<string>()
    const runs = new Map<string, Run>()
    const watchers = new Map<string, Fiber.Fiber<void>>()
    // Stop requests whose branch walk is in progress, by stopped session.
    const intents = new Map<SessionSchema.ID, Intent>()
    // Audit F6: a stop registers its intent under this lock, and a delivery classifies and commits each admission
    // attempt, then decides its wake, under it. A notice committed once a stop has begun is a stored notice, and
    // none wakes the stopped receiver.
    const lock = Semaphore.makeUnsafe(1)
    // CP-ocp-103: the one Stop extension, registered once by ACF native Interlink when it is enabled.
    let extension: Extension | undefined
    // Parents a result was admitted to without a wake (`Interface.unwoken`).
    const unwoken = yield* PubSub.unbounded<SessionSchema.ID>()
    const key = (child: SessionSchema.ID, generation: number) => `${child}:${generation}`
    // Async launches the child still awaits as its run begins, by notice id (F2).
    const debtOf = (child: SessionSchema.ID) =>
      AttachedReturn.outstanding(jobs, db, child).pipe(
        Effect.map((records) => records.map((record) => ({ notificationID: record.notificationID }))),
      )
    // One run's messages in stored order: after its start mark, or after the child's last user message (older records).
    const runMessages = (child: SessionSchema.ID, since: number | undefined) =>
      since === undefined
        ? store.messages({ sessionID: child, order: "asc" }).pipe(Effect.map(SubagentCompletion.legacyRun))
        : store.messages({ sessionID: child, order: "asc", afterSeq: since })
    const fork = <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(Effect.asVoid, Effect.forkIn(scope, { startImmediately: true }), Effect.setContext(context))

    // The nearest session from `from` (inclusive) up its persistent parent chain that is under a stop intent.
    const under = Effect.fnUntraced(function* (from: SessionSchema.ID | undefined) {
      const seen = new Set<SessionSchema.ID>()
      let current = from
      while (current !== undefined && !seen.has(current)) {
        seen.add(current)
        const intent = intents.get(current)
        if (intent) return intent
        current = (yield* store.get(current))?.parentID
      }
      return undefined
    })

    /** The receiver, or one of its ancestors, is under a stop whose epoch covers this generation. */
    const stopped = Effect.fnUntraced(function* (receiver: SessionSchema.ID, generation?: number) {
      if (intents.size === 0) return false
      const intent = yield* under(receiver)
      return intent !== undefined && (generation === undefined || generation <= intent.epoch)
    })

    // C-2 step 1 (M6): a caller strictly beneath a stopping session, not itself a successor started after the stop.
    const fenced = Effect.fnUntraced(function* (caller: SessionSchema.ID) {
      if (intents.size === 0) return false
      const intent = yield* under((yield* store.get(caller))?.parentID)
      if (intent === undefined) return false
      const own = yield* jobs.get(caller)
      return !(own?.status === "running" && (own.generation ?? 0) > intent.epoch)
    })

    // Admission with C-4's transient retry. Interruption propagates; everything else is retried. Every notice is
    // admitted without waking its receiver (the caller decides the wake). With `passive`, each attempt reads the
    // stop disposition and commits under the stop lock, so a row committed once a stop has begun is a stored notice
    // and one committed before it is the stop's own pre-existing input (audit F6, confirmation F6).
    const admit = Effect.fnUntraced(function* (input: {
      readonly id?: SessionMessage.ID
      readonly sessionID: SessionSchema.ID
      readonly description: string
      readonly text: string
      readonly metadata: Record<string, unknown>
      /** Admit as a stored notice (CP-ocp-060) with this marker. */
      readonly notice?: { readonly producer: string; readonly key: string }
      /** Whether the notice must be passive evidence: a stored notice keyed by its id (requires `id`). */
      readonly passive?: Effect.Effect<boolean>
      readonly producer?: string
    }) {
      const attempt = lock.withPermit(
        Effect.gen(function* () {
          const evidence = input.notice !== undefined || (input.passive === undefined ? false : yield* input.passive)
          const notice =
            input.notice ??
            (evidence && input.id !== undefined ? { producer: input.producer ?? "subagent", key: input.id } : undefined)
          const outcome = yield* sessions
            .synthetic({
              ...(input.id ? { id: input.id } : {}),
              sessionID: input.sessionID,
              resume: false,
              description: input.description,
              text: input.text,
              metadata: notice === undefined ? input.metadata : { ...input.metadata, [SessionNotice.KEY]: notice },
            })
            .pipe(
              Effect.as("admitted" as const),
              Effect.catchTag("Session.NotFoundError", () => Effect.succeed("deleted" as const)),
            )
          return { outcome, evidence }
        }),
      )
      for (const delay of [0, ...retry]) {
        if (delay > 0) yield* Effect.sleep(delay)
        const exit = yield* Effect.exit(attempt)
        if (Exit.isSuccess(exit)) return exit.value
        if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.interrupt
        // A conflicting row under the same id is a defect, not a transient failure: never retried or marked.
        const error = Cause.squash(exit.cause)
        if (error instanceof SyntheticConflictError) return yield* Effect.die(error)
        yield* Effect.logWarning("Subagent notice admission failed", { sessionID: input.sessionID, id: input.id }).pipe(
          Effect.annotateLogs({ cause: Cause.pretty(exit.cause) }),
        )
      }
      return { outcome: "failed" as const, evidence: false }
    })

    const ack = (notificationID: SessionMessage.ID) =>
      jobs
        .completeBackground(notificationID)
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Subagent notice acknowledgement failed", { notificationID }).pipe(
              Effect.annotateLogs({ cause: Cause.pretty(cause) }),
            ),
          ),
        )

    // Wakes an admitted notice's receiver unless, read again under the stop lock, it must stay passive: a notice
    // committed just before a stop is input the stop found, never a wake after it. Mirrors the native admission
    // wake, which a reverted session skips.
    // Whether it woke the receiver.
    const wake = (receiver: SessionSchema.ID, passive: Effect.Effect<boolean>) =>
      lock.withPermit(
        Effect.gen(function* () {
          if (yield* passive) return false
          if ((yield* store.get(receiver))?.revert) return false
          yield* execution.wake(receiver)
          return true
        }),
      )

    const deliver: Interface["deliver"] = Effect.fn("SubagentJob.deliver")(function* (input) {
      if (input.status === "running") return
      const recovery = input.recovery
      const parent = recovery.parentSessionID
      const id = input.notificationID
      // Already admitted: acknowledge only, never re-admit or reclassify.
      if (id !== undefined && (yield* AttachedReturn.admitted(db, parent, id))) return yield* ack(id)
      const marks = (id === undefined ? undefined : yield* jobs.marks({ notificationID: id })) ?? input.marks
      const cause = input.cause ?? marks?.cause
      // The disposition, read at each admission attempt and again at the wake (F6): a stop covering this
      // generation, or a stop or exhaustion mark on its record; or (C-6) a parent a crash left without its caller,
      // unless that caller has continued it since.
      const passive = Effect.gen(function* () {
        if (yield* stopped(parent, input.generation)) return true
        const current = (id === undefined ? undefined : yield* jobs.marks({ notificationID: id })) ?? input.marks
        if (current?.evidence === true) return true
        // Review B5: only an admitted continuation of the parent lifts the hold, not a slot reserved for one.
        if (current?.abandoned === true && !(yield* jobs.admitted(parent))) return true
        return input.held === undefined ? false : yield* input.held
      })
      const admitted = yield* admit({
        id,
        sessionID: parent,
        description: recovery.description,
        text: SubagentCompletion.notice(recovery, input.status, SubagentCompletion.outcome({ ...input, cause })),
        metadata: { source: "subagent", childID: recovery.childSessionID, agent: recovery.agent, state: input.status },
        passive,
      })
      if (admitted.outcome === "admitted") {
        yield* jobs.bump
        const woke = input.resume !== false && !admitted.evidence ? yield* wake(parent, passive) : false
        // Review CR-03: a result parked without a wake (a stored notice, a stop or a staged revert that came first, or
        // a caller that asked for none) starts no turn of the parent; the push watcher sends what it held for it.
        if (!woke) yield* PubSub.publish(unwoken, parent)
      }
      if (admitted.outcome !== "failed") return id === undefined ? undefined : yield* ack(id)
      yield* Effect.logError("Subagent result could not be delivered", {
        notificationID: id,
        childSessionID: recovery.childSessionID,
        parentSessionID: parent,
      })
      // A later replay is passive; a holding parent stops counting it and reports it in its result.
      if (id !== undefined) yield* jobs.mark({ notificationID: id }, { evidence: true, exhausted: true })
    })

    // Commands use the same admission lock, dispositions, retries and wake as async subagents (CP-ocp-083).
    const deliverCommand = Effect.fnUntraced(function* (
      background: Job.Background,
      notice: CommandNotice,
      generation?: number,
      resume = true,
    ) {
      const recovery = background.recovery
      if (recovery.kind !== "shell") return
      const id = background.notificationID
      const owner = recovery.sessionID
      if (yield* AttachedReturn.admitted(db, owner, id)) return yield* ack(id)
      const passive = Effect.gen(function* () {
        return (
          (yield* stopped(owner, generation)) ||
          ((yield* jobs.marks({ notificationID: id })) ?? background).evidence === true
        )
      })
      const admitted = yield* admit({
        id,
        sessionID: owner,
        description: recovery.command,
        text: notice.text,
        metadata: { ...notice.metadata, attach: true },
        passive,
        producer: "shell",
      })
      if (admitted.outcome === "admitted") {
        yield* jobs.bump
        if (resume && !admitted.evidence) yield* wake(owner, passive)
      }
      if (admitted.outcome !== "failed") return yield* ack(id)
      yield* Effect.logError("Attached command result could not be delivered", { notificationID: id, sessionID: owner })
      yield* jobs.mark({ notificationID: id }, { evidence: true, exhausted: true })
    })

    const command: Interface["command"] = Effect.fn("SubagentJob.command")(function* (input) {
      if ((yield* execution.isStopping(input.recovery.sessionID)) || (yield* fenced(input.recovery.sessionID))) return false
      yield* fork(
        Effect.gen(function* () {
          const settled = (yield* jobs.wait({ id: input.id })).info
          const inline = yield* Deferred.await(input.handoff)
          const current = yield* jobs.get(input.id)
          if (!settled || !current?.notificationID || current.generation !== input.generation) return
          if (inline) return yield* ack(current.notificationID)
          yield* deliverCommand(
            { ...current, recovery: input.recovery, notificationID: current.notificationID },
            yield* input.notice(settled),
            input.generation,
          )
        }),
      )
      return true
    })
    const recoverCommand: Interface["recoverCommand"] = (background, notice) =>
      deliverCommand(background, notice, undefined, false)

    // DD-2 B: a follow-up was promoted into the child; send the answer finished just before it, once, in order.
    const early = Effect.fnUntraced(function* (
      recovery: Recovery,
      generation: number,
      inboxID: SessionMessage.ID,
      options?: ObserveOptions,
    ) {
      const run = runs.get(key(recovery.childSessionID, generation))
      if (run?.since === undefined || run.blocked) return
      const messages = yield* store.messages({ sessionID: recovery.childSessionID, order: "asc", afterSeq: run.since })
      const index = messages.findIndex((message) => message.id === inboxID)
      if (index < 0 || messages[index]?.type !== "user") return
      const before = messages.slice(0, index)
      const reply = before
        .slice(before.findLastIndex((message) => message.type === "user") + 1)
        .findLast((message) => message.type === "assistant")
      if (reply === undefined || !SubagentCompletion.final(reply)) return
      // A yield (async work it launched, in this run or before it, still owes it a result) is never an answer. The
      // whole run is read, so launch debt is placed at its receipt (confirmation N2); a reply's eligibility depends
      // only on what precedes it.
      if (SubagentCompletion.eligibility(messages, run.debt, run.recovered).get(reply.id) !== true) return
      const id = SubagentCompletion.earlyID(reply.id)
      if (yield* AttachedReturn.admitted(db, recovery.parentSessionID, id)) return
      // Passive under a stop covering the parent, or once this generation is marked by one (confirmation F6); or, as
      // for the final answer (C-6, review B5), when the parent is held after a restart and nothing runs it.
      const passive = Effect.gen(function* () {
        if (yield* stopped(recovery.parentSessionID, generation)) return true
        const current = yield* jobs.marks({ id: recovery.childSessionID, generation })
        if (current?.evidence === true) return true
        if (current?.abandoned === true && !(yield* jobs.admitted(recovery.parentSessionID))) return true
        return options?.held === undefined ? false : yield* options.held
      })
      const admitted = yield* admit({
        id,
        sessionID: recovery.parentSessionID,
        description: recovery.description,
        text: SubagentCompletion.notice(
          recovery,
          "completed",
          [SubagentCompletion.EARLY_HEADING, "", SubagentCompletion.text(reply)].join("\n"),
        ),
        metadata: {
          source: "subagent",
          childID: recovery.childSessionID,
          agent: recovery.agent,
          state: "completed",
          reply: reply.id,
        },
        passive,
      })
      if (admitted.outcome === "admitted") {
        yield* jobs.bump
        // Restart's wake rule applies to early answers as to the final one (#63367): while the parent's restart
        // attempt is uncounted, or its budget is spent, the answer waits in its inbox for the parent's next run.
        if (!admitted.evidence && options?.resume?.() !== false) yield* wake(recovery.parentSessionID, passive)
        return
      }
      if (admitted.outcome !== "failed") return
      // Separate deliveries must not overtake one another: later answers of this run are bundled instead.
      run.blocked = true
      yield* Effect.logError("Early subagent answer could not be delivered", { id })
    })

    const watch = Effect.fnUntraced(function* (
      recovery: Recovery,
      generation: number,
      options?: ObserveOptions,
    ) {
      const id = key(recovery.childSessionID, generation)
      // Nothing between this check and registration: a run that already ended is never watched, and its exit always
      // finds the watcher it must stop.
      const run = runs.get(id)
      if (watchers.has(id) || run === undefined) return
      const fiber = yield* bus.subscribe(SessionEvent.InboxDelivered).pipe(
        Stream.filter((event) => event.data.sessionID === recovery.childSessionID),
        // The check-and-send is uninterruptible: the run's final selection interrupts and awaits this watcher, so an
        // answer is either already sent (and left out of the bundle) or bundled, never both.
        Stream.runForEach((event) =>
          Effect.uninterruptible(early(recovery, generation, event.data.inboxID, options)).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : // Audit S2: a failed check may have skipped an answer; later answers are bundled in order instead.
                  Effect.sync(() => {
                    run.blocked = true
                  }).pipe(
                    Effect.andThen(
                      Effect.logError("Early subagent answer check failed").pipe(
                        Effect.annotateLogs({ cause: Cause.pretty(cause) }),
                      ),
                    ),
                  ),
            ),
          ),
        ),
        Effect.forkIn(scope, { startImmediately: true }),
        Effect.setContext(context),
      )
      watchers.set(id, fiber)
    })

    const unwatch = (child: SessionSchema.ID, generation: number) =>
      Effect.suspend(() => {
        const id = key(child, generation)
        const fiber = watchers.get(id)
        watchers.delete(id)
        return fiber === undefined ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.asVoid)
      })

    // The run's result: undelivered-result headers, unsent earlier answers in order, then its last finished reply.
    // A failed run (`cause`, or a newest unclean step) fails with its formatted failure instead (C-5).
    const result = Effect.fnUntraced(function* (recovery: Recovery, run: Run, cause?: string) {
      const child = recovery.childSessionID
      const parent = recovery.parentSessionID
      const messages = yield* runMessages(child, run.since)
      const selected = SubagentCompletion.select(messages, run.debt, run.recovered)
      const sent = (message: SessionMessage.Info) =>
        AttachedReturn.admitted(db, parent, SubagentCompletion.earlyID(message.id))
      const earlier: SessionMessage.Assistant[] = []
      for (const message of selected.earlier) if (!(yield* sent(message))) earlier.push(message)
      const undelivered = (yield* AttachedReturn.undelivered(jobs, db, child)).flatMap((record) =>
        record.recovery.kind === "subagent" || (record.recovery.kind === "shell" && record.recovery.attach === true)
          ? [record.recovery]
          : [],
      )
      const resultSent = selected.result !== undefined && (yield* sent(selected.result))
      const failing = SubagentCompletion.controlling(messages)
      const reason = cause ?? (failing === undefined ? undefined : SubagentCompletion.stepCause(failing))
      if (reason !== undefined) {
        const last = selected.result
        // An unsent answer is owed in full; a yield is partial work.
        const answer = last !== undefined && selected.answer
        return yield* new RunFailedError({
          body: SubagentCompletion.failure({
            sessionID: child,
            cause: reason,
            messages,
            answers: answer && !resultSent ? [...earlier, last] : earlier,
            partial: last === undefined || answer || resultSent ? undefined : last,
            undelivered,
          }),
        })
      }
      return SubagentCompletion.compose({
        result: selected.result,
        sent: resultSent,
        earlier,
        undelivered,
        sessionID: child,
        failure: messages.findLast(SubagentCompletion.unclean),
      })
    })

    // A failed run's report (C-5). The known cause outlives a report that cannot read the run, whether the read fails
    // with a typed error or a database defect (slice-3 audit S1); an interruption still propagates.
    const reported = (recovery: Recovery, run: Run, cause: string): Effect.Effect<string> =>
      result(recovery, run, cause).pipe(
        Effect.catchCause((failure) => {
          if (Cause.hasInterruptsOnly(failure)) return Effect.interrupt
          const error = Cause.squash(failure)
          if (error instanceof RunFailedError) return Effect.succeed(error.body)
          return Effect.logWarning("Subagent failure report could not read its run").pipe(
            Effect.annotateLogs({ child: recovery.childSessionID, cause: Cause.pretty(failure) }),
            Effect.as(SubagentCompletion.failure({ sessionID: recovery.childSessionID, cause, messages: [] })),
          )
        }),
      )

    // After its run's resume returns: drain whatever joiners admitted before the seal, without a forced request.
    // An item the drain leaves in place ends the loop rather than spinning on it.
    // A passive drain only awaits work already running and never wakes the child itself.
    const quiesce = (child: SessionSchema.ID, last?: SessionMessage.ID, passive = false): Effect.Effect<void, unknown> =>
      Effect.gen(function* () {
        // A stopping child is cancelled by its settled hook; wait it out rather than start a fresh drain.
        if (yield* execution.isStopping(child))
          return yield* execution.awaitIdle(child).pipe(Effect.andThen(quiesce(child, last, passive)))
        if (yield* execution.isActive(child))
          return yield* execution.resume(child).pipe(Effect.andThen(quiesce(child, last, passive)))
        if (passive) return
        const next = yield* SessionInbox.nextPromotable(db, child, "input")
        if (next === undefined) return
        if (next.id === last)
          return yield* Effect.logWarning("Subagent input was not promoted after its run", { child, id: next.id })
        yield* execution.wake(child)
        yield* execution.resume(child)
        return yield* quiesce(child, next.id)
      })

    const runOf = (
      recovery: Recovery,
      run: Run,
      generation: { value: number },
      admitted: Effect.Effect<void, unknown>,
    ): Effect.Effect<string, unknown> =>
      Effect.gen(function* () {
        const child = recovery.childSessionID
        yield* admitted
        // Review B1: a successor admitted while a stop of this session is in progress starts once that stop has
        // finished, so the stop's native interrupt, which is session-wide, cannot reach it.
        const stopping = intents.get(child)
        if (stopping !== undefined && generation.value > stopping.epoch) yield* Deferred.await(stopping.done)
        // A run is sealed before its result is chosen, and joiners admitted before the seal are drained into it.
        const settle = jobs.seal(child, generation.value).pipe(Effect.andThen(quiesce(child)))
        // C-5: a failed drain is reported with its cause and the run's evidence; an interrupt stays a cancellation.
        const cause = yield* execution.resume(child).pipe(
          Effect.andThen(settle),
          Effect.as(undefined),
          Effect.catchCause((failure) =>
            Cause.hasInterruptsOnly(failure)
              ? Effect.failCause(failure)
              : // Slice-3 audit M2: a failed run is sealed too before it is reported, so no follow-up joins the run
                // being reported, and a follow-up that joined first is drained into it rather than left running with
                // no route for its answer. The input the failed drain left in place is not retried by this drain (a
                // follow-up's own wake may still run it, as natively). A failed read of that input does not skip the
                // seal (confirmation M2), and with the leftover unknown the drain is passive: it awaits work already
                // running (a follow-up's own wake) and wakes nothing itself (third confirmation). A failure of the
                // drain is logged; the first cause is the one reported.
                SessionInbox.nextPromotable(db, child, "input").pipe(
                  Effect.map((left) => ({ known: true as const, left })),
                  Effect.catchCause((read) =>
                    Cause.hasInterruptsOnly(read) ? Effect.interrupt : Effect.succeed({ known: false as const }),
                  ),
                  Effect.flatMap((read) =>
                    jobs
                      .seal(child, generation.value)
                      .pipe(Effect.andThen(read.known ? quiesce(child, read.left?.id) : quiesce(child, undefined, true))),
                  ),
                  Effect.catchCause((again) =>
                    Cause.hasInterruptsOnly(again)
                      ? Effect.failCause(again)
                      : Effect.logWarning("Subagent run could not drain after its failure").pipe(
                          Effect.annotateLogs({ child, cause: Cause.pretty(again) }),
                        ),
                  ),
                  Effect.as(
                    Cause.prettyErrors(failure)
                      .map((error) => error.message || error.name)
                      .join("\n") || "unknown",
                  ),
                ),
          ),
        )
        yield* unwatch(child, generation.value)
        if (cause === undefined) return yield* result(recovery, run)
        return yield* new RunFailedError({ body: yield* reported(recovery, run, cause) })
      }).pipe(
        // Audit S1: a failed or cancelled run stops its watcher too. The generation is read at exit, not when the
        // run is built (it is assigned after registration; confirmation S1).
        Effect.ensuring(
          Effect.suspend(() => unwatch(recovery.childSessionID, generation.value)).pipe(
            Effect.andThen(Effect.sync(() => runs.delete(key(recovery.childSessionID, generation.value)))),
          ),
        ),
      )

    const launch = <E>(input: {
      readonly recovery: Recovery
      readonly admit: Effect.Effect<unknown, E>
      readonly background?: boolean
    }): Effect.Effect<Accepted, E | CallerStoppingError> =>
      // Audit F4: acquiring a generation or reservation and installing its cleanup is one uninterruptible step;
      // only the waits and the prompt's admission can be interrupted, and every exit releases what was acquired.
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const recovery = input.recovery
          const child = recovery.childSessionID
          const caller = recovery.parentSessionID
          // C-2 step 1: a dying caller's launch would run on with no owner. Checked before every registration attempt
          // and again once registered, so a stop that began while this launch waited is never missed (audit F10).
          const refused = Effect.gen(function* () {
            return (yield* execution.isStopping(caller)) || (yield* fenced(caller))
          })
          const run: Run = { blocked: false, debt: [], recovered: [] }
          const generation = { value: 0 }
          const admitted = Deferred.makeUnsafe<void, unknown>()
          while (true) {
            if (yield* refused) return yield* new CallerStoppingError({ sessionID: caller })
            const attached = yield* jobs
              .attach({
                id: child,
                type: "subagent",
                title: recovery.description,
                metadata: {},
                recovery,
                ...(input.background === true ? { background: true } : {}),
                run: runOf(recovery, run, generation, Deferred.await(admitted)),
              })
              .pipe(Effect.setContext(context))
            if (attached.type === "wait") {
              yield* restore(attached.until)
              continue
            }
            if (attached.type === "joined") {
              // Review B1: a follow-up never joins a run that a stop of this session is ending, since that run's
              // answers would never come. It waits for the stop to finish, then joins or starts the successor.
              const ending = intents.get(child)
              if (ending !== undefined && attached.generation <= ending.epoch) {
                yield* jobs.release(child, attached.generation)
                yield* restore(Deferred.await(ending.done))
                continue
              }
              // Every exit releases the reservation exactly once, including a failed fence read (confirmation N1);
              // only a successful admission wakes the child, before the release, so a seal that waits for the
              // release also covers the wake.
              const exit: Exit.Exit<unknown, E | CallerStoppingError> = yield* Effect.exit(
                Effect.gen(function* () {
                  if (yield* refused) return yield* new CallerStoppingError({ sessionID: caller })
                  return yield* restore(input.admit)
                }),
              )
              // Review B1: a successor admitted during a stop of this session has not started: it starts once the stop
              // has finished (`runOf`) and its first drain takes this input, so the follow-up wakes nothing now.
              const stopping = intents.get(child)
              const waiting = stopping !== undefined && attached.generation > stopping.epoch
              if (Exit.isSuccess(exit) && !waiting) yield* execution.wake(child)
              yield* jobs.release(child, attached.generation)
              if (Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause)
              return {
                type: "joined" as const,
                info: attached.info,
                generation: attached.generation,
                outcome: attached.outcome,
                background: attached.background,
              }
            }
            // A new generation: its run mark is read after registration, then its prompt is admitted. It stays
            // non-joinable, with no recoverable record, until that admission succeeds and its readiness (mark,
            // record, gate) is published (audit F3, F11; confirmation N1). On any other exit, a failed fence read or
            // readiness write included, the run fails and settles, which opens the gate: a waiting starter then
            // registers anew.
            generation.value = attached.generation
            runs.set(key(child, attached.generation), run)
            const exit: Exit.Exit<unknown, E | CallerStoppingError> = yield* Effect.exit(
              Effect.gen(function* () {
                if (yield* refused) return yield* new CallerStoppingError({ sessionID: caller })
                yield* restore(
                  Effect.gen(function* () {
                    run.since = yield* store.lastSeq(child)
                    run.debt = yield* debtOf(child)
                    yield* input.admit
                  }),
                )
                yield* jobs.ready(
                  child,
                  attached.generation,
                  run.since,
                  run.debt.flatMap((launch) => launch.notificationID ?? []),
                )
              }),
            )
            if (Exit.isSuccess(exit)) {
              yield* Deferred.done(admitted, Exit.void)
              const accepted = {
                type: "started" as const,
                info: attached.info,
                generation: attached.generation,
                outcome: attached.outcome,
                background: input.background === true,
              }
              // An async run is observed before the launch returns, so a caller interrupted on the way out never
              // leaves it running unobserved; the caller's own `observe` is then a no-op.
              if (accepted.background) yield* observe(recovery, accepted)
              return accepted
            }
            yield* Deferred.done(admitted, Exit.failCause(exit.cause))
            // The failed launch is reported to its caller; it must not become a notice too.
            const settled = yield* attached.outcome
            if (settled.notificationID !== undefined) yield* ack(settled.notificationID)
            return yield* Effect.failCause(exit.cause)
          }
        }),
      ).pipe(Effect.withSpan("SubagentJob.launch"))

    const observe: Interface["observe"] = Effect.fn("SubagentJob.observe")(function* (recovery, accepted, options) {
      const id = key(recovery.childSessionID, accepted.generation)
      if (observed.has(id)) return
      observed.add(id)
      // The completion route first, so it exists whatever happens to the optional early-answer watcher; a watcher
      // that cannot be set up degrades to ordered bundling in the final result (second confirmation R3).
      yield* fork(
        accepted.outcome.pipe(
          Effect.flatMap((info) =>
            deliver({
              ...info,
              recovery,
              generation: accepted.generation,
              resume: options?.resume?.(),
              held: options?.held,
            }),
          ),
          Effect.ensuring(Effect.sync(() => observed.delete(id))),
          // The global context drops the caller's span annotations; delivery is the parent session's work (#62806).
          Effect.annotateSpans("session.id", recovery.parentSessionID),
        ),
      )
      yield* watch(recovery, accepted.generation, options).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.sync(() => {
                const run = runs.get(id)
                if (run !== undefined) run.blocked = true
              }).pipe(
                Effect.andThen(
                  Effect.logError("Early subagent answer watcher could not start").pipe(
                    Effect.annotateLogs({ cause: Cause.pretty(cause) }),
                  ),
                ),
              ),
        ),
      )
    })

    // A recorded run as recovery resumes or reports it. Its own launch debt is as recorded when it began
    // (confirmation N2). Launches the child still owes that the record does not hold (all of them, for an older
    // record) lost their receipt in the crash: they count from the first restart notice (second confirmation R1).
    // `found` is kept in the record, so a later recovery of the same run still knows them once their results have
    // arrived and they are no longer owed (third confirmation).
    const recorded = Effect.fnUntraced(function* (recovery: Recovery) {
      const debt = (recovery.debt ?? []).map((notificationID) => ({ notificationID }))
      const known = new Set([...(recovery.debt ?? []), ...(recovery.recovered ?? [])])
      const found = (yield* debtOf(recovery.childSessionID)).flatMap((launch) =>
        known.has(launch.notificationID) ? [] : [launch.notificationID],
      )
      const ids = [...(recovery.recovered ?? []), ...found]
      const run: Run = {
        since: recovery.since,
        blocked: false,
        debt,
        recovered: ids.map((notificationID) => ({ notificationID })),
      }
      return { run, found, ids }
    })

    const recover: Interface["recover"] = Effect.fn("SubagentJob.recover")(function* (background, recovery) {
      const prepared = yield* recorded(recovery)
      const run = prepared.run
      const generation = { value: 0 }
      // Review B5: the record's marks as they stand now, not as the caller read them: a restart may have marked the
      // record since (`abandoned` for a held owner), and re-registration rewrites the durable record with these.
      const marks = (yield* jobs.marks({ notificationID: background.notificationID })) ?? Job.recordMarks(background)
      const attached = yield* jobs
        .attach({
          id: background.id,
          type: "subagent",
          title: recovery.description,
          notificationID: background.notificationID,
          recovery: prepared.found.length === 0 ? recovery : { ...recovery, recovered: prepared.ids },
          background: true,
          marks,
          run: runOf(recovery, run, generation, Effect.void),
        })
        .pipe(Effect.setContext(context), Effect.uninterruptible)
      // Another owner holds the child (audit F5): recovery keeps no reservation; its caller reconciles the record.
      if (attached.type === "joined") yield* jobs.release(background.id, attached.generation)
      if (attached.type !== "started") return undefined
      generation.value = attached.generation
      runs.set(key(recovery.childSessionID, attached.generation), run)
      yield* jobs.ready(background.id, attached.generation, undefined)
      return {
        type: "started" as const,
        info: attached.info,
        generation: attached.generation,
        outcome: attached.outcome,
        background: true,
      }
    })

    // C-3: every live item whose persistent parent chain reaches the stopped session, from this stop's epoch.
    const census = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, intent: Intent) {
      const parents = new Map<SessionSchema.ID, SessionSchema.ID | undefined>()
      const depth = Effect.fnUntraced(function* (from: SessionSchema.ID) {
        let current: SessionSchema.ID | undefined = from
        for (let steps = 0; current !== undefined && steps < 64; steps++) {
          if (current === sessionID) return steps
          if (!parents.has(current)) parents.set(current, (yield* store.get(current))?.parentID)
          current = parents.get(current)
        }
        return undefined
      })
      const targets: Target[] = []
      const live = yield* jobs.live
      // Records are keyed by their own notice, never by the child's current slot (audit F7), and a record belongs to
      // this stop only if its generation is not newer than the epoch, or, with no entry here, it was outstanding when
      // the stop began (audit F9).
      const owners = new Map<string, number>()
      for (const job of live) if (job.notificationID !== undefined) owners.set(job.notificationID, job.generation)
      const notices = new Set<string>()
      const sessions = new Set<SessionSchema.ID>()
      for (const job of live) {
        if (job.generation > intent.epoch) continue
        // Only an attached command joins a branch; an unattached command or a native image never does.
        if (job.recovery.kind !== "subagent") {
          if (job.recovery.kind !== "shell" || job.recovery.attach !== true || job.notificationID === undefined)
            continue
          const steps = yield* depth(job.recovery.sessionID)
          if (steps === undefined) continue
          notices.add(job.notificationID)
          targets.push({ session: job.recovery.sessionID, depth: steps + 1, job })
          continue
        }
        const steps = yield* depth(job.recovery.childSessionID)
        if (steps === undefined || steps === 0) continue
        if (job.notificationID !== undefined) notices.add(job.notificationID)
        sessions.add(job.recovery.childSessionID)
        targets.push({ session: job.recovery.childSessionID, depth: steps, job })
      }
      for (const background of yield* jobs.pendingBackground) {
        if (background.recovery.kind !== "subagent" || notices.has(background.notificationID)) continue
        const owner = owners.get(background.notificationID)
        if (owner === undefined ? !intent.records.has(background.notificationID) : owner > intent.epoch) continue
        const steps = yield* depth(background.recovery.childSessionID)
        if (steps === undefined || steps === 0) continue
        notices.add(background.notificationID)
        targets.push({ session: background.recovery.childSessionID, depth: steps, record: background })
      }
      for (const active of yield* execution.active) {
        if (sessions.has(active)) continue
        const steps = yield* depth(active)
        if (steps === undefined || steps === 0) continue
        // A generation started after the stop is successor work, not the stopped branch.
        const job = yield* jobs.get(active)
        if (job?.status === "running" && (job.generation ?? 0) > intent.epoch) continue
        sessions.add(active)
        targets.push({ session: active, depth: steps })
      }
      return targets.toSorted((a, b) => a.depth - b.depth)
    })

    const ident = (target: Target) =>
      target.job ? `${target.job.id}:${target.job.generation}` : (target.record?.notificationID ?? target.session)

    // Top-down by depth, then await closure; repeat while new targets appear, at most ROUNDS rounds.
    const branch = Effect.fnUntraced(function* (
      sessionID: SessionSchema.ID,
      intent: Intent,
      stoppedTargets: Target[],
      own: Fiber.Fiber<void>,
    ) {
      const done = new Set<string>()
      for (let round = 0; round < ROUNDS; round++) {
        const fresh = (yield* census(sessionID, intent)).filter((target) => !done.has(ident(target)))
        if (fresh.length === 0 && round > 0) return "complete" as const
        // Closure is the end of each execution this stop interrupted, not of successors started afterwards (F9): a
        // wait returns at once once the interrupted execution has settled (confirmation N3).
        const closing: Fiber.Fiber<void>[] = round === 0 ? [own] : []
        for (const target of fresh) {
          done.add(ident(target))
          // Marks are bound to the target's own notice or generation, so a replaced slot is never marked.
          const notice = target.job?.notificationID ?? target.record?.notificationID
          const marks = { evidence: true, cause: intent.cause }
          if (notice !== undefined) yield* jobs.mark({ notificationID: notice }, marks)
          else if (target.job) yield* jobs.mark({ id: target.job.id, generation: target.job.generation }, marks)
          // A record's run has settled; its session's live work is its own target. Otherwise interrupt first, after
          // re-reading the slot at the seam: a session now run by a generation newer than the stop is a successor.
          // The execution's settled hook cancels only the generation it was running (audit F1).
          if (target.record === undefined && target.job?.recovery.kind !== "shell") {
            const current = yield* jobs.get(target.session)
            if (!(current?.status === "running" && (current.generation ?? 0) > intent.epoch)) {
              // Captured before the interrupt, so the wait is bound to the execution this stop ends (R2).
              const settles = yield* execution.closing(target.session)
              yield* execution.interrupt(target.session)
              closing.push(yield* settles.pipe(Effect.forkChild({ startImmediately: true })))
            }
          }
          // Then cancel the captured generation. It reports the outcome that generation actually reached, also when
          // it settled meanwhile and its slot was replaced or acknowledged.
          const settled =
            target.job?.status === "running"
              ? ((yield* jobs.cancel(target.job.id, { generation: target.job.generation })) ?? (yield* target.job.outcome))
              : undefined
          stoppedTargets.push({ ...target, outcome: settled?.status ?? target.job?.status ?? target.record?.status })
        }
        yield* Effect.forEach(closing, Fiber.join, { discard: true })
      }
      const left = (yield* census(sessionID, intent)).filter((target) => !done.has(ident(target)))
      return left.length === 0 ? ("complete" as const) : ("incomplete" as const)
    })

    // C-3 step 6 (M7): one stored notice in the stopped session; never a turn.
    const summarize = Effect.fnUntraced(function* (
      sessionID: SessionSchema.ID,
      intent: Intent,
      targets: ReadonlyArray<Target>,
      status: "complete" | "incomplete" | "failed",
    ) {
      if (targets.length === 0 && status === "complete") return
      const commands = targets.flatMap((target) =>
        target.job?.recovery.kind === "shell" ? [{ target, recovery: target.job.recovery }] : [],
      )
      const subagents = targets.filter((target) => target.job?.recovery.kind !== "shell")
      const lines: string[] = []
      for (const target of subagents) {
        const recovery = target.job?.recovery ?? target.record?.recovery
        const subagent = recovery?.kind === "subagent" ? recovery : undefined
        const state = target.outcome ?? "unknown"
        const label = subagent?.description ?? (yield* store.get(target.session))?.title ?? "subagent"
        const agent = subagent?.agent === undefined ? "" : `${subagent.agent}, `
        lines.push(`- ${label} (${agent}sessionID ${target.session}): ${state === "running" ? "unknown" : state}`)
      }
      const end =
        status === "complete"
          ? "The branch stop finished."
          : status === "incomplete"
            ? `The branch stop did not finish: new subagent work was still appearing after ${ROUNDS} rounds.`
            : "The branch stop failed before it finished; some subagent work may still be running."
      const outcome = yield* admit({
        sessionID,
        description: "Stop request",
        text: [
          `Stop request: ${subagents.length} subagent session(s) under this session were stopped.`,
          ...lines,
          ...(commands.length === 0
            ? []
            : [
                "Attached commands cancelled (the state each reached; process exit is not confirmed here):",
                ...commands.map(
                  (command) =>
                    `- \`${command.recovery.command}\` (shell ${command.recovery.shellID}, sessionID ${command.target.session}): ${command.target.outcome ?? "unknown"}`,
                ),
              ]),
          end,
        ].join("\n"),
        metadata: { source: "subagent-stop" },
        notice: { producer: "subagent-stop", key: intent.id },
      })
      if (outcome.outcome === "failed") yield* Effect.logError("Stop summary could not be stored", { sessionID })
    })

    // M6: steering input in the stopped session other than subagent results (a person's steer) may resume it.
    const steered = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      return (yield* SessionInbox.list(db, sessionID)).some(
        (item) =>
          item.delivery === "steer" &&
          !SessionNotice.pending(item) &&
          !(item.type === "synthetic" && record(item.payload.metadata)?.source === "subagent") &&
          // CP-ocp-103 (2.8 item 2): nor are peer sessions' Interlink inputs, while Interlink is enabled.
          !(
            extension !== undefined &&
            item.type === "synthetic" &&
            record(item.payload.metadata)?.source === "interlink"
          ) &&
          !(
            item.type === "synthetic" &&
            record(item.payload.metadata)?.source === "shell" &&
            record(item.payload.metadata)?.attach === true
          ),
      )
    })

    // CP-ocp-103 (2.8 item 1): an extension step that fails is logged and the native path continues. Interruptions
    // propagate, as `admit` re-raises them.
    const isolated = <A>(step: string, sessionID: SessionSchema.ID, effect: Effect.Effect<A>) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logError("Stop extension step failed", { step, sessionID }).pipe(
                Effect.annotateLogs({ cause: Cause.pretty(cause) }),
                Effect.as(undefined),
              ),
        ),
      )

    // ACF: CP-ocp-117. Every stop closes the live branch; the attached-return switch and its plain-interrupt path are gone.
    const stop: Interface["stop"] = Effect.fn("SubagentJob.stop")(function* (sessionID, input) {
      const records = new Set((yield* jobs.pendingBackground).map((record) => record.notificationID))
      // Registered before the native interrupt, and under the delivery lock (audit F6): an admission in progress
      // commits first, as input that predates the stop; every later attempt and every wake decision finds the intent,
      // so nothing wakes the stopped owner during or after the walk.
      const intent = yield* lock.withPermit(
        Effect.gen(function* () {
          // Review B1: a stop bound to one run does nothing once that run has ended, also when a successor now holds
          // the session's slot.
          if (input?.generation !== undefined) {
            const current = yield* jobs.get(sessionID)
            if (current?.type !== "subagent" || current.status !== "running" || current.generation !== input.generation)
              return undefined
          }
          const intent: Intent = {
            id: SessionMessage.ID.create(),
            cause: `stopped by a stop request to ${sessionID}`,
            epoch: yield* jobs.generations,
            records,
            done: Deferred.makeUnsafe<void>(),
          }
          intents.set(sessionID, intent)
          return intent
        }),
      )
      if (intent === undefined) return false
      return yield* Effect.gen(function* () {
        const own = yield* jobs.get(sessionID)
        const selected =
          own?.status === "running" &&
          own.type === "subagent" &&
          (own.generation ?? 0) <= intent.epoch &&
          (input?.generation === undefined || own.generation === input.generation)
            ? own.generation
            : undefined
        if (selected !== undefined) yield* jobs.mark({ id: sessionID, generation: selected }, { cause: intent.cause })
        const resume = input?.resume === true && (yield* steered(sessionID))
        // Audit F8: the stopped session's own execution is part of the closure the request waits for. It is captured
        // before the interrupt, so the wait never extends to a successor (second confirmation R2).
        const settles = yield* execution.closing(sessionID)
        // A stop bound to a run that has meanwhile ended interrupts nothing natively (review B1).
        const interrupted =
          input?.generation !== undefined && selected === undefined
            ? false
            : yield* execution.interrupt(sessionID, resume ? { resume: true } : undefined)
        // The stopped session's own invocation ends with the stop, as the interrupt's settled hook already ends it when
        // the interrupt is accepted, also when its execution was already settling and the interrupt was not: its run
        // must not go on to drain input admitted before the stop (second confirmation R2). Queued input stays for a
        // later real continuation; a person's steer with `resume:true` continues the session as a new execution.
        if (selected !== undefined) yield* jobs.cancel(sessionID, { generation: selected })
        const closing = yield* settles.pipe(Effect.forkChild({ startImmediately: true }))
        const targets: Target[] = []
        const walk = yield* Effect.exit(
          branch(sessionID, intent, targets, closing).pipe(Effect.ensuring(Fiber.join(closing))),
        )
        const status = Exit.isSuccess(walk) ? walk.value : "failed"
        yield* summarize(sessionID, intent, targets, status).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Stop summary failed", { sessionID }).pipe(Effect.annotateLogs({ cause: Cause.pretty(cause) })),
          ),
        )
        // CP-ocp-103 (2.8 item 4): after the native interrupt, walk and summary, while the intent
        // is still registered, the stopped session's closure commits inline (one transaction, no lock) and only its
        // notices are forked, so the route never waits on another session.
        if (extension !== undefined) {
          const capture = yield* isolated("capture", sessionID, extension.captureStop(sessionID))
          const notify = capture === undefined ? undefined : yield* isolated("closure", sessionID, capture.commit)
          if (notify !== undefined) yield* fork(isolated("notices", sessionID, notify))
        }
        if (Exit.isFailure(walk)) return yield* Effect.die(Cause.squash(walk.cause))
        if (status === "incomplete")
          return yield* Effect.die(new Error(`Branch stop of ${sessionID} did not finish: subagent work kept starting`))
        return interrupted || targets.length > 0
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (intents.get(sessionID) === intent) intents.delete(sessionID)
            Deferred.doneUnsafe(intent.done, Exit.void)
          }),
        ),
      )
    })

    // ACF: CP-ocp-065 C-3. Upstream's job endpoint cancels a job by closing its scope. A subagent's job only awaits
    // the child's execution, which the coordinator runs, so a plain cancel would report the helper cancelled while it
    // goes on, and could settle its work before a stop's marks. The job is the helper's branch: it is stopped as the
    // Stop endpoint stops it (its execution, the subagents and attached commands under it, the caller's notice).
    const cancel: Interface["cancel"] = Effect.fn("SubagentJob.cancel")(function* (id) {
      const job = yield* jobs.get(id)
      // Review B1: one lookup decides. Nothing running under the id is a no-op, also when a helper starts there
      // meanwhile: a later run is never cancelled by a request that did not see it.
      if (job === undefined || job.status !== "running") return
      if (job.type === "subagent" && Schema.is(SessionSchema.ID)(id)) {
        // Bound to the run looked up here, so a successor that took the slot meanwhile runs on.
        yield* stop(id, { generation: job.generation })
        return
      }
      // Any other job, bound to the generation looked up here.
      yield* jobs.cancel(id, job.generation === undefined ? undefined : { generation: job.generation })
    })

    // ACF: CP-ocp-122. The plain interrupt CP-ocp-117 Update 1 removed from `stop`, as a request of its own: no stop
    // intent, no branch walk and no summary, so a subagent's result still reaches and wakes the session. `resume` is
    // upstream's: any pending steering input resumes it, a subagent result already queued included (the maintainer's
    // choice: leaving the subagents running accepts their results). Interlink's closure of the session's own work is
    // read before the interrupt and forked after it (CP-ocp-103 2.8 item 4, as the plain path ran it), so the route
    // waits on neither. It runs only when the interrupt stopped a run: a request that interrupted nothing (an idle or
    // already-settling session) leaves the session's open Interlink tasks and their callers as they were.
    const interrupt: Interface["interrupt"] = Effect.fn("SubagentJob.interrupt")(function* (sessionID, input) {
      if (extension === undefined) return yield* execution.interrupt(sessionID, input)
      const capture = yield* isolated("capture", sessionID, extension.captureStop(sessionID))
      const interrupted = yield* execution.interrupt(sessionID, input)
      if (interrupted && capture !== undefined)
        yield* fork(
          isolated("closure", sessionID, capture.commit).pipe(
            Effect.flatMap((notify) => (notify === undefined ? Effect.void : isolated("notices", sessionID, notify))),
          ),
        )
      return interrupted
    })

    // A recovered run that will not resume is reported as failed through the same selection as any failed run:
    // owed answers in full and in order, already-sent early answers left out, undelivered headers (slice-3 audit M3).
    const exhausted: Interface["exhausted"] = Effect.fn("SubagentJob.exhausted")(function* (recovery, cause) {
      const run = yield* recorded(recovery).pipe(
        Effect.map((prepared) => prepared.run),
        Effect.catchCause((failure) =>
          Cause.hasInterruptsOnly(failure)
            ? Effect.interrupt
            : Effect.succeed<Run>({
                since: recovery.since,
                blocked: false,
                debt: (recovery.debt ?? []).map((notificationID) => ({ notificationID })),
                recovered: (recovery.recovered ?? []).map((notificationID) => ({ notificationID })),
              }),
        ),
      )
      return yield* reported(recovery, run, cause)
    })

    // Advisory: a failed read, typed or a database defect, reports nothing rather than failing the request (audit S1).
    const zero: Interface["zero"] = (sessionID) =>
      AttachedReturn.zero({ jobs, db, store }, sessionID).pipe(
        Effect.catchCause((failure) =>
          Cause.hasInterruptsOnly(failure) ? Effect.interrupt : Effect.succeed(false),
        ),
      )

    return Service.of({
      launch,
      observe,
      recover,
      deliver,
      command,
      recoverCommand,
      stop,
      cancel,
      interrupt,
      zero,
      exhausted,
      extend: (next) =>
        Effect.sync(() => {
          extension = next
        }),
      stopped: (sessionID) => stopped(sessionID),
      withDeliveryLock: (effect) => lock.withPermit(effect),
      unwoken: Stream.fromPubSub(unwoken),
    })
  })

export const layer = (options?: Options) => Layer.effect(Service, make(options))

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = Node.makeGlobalNode({
  service: Service,
  layer: layer(),
  deps: [Session.node, Job.node, SessionExecution.node, SessionStore.node, Database.node, Bus.node, Instance.node],
})
