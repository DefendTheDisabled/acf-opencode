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
  ContextApiIncompatible,
  ContextOwnerMismatch,
  ContextOwnerConflict,
} from "../effect/acf-context-types.js"

export interface OwnerHooks {
  /** In an owned session, Core calls preRender before every load whose primary request fires the context hook:
   * the first attempt, every later attempt (retry, continue, output limit, late round, RecoverFull, refusal),
   * and each floor re-render. Never called in a native, handed-over or owns-declined session.
   * Called before, not necessarily finished before; a preRender may have no context hook after it.
   * Handover can take effect at any load; that load's context hook then has no preRender before it.
   * A gate-managed but unenrolled session gets none. The context hook fires for every session's primary request,
   * owned or not, so preRender is the only signal that a preparation is owned. It carries no attempt identity;
   * the context event's assistantMessageID names the attempt. */
  readonly preRender: (facts: Contract.PreRenderFacts) => Promise<void>
  readonly project: (input: Contract.ProjectInput) => Promise<Contract.Projection>
  readonly floor: (input: Contract.FloorInput) => Promise<Contract.FloorResult>
  /** The prepared wait budget is 25 ms. A throw marks the owner failing; a timeout warns without changing status.
   * Core waits up to the budget before transport. The request is final and nothing prepared returns can change it,
   * so lateness costs only the wait. */
  readonly prepared: (input: Contract.PreparedInput) => Promise<void>
  readonly lifecycle: (event: Contract.LifecycleEvent) => Promise<void>
}
export interface Registration {
  readonly dispose: () => Promise<void>
}
export interface RegisterInput extends Pick<Contract.RegisterInput, "owner" | "api" | "requires" | "labels"> {
  /** Shared mechanism / host integrity: only false from this current registration is a decline. A decline
   * hands an already-enrolled session to native compaction; a throw or timeout is not a decline and is not cached.
   * The owns wait budget is 50 ms. A throw marks the owner failing; a timeout warns without changing status.
   * An answer returned after that budget, including synchronous work, is no answer: warning only, uncached,
   * with no enrollment or handover. Other hooks keep their existing overrun policy.
   * On failure an unenrolled session is managed for the gate, but is not enrolled and is retried at the next load.
   * Answers are scoped to this registration and these session/agent/model inputs, and discarded on replacement
   * or when an import enrolls the session. */
  readonly owns: (session: Session.ID, agent: Agent.ID, model: Model.Ref) => Promise<boolean>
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
