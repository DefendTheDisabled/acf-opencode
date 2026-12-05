export * as SessionRunnerLLM from "./llm.js"

import { Message } from "@opencode/ai/effect"
import { and, desc, eq, inArray, sql } from "drizzle-orm"
import { Cause, Clock, Effect, Exit, FiberMap, Layer } from "effect"
import { Database } from "../../database/database.js"
import { Bus } from "../../bus.js"
import { Agent } from "../../agent.js"
import { Model } from "../../model.js"
import { CodeModeAgents } from "../../codemode/agents.js"
import { Environment } from "../../environment/index.js"
import { Flag } from "../../flag.js"
import { LocationLifecycle } from "../../location-lifecycle.js"
import { Environments } from "../../environment/environments.js"
import { SessionCwd } from "../cwd.js"
import { InstructionState } from "../instruction-state.js"
import { SessionCompaction } from "../compaction.js"
import { SessionContext } from "../context.js"
import { SessionContentFilter } from "../content-filter.js"
import { TuiEvent } from "@opencode/schema/tui-event"
import { SessionEvent } from "../event.js"
import { SessionInbox } from "../inbox.js"
import { SessionBackground } from "../background.js"
import { Job } from "../../job.js"
import { SessionHistory } from "../history.js"
import { SessionModelRequest } from "../model-request.js"
import { SessionModelTransport } from "../model-transport.js"
import { SessionMessage } from "../message.js"
import { SessionSchema } from "../schema.js"
import { SessionStore } from "../store.js"
import { SessionMessageTable } from "../sql.js"
import { SessionTitle } from "../title.js"
import { toSessionError } from "../to-session-error.js"
import { DrainResult, reach, Service, type Interface, type Position } from "./index.js"
import { Snapshot } from "../../snapshot.js"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { llmClient } from "../../effect/app-node-platform.js"
import { AgentNotFoundError, StepFailedError } from "../error.js"
import { SessionRunnerModel } from "./model.js"
import { SessionRunnerRetry } from "./retry.js"
import { SessionRetrySettings } from "../retry-settings.js"
import { SessionStep } from "./step.js"
import { PersistentPty } from "../../persistent-pty/index.js"
import { ToolOutput } from "../../tool-output.js"
import { Plugin } from "../../plugin.js"
import { PluginHooks } from "../../plugin/hooks.js"
import { MAX_STEPS_PROMPT } from "./max-steps.js"
import { SessionSnapshot } from "../snapshot-coverage.js"
import { SessionNotice } from "../notice.js"
import { AttachedReturn } from "../attached-return.js"
import { DelegationText } from "../../acf/delegation/text.js"
import { CacheHold } from "../../acf/cache-hold/service.js"
import { ContextOwners } from "../../acf/context/owners.js"
import { ContextLoad } from "../../acf/context/load.js"
import { ContextNotice } from "../../acf/context/notice.js"
import { ContextPrepare } from "../../acf/context/prepare.js"
import { ContextHold } from "../../acf/context/hold.js"
import { ContextOwnership } from "../../acf/context/ownership.js"
import { ContextHandover } from "../../acf/context/handover.js"
import { ContextHooks } from "../../acf/context/hooks.js"
import { ContextTakeover } from "../../acf/context/takeover.js"
import { ContextStore } from "../../acf/context/store.js"
import { ContextCommit } from "../../acf/context/commit.js"
import { ContextFigure } from "../../acf/context/figure.js"
import { ContextCompactionGate } from "../../acf/context/gate.js"
import type { FloorOutcome } from "@opencode/plugin/effect/acf-context"

const CONTINUE_AFTER_OUTPUT_LIMIT =
  "Your last response hit the output token limit (stop reason: length). Do not apologize, recap, or repeat yourself. Break the remaining work into smaller pieces."
// ACF (CP-ocp-054): a retry after output starts continues the interrupted answer on a fresh assistant row.
const CONTINUE_AFTER_INCOMPLETE_STREAM =
  "The previous response was interrupted. Continue from where you left off without repeating completed content."

type DrainInput = Parameters<Interface["drain"]>[0]

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const flags = yield* Flag.Service
    const lifecycle = yield* LocationLifecycle.Service
    const store = yield* SessionStore.Service
    const context = yield* SessionContext.Service
    const agents = yield* Agent.Service
    const models = yield* Model.Service
    const modelTransport = yield* SessionModelTransport.Service
    const database = yield* Database.Service
    const db = database.db
    const inbox = yield* SessionInbox.Service
    const compaction = yield* SessionCompaction.Service
    const plugins = yield* Plugin.Service
    const hooks = yield* PluginHooks.Service
    const jobs = yield* Job.Service
    const title = yield* SessionTitle.Service
    const steps = yield* SessionStep.make
    const snapshots = yield* Snapshot.Service
    const retries = yield* SessionRetrySettings.Service
    const holds = yield* CacheHold.Service
    const owners = yield* ContextOwners.Service
    const managedContext = yield* ContextPrepare.Service
    const contextStore = yield* ContextStore.Service
    const figures = yield* ContextFigure.Service
    const contextHooks = yield* ContextHooks.Service
    const gate = ContextCompactionGate.make(owners, contextStore)
    const incomplete = {
      complete: false,
      requested: new Set<string>(),
      loaded: new Set<string>(),
      reason: "plugin inventory is unavailable",
    }
    const ownership = ContextOwnership.make({
      db,
      owners,
      store: contextStore,
      inventory: () => plugins.contextInventory?.() ?? incomplete,
      takeover: ContextTakeover.make({
        db,
        bus,
        owners,
        store: contextStore,
        activation: (owner) => plugins.contextActivation?.(owner),
        reset: (sessionID) => {
          contextHooks.clearReconcile(sessionID)
          figures.delete(sessionID)
        },
      }),
      handover: (sessionID, input) =>
        ContextHandover.handover(sessionID, input).pipe(
          Effect.provideService(Database.Service, database),
          Effect.provideService(Bus.Service, bus),
          Effect.provideService(ContextFigure.Service, figures),
        ),
    })
    const cwd = yield* SessionCwd.make
    const pty = yield* PersistentPty.Service
    // Title generation starts once input is visible and must not delay model execution.
    const titles = yield* FiberMap.make<SessionSchema.ID, void, never>()

    // Each drain is one turn and starts its own trace, whatever fiber woke it.
    const drain = Effect.fn("SessionRunner.drain", { root: true })(function* (input: DrainInput) {
      const sessionID = input.sessionID
      const promotable = input.promotable ?? "input"
      let at: Position = input.at ?? { _tag: "Fresh", forced: false }
      // The step allowance. `at` carries it for a handoff: a mid-turn reset to step 1 always runs
      // that step, which records the next position, before the next handoff can happen.
      let step = at._tag === "Continue" ? at.step : 1
      const turn: { first?: SessionMessage.ID } = { first: at._tag === "Continue" ? at.first : undefined }
      let entering = true
      if (at._tag === "Fresh" && !at.forced) {
        const pending = yield* SessionInbox.boundary(db, sessionID, reach(at, entering, promotable))
        if (pending._tag === "Empty" || pending._tag === "Parked") return DrainResult.Complete()
      }
      yield* plugins.awaitActivation
      yield* settleStaleCompactions(sessionID)
      yield* settleStaleToolCalls(sessionID)

      const advanceToStep = Effect.fn("SessionRunner.advanceToStep")(() =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            while (true) {
              if (lifecycle.isClosed()) {
                yield* restore(modelTransport.close(sessionID))
                return DrainResult.Reloaded({ at })
              }
              // Location entry and idle boundaries allow queued controls, not necessarily queued prompts.
              const pending = yield* inbox.serialized(
                sessionID,
                Effect.gen(function* () {
                  // ACF: do not admit a control or start a step on a staged revert.
                  if ((yield* store.get(sessionID))?.revert) return "staged" as const
                  const next = yield* SessionInbox.boundary(db, sessionID, reach(at, entering, promotable))
                  if (next._tag !== "Control") return next
                  const item = next.item
                  if (item.type === "compaction") {
                    const resolution = yield* restore(
                      Effect.gen(function* () {
                        yield* plugins.awaitActivation
                        // ACF: This ownership check holds the inbox lock and does not prepare a model request.
                        const selected = yield* context.select(sessionID, { extendMcpBootWait: false })
                        const model = yield* context.resolveServing(selected.session)
                        return yield* ownership.resolve({
                          sessionID,
                          parentID: selected.session.parentID,
                          agent: selected.agent.id,
                          model: model.ref,
                        })
                      }),
                    ).pipe(Effect.exit)
                    yield* bus.publishAll([
                      [SessionEvent.InboxDelivered, { sessionID, inboxID: item.id }],
                      [SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID: item.id }],
                    ])
                    return { ...next, contextResolution: resolution }
                  }
                  if (item.type === "move")
                    yield* restore(
                      Effect.gen(function* () {
                        yield* modelTransport.close(sessionID)
                        yield* bus.publishAll([
                          [SessionEvent.InboxDelivered, { sessionID, inboxID: item.id }],
                          [SessionEvent.Moved, { sessionID, ...item.payload }],
                        ])
                      }),
                    )
                  return next
                }),
              )
              if (pending === "staged") return DrainResult.Complete()
              // Anything but a steer outside a turn starts a fresh one, with a fresh step allowance.
              const steered =
                pending._tag === "Control"
                  ? pending.item.delivery === "steer"
                  : pending._tag === "Promote" &&
                    pending.items.some((item) => item.notice === undefined && item.delivery === "steer")
              if (at._tag !== "Continue" && !steered) {
                entering = true
                step = 1
                turn.first = undefined
              }
              // The destination drain picks up unforced: the move itself was this boundary's work.
              if (pending._tag === "Control" && pending.item.type === "move")
                return DrainResult.Moved({ at: at._tag === "Fresh" ? { _tag: "Fresh", forced: false } : at })
              if (pending._tag === "Control") {
                const inputID = pending.item.id
                const compacted = yield* restore(
                  Effect.gen(function* () {
                    // Resolve before the marker, but settle its failure through the ordinary admitted-control path.
                    if ("contextResolution" in pending) {
                      if (Exit.isFailure(pending.contextResolution))
                        return yield* Effect.failCause(pending.contextResolution.cause)
                      if (pending.contextResolution.value === "managed")
                        return yield* compaction.refuse({ sessionID, inputID })
                    }
                    yield* plugins.awaitActivation
                    const selected = yield* context.select(sessionID)
                    // ACF (CP-ocp-053 DD-1): keep the active fallback, with upstream's compaction-kind resolution.
                    const model = yield* context.resolveCompaction(selected.session, selected.agent.id)
                    // Preview updates without admitting them after the already-delivered compaction marker.
                    const history = yield* SessionHistory.preview(db, sessionID, selected.instructions, model.ref)
                    return yield* compaction.compact({
                      reason: "manual",
                      inputID,
                      context: {
                        session: selected.session,
                        agent: selected.agent,
                        tools: selected.tools,
                        toolsFor: selected.toolsFor,
                        model,
                        initial: history.initial,
                        messages: history.messages,
                        ...(history.presentation ? { presentation: history.presentation } : {}),
                      },
                    })
                  }).pipe(
                    Effect.catch((error) =>
                      bus.publish(SessionEvent.Compaction.Failed, {
                        sessionID,
                        reason: "manual",
                        inputID,
                        error: toSessionError(error),
                      }),
                    ),
                  ),
                ).pipe(Effect.exit)
                if (Exit.isFailure(compacted)) {
                  yield* bus.publish(SessionEvent.Compaction.Failed, {
                    sessionID,
                    reason: "manual",
                    error: Cause.hasInterruptsOnly(compacted.cause)
                      ? { type: "aborted", message: "Compaction cancelled" }
                      : { type: "compaction.failed", message: Cause.pretty(compacted.cause) },
                    inputID,
                  })
                  return yield* Effect.failCause(compacted.cause)
                }
                if (at._tag === "Fresh") at = { _tag: "Fresh", forced: false }
                continue
              }
              if ((at._tag === "BetweenTurns" || (at._tag === "Fresh" && !at.forced)) && pending._tag !== "Promote") {
                // Control-only drains such as a manual compaction never ran the model, so they skip the hook.
                if (pending._tag === "Parked" || at._tag !== "BetweenTurns") return DrainResult.Complete()
                // The Session would go idle; a plugin may admit input to keep this execution working.
                yield* restore(
                  SessionBackground.outstanding(jobs, store, sessionID).pipe(
                    Effect.flatMap((background) =>
                      hooks.trigger("session", "experimental.idle", { sessionID, background }),
                    ),
                  ),
                )
                const admitted = yield* SessionInbox.boundary(db, sessionID, reach(at, entering, promotable))
                if (admitted._tag === "Empty" || admitted._tag === "Parked") return DrainResult.Complete()
                continue
              }
              const ready = yield* restore(
                Effect.gen(function* () {
                  const attempt = yield* ContextHold.acquire(holds, sessionID)
                  const selected = yield* prepareContext(sessionID)
                  const earned = at._tag === "Continue" || (at._tag === "Fresh" && at.forced)
                  // Delivery re-plans after preparation. A raced revert or a control can still own this boundary.
                  const promotion = yield* inbox.serialized(
                    sessionID,
                    Effect.gen(function* () {
                      if ((yield* store.get(sessionID))?.revert) return undefined
                      return yield* SessionInbox.promoteUnlocked(
                        db,
                        bus,
                        sessionID,
                        entering && at._tag !== "Continue" ? promotable : "steer",
                      )
                    }),
                  )
                  // ACF (CP-ocp-060): a stored-notice-only batch earns no model step of its own.
                  if (promotion === undefined || (promotion.counted === 0 && promotion.notices > 0 && !earned)) {
                    if (attempt.attempt) yield* attempt.attempt.close
                    return undefined
                  }
                  const promoted = promotion.counted
                  if (promoted > 0 && !selected.session.parentID && SessionTitle.isUntitled(selected.session))
                    yield* FiberMap.run(titles, sessionID, title.generate(sessionID), {
                      onlyIfMissing: true,
                    })
                  if (promoted > 0) {
                    step = 1
                    turn.first = undefined
                  }
                  return { _tag: "Ready" as const, context: yield* loadContext(selected), attempt }
                }),
              )
              if (ready) return ready
            }
          }),
        ),
      )

      while (true) {
        // ACF: the step owns its attempt scope; a moved/reloaded Location acquires its own hold.
        const result = yield* Effect.gen(function* () {
          const next = yield* advanceToStep()
          if (next._tag !== "Ready") return next
          return yield* runStep(next.context, step, turn, next.attempt, input.interruption)
        }).pipe(Effect.scoped)
        if (typeof result !== "boolean") return result
        step++
        at = result ? { _tag: "Continue", step, first: turn.first } : { _tag: "BetweenTurns" }
        entering = false
      }
    })

    /** A native writer, not part of pure selection. A raced selector/map/move never receives this stale batch. */
    const applyTransition = Effect.fn("SessionRunner.applyAgentTransition")(function* (
      selected: SessionContext.Selection,
    ) {
      const previous = selected.transition
      if (!previous) return true
      const current = yield* store.get(selected.session.id)
      if (
        !current ||
        current.agent !== previous.agent ||
        current.model?.providerID !== previous.model?.providerID ||
        current.model?.id !== previous.model?.id ||
        current.model?.variant !== previous.model?.variant ||
        current.location.directory !== selected.session.location.directory ||
        current.location.workspaceID !== selected.session.location.workspaceID
      )
        return false
      const latest = yield* agents.select(current.agent)
      if (latest.id !== selected.agent.id || latest.info?.agentResolution !== selected.agent.info.agentResolution)
        return false
      const agent = [
        SessionEvent.AgentSelected,
        { sessionID: current.id, agent: selected.agent.id, previous: current.agent },
      ] as const
      if (current.model === undefined && selected.session.model !== undefined)
        yield* bus.publishAll([
          agent,
          [
            SessionEvent.ModelSelected,
            { sessionID: current.id, model: selected.session.model, previous: current.model },
          ],
        ])
      else yield* bus.publishAll([agent])
      return true
    })

    const selectPrimary = Effect.fn("SessionRunner.selectPrimary")(function* (
      sessionID: SessionSchema.ID,
      repeated = false,
    ): Effect.fn.Return<
      SessionContext.Selection,
      AgentNotFoundError | SessionRunnerModel.ModelUnavailableError | SessionRunnerModel.ModelNotSelectedError
    > {
      const selected = yield* context.select(sessionID)
      if (!selected.transition) return selected
      const ref = selected.session.model
      if (!ref) return yield* new SessionRunnerModel.ModelNotSelectedError({ sessionID })
      // Catalog metadata only: no serving resolution or SDK construction before the ordinary batch.
      const available = yield* models.available()
      if (!available.some((model) => model.providerID === ref.providerID && model.id === ref.id))
        return yield* new SessionRunnerModel.ModelUnavailableError({ providerID: ref.providerID, modelID: ref.id })
      if (yield* applyTransition(selected)) return selected
      if (repeated) {
        yield* Effect.logWarning(
          "Agent transition could not settle; deferring the stored selection until the next write-allowed preparation.",
        ).pipe(Effect.annotateLogs({ sessionID }))
        return selected
      }
      yield* plugins.awaitActivation
      return yield* selectPrimary(sessionID, true)
    })

    const prepareContext = Effect.fn("SessionRunner.prepareContext")(function* (sessionID: SessionSchema.ID) {
      // Plugins can reload mid-turn; each step and retry must read the settled agents, models and skills.
      yield* plugins.awaitActivation
      const selected = yield* selectPrimary(sessionID)
      // A blocked initial instruction baseline must leave admitted input pending.
      yield* InstructionState.prepare(db, bus, selected.instructions, sessionID)
      return selected
    })

    const loadContext = Effect.fn("SessionRunner.loadContext")(function* (
      selection: SessionContext.Selection,
      prepared?: SessionContext.Serving,
      resumed = false,
    ) {
      const serving = prepared ?? (yield* context.serving(selection.session))
      yield* ownership.resolve({
        sessionID: selection.session.id,
        parentID: selection.session.parentID,
        agent: selection.agent.id,
        model: serving.served.ref,
        resumed,
      })
      const settings = yield* compaction.settings
      const facts: ContextPrepare.Facts = {
        sessionID: selection.session.id,
        agent: selection.agent.id,
        model: serving.served.ref,
        apiModelID: serving.served.model.id,
        notices: SessionNotice.policy(serving.served),
        capacity: {
          context: serving.served.limit.context,
          input: SessionCompaction.inputWindow(serving.served.limit),
          output: serving.served.limit.output,
          auto: settings.auto && !(yield* gate.managed(selection.session.id)),
          buffer: settings.buffer,
          ceiling: SessionCompaction.ceiling(serving.served.limit, settings.buffer) ?? Number.POSITIVE_INFINITY,
        },
      }
      const reading = yield* managedContext.before(facts)
      return { loaded: yield* context.load(selection, serving), facts: { ...facts, reading } }
    })

    /** Owns logical Step policy; each attempt owns its streaming, tools, and durable settlement. */
    const runStep = Effect.fn("SessionRunner.runStep")(function* (
      first: Effect.Success<ReturnType<typeof loadContext>>,
      step: number,
      turn: { first?: SessionMessage.ID },
      firstAttempt: Effect.Success<ReturnType<typeof ContextHold.acquire>>,
      interruption: DrainInput["interruption"],
    ) {
      const sessionID = first.loaded.session.id
      let assistantMessageID = SessionMessage.ID.create()
      const retry = yield* SessionRunnerRetry.make(bus, sessionID).pipe(
        Effect.provideService(SessionRetrySettings.Service, retries),
      )
      let initial: typeof first | undefined = first
      let recoverOverflow = true
      let recoverContinuation = true
      let attempt = 0
      let lateFloor: FloorOutcome | undefined
      let retryAttempt: number | undefined
      while (true) {
        const index = attempt++
        // Reuse boundary preparation once; retries refresh context without delivering more input, except stored
        // notices waiting ahead of any control, which reach the step's next request (CP-ocp-060 §3.4).
        const preparation = initial
          ? { ...initial, reused: false, attempt: firstAttempt }
          : yield* Effect.gen(function* () {
              yield* plugins.awaitActivation
              const attempt = yield* ContextHold.acquire(holds, sessionID)
              const selection = yield* context.select(sessionID)
              const serving = yield* context.serving(selection.session)
              const reused =
                (yield* db
                  .select({ id: SessionMessageTable.id })
                  .from(SessionMessageTable)
                  .where(eq(SessionMessageTable.id, assistantMessageID))
                  .get()
                  .pipe(Effect.orDie)) !== undefined
              // CP-ocp-075: resolve ONCE before any write. A reused response cannot acquire later rows ahead of it.
              if (!(reused && SessionNotice.policy(serving.served).requestOnly === "refuse")) {
                // The new writer stays INSIDE the native barrier; a refused reused retry keeps stored identity behind.
                // Serving is already validated once. Skip a raced plan without constructing another SDK.
                yield* applyTransition(selection)
                yield* SessionInbox.promoteNotices(db, bus, sessionID)
                yield* InstructionState.prepare(db, bus, selection.instructions, sessionID)
              }
              return { ...(yield* loadContext(selection, serving, reused)), reused, attempt }
            })
        let loaded = preparation.loaded
        initial = undefined
        const estimate = SessionCompaction.estimatePrompt(loaded)
        const compacted = yield* compaction.compact({ reason: "auto", context: loaded, estimate })
        if (compacted.status === "failed") return yield* new StepFailedError({ error: compacted.error })
        if (compacted.status === "completed") {
          if (preparation.attempt.attempt) yield* preparation.attempt.attempt.close
          assistantMessageID = SessionMessage.ID.create()
          continue
        }
        yield* compaction.precompute(Effect.succeed(loaded), estimate)
        const rendering: {
          facts: typeof preparation.facts
          disabled?: boolean
          floor?: FloorOutcome
          fit?: SessionModelRequest.Input["fit"]
        } = { facts: preparation.facts, floor: lateFloor }
        const rendered = yield* Effect.gen(function* () {
          while (true) {
            const stepLimitReached = loaded.agent.info.steps !== undefined && step >= loaded.agent.info.steps
            turn.first ??= assistantMessageID
            const notices = SessionNotice.policy(loaded.model)
            const refusing = notices.requestOnly === "refuse"
            const rows = [...loaded.messages]
            const stored = yield* ContextNotice.store(db, bus, owners, loaded.presentation?.state, {
              reused: preparation.reused,
              sessionID,
            })
            if (stored.status === "stored") rows.push(stored.row)
            if (refusing) {
              const add = Effect.fnUntraced(function* (key: string, text: string) {
                const stored = yield* SessionNotice.storeNow(
                  db,
                  bus,
                  sessionID,
                  { producer: "opencode", key, kind: "event" },
                  text,
                  { reused: preparation.reused },
                ).pipe(
                  Effect.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause)
                      ? Effect.interrupt
                      : Effect.fail(new StepFailedError({ error: toSessionError(Cause.squash(cause)) })),
                  ),
                )
                if (stored.status === "stored") rows.push(stored.row)
              })
              const warning = SessionSnapshot.due(rows)
              if (warning) yield* add(warning.key, warning.text)
              if (stepLimitReached) yield* add(`max-steps:${turn.first}`, MAX_STEPS_PROMPT)
              // ACF: CP-ocp-117. The protocol's status line no longer depends on a switch.
              const zero = yield* AttachedReturn.zeroEpoch({ jobs, db, store }, sessionID).pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(false as const),
                ),
              )
              if (zero) yield* add(`attached-zero:${zero.generation}:${zero.attachment}`, DelegationText.STATUS)
            }
            const labels = yield* ContextLoad.appendLabels(db, loaded.presentation, rows, loaded.messages.length)
            const transcript = SessionModelRequest.baseTranscript({
              agent: loaded.agent.info,
              model: loaded.model,
              tools: loaded.tools,
              initial: loaded.initial,
              messages: rows,
              identities: loaded.presentation !== undefined,
              items: loaded.presentation?.items,
              labels,
            })
            const settings = yield* compaction.settings
            const management: ContextPrepare.Attempt | undefined = loaded.presentation && {
              facts: rendering.facts,
              presentation: loaded.presentation,
              assistantMessageID,
              attempt: index,
              disabled: rendering.disabled,
              floor: rendering.floor,
              refresh: preparation.attempt.refresh,
            }
            const prepared = yield* context.request.primary({
              cacheHold: preparation.attempt.attempt,
              context: management,
              fit: rendering.fit,
              assistantMessageID,
              notices,
              reused: preparation.reused,
              sources: transcript.sources,
              identities: transcript.identities,
              labels,
              session: loaded.session,
              agent: loaded.agent.id,
              model: loaded.model,
              tools: loaded.tools,
              system: transcript.system,
              // The step-limit warning is for this request only; flagged so the cache breakpoint stays on the conversation
              // (CP-ocp-063).
              messages:
                stepLimitReached && !refusing
                  ? [
                      ...transcript.messages,
                      Message.make({ role: "user", content: MAX_STEPS_PROMPT, requestOnly: true }),
                    ]
                  : transcript.messages,
              // Keep tool definitions on the final Step to preserve the provider's cached prefix.
              toolChoice: stepLimitReached ? "none" : undefined,
              webSocket: "session",
              inputTokens: SessionCompaction.estimatePrompt({ ...loaded, messages: rows }),
              tail: refusing ? [] : SessionSnapshot.tail(snapshots),
              compaction: {
                auto: settings.auto && !(yield* gate.managed(sessionID, loaded.presentation?.state)),
                buffer: settings.buffer,
                ceiling: SessionCompaction.ceiling(loaded.model.limit, settings.buffer),
              },
            })
            if (!prepared.rerender) {
              if (!management) yield* preparation.attempt.refresh
              // Keep only what the step uses, not the context hook's pre-image-bounding event.
              return {
                management,
                prepared: {
                  request: prepared.request,
                  options: prepared.options,
                  retry: prepared.retry,
                  executeTool: prepared.executeTool,
                  cacheHold: prepared.cacheHold,
                },
              }
            }
            rendering.disabled = true
            rendering.floor = lateFloor ?? prepared.rerender.floor
            rendering.fit = prepared.rerender.fit
            const next = yield* loadContext(yield* context.select(sessionID), undefined, preparation.reused)
            loaded = next.loaded
            rendering.facts = next.facts
          }
        }).pipe(Effect.ensuring(Effect.sync(() => ContextCommit.closeFloor(sessionID))))
        lateFloor = undefined
        const prepared = rendered.prepared
        const activeCwd = yield* cwd.current(sessionID)
        const endsTurnTool =
          (yield* flags.enabled("codemode_agents")) &&
          CodeModeAgents.sessionMarker(loaded.session.id, loaded.session.metadata)?.structured === true
            ? CodeModeAgents.OUTPUT_TOOL
            : undefined
        const recovery = Effect.suspend(() =>
          recoverOverflow
            ? compaction
                .compact({ reason: "overflow", context: loaded, estimate: SessionCompaction.estimatePrompt(loaded) })
                .pipe(Effect.map((result) => result.status === "completed"))
            : Effect.succeed(false),
        )
        let refused: SessionContentFilter.Decision | undefined
        const outcome = yield* steps
          .attempt({
            isLocationClosed: lifecycle.isClosed,
            interruption,
            handoffPrepared: pty.handoffPrepared,
            sessionID,
            assistantMessageID,
            previous: loaded.messages.find(
              (message): message is SessionMessage.Assistant =>
                message.type === "assistant" && message.id === assistantMessageID,
            ),
            agent: loaded.agent.id,
            model: loaded.model,
            prepared: {
              ...prepared,
              // A tool call can arrive during a reload; its permission check reads the session's agent.
              executeTool: (call) => plugins.awaitActivation.pipe(Effect.andThen(prepared.executeTool(call))),
            },
            ...(endsTurnTool === undefined ? {} : { endsTurnTool }),
            retryAttempt,
            retry: (cause, error, proposed, started) =>
              retry.decide({
                cause,
                error,
                agent: loaded.agent.id,
                model: loaded.model.ref,
                hook: prepared.retry,
                retry: proposed,
                started,
              }),
            recoverContinuation,
            // CP-ocp-053 §3.2: the recovery decision for a content-filter refusal, from the session's stored history.
            refusal: (finish) =>
              Effect.gen(function* () {
                const selected = loaded.selected ?? loaded.model
                const decision = yield* SessionContentFilter.refusal({
                  db,
                  sessionID,
                  child: loaded.session.parentID !== undefined,
                  agent: loaded.agent.id,
                  selected: { ref: plainRef(selected.ref), apiID: selected.model.id },
                  served: { ref: plainRef(loaded.model.ref), apiID: loaded.model.model.id },
                  plan: loaded.plan && {
                    ...loaded.plan,
                    resolved: loaded.plan.resolved && {
                      ref: plainRef(loaded.plan.resolved.ref),
                      apiID: loaded.plan.resolved.model.id,
                    },
                  },
                  watermark: loaded.watermark ?? 0,
                  refused: assistantMessageID,
                  upstream: finish.error,
                  category: finish.category,
                  explanation: finish.explanation,
                  now: yield* Clock.currentTimeMillis,
                })
                refused = decision
                return { error: decision.error, action: decision.action }
              }),
            recoverOverflow: recovery,
            recoverOverflowWith: (rejected) =>
              Effect.gen(function* () {
                if (!recoverOverflow) return false
                if (rendered.management) {
                  const floor = yield* managedContext.late(rendered.management, rejected)
                  if (floor && floor.accepted !== "none") {
                    lateFloor = floor
                    return true
                  }
                }
                return yield* recovery
              }),
          })
          .pipe(Effect.provideService(Environment.CurrentWorkingDirectory, activeCwd))
        retryAttempt = undefined
        const completed = yield* SessionStep.Outcome.$match(outcome, {
          Completed: Effect.fnUntraced(function* (outcome) {
            // The Session is about to go idle, which leaves the background summary time to finish.
            if (!outcome.needsContinuation)
              yield* compaction.precompute(
                SessionHistory.load(db, sessionID, "latest").pipe(
                  Effect.map((messages) => ({
                    ...loaded,
                    messages,
                  })),
                ),
                undefined,
                // ACF: check managed ownership before the lazy end-of-turn history read.
                { sessionID, state: loaded.presentation?.state },
              )
            return outcome.needsContinuation
          }),
          Retry: Effect.fnUntraced(function* (outcome) {
            retryAttempt = outcome.decision.attempt
            yield* retry.wait({
              decision: outcome.decision,
              error: outcome.error,
              assistantMessageID,
            })
            if (outcome.freshAssistant) {
              yield* bus.publish(SessionEvent.Synthetic, { sessionID, text: CONTINUE_AFTER_INCOMPLETE_STREAM })
              assistantMessageID = SessionMessage.ID.create()
            }
          }),
          OutputLimit: Effect.fn("SessionRunner.continueOutputLimit")(function* (outcome) {
            // The current response is included. User input or any other finish breaks the streak.
            const recent = yield* db
              .select({
                type: SessionMessageTable.type,
                finish: sql<string | null>`json_extract(${SessionMessageTable.data}, '$.finish')`,
              })
              .from(SessionMessageTable)
              .where(
                and(
                  eq(SessionMessageTable.session_id, sessionID),
                  inArray(SessionMessageTable.type, ["user", "assistant"]),
                ),
              )
              .orderBy(desc(SessionMessageTable.seq))
              .limit(3)
              .all()
              .pipe(Effect.orDie)
            const exhausted =
              recent.length === 3 && recent.every((row) => row.type === "assistant" && row.finish === "length")
            if (exhausted)
              return yield* new StepFailedError({
                error: {
                  type: "output-limit",
                  message: "Response still truncated after two output token limit continuations",
                },
              })
            if (outcome.needsContinuation) return true
            yield* bus.publish(SessionEvent.Synthetic, { sessionID, text: CONTINUE_AFTER_OUTPUT_LIMIT })
            assistantMessageID = SessionMessage.ID.create()
          }),
          Compacted: Effect.fnUntraced(function* () {
            recoverOverflow = false
            assistantMessageID = SessionMessage.ID.create()
          }),
          RecoverFull: Effect.fnUntraced(function* () {
            recoverContinuation = false
          }),
          Refused: Effect.fnUntraced(function* () {
            const decision = refused
            if (decision === undefined || decision.action === "end") return
            if (decision.action === "newer") {
              yield* toast(decision.toast, 8_000)
              // The drain's next continuing boundary promotes the waiting input.
              return true
            }
            // The record is a stored notice the next attempt reads in place of the refused response (CP-ocp-060).
            yield* bus.publish(SessionEvent.Synthetic, { sessionID, text: decision.text, metadata: decision.metadata })
            yield* toast(decision.toast, decision.duration)
            assistantMessageID = SessionMessage.ID.create()
          }),
        })
        if (completed !== undefined) return completed
      }
    })

    const toast = (message: string, duration: number) =>
      bus
        .publish(TuiEvent.ToastShow, { title: "Content filter", message, variant: "warning", duration })
        .pipe(Effect.ignore)

    const settleStaleCompactions = Effect.fn("SessionRunner.settleStaleCompactions")(function* (
      sessionID: SessionSchema.ID,
    ) {
      // A process death skips compaction finalizers. Include orphans behind a
      // completed checkpoint, and settle newest first to match event projection.
      const rows = yield* db
        .select()
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, sessionID),
            eq(SessionMessageTable.type, "compaction"),
            sql`json_extract(${SessionMessageTable.data}, '$.status') = 'running'`,
          ),
        )
        .orderBy(desc(SessionMessageTable.seq))
        .all()
        .pipe(Effect.orDie)
      for (const row of rows) {
        const message = yield* SessionHistory.decodeMessageRow(row)
        if (message.type !== "compaction") continue
        yield* bus.publish(SessionEvent.Compaction.Failed, {
          sessionID,
          reason: message.reason,
          inputID: message.id,
          error: { type: "compaction.interrupted", message: "Compaction was interrupted" },
        })
      }
    })

    const settleStaleToolCalls = (sessionID: SessionSchema.ID) => settleStaleTools(store, bus, sessionID)

    return Service.of({
      drain: (input) =>
        drain(input).pipe(
          Effect.ensuring(holds.endTurn(input.sessionID)),
          Effect.annotateSpans("session.id", input.sessionID),
        ),
    })
  }),
)

/**
 * Settles a Session's tool calls left streaming or running by a process that ended without settling them. Idempotent
 * and runner-free, so restart also settles abandoned subagent sessions it never resumes (CP-ocp-065 C-6).
 */
export const settleStaleTools = Effect.fn("SessionRunner.settleStaleTools")(function* (
  store: SessionStore.Interface,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
) {
  const scan = yield* store.prepareStaleTools(sessionID)
  for (const message of scan.messages) {
    if (message.type !== "assistant") continue
    for (const tool of message.content) {
      if (tool.type !== "tool" || (tool.state.status !== "streaming" && tool.state.status !== "running")) continue
      // A row left streaming may be a held local call or a hosted call whose input began; the row cannot say which,
      // so restart makes no not-run claim, but keeps the input it stored (CP-ocp-053 §3.1, P-19).
      const metadata = tool.state.status === "running" ? tool.state.metadata : receivedInput(tool.state.input)
      const childID = tool.name === "subagent" ? yield* subagentChild(store, sessionID, message.id, tool) : undefined
      yield* bus.publish(SessionEvent.Tool.Failed, {
        sessionID,
        assistantMessageID: message.id,
        id: tool.id,
        error: {
          type: "aborted",
          message: `Tool execution interrupted: ${tool.name}${childID ? ` (sessionID: ${childID})` : ""}`,
        },
        ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
        executed: tool.executed === true,
      })
    }
  }
  yield* scan.complete
})

/**
 * The child a stale subagent call worked on (C-6): its live progress when stored, else a continuation's input, else
 * the direct child that call created. An abrupt crash loses live progress, so the durable creating call names it.
 */
const subagentChild = Effect.fnUntraced(function* (
  store: SessionStore.Interface,
  sessionID: SessionSchema.ID,
  messageID: SessionMessage.ID,
  tool: SessionMessage.AssistantTool,
) {
  const metadata = tool.state.status === "running" ? tool.state.metadata : undefined
  if (typeof metadata?.sessionID === "string") return metadata.sessionID
  const input = tool.state.status === "streaming" ? receivedInput(tool.state.input)?.received_input : tool.state.input
  if (typeof input?.sessionID === "string" && input.sessionID.length > 0) return input.sessionID
  return yield* store.childOf(sessionID, { messageID, callID: tool.id })
})

const plainRef = (ref: { readonly providerID: string; readonly id: string }) => ({
  providerID: ref.providerID,
  id: ref.id,
})

/** A stored streaming row's input as not-run metadata: parsed when it is a JSON object, else its raw text. */
const receivedInput = (input: unknown): Readonly<Record<string, any>> | undefined => {
  if (typeof input !== "string") return undefined
  if (input === "") return undefined
  const parsed: unknown = (() => {
    try {
      return JSON.parse(input)
    } catch {
      return undefined
    }
  })()
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? { received_input: parsed }
    : { received_text: input }
}

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Bus.node,
    Agent.node,
    Model.node,
    Environment.node,
    Flag.node,
    LocationLifecycle.node,
    Environments.node,
    llmClient,
    SessionContext.node,
    SessionModelTransport.node,
    SessionStore.node,
    SessionInbox.node,
    SessionCompaction.node,
    SessionRetrySettings.node,
    Plugin.node,
    PluginHooks.node,
    SessionTitle.node,
    Snapshot.node,
    PersistentPty.node,
    ToolOutput.node,
    Database.node,
    Job.node,
    CacheHold.node,
    ContextOwners.node,
    ContextPrepare.node,
    ContextStore.node,
    ContextFigure.node,
    ContextHooks.node,
  ],
})
