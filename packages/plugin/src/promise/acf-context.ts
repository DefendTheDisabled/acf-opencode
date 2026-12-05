import type { Agent } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type * as Contract from "../effect/acf-context-types.js"
export {
  CONTEXT_API_VERSION,
  CONTEXT_API_FEATURES,
  HOOK_BUDGETS,
  contains,
  userOnly,
  lineage,
  applies,
  type Lineage,
  type LineageEntry,
} from "../effect/acf-context.js"
export type {
  Revision,
  ContextApi,
  ContextStatus,
  SeqInterval,
  StoredRow,
  ContextRowMetadata,
  CarrierMessage,
  PresentedMessage,
  PresentedRow,
  LabelTemplate,
  Target,
  ToolTarget,
  TextTarget,
  RowTarget,
  ContextRecord,
  Author,
  ImportAuthor,
  OwnerState,
  LabelOrdinal,
  CommitInput,
  ImportCommitInput,
  RejectionCode,
  Rejection,
  Normalized,
  CommitResult,
  RecordView,
  CommitView,
  ViewRow,
  View,
  Boundary,
  Population,
  ViewOptions,
  BodiesOptions,
  Reading,
  ContextNoticePolicy,
  PreRenderFacts,
  Source,
  Sources,
  ProjectInput,
  Projection,
  FloorBatch,
  FloorInput,
  FloorResult,
  FloorOutcome,
  PreparedInput,
  LifecycleEvent,
  OwnsFacts,
  ContextApiIncompatible,
  ContextOwnerMismatch,
  ContextOwnerConflict,
} from "../effect/acf-context-types.js"

/** Shared mechanism: owner policy runs at host-controlled preparation and lifecycle seams.
 * Failures are counted per hook in this session. Two consecutive failures of a hook make it stand failed;
 * normally only a success of that same hook resets its count. Any standing failed hook makes status failing.
 * A project answer with overTrigger:false resets only the floor's count, so an earlier floor failure no longer counts once requests no longer need the floor.
 * No answer, or an over-trigger re-render with floor disabled, does not reset it. This reset is not a floor success
 * and adds no owns-bit settlement; the answered project's own success settles owns as before.
 * Warn-only timeouts leave counts unchanged; a returned success past budget still resets its hook's count.
 * A returned success won the wait, possibly after synchronous work past budget; a value arriving after an
 * asynchronous timeout has already won is ignored for status and cannot reset any count.
 * Reconcile deliveries use lifecycle's count. Counts are runtime-only, with the registration's lifetime. */
export interface OwnerHooks {
  /** In an owned session, Core calls preRender before every load whose primary request fires the context hook:
   * the first attempt, every later attempt (retry, continue, output limit, late round, RecoverFull, refusal),
   * and each floor re-render. Never called in a native, handed-over or owns-declined session.
   * Called before, not necessarily finished before; a preRender may have no context hook after it.
   * Handover can take effect at any load; that load's context hook then has no preRender before it.
   * A gate-managed but unenrolled session gets none. The context hook fires for every session's primary request,
   * owned or not, so preRender is the only signal that a preparation is owned. It carries no attempt identity;
   * the context event's assistantMessageID names the attempt.
   * A throw counts as a preRender failure; two consecutive throws stand failed until preRender succeeds.
   * A timeout only warns and leaves its count/status unchanged. */
  readonly preRender: (facts: Contract.PreRenderFacts) => void | Promise<void>
  /** The figure is the owner's measured claim about the size of the final request.
   * For a primary request Core also fits the output limit to it: when `maxTokens` is still Core's default,
   * Core replaces it with the limit this figure leaves (1% window headroom, never above the model's requested output);
   * with a finite, positive figure and outputBudget: "separate", it instead fits to the requested output without
   * subtracting input (see Projection.outputBudget). A hook's value and a carried fit are only lowered,
   * and a removed limit stays removed.
   * An under-count is the owner's responsibility: on a provider that rejects input plus output past the window
   * it surfaces as a rejection and the late round, never as a silent overrun.
   * A throw or timeout counts as a project failure. Two consecutive failures stand failed until project succeeds;
   * another hook's success cannot clear them, and a returned over-budget success does clear project's count. */
  readonly project: (input: Contract.ProjectInput) => Contract.Projection | Promise<Contract.Projection>
  /** A throw or timeout counts as a floor failure. Two consecutive failures stand failed until floor succeeds
   * or an under-trigger project answer resets the count; over-trigger project and other hook successes do not reset it.
   * A returned over-budget floor success resets floor's count.
   * A project answer with overTrigger:false resets only the floor's count, so an earlier floor failure no longer counts once requests no longer need the floor.
   * No answer, or an over-trigger re-render with floor disabled, does not reset it.
   * The reset adds no floor-success or owns settlement; the answered project's own success settles owns as before.
   * Disclosed: if each turn's under-trigger claim is followed by provider overflow and a late-round floor throw,
   * each later under-trigger answer resets that late-floor failure, so no two-strike degraded notice appears.
   * The provider's overflow errors and the hook warnings or throws remain visible. */
  readonly floor: (input: Contract.FloorInput) => Contract.FloorResult | Promise<Contract.FloorResult>
  /** The prepared wait budget is 25 ms. A throw counts as a prepared failure; two consecutive throws stand failed
   * until prepared succeeds. A timeout only warns and leaves its count/status unchanged.
   * Core waits up to the budget before transport. The request is final and nothing prepared returns can change it,
   * so lateness costs only the wait. */
  readonly prepared: (input: Contract.PreparedInput) => void | Promise<void>
  /** A throw or timeout counts as a lifecycle failure and schedules reconcile, even before the second failure.
   * Reconcile is another lifecycle delivery: its success resets lifecycle's count, not any other hook's count.
   * Two consecutive failures stand failed until lifecycle succeeds; returned over-budget success also resets it. */
  readonly lifecycle: (event: Contract.LifecycleEvent) => void | Promise<void>
}
export interface Registration {
  readonly dispose: () => Promise<void>
}
export interface RegisterInput extends Pick<Contract.RegisterInput, "owner" | "api" | "requires" | "labels"> {
  /** Shared mechanism / host integrity: only false from this current registration is a decline. A decline
   * hands an already-enrolled session to native compaction; a throw or timeout is not a decline and is not cached.
   * The owns wait budget is 50 ms. Its separate per-registration gate/failure policy is unchanged: a throw
   * immediately makes status failing, outside OwnerHooks' two-failure counts; a timeout warns without changing
   * status. As before, the next successful owns or OwnerHooks call clears that owns failure. Separately, an
   * OwnerHooks success resets its own count; the separate under-trigger floor-count reset adds no floor-success or owns settlement.
   * The two-failure counting does not apply to owns.
   * First enrollment (no context row or owner) and same-owner return still use and cache a definite late answer
   * with a warning while its registration and enrollment are current. In a managed enrolled session, a late answer
   * is no answer: warning only, unchanged status, uncached; a late decline never hands it over.
   * Core may ask about a session another owner handed over. Only a fresh, in-budget, current true takes it over,
   * never a cached true. A decline, throw, timeout or late answer leaves it native. An in-budget decline is cached;
   * a late answer of either value is no answer. Core can ask again at the next eligible load if no answer was received.
   * No takeover while resuming an existing assistant. Keep owns a bounded predicate: manual compaction can
   * already hold the inbox lock, so do not wait on work that needs it.
   * On a throw or a still-pending async answer at the budget, a session with no context row or owner stays managed
   * for the gate but is not enrolled for that load, and Core asks again next load. Other hooks keep their existing
   * overrun policy.
   * Answers are scoped to this registration and these session/agent/model inputs, and discarded on replacement
   * or when an import enrolls the session. parentID is immutable, so it does not change the answer cache key. */
  readonly owns: (
    session: Session.ID,
    agent: Agent.ID,
    model: Model.Ref,
    facts: Contract.OwnsFacts,
  ) => boolean | Promise<boolean>
  readonly hooks: OwnerHooks
}
/** Plugin ctx.context is this domain; ctx.session.context remains the distinct raw conversation reader. */
export interface ContextDomain {
  readonly api: Contract.ContextApi
  /** Shared mechanism / host integrity: rejects with ContextApiIncompatible for another major or missing feature,
   * ContextOwnerMismatch for another caller ID, or ContextOwnerConflict for a second Location owner.
   * The same plugin ID replaces its registration on reload, without a configuration selector. */
  readonly register: (input: RegisterInput) => Promise<Registration>
  readonly view: (sessionID: Session.ID, options: Contract.ViewOptions) => Promise<Contract.View>
  readonly bodies: (
    sessionID: Session.ID,
    ids: readonly SessionMessage.ID[] | undefined,
    options: Contract.BodiesOptions,
  ) => Promise<readonly Contract.PresentedMessage[]>
  /** Rejections are deduplicated on (code, record). */
  readonly commit: (
    sessionID: Session.ID,
    input: Contract.CommitInput | Contract.ImportCommitInput,
  ) => Promise<Contract.CommitResult>
  readonly readings: (
    sessionID: Session.ID,
    options: { readonly since?: number },
  ) => Promise<readonly Contract.Reading[]>
}
