export * as SubagentJob from "./subagent-job.js"

import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Schema, Scope, Stream } from "effect"
import { Node } from "@opencode/util/effect/app-node"
import type { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { Instance } from "../instance/service.js"
import { Job } from "../job.js"
import { Session } from "../session.js"
import { AttachedReturn } from "./attached-return.js"
import { SessionEvent } from "./event.js"
import { SessionExecution } from "./execution.js"
import { SessionInbox } from "./inbox.js"
import type { SessionMessage } from "./message.js"
import { SessionNotice } from "./notice.js"
import { SessionSchema } from "./schema.js"
import { SessionStore } from "./store.js"
import { SubagentCompletion } from "./subagent-completion.js"

// CP-ocp-065. Adapts v2's subagent Job lifecycle to the ACF delegation contract:
// - C-2 launch handshake: the child's generation is registered (or joined with a reservation) before its prompt is
//   admitted, so a child never works on a prompt before its Job exists; a run seals itself before its result is
//   chosen, and the result is taken from that run only.
// - C-4 delivery dispositions: already-admitted notices are only acknowledged; failures are retried, and an
//   exhausted delivery is marked and reported in the waiting parent's result.
// - DD-2 (option B, lead decision from Sean's direction): a reply finished just before a follow-up is read is sent to
//   an async caller at once; an unsent one is bundled into the end-of-run result.
// - C-3 branch stop: a stop request stops the stopped session's live branch top-down; its notices become evidence.

type Recovery = Extract<Job.Recovery, { kind: "subagent" }>

export class CallerStoppingError extends Schema.TaggedError<CallerStoppingError>()(
  "SubagentJob.CallerStoppingError",
  { sessionID: SessionSchema.ID },
) {}

export type DeliverInput = Pick<Job.Info, "status" | "output" | "error"> & {
  readonly recovery: Recovery
  readonly notificationID?: SessionMessage.ID
  readonly resume?: boolean
  readonly generation?: number
  readonly cause?: string
  /** Record marks, for a record with no entry in this process. */
  readonly marks?: Job.Marks
}

export interface Interface {
  /** Registers or joins the child's generation around the prompt admission `admit`, which must not wake. */
  readonly launch: <E>(input: {
    readonly recovery: Recovery
    readonly admit: Effect.Effect<unknown, E>
  }) => Effect.Effect<Job.Info, E | CallerStoppingError>
  readonly background: (recovery: Recovery) => Effect.Effect<void>
  readonly notify: (recovery: Recovery, startedAt: number) => Effect.Effect<void>
  /** Restarts a recovered running child's generation and backgrounds it; the caller observes and delivers. */
  readonly recover: (background: Job.Background, recovery: Recovery) => Effect.Effect<void>
  /** The shared delivery path for a settled generation's notice. */
  readonly deliver: (input: DeliverInput) => Effect.Effect<void>
  /** A stop request (server Stop endpoint): interrupt natively and, with the switch on, stop the live branch. */
  readonly stop: (sessionID: SessionSchema.ID, options?: { readonly resume?: boolean }) => Effect.Effect<boolean>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SubagentJob") {}

export interface Options {
  /** Delays in milliseconds before each delivery retry (C-4). */
  readonly retry?: ReadonlyArray<number>
}

const RETRY = [1_000, 4_000, 15_000]

type Run = { since?: number }
type Intent = { readonly cause: string; readonly epoch: number }
type Target = {
  readonly session: SessionSchema.ID
  readonly depth: number
  readonly job?: Job.Live
  readonly record?: SessionMessage.ID
}

const make = (options?: Options) =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const jobs = yield* Job.Service
    const execution = yield* SessionExecution.Service
    const store = yield* SessionStore.Service
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const instances = yield* Instance.Service
    const scope = yield* Scope.Scope
    // Jobs and their completion observers outlive the plugin that launched them.
    // Fork with the global context too, rather than retaining the caller's location.
    const context = yield* Effect.context<never>()
    const retry = options?.retry ?? RETRY
    // One observer per job generation, including continuations of the same child.
    const notifications = new Set<string>()
    // Run marks and early-reply watchers by `${child}:${generation}`; process-local.
    const runs = new Map<string, Run>()
    const watchers = new Map<string, Fiber.Fiber<void>>()
    // Stop requests whose branch walk is in progress, by stopped session.
    const intents = new Map<SessionSchema.ID, Intent>()
    const key = (child: SessionSchema.ID, generation: number | undefined) => `${child}:${generation ?? 0}`
    const enabled = (sessionID: SessionSchema.ID) => AttachedReturn.enabled(store, instances, sessionID)
    const fork = <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(Effect.asVoid, Effect.forkIn(scope, { startImmediately: true }), Effect.setContext(context))

    /** The receiver, or one of its ancestors, is under a stop whose epoch covers this generation. */
    const stopped = Effect.fnUntraced(function* (receiver: SessionSchema.ID, generation?: number) {
      if (intents.size === 0) return false
      const seen = new Set<SessionSchema.ID>()
      let current: SessionSchema.ID | undefined = receiver
      while (current !== undefined && !seen.has(current)) {
        seen.add(current)
        const intent = intents.get(current)
        if (intent && (generation === undefined || generation <= intent.epoch)) return true
        current = (yield* store.get(current))?.parentID
      }
      return false
    })

    // Admission with C-4's transient retry. Interruption propagates; everything else is retried.
    const admit = Effect.fnUntraced(function* (input: {
      readonly id?: SessionMessage.ID
      readonly sessionID: SessionSchema.ID
      readonly description: string
      readonly text: string
      readonly metadata: Record<string, unknown>
      readonly evidence: boolean
      readonly resume?: boolean
    }) {
      const metadata =
        input.evidence && input.id !== undefined
          ? { ...input.metadata, [SessionNotice.KEY]: { producer: "subagent", key: input.id } }
          : input.metadata
      const attempt = sessions
        .synthetic({
          ...(input.id ? { id: input.id } : {}),
          sessionID: input.sessionID,
          ...(input.resume === false ? { resume: false } : {}),
          description: input.description,
          text: input.text,
          metadata,
        })
        .pipe(
          Effect.as("admitted" as const),
          Effect.catchTag("Session.NotFoundError", () => Effect.succeed("deleted" as const)),
        )
      for (const delay of [0, ...retry]) {
        if (delay > 0) yield* Effect.sleep(delay)
        const exit = yield* Effect.exit(attempt)
        if (Exit.isSuccess(exit)) return exit.value
        if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.interrupt
        yield* Effect.logWarning("Subagent notice admission failed", { sessionID: input.sessionID, id: input.id }).pipe(
          Effect.annotateLogs({ cause: Cause.pretty(exit.cause) }),
        )
      }
      return "failed" as const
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

    const deliver: Interface["deliver"] = Effect.fn("SubagentJob.deliver")(function* (input) {
      if (input.status === "running") return
      const recovery = input.recovery
      const parent = recovery.parentSessionID
      const id = input.notificationID
      // Already admitted: acknowledge only, never re-admit or reclassify.
      if (id !== undefined && (yield* AttachedReturn.admitted(db, parent, id))) return yield* ack(id)
      const marks = (id === undefined ? undefined : yield* jobs.marks({ notificationID: id })) ?? input.marks
      const evidence = marks?.evidence === true || (yield* stopped(parent, input.generation))
      const cause = input.cause ?? marks?.cause
      const outcome = yield* admit({
        id,
        sessionID: parent,
        description: recovery.description,
        text: SubagentCompletion.notice(recovery, input.status, SubagentCompletion.outcome({ ...input, cause })),
        metadata: { source: "subagent", childID: recovery.childSessionID, agent: recovery.agent, state: input.status },
        evidence,
        resume: input.resume,
      })
      if (outcome === "admitted") yield* jobs.bump
      if (outcome !== "failed") return id === undefined ? undefined : yield* ack(id)
      yield* Effect.logError("Subagent result could not be delivered", {
        notificationID: id,
        childSessionID: recovery.childSessionID,
        parentSessionID: parent,
      })
      // A later replay is passive; a holding parent stops counting it and reports it in its result.
      if (id !== undefined) yield* jobs.mark({ notificationID: id }, { evidence: true, exhausted: true })
    })

    // DD-2 B: a follow-up was promoted into the child; send the reply finished just before it, once.
    const early = Effect.fnUntraced(function* (recovery: Recovery, generation: number, inboxID: SessionMessage.ID) {
      const run = runs.get(key(recovery.childSessionID, generation))
      if (run?.since === undefined) return
      const messages = yield* store.messages({
        sessionID: recovery.childSessionID,
        order: "asc",
        afterSeq: run.since,
      })
      const index = messages.findIndex((message) => message.id === inboxID)
      if (index < 0 || messages[index]?.type !== "user") return
      const before = messages.slice(0, index)
      const reply = before.slice(before.findLastIndex((message) => message.type === "user") + 1).findLast(
        (message) => message.type === "assistant",
      )
      if (reply === undefined || !SubagentCompletion.final(reply)) return
      const id = SubagentCompletion.earlyID(reply.id)
      if (yield* AttachedReturn.admitted(db, recovery.parentSessionID, id)) return
      const outcome = yield* admit({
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
        evidence: yield* stopped(recovery.parentSessionID, generation),
      })
      if (outcome === "admitted") yield* jobs.bump
      // An unsent reply is bundled into the end-of-run result instead.
      if (outcome === "failed") yield* Effect.logError("Early subagent reply could not be delivered", { id })
    })

    const watch = Effect.fnUntraced(function* (recovery: Recovery, generation: number | undefined) {
      if (generation === undefined) return
      const id = key(recovery.childSessionID, generation)
      if (watchers.has(id) || !runs.has(id)) return
      if (!(yield* enabled(recovery.childSessionID))) return
      const fiber = yield* bus.subscribe(SessionEvent.InboxDelivered).pipe(
        Stream.filter((event) => event.data.sessionID === recovery.childSessionID),
        // The check-and-send is uninterruptible: the run's final selection interrupts and awaits this watcher, so a
        // reply is either already sent (and left out of the bundle) or bundled, never both.
        Stream.runForEach((event) =>
          Effect.uninterruptible(early(recovery, generation, event.data.inboxID)).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logError("Early subagent reply check failed").pipe(
                    Effect.annotateLogs({ cause: Cause.pretty(cause) }),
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

    // The run's result: its last finished reply, with undelivered-result headers and any unsent earlier replies.
    const result = Effect.fnUntraced(function* (recovery: Recovery, since: number | undefined) {
      const child = recovery.childSessionID
      const messages =
        since === undefined
          ? SubagentCompletion.legacyRun(yield* store.messages({ sessionID: child, order: "asc" }))
          : yield* store.messages({ sessionID: child, order: "asc", afterSeq: since })
      const selected = SubagentCompletion.select(messages)
      const earlier: SessionMessage.Assistant[] = []
      if (selected.earlier.length > 0 && (yield* enabled(child)))
        for (const message of selected.earlier)
          if (!(yield* AttachedReturn.admitted(db, recovery.parentSessionID, SubagentCompletion.earlyID(message.id))))
            earlier.push(message)
      const undelivered = (yield* AttachedReturn.undelivered(jobs, db, child)).flatMap((record) =>
        record.recovery.kind === "subagent" ? [record.recovery] : [],
      )
      return SubagentCompletion.compose({ result: selected.result, earlier, undelivered, sessionID: child })
    })

    // After its run's resume returns: drain whatever joiners admitted before the seal, without a forced request.
    const quiesce = (child: SessionSchema.ID): Effect.Effect<void, unknown> =>
      Effect.gen(function* () {
        // A stopping child is cancelled by its settled hook; wait it out rather than start a fresh drain.
        if (yield* execution.isStopping(child)) return yield* execution.awaitIdle(child).pipe(Effect.andThen(quiesce(child)))
        if (yield* execution.isActive(child)) return yield* sessions.resume(child).pipe(Effect.andThen(quiesce(child)))
        if ((yield* SessionInbox.nextPromotable(db, child, "input")) === undefined) return
        yield* execution.wake(child)
        yield* sessions.resume(child)
        return yield* quiesce(child)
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
        yield* sessions.resume(child)
        yield* jobs.seal(child, generation.value)
        yield* quiesce(child)
        yield* unwatch(child, generation.value)
        return yield* result(recovery, run.since)
      }).pipe(Effect.ensuring(Effect.sync(() => runs.delete(key(recovery.childSessionID, generation.value)))))

    const launch = <E>(input: {
      readonly recovery: Recovery
      readonly admit: Effect.Effect<unknown, E>
    }): Effect.Effect<Job.Info, E | CallerStoppingError> =>
      Effect.gen(function* () {
      const recovery = input.recovery
      const child = recovery.childSessionID
      // C-2 step 1: a dying caller's launch would run on with no owner.
      if (yield* execution.isStopping(recovery.parentSessionID))
        return yield* new CallerStoppingError({ sessionID: recovery.parentSessionID })
      const run: Run = {}
      const generation = { value: 0 }
      const admitted = Deferred.makeUnsafe<void, unknown>()
      while (true) {
        const attached = yield* jobs
          .attach({
            id: child,
            type: "subagent",
            title: recovery.description,
            metadata: {},
            recovery,
            run: runOf(recovery, run, generation, Deferred.await(admitted)),
          })
          .pipe(Effect.setContext(context))
        if (attached.type === "wait") {
          yield* attached.until
          continue
        }
        if (attached.type === "joined")
          // Every exit releases the reservation exactly once; only a successful admission wakes the child.
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const exit = yield* Effect.exit(restore(input.admit))
              yield* jobs.release(child, attached.generation)
              if (Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause)
              yield* execution.wake(child)
              return attached.info
            }),
          )
        // A new generation: install its mark after registration, then admit; every exit opens the gate and
        // settles the run, so joiners never wait on a generation that cannot start.
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            generation.value = attached.generation
            runs.set(key(child, attached.generation), run)
            const exit = yield* Effect.exit(
              restore(
                Effect.gen(function* () {
                  run.since = yield* store.lastSeq(child)
                  yield* jobs.ready(child, attached.generation, run.since)
                  yield* input.admit
                }),
              ),
            )
            if (Exit.isSuccess(exit)) {
              yield* Deferred.done(admitted, Exit.void)
              return attached.info
            }
            yield* jobs.ready(child, attached.generation, undefined)
            yield* Deferred.done(admitted, Exit.failCause(exit.cause))
            return yield* Effect.failCause(exit.cause)
          }),
        )
      }
      }).pipe(Effect.withSpan("SubagentJob.launch"))

    const notify: Interface["notify"] = Effect.fn("SubagentJob.notify")(function* (recovery, startedAt) {
      const id = `${recovery.childSessionID}:${startedAt}`
      if (notifications.has(id)) return
      notifications.add(id)
      yield* watch(recovery, (yield* jobs.get(recovery.childSessionID))?.generation)
      yield* Effect.gen(function* () {
        const info = (yield* jobs.wait({ id: recovery.childSessionID })).info
        if (info) yield* deliver({ ...info, recovery })
      }).pipe(
        Effect.ensuring(Effect.sync(() => notifications.delete(id))),
        Effect.forkIn(scope, { startImmediately: true }),
        Effect.setContext(context),
      )
    })

    const recover: Interface["recover"] = Effect.fn("SubagentJob.recover")(function* (background, recovery) {
      const run: Run = { since: recovery.since }
      const generation = { value: 0 }
      const attached = yield* jobs
        .attach({
          id: background.id,
          type: "subagent",
          title: recovery.description,
          notificationID: background.notificationID,
          recovery,
          run: runOf(recovery, run, generation, Effect.void),
        })
        .pipe(Effect.setContext(context))
      if (attached.type !== "started") return
      generation.value = attached.generation
      runs.set(key(recovery.childSessionID, attached.generation), run)
      yield* jobs.ready(background.id, attached.generation, undefined)
      if (background.evidence !== undefined || background.exhausted !== undefined || background.cause !== undefined)
        yield* jobs.mark(
          { id: background.id, generation: attached.generation },
          { evidence: background.evidence, exhausted: background.exhausted, cause: background.cause },
        )
      yield* jobs.background(background.id)
      yield* watch(recovery, attached.generation)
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
      const seen = new Set<string>()
      for (const job of yield* jobs.live) {
        if (job.recovery.kind !== "subagent" || job.generation > intent.epoch) continue
        const steps = yield* depth(job.recovery.childSessionID)
        if (steps === undefined || steps === 0) continue
        seen.add(job.id)
        targets.push({ session: job.recovery.childSessionID, depth: steps, job })
      }
      for (const record of yield* jobs.pendingBackground) {
        if (record.recovery.kind !== "subagent" || seen.has(record.id)) continue
        const steps = yield* depth(record.recovery.childSessionID)
        if (steps === undefined || steps === 0) continue
        seen.add(record.id)
        targets.push({ session: record.recovery.childSessionID, depth: steps, record: record.notificationID })
      }
      for (const active of yield* execution.active) {
        if (seen.has(active)) continue
        const steps = yield* depth(active)
        if (steps === undefined || steps === 0) continue
        // A generation started after the stop is successor work, not the stopped branch.
        const job = yield* jobs.get(active)
        if (job?.status === "running" && (job.generation ?? 0) > intent.epoch) continue
        targets.push({ session: active, depth: steps })
      }
      return targets.toSorted((a, b) => a.depth - b.depth)
    })

    const branch = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, intent: Intent) {
      const done = new Set<string>()
      // A second census catches work a target registered before its interrupt landed.
      for (const _ of [0, 1]) {
        for (const target of yield* census(sessionID, intent)) {
          const id = target.job ? `${target.job.id}:${target.job.generation}` : (target.record ?? target.session)
          if (done.has(id)) continue
          done.add(id)
          if (target.job)
            yield* jobs.mark({ id: target.job.id, generation: target.job.generation }, { evidence: true, cause: intent.cause })
          if (target.record) yield* jobs.mark({ notificationID: target.record }, { evidence: true, cause: intent.cause })
          yield* sessions.interrupt(target.session)
          if (target.job?.status === "running") yield* jobs.cancel(target.job.id, { generation: target.job.generation })
        }
      }
    })

    const stop: Interface["stop"] = Effect.fn("SubagentJob.stop")(function* (sessionID, input) {
      if (!(yield* enabled(sessionID))) return yield* sessions.interrupt(sessionID, input)
      const intent: Intent = { cause: `stopped by a stop request to ${sessionID}`, epoch: yield* jobs.generations }
      // Registered before the native interrupt, so no delivery can wake the stopped owner before the walk.
      intents.set(sessionID, intent)
      const own = yield* jobs.get(sessionID)
      if (own?.status === "running" && own.type === "subagent")
        yield* jobs.mark({ id: sessionID, generation: own.generation }, { cause: intent.cause })
      const interrupted = yield* sessions.interrupt(sessionID, input)
      yield* fork(
        branch(sessionID, intent).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Subagent branch stop failed", { sessionID }).pipe(
              Effect.annotateLogs({ cause: Cause.pretty(cause) }),
            ),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              if (intents.get(sessionID) === intent) intents.delete(sessionID)
            }),
          ),
        ),
      )
      return interrupted
    })

    return Service.of({
      launch,
      background: Effect.fn("SubagentJob.background")(function* (recovery: Recovery) {
        const info = yield* jobs.background(recovery.childSessionID)
        if (info) yield* notify(recovery, info.started_at)
      }),
      notify,
      recover,
      deliver,
      stop,
    })
  })

export const layer = (options?: Options) => Layer.effect(Service, make(options))

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = Node.makeGlobalNode({
  service: Service,
  layer: layer(),
  deps: [Session.node, Job.node, SessionExecution.node, SessionStore.node, Database.node, Bus.node, Instance.node],
})
