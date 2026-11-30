export * as SessionStep from "./step.js"

import {
  AIError,
  InvalidProviderOutputError,
  LLMClient,
  isContextOverflowFailure,
  type ToolCall,
} from "@opencode/ai/effect"
import type { Agent } from "@opencode/schema/agent"
import { Cause, Clock, Data, Deferred, Effect, Exit, Fiber, Option, Stream } from "effect"
import { SessionError } from "@opencode/schema/session-error"
import { Bus } from "../../bus.js"
import { Permission } from "../../permission.js"
import { PluginHooks } from "../../plugin/hooks.js"
import { Snapshot } from "../../snapshot.js"
import type { RelativePath } from "../../schema.js"
import { Tool } from "../../tool.js"
import { ToolOutput } from "../../tool-output.js"
import { QuestionTool } from "../../tool/plugin/question.js"
import { StepFailedError } from "../error.js"
import { SessionEvent } from "../event.js"
import { SessionMessage } from "../message.js"
import { SessionModelRequest } from "../model-request.js"
import { SessionSchema } from "../schema.js"
import { toSessionError } from "../to-session-error.js"
import { SessionUsage } from "../usage.js"
import { SessionRunnerModel } from "./model.js"
import { createLLMEventPublisher, type NotRunReason } from "./publish-llm-event.js"
import { SessionRunnerRetry } from "./retry.js"
import { SessionSnapshot } from "../snapshot-coverage.js"

export type Outcome = Data.TaggedEnum<{
  Completed: { readonly needsContinuation: boolean }
  Retry: {
    readonly error: SessionError.Error
    readonly decision: SessionRunnerRetry.Decision
    readonly freshAssistant?: boolean
  }
  RecoverFull: {}
  Compacted: {}
  OutputLimit: { readonly needsContinuation: boolean }
  /** A content-filter refusal the recovery policy answers (CP-ocp-053 §3.2); `Step.Failed` is already published. */
  Refused: { readonly action: "newer" | "retry" | "switch" }
}>
export const Outcome = Data.taggedEnum<Outcome>()

interface Input {
  readonly isLocationClosed: () => boolean
  /** Why the execution is being interrupted, once it is: `"user"` when someone stopped it. */
  readonly interruption?: () => "user" | "shutdown" | undefined
  /** Whether this server is handing its process daemon over to the next one (see `PersistentPty.handoffPrepared`). */
  readonly handoffPrepared?: () => boolean
  readonly sessionID: SessionSchema.ID
  readonly assistantMessageID: SessionMessage.ID
  readonly previous?: SessionMessage.Assistant
  readonly agent: Agent.ID
  readonly model: SessionRunnerModel.Resolved
  readonly prepared: Omit<SessionModelRequest.Prepared, "event">
  /** Set when this attempt runs because an earlier one in the step scheduled a retry. */
  readonly retryAttempt?: number
  readonly retry: (
    cause: AIError,
    error: SessionError.Error,
    retry: boolean,
    started: boolean,
  ) => Effect.Effect<{ readonly retry: false } | SessionRunnerRetry.Decision>
  readonly recoverContinuation: boolean
  /**
   * ACF: content-filter recovery (CP-ocp-053 §3.2), called only for a content-filter finish with nothing interrupted or
   * declined. Returns the amended step error and the action; `end` keeps the terminal failure.
   */
  readonly refusal?: (finish: {
    readonly error: SessionError.Error
    readonly category?: string
    readonly explanation?: string
  }) => Effect.Effect<{ readonly error: SessionError.Error; readonly action: "end" | "newer" | "retry" | "switch" }>
  /** A tool whose successful call ends this turn without another model step. */
  readonly endsTurnTool?: string
  /** The runner owns compaction policy; the attempt invokes it only before durable output. */
  readonly recoverOverflow: Effect.Effect<boolean>
  /** ACF: lets the context owner see the rejection before native recovery is considered. */
  readonly recoverOverflowWith?: (rejected: AIError) => Effect.Effect<boolean>
}

const TOOLS_INTERRUPTED = { type: "aborted", message: "Tool execution interrupted" } as const
const STEP_INTERRUPTED = { type: "aborted", message: "Step interrupted" } as const
const RESULT_MISSING = { type: "tool.result-missing", message: "Provider did not return a tool result" } as const

/** Captures Location-scoped dependencies without introducing another service or execution loop. */
export const make = Effect.gen(function* () {
  const bus = yield* Bus.Service
  const llm = yield* LLMClient.Service
  const snapshots = yield* Snapshot.Service
  const toolOutput = yield* ToolOutput.Service
  const hooks = yield* PluginHooks.Service

  const attempt = Effect.fn("SessionStep.attempt")(function* (input: Input) {
    // The start snapshot only has to exist before local tools run, which cannot happen before Step.Started,
    // so it is captured while the provider request is in flight instead of delaying it.
    const pendingStartSnapshot = yield* SessionSnapshot.capture(snapshots).pipe(Effect.forkScoped)
    const completion = { active: yield* hooks.has("session", "text.completed", input.model.ref.providerID) }
    const started = yield* Clock.currentTimeMillis
    let firstOutputAt: number | undefined
    const modelAttributes = {
      "gen_ai.provider.name": input.model.ref.providerID,
      "gen_ai.request.model": input.model.ref.id,
    }
    yield* Effect.annotateCurrentSpan({
      ...modelAttributes,
      "gen_ai.agent.name": input.agent,
      ...(input.retryAttempt === undefined ? {} : { "opencode.retry.attempt": input.retryAttempt }),
    })
    const publisher = createLLMEventPublisher(bus, {
      sessionID: input.sessionID,
      assistantMessageID: input.assistantMessageID,
      agent: input.agent,
      model: input.model.ref,
      providerMetadataKey: input.model.model.route.providerMetadataKey ?? input.model.model.provider,
      pendingSnapshot: Fiber.join(pendingStartSnapshot),
      snapshotScope: snapshots.scopeKey,
      snapshotNotice: input.previous?.snapshotNotice,
      started,
      // ACF CP-ocp-074 S7: escape the publisher's mask only while a plugin runs; retain its durable writes.
      completeText: completion.active
        ? Effect.fnUntraced(function* (event) {
            if (!completion.active) return event.text
            const draft = { ...event, sessionID: input.sessionID, agent: input.agent, model: input.model.ref }
            const exit = yield* hooks
              .trigger("session", "text.completed", draft)
              .pipe(Effect.interruptible, Effect.exit)
            if (Exit.isSuccess(exit) && typeof draft.text === "string") return draft.text
            if (Exit.hasInterrupts(exit)) completion.active = false
            yield* Effect.logWarning("text.completed hook failed; keeping original text", {
              sessionID: input.sessionID,
              ordinal: event.ordinal,
              exit,
            })
            return event.text
          })
        : undefined,
    })
    // DD-1 keeps dispatch overlap, but a silent provider must not postpone a known capture failure notice.
    const failureNotice = yield* Fiber.join(pendingStartSnapshot).pipe(
      Effect.flatMap((outcome) => (outcome.error ? publisher.startAssistant().pipe(Effect.asVoid) : Effect.void)),
      Effect.forkScoped,
    )
    let endsTurn = false
    const toolRuns: Array<{
      readonly call: ToolCall
      readonly fiber: Fiber.Fiber<void, Permission.DeclinedError | QuestionTool.CancelledError>
      readonly cancel: Cancel
    }> = []
    const interruptTools = Effect.suspend(() => Fiber.interruptAll(toolRuns.map((run) => run.fiber)))
    // A user's stop asks each tool awaiting `cancel` to stop and settle its own call, and interrupts every other
    // tool. A tool that does not settle in time is interrupted too. Teardown interrupts every tool.
    const stopTools = Effect.suspend(() => {
      // A reloaded Location still serves the steps that borrow it, so its tools can stop on their own too.
      const user = input.interruption?.() === "user"
      const immediate = toolRuns.flatMap((run) => (user && run.cancel.trigger() ? [] : [run.fiber]))
      return Fiber.interruptAll(immediate).pipe(
        Effect.andThen(Fiber.awaitAll(toolRuns.map((run) => run.fiber)).pipe(Effect.timeoutOption(COOPERATIVE_STOP))),
        Effect.flatMap((settled) => (Option.isSome(settled) ? Effect.void : interruptTools)),
      )
    })
    const executeTool = (call: ToolCall, cancel: Cancel) => {
      if (input.prepared.request.toolChoice?.type === "none")
        return new Tool.Error({ message: "Tools are disabled after the maximum agent steps" })
      return input.prepared.executeTool({
        sessionID: input.sessionID,
        agent: input.agent,
        messageID: input.assistantMessageID,
        call,
        progress: (update) => publisher.progress(call.id, update),
        cancel: cancel.effect,
      })
    }

    // ACF (CP-ocp-053): provider streaming records calls, but only acceptance admits them to run.
    const held: ToolCall[] = []
    // Read to the end, not just the finish event, so the next request can reuse this response.
    // The span covers only the provider stream, so model time separates from tools, which run in this consumer.
    const providerStream = llm.stream(input.prepared.request, input.prepared.options).pipe(
      Stream.withSpan("LLM.stream", { attributes: modelAttributes }),
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          if (publisher.record().providerFailed) return
          // Wait here, where cancellation still works, rather than inside the uninterruptible publish.
          if (!publisher.hasStarted()) yield* Fiber.join(pendingStartSnapshot)
          yield* publisher.publish(event)
          if (firstOutputAt === undefined && publisher.record().outputStarted)
            firstOutputAt = yield* Clock.currentTimeMillis
          if (event.type === "tool-call" && !event.providerExecuted) held.push(event)
        }),
      ),
      Effect.ensuring(publisher.flush()),
    )
    const startTool = Effect.fnUntraced(function* (call: ToolCall) {
      const cancel = makeCancel()
      const fiber = yield* executeTool(call, cancel).pipe(
        // ACF: admission forks under a mask. Explicitly let Stop interrupt the tool body, not its settlement.
        Effect.interruptible,
        Effect.flatMap(toolOutput.truncate),
        Effect.flatMap((outcome) => {
          if (input.endsTurnTool !== undefined && call.name === input.endsTurnTool) endsTurn = true
          return publisher.toolExecution(call.id, call.name, outcome)
        }),
        Effect.catchTag("Tool.Error", (error) =>
          publisher.failTool(call.id, toSessionError(error), error.metadata).pipe(Effect.asVoid),
        ),
        Effect.uninterruptible,
        Effect.forkScoped,
      )
      toolRuns.push({ call, cancel, fiber })
    })

    // Keep the final tool and Step events uninterruptible, even when the work itself is cancelled.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const stream = yield* restore(providerStream).pipe(Effect.exit)
        const streamFailure = Option.getOrUndefined(Exit.findErrorOption(stream))
        const streamInterrupted = Exit.hasInterrupts(stream)
        // Cancelled before the start snapshot existed: record nothing, as when the capture preceded the request.
        if (
          Exit.isFailure(stream) &&
          streamInterrupted &&
          !publisher.hasStarted() &&
          !pendingStartSnapshot.pollUnsafe()
        )
          return yield* Effect.failCause(stream.cause)
        if (publisher.hasStarted()) yield* publisher.streamed()

        // ACF: the accepted-response gate (CP-ocp-053 §3.1): a local call runs only after the response
        // that issued it finished normally and was accepted. Settle before any other branch of this block.
        const reached = publisher.record()
        // A refusal the provider finished before a later read failure is still a refusal (I4).
        const rejected: NotRunReason | undefined = streamInterrupted
          ? "abort"
          : reached.finish?.finish === "content-filter"
            ? "content-filter"
            : Exit.isFailure(stream)
              ? "error"
              : reached.providerFailed || reached.finish?.finish === "error"
                ? "error"
                : reached.finish?.finish === "unknown"
                  ? "unknown-finish"
                  : reached.finish === undefined
                    ? "missing-finish"
                    : undefined
        const notRun = rejected === undefined ? 0 : yield* publisher.notRun(rejected)
        const admission =
          rejected === undefined ? yield* restore(Effect.void).pipe(Effect.exit) : Exit.succeed(undefined)
        if (Exit.isFailure(admission)) yield* publisher.notRun("abort")
        const accepted = rejected === undefined && Exit.isSuccess(admission)
        // ACF (CP-ocp-082): make the capture eligible, or reject it, before any local tool can run.
        if (input.prepared.cacheHold) yield* input.prepared.cacheHold.accept(accepted, reached.finish?.usage)
        if (accepted) {
          yield* publisher.settleMalformed()
          // Forked from this masked block, each tool body still starts interruptible.
          for (const call of held) if (yield* publisher.admit(call.id)) yield* startTool(call)
        }
        const interruptedStream = streamInterrupted || Exit.isFailure(admission)

        if (interruptedStream) yield* stopTools
        const fibers = toolRuns.map((run) => run.fiber)
        const joined = yield* restore(Fiber.awaitAll(fibers)).pipe(Effect.exit)
        if (!interruptedStream && Exit.isFailure(joined)) yield* stopTools
        // Read each tool's exit once all have ended, so what they raised while stopping (a decline, a defect) counts.
        const exits = Exit.isSuccess(joined) ? joined.value : yield* Fiber.awaitAll(fibers)
        const tools = classifyToolExits(exits, toolRuns, Exit.hasInterrupts(joined))
        // A server handing its process daemon over leaves the step as a crash would: unsettled calls and no step end.
        // The next server settles them when the Session resumes, and takes over the shell commands still running for
        // them. Any other interrupt settles the calls here.
        // ACF (CP-ocp-053 I1): do not abandon a known refusal before writing its non-replay marker.
        const filtered =
          reached.finish?.finish === "content-filter" ||
          (streamFailure instanceof AIError && streamFailure.reason._tag === "ContentPolicy")
        if (
          (interruptedStream || tools.interrupted) &&
          !filtered &&
          tools.declines.length === 0 &&
          input.interruption?.() !== "user" &&
          input.handoffPrepared?.() === true
        )
          return yield* Effect.interrupt

        if (
          !interruptedStream &&
          // ACF (CP-ocp-053 I4): a content-filter finish is authoritative even if a later read fails before any output.
          !reached.providerFailed &&
          !reached.outputStarted &&
          streamFailure instanceof AIError &&
          isContextOverflowFailure(streamFailure) &&
          (yield* restore(input.recoverOverflowWith ? input.recoverOverflowWith(streamFailure) : input.recoverOverflow))
        ) {
          yield* Effect.logWarning("provider rejected the request as too long; compacting", {
            sessionID: input.sessionID,
            model: input.model.ref,
            message: streamFailure?.message,
          })
          return Outcome.Compacted()
        }

        const recorded = publisher.record()
        // An unknown finish, and a missing or `error` finish that left local calls not run, take the bounded
        // incomplete-stream path; otherwise each continuation would be a fresh step with a fresh budget.
        const unknownFinish =
          Exit.isSuccess(stream) &&
          (recorded.finish?.finish === "unknown" ||
            (notRun > 0 && (recorded.finish === undefined || recorded.finish.finish === "error")))
            ? new AIError({
                reason: new InvalidProviderOutputError({
                  message:
                    recorded.finish === undefined
                      ? "The provider response ended without a finish reason."
                      : `The provider response ended with ${recorded.finish.finish === "error" ? "an error" : "an unknown"} finish reason.`,
                  classification: "incomplete-stream",
                }),
              })
            : undefined
        const llmFailure = streamFailure instanceof AIError ? streamFailure : unknownFinish
        const llmError = llmFailure && !recorded.providerFailed ? toSessionError(llmFailure) : undefined
        const tokens = recorded.finish?.usage
        yield* Effect.annotateCurrentSpan({
          ...(firstOutputAt === undefined ? {} : { "opencode.llm.first_output_ms": firstOutputAt - started }),
          ...(recorded.finish === undefined ? {} : { "gen_ai.response.finish_reasons": [recorded.finish.finish] }),
          ...(tokens?.inputTokens === undefined ? {} : { "gen_ai.usage.input_tokens": tokens.inputTokens }),
          ...(tokens?.outputTokens === undefined ? {} : { "gen_ai.usage.output_tokens": tokens.outputTokens }),
          ...(tokens?.cacheReadInputTokens === undefined
            ? {}
            : { "gen_ai.usage.cache_read.input_tokens": tokens.cacheReadInputTokens }),
          ...(tokens?.cacheWriteInputTokens === undefined
            ? {}
            : { "gen_ai.usage.cache_creation.input_tokens": tokens.cacheWriteInputTokens }),
          ...(llmFailure === undefined ? {} : { "error.type": llmFailure.reason._tag }),
        })
        if (
          input.recoverContinuation &&
          !interruptedStream &&
          !recorded.providerFailed &&
          llmFailure?.reason._tag === "Transport" &&
          (llmFailure.reason.recovery === "retry-full" || llmFailure.reason.recovery === "rotate-and-retry-full") &&
          !recorded.outputStarted
        )
          return Outcome.RecoverFull()
        const retry =
          llmFailure && llmError && !interruptedStream && !isContextOverflowFailure(llmFailure)
            ? yield* restore(
                input.retry(
                  llmFailure,
                  llmError,
                  SessionRunnerRetry.isRetryable(llmFailure) ||
                    (recorded.outputStarted && isInterruptedStream(llmFailure)),
                  recorded.outputStarted,
                ),
              )
            : undefined
        if (llmError && retry?.retry && !recorded.outputStarted) {
          // Retry state projects onto the existing assistant, even before it has produced output.
          yield* publisher.startAssistant()
          return Outcome.Retry({ error: llmError, decision: retry })
        }
        if (llmError) yield* publisher.failAssistant(llmError)

        const declines: typeof tools.declines = []
        for (const decline of tools.declines) {
          const decision = input.isLocationClosed()
            ? undefined
            : yield* hooks.trigger("permission", "declined", {
                sessionID: input.sessionID,
                agent: input.agent,
                reason: decline.reason._tag === "QuestionTool.CancelledError" ? "question" : "permission",
                message:
                  decline.reason._tag === "QuestionTool.CancelledError"
                    ? decline.reason.message
                    : "The user declined this tool call",
                continue: false,
              })
          if (decision?.continue && !input.isLocationClosed()) {
            yield* publisher.failTool(decline.call.id, toSessionError(new Tool.Error({ message: decision.message })))
            continue
          }
          declines.push(decline)
          yield* publisher.failTool(decline.call.id, {
            type: "aborted",
            message: input.isLocationClosed()
              ? "Interaction cancelled because the location shut down"
              : decline.reason._tag === "QuestionTool.CancelledError"
                ? decline.reason.message
                : "The user declined this tool call",
          })
        }
        const interrupted = declines.length > 0 || interruptedStream || tools.interrupted
        const toolFailure = interrupted
          ? TOOLS_INTERRUPTED
          : tools.failure !== undefined
            ? toSessionError(Cause.squash(tools.failure))
            : recorded.providerFailed
              ? TOOLS_INTERRUPTED
              : undefined
        if (toolFailure) yield* publisher.failUnsettledTools(toolFailure)
        if (interrupted) yield* publisher.failAssistant(STEP_INTERRUPTED)

        // Content-filter recovery decides before the failure is stored, so `Step.Failed` carries the amended text. Its
        // exit is captured: an interrupted or failed decision still stores the refusal below, so the refused content is
        // never replayed, and then propagates (I1).
        const blocked = publisher.record()
        const decided =
          input.refusal && blocked.finish?.finish === "content-filter" && blocked.failure && !interrupted
            ? yield* restore(
                input.refusal({
                  error: blocked.failure,
                  category: blocked.finish.category,
                  explanation: blocked.finish.explanation,
                }),
              ).pipe(Effect.exit)
            : undefined
        const refusal = decided !== undefined && Exit.isSuccess(decided) ? decided.value : undefined
        if (refusal) publisher.replaceFailure(refusal.error)

        // Parsers may leave unfinished calls without an execution event.
        if (llmError || (Exit.isSuccess(stream) && !recorded.providerFailed)) {
          const missing = yield* publisher.failUnsettledTools(RESULT_MISSING, "hosted")
          if (missing && !llmError && !recorded.finish) yield* publisher.failAssistant(RESULT_MISSING)
          yield* publisher.failIncompleteTools()
        }

        const record = publisher.record()
        yield* Fiber.join(failureNotice)
        if (record.finish || record.failure) {
          const start = yield* Fiber.join(pendingStartSnapshot)
          const end = yield* SessionSnapshot.capture(snapshots)
          const compared: { readonly files?: readonly RelativePath[]; readonly error?: Snapshot.Error } =
            start.snapshot && end.snapshot
              ? start.snapshot === end.snapshot
                ? { files: [] }
                : yield* snapshots.files({ from: start.snapshot, to: end.snapshot }).pipe(
                    Effect.map((files) => ({ files, error: undefined })),
                    Effect.catchTag("Snapshot.Error", (error) => Effect.succeed({ files: undefined, error })),
                  )
              : { files: undefined }
          const coverage: Snapshot.Coverage = {
            status:
              start.unavailable && end.unavailable
                ? "unavailable"
                : start.snapshot && end.snapshot && compared.files !== undefined
                  ? "covered"
                  : "uncovered",
          }
          const usage = record.finish ? SessionUsage.record(record.finish.usage, input.model.cost) : undefined
          if (usage) yield* Effect.annotateCurrentSpan("opencode.usage.cost_usd", usage.cost)
          const assistantMessageID = yield* publisher.startAssistant()
          yield* SessionSnapshot.publish(
            snapshots.scopeKey,
            { ...end, error: compared.error ?? end.error },
            coverage,
            publisher.snapshotNotice(),
            (fields) =>
              record.failure
                ? publisher.publishStepFailure({ ...usage, snapshot: end.snapshot, files: compared.files, ...fields })
                : record.finish && usage
                  ? bus
                      .publish(SessionEvent.Step.Ended, {
                        sessionID: input.sessionID,
                        assistantMessageID,
                        finish: record.finish.finish,
                        rawFinish: record.finish.rawFinish,
                        native: record.finish.native,
                        ...usage,
                        snapshot: end.snapshot,
                        files: compared.files,
                        ...fields,
                      })
                      .pipe(Effect.asVoid)
                  : Effect.void,
          )
        }

        if (llmError && retry?.retry && !interrupted)
          return Outcome.Retry({ error: llmError, decision: retry, freshAssistant: true })

        if (decided !== undefined && Exit.isFailure(decided)) return yield* Effect.failCause(decided.cause)
        // The provider's content-filter finish decides the outcome even if reading the stream failed afterwards (I4);
        // nothing was interrupted or declined here, or there would be no decision.
        if (refusal && refusal.action !== "end") return Outcome.Refused({ action: refusal.action })
        if (Exit.isFailure(stream)) return yield* Effect.failCause(stream.cause)
        if (Exit.isFailure(admission)) return yield* Effect.failCause(admission.cause)
        if (declines.length > 0) {
          if (input.isLocationClosed()) return Outcome.Completed({ needsContinuation: true })
          return yield* Effect.interrupt
        }
        if (tools.interrupted && tools.failure) return yield* Effect.failCause(tools.failure)
        if (tools.interrupted && Exit.isFailure(joined)) return yield* Effect.failCause(joined.cause)
        if (record.failure) return yield* new StepFailedError({ error: record.failure })
        const needsContinuation =
          !endsTurn && input.prepared.request.toolChoice?.type !== "none" && record.needsContinuation
        if (record.finish?.finish === "length") return Outcome.OutputLimit({ needsContinuation })
        return Outcome.Completed({ needsContinuation })
      }),
    )
  }, Effect.scoped)

  return { attempt }
})

const isInterruptedStream = (failure: AIError) => {
  if (failure.reason._tag === "InvalidProviderOutput") return failure.reason.classification === "incomplete-stream"
  if (failure.reason._tag === "Transport") return failure.reason.operation === "read"
  return false
}

/** Tool.Error settles in each fiber; only user declines remain in the typed error channel. */
const classifyToolExits = (
  exits: ReadonlyArray<Exit.Exit<void, Permission.DeclinedError | QuestionTool.CancelledError>>,
  runs: ReadonlyArray<{ readonly call: ToolCall }>,
  // The step was interrupted while it waited for its tools.
  interruptedWhileWaiting: boolean,
) => {
  const declines = exits.flatMap((exit, index) =>
    Exit.isFailure(exit)
      ? exit.cause.reasons.flatMap((reason) =>
          Cause.isFailReason(reason) ? [{ call: runs[index].call, reason: reason.error }] : [],
        )
      : [],
  )
  const causes = exits.flatMap((exit) => (Exit.isFailure(exit) ? [exit.cause] : []))
  const failure = causes
    .flatMap((cause) => {
      if (Cause.hasInterrupts(cause)) return []
      const reasons = cause.reasons.filter(Cause.isDieReason)
      return reasons.length > 0 ? [Cause.fromReasons<never>(reasons)] : []
    })
    .at(0)
  return { interrupted: interruptedWhileWaiting || causes.some(Cause.hasInterrupts), declines, failure }
}

// How long a user's stop waits for the tools it asked to stop before interrupting them.
const COOPERATIVE_STOP = "5 seconds"

type Cancel = ReturnType<typeof makeCancel>

/**
 * A tool call's `cancel`. `trigger` completes it, and reports whether the tool was awaiting it, so would stop on its
 * own; a tool that was not is interrupted instead.
 */
export const makeCancel = () => {
  let listeners = 0
  let cancelled = false
  const gate = Deferred.makeUnsafe<void>()
  return {
    effect: Effect.suspend(() => {
      if (cancelled) return Effect.void
      listeners++
      return Deferred.await(gate).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            listeners--
          }),
        ),
      )
    }),
    trigger: () => {
      cancelled = true
      if (listeners === 0) return false
      Deferred.doneUnsafe(gate, Exit.void)
      return true
    },
  }
}
