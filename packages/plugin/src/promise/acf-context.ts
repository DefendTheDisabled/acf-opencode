import type { Agent } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type * as Contract from "../effect/acf-context-types.js"
export { CONTEXT_API_VERSION, HOOK_BUDGETS } from "../effect/acf-context.js"
export type {
  Revision,
  SeqInterval,
  StoredRow,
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
  Reading,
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
} from "../effect/acf-context-types.js"

export interface OwnerHooks {
  readonly preRender: (facts: Contract.PreRenderFacts) => Promise<void>
  readonly project: (input: Contract.ProjectInput) => Promise<Contract.Projection>
  readonly floor: (input: Contract.FloorInput) => Promise<Contract.FloorResult>
  readonly prepared: (input: Contract.PreparedInput) => Promise<void>
  readonly lifecycle: (event: Contract.LifecycleEvent) => Promise<void>
}
export interface Registration {
  readonly dispose: () => Promise<void>
}
export interface RegisterInput {
  readonly owner: string
  readonly api: number
  readonly owns: (session: Session.ID, agent: Agent.ID, model: Model.Ref) => Promise<boolean>
  readonly labels?: Contract.LabelTemplate | null
  readonly hooks: OwnerHooks
}
/** Plugin ctx.context is this domain; ctx.session.context remains the distinct raw conversation reader. */
export interface ContextDomain {
  /** Rejects with ContextApiIncompatible on a version mismatch. */
  readonly register: (input: RegisterInput) => Promise<Registration>
  readonly view: (
    sessionID: Session.ID,
    options: {
      readonly presented: boolean
      readonly boundary?: Contract.Boundary
      readonly since?: Contract.Revision
      readonly bodies?: boolean
    },
  ) => Promise<Contract.View>
  readonly bodies: (
    sessionID: Session.ID,
    ids: readonly SessionMessage.ID[] | undefined,
    options: { readonly presented: boolean },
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
  readonly release: (sessionID: Session.ID) => Promise<void>
  readonly reenroll: (
    sessionID: Session.ID,
  ) => Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: "not-released" }>
}
