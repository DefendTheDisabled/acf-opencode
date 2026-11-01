export * as SessionStep from "./step.js"

import {
  AIError,
  InvalidProviderOutputError,
  LLMClient,
  LLMEvent,
  isContextOverflowFailure,
  type ProviderErrorEvent,
  type ToolCall,
  type Usage,
} from "@opencode/ai/effect"
import type { Agent } from "@opencode/schema/agent"
import { Cause, Clock, Data, Effect, Exit, Fiber, Option, Stream } from "effect"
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
  Retry: { readonly error: SessionError.Error; readonly decision: SessionRunnerRetry.Decision }
  Continue: {
    readonly error: SessionError.Error
    readonly decision: SessionRunnerRetry.Decision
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
  readonly sessionID: SessionSchema.ID
  readonly assistantMessageID: SessionMessage.ID
  readonly previous?: SessionMessage.Assistant
  readonly agent: Agent.ID
  readonly model: SessionRunnerModel.Resolved
  readonly prepared: Omit<SessionModelRequest.Prepared, "event">
  readonly retry: (
    cause: AIError,
    error: SessionError.Error,
    retry: boolean,
    started: boolean,
  ) => Effect.Effect<{ readonly retry: false } | SessionRunnerRetry.Decision>
  readonly recoverContinuation: boolean
  /**
   * Content-filter recovery (CP-ocp-053 §3.2), called only for a content-filter finish with nothing interrupted or
   * declined. Returns the amended step error and the action; `end` keeps the terminal failure.
   */
  readonly refusal?: (finish: {
    readonly error: SessionError.Error
    readonly category?: string
    readonly explanation?: string
  }) => Effect.Effect<{ readonly error: SessionError.Error; readonly action: "end" | "newer" | "retry" | "switch" }>
  /** The runner owns compaction policy; the attempt invokes it only before durable output. */
  readonly recoverOverflow: Effect.Effect<boolean>
  /** Additive error-bearing recovery; older callers keep their plain recovery Effect. */
  readonly recoverOverflowWith?: (rejected: ProviderErrorEvent | AIError) => Effect.Effect<boolean>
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
    const publisher = createLLMEventPublisher(bus, {
      sessionID: input.sessionID,
      assistantMessageID: input.assistantMessageID,
      agent: input.agent,
      model: input.model.ref,
      providerMetadataKey: input.model.model.route.providerMetadataKey ?? input.model.model.provider,
      pendingSnapshot: Fiber.join(pendingStartSnapshot),
      snapshotScope: snapshots.scopeKey,
      snapshotNotice: input.previous?.snapshotNotice,
      started: yield* Clock.currentTimeMillis,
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
    const toolRuns: Array<{
      readonly call: ToolCall
      readonly fiber: Fiber.Fiber<void, Permission.DeclinedError | QuestionTool.CancelledError>
    }> = []
    const interruptTools = Effect.suspend(() => Fiber.interruptAll(toolRuns.map((run) => run.fiber)))
    const executeTool = (call: ToolCall) => {
      if (input.prepared.request.toolChoice?.type === "none")
        return new Tool.Error({ message: "Tools are disabled after the maximum agent steps" })
      return input.prepared.executeTool({
        sessionID: input.sessionID,
        agent: input.agent,
        messageID: input.assistantMessageID,
        call,
        progress: (update) => publisher.progress(call.id, update),
      })
    }

    // Provider and tool fibers retain per-source order without a shared writer queue.
    // A local execution starts only after its Tool.Called publication completes.
    let overflowFailure: ProviderErrorEvent | undefined
    const held: ToolCall[] = []
    const measured: { usage?: Usage } = {}
    // Read to the end, not just the finish event, so the next request can reuse this response.
    const providerStream = llm.stream(input.prepared.request, input.prepared.options).pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          if (overflowFailure || publisher.hasProviderError()) return
          // Wait here, where cancellation still works, rather than inside the uninterruptible publish.
          if (!publisher.hasStarted()) yield* Fiber.join(pendingStartSnapshot)
          if (
            LLMEvent.is.providerError(event) &&
            isContextOverflowFailure(event) &&
            !publisher.record().outputStarted
          ) {
            overflowFailure = event
            return
          }
          yield* publisher.publish(event)
          if (event.type === "step-finish") measured.usage = event.usage
          // Local calls are held, not started: they run only once their response is accepted (CP-ocp-053 §3.1).
          if (event.type === "tool-call" && !event.providerExecuted) held.push(event)
        }),
      ),
      Effect.ensuring(publisher.flush()),
    )
    const startTool = (call: ToolCall) =>
      Effect.uninterruptibleMask((restore) =>
        restore(executeTool(call)).pipe(
          Effect.flatMap(toolOutput.truncate),
          Effect.flatMap((outcome) => publisher.toolExecution(call.id, call.name, outcome)),
          Effect.catchTag("Tool.Error", (error) =>
            publisher.failTool(call.id, toSessionError(error), error.metadata).pipe(Effect.asVoid),
          ),
        ),
      ).pipe(Effect.forkScoped)

    // Keep the final tool and Step events uninterruptible, even when the work itself is cancelled.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const stream = yield* restore(providerStream).pipe(Effect.exit)
        const streamFailure = Option.getOrUndefined(Exit.findErrorOption(stream))
        const streamInterrupted = Exit.hasInterrupts(stream)
        // Cancelled before the start snapshot existed: record nothing, as when the capture preceded the request.
        if (streamInterrupted && !publisher.hasStarted() && !pendingStartSnapshot.pollUnsafe())
          return yield* Effect.failCause(stream.cause)
        if (!overflowFailure && publisher.hasStarted()) yield* publisher.streamed()

        // The accepted-response gate (CP-ocp-053 §3.1, opencode-pr:1710): a local call runs only after the response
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
        if (input.prepared.cacheHold)
          yield* input.prepared.cacheHold.accept(rejected === undefined && Exit.isSuccess(admission), measured.usage)
        if (rejected === undefined && Exit.isSuccess(admission)) {
          yield* publisher.settleMalformed()
          // Forked from this masked block, each tool body still starts interruptible.
          for (const call of held)
            if (yield* publisher.admit(call.id)) toolRuns.push({ call, fiber: yield* startTool(call) })
        }
        const interruptedStream = streamInterrupted || Exit.isFailure(admission)

        if (interruptedStream) yield* interruptTools
        const joined = yield* restore(Fiber.awaitAll(toolRuns.map((run) => run.fiber))).pipe(Effect.exit)
        if (Exit.isFailure(joined)) yield* interruptTools
        const tools = classifyToolExits(joined, toolRuns)

        const overflow = overflowFailure ?? streamFailure
        if (
          !publisher.record().outputStarted &&
          isContextOverflowFailure(overflow) &&
          (yield* restore(
            input.recoverOverflowWith && overflow ? input.recoverOverflowWith(overflow) : input.recoverOverflow,
          ))
        ) {
          yield* Effect.logWarning("provider rejected the request as too long; compacting", {
            sessionID: input.sessionID,
            model: input.model.ref,
            message: overflow?.message,
          })
          return Outcome.Compacted()
        }

        if (overflowFailure) yield* publisher.publish(overflowFailure)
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
        if (
          input.recoverContinuation &&
          llmFailure?.reason._tag === "Transport" &&
          (llmFailure.reason.recovery === "retry-full" || llmFailure.reason.recovery === "rotate-and-retry-full") &&
          !recorded.outputStarted
        )
          return Outcome.RecoverFull()
        const retry =
          llmFailure && llmError && !isContextOverflowFailure(llmFailure)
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
        if (llmFailure && llmError && retry?.retry && !recorded.outputStarted) {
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

        if (
          llmFailure &&
          llmError &&
          retry?.retry &&
          record.outputStarted &&
          declines.length === 0 &&
          !tools.interrupted
        )
          return Outcome.Continue({ error: llmError, decision: retry })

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
        const needsContinuation = input.prepared.request.toolChoice?.type !== "none" && record.needsContinuation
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
  settled: Exit.Exit<Array<Exit.Exit<void, Permission.DeclinedError | QuestionTool.CancelledError>>>,
  runs: ReadonlyArray<{ readonly call: ToolCall }>,
) => {
  const exits = Exit.isSuccess(settled) ? settled.value : []
  const declines = exits.flatMap((exit, index) =>
    Exit.isFailure(exit)
      ? exit.cause.reasons.flatMap((reason) =>
          Cause.isFailReason(reason) ? [{ call: runs[index].call, reason: reason.error }] : [],
        )
      : [],
  )
  const causes = Exit.isFailure(settled)
    ? [settled.cause]
    : exits.flatMap((exit) => (Exit.isFailure(exit) ? [exit.cause] : []))
  const failure = causes
    .flatMap((cause) => {
      if (Cause.hasInterrupts(cause)) return []
      const reasons = cause.reasons.filter(Cause.isDieReason)
      return reasons.length > 0 ? [Cause.fromReasons<never>(reasons)] : []
    })
    .at(0)
  return { interrupted: causes.some(Cause.hasInterrupts), declines, failure }
}
