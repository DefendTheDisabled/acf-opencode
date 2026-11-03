import type { LLMRequest, Message } from "@opencode/ai/effect"
import type { Agent } from "@opencode/schema/agent"
import type { Percent } from "@opencode/schema/config/compaction"
import type { Model } from "@opencode/schema/model"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { TokenUsage } from "@opencode/schema/token-usage"
import type { Effect, Scope } from "effect"

export type Revision = number
export interface SeqInterval {
  readonly lo: number
  readonly hi: number
}
export interface StoredRow {
  readonly seq: number
  readonly message: SessionMessage.Info
}
/** Presentation-only products are not stored SessionMessage rows (whose IDs must start with msg_). */
export type CarrierMessage = Omit<SessionMessage.Synthetic, "id"> & { readonly id: `ctx_${string}` }
export type PresentedMessage = SessionMessage.Info | CarrierMessage
export interface PresentedRow {
  readonly seq: number
  readonly message: PresentedMessage
}
export interface LabelTemplate {
  readonly emit: boolean
  readonly separator: string
  readonly open: string
  readonly prefix: string
  readonly blockPrefix: string
  readonly minDigits: number
  readonly close: string
}
export interface ToolTarget {
  readonly messageID: SessionMessage.ID
  readonly callID: string
  readonly ordinal?: never
}
export interface TextTarget {
  readonly messageID: SessionMessage.ID
  readonly callID?: never
  /** Absolute content index for assistant text. No default. */
  readonly ordinal: number
}
export interface RowTarget {
  readonly messageID: SessionMessage.ID
  readonly callID?: never
  readonly ordinal?: never
}
export type Target = ToolTarget | TextTarget | RowTarget
interface RecordBase {
  readonly id: string
  readonly meta?: unknown
}
/** A target-lifetime withholding cannot share a carrier's author lifetime. */
type ReplacementLifetime =
  | { readonly recoverable?: false; readonly unit?: string }
  | { readonly recoverable: true; readonly unit?: never }
export type ContextRecord = RecordBase &
  (
    | {
        readonly kind: "omit"
        readonly intervals: readonly SeqInterval[]
        readonly keep?: readonly SessionMessage.ID[]
        /** Carrier new in this commit, with the same author/group; consumption follows its presenting lineage. */
        readonly unit?: string
      }
    | { readonly kind: "carrier"; readonly anchor: SessionMessage.ID; readonly text: string }
    | ({
        readonly kind: "replace"
        readonly target: ToolTarget
        readonly field: "tool.output"
        /** Model-visible text; file items kept (completed); error: whole result. */
        readonly value: string
      } & ReplacementLifetime)
    | {
        readonly kind: "replace"
        readonly target: ToolTarget
        readonly field: "tool.input"
        readonly value: Readonly<Record<string, unknown>>
        readonly recoverable?: never
        readonly unit?: string
      }
    | ({
        readonly kind: "replace"
        readonly target: TextTarget | RowTarget
        /** A completed summary compaction uses summary, no ordinal and a required unit; native windows stay keep-only. */
        readonly field: "text"
        readonly value: string
      } & ReplacementLifetime)
    | {
        readonly kind: "dropItem"
        readonly target: { readonly messageID: SessionMessage.ID; readonly callID: string }
        readonly unit?: string
      }
    | { readonly kind: "hideCarrier"; readonly carrier: string }
  )
export type Author =
  | { readonly kind: "tool-call"; readonly messageID: SessionMessage.ID; readonly callID: string }
  /** Outside the floor, Core binds the newest row that is not an assistant without time.completed (projector.ts:208). */
  | { readonly kind: "preparation" }
  /** The same stored predicate as preparation; the floor instead binds its loaded snapshot tail. */
  | { readonly kind: "operator" }
  | { readonly kind: "import"; readonly anchor: SessionMessage.ID }
export type ImportAuthor =
  | { readonly messageID: SessionMessage.ID; readonly callID: string }
  | { readonly messageID: SessionMessage.ID }
  | { readonly legacy: "own-row" }
export interface OwnerState {
  readonly version: number
  readonly blob: unknown
}
export interface LabelOrdinal {
  readonly messageID: SessionMessage.ID
  readonly ordinal: number
}
export interface CommitInput {
  readonly base: Revision
  readonly author: Exclude<Author, { readonly kind: "import" }>
  readonly records: readonly ContextRecord[]
  readonly retire?: readonly string[]
  readonly supersede?: readonly { readonly by: string; readonly ids: readonly string[] }[]
  readonly state?: OwnerState
  readonly delta?: unknown
  readonly labels?: LabelTemplate | null
}
export interface ImportCommitInput extends Omit<CommitInput, "author"> {
  readonly author: Extract<Author, { readonly kind: "import" }>
  readonly groups: readonly { readonly author: ImportAuthor; readonly records: readonly string[] }[]
  readonly labelMap?: readonly LabelOrdinal[]
  readonly dryRun?: boolean
}
export type RejectionCode =
  | "stale-base"
  | "released"
  | "not-owner"
  | "unknown-author"
  | "unknown-target"
  | "not-settled"
  | "after-author"
  | "keep-only-target"
  | "not-local-terminal"
  | "split-row"
  | "duplicate-id"
  /** A new record may not collide with a live stored sibling or another new record. Stored collisions left
   * by revert or fork are tolerated. Same-field replacements use the newer commit; an existing live dropItem
   * removes its whole call regardless of replacement age. */
  | "duplicate-sibling"
  | "anchor-absent"
  | "empty-carrier"
  | "import-not-empty"
  | "schema"
export interface Rejection {
  readonly code: RejectionCode
  readonly record?: string
  readonly detail?: string
}
export interface Normalized {
  readonly record: string
  readonly kept: readonly SessionMessage.ID[]
}
export type CommitResult =
  | {
      readonly ok: true
      readonly revision: Revision
      readonly normalized?: readonly Normalized[]
      /** Records newly retired by this commit only; the full retirement state is view().records[].retired. */
      readonly closure?: readonly string[]
    }
  | { readonly ok: false; readonly rejected: readonly Rejection[] }
export interface RecordView {
  readonly id: string
  readonly kind: ContextRecord["kind"]
  readonly targets: readonly SessionMessage.ID[]
  /** Absent for a withholding record, whose lifetime follows its target. */
  readonly authorMessageID?: SessionMessage.ID
  readonly authorSeq?: number
  readonly createdSeq: number
  readonly supersedes: readonly string[]
  /** Original carrier anchor, also stored on linked records at commit; presenting lineage never rewrites it. */
  readonly anchorSeq?: number
  /** Carrier record ID, copied verbatim; the linked record shares its author/group and is never recoverable. */
  readonly unit?: string
  readonly masked: boolean
  readonly retired?: { readonly reason: "owner" | "closure" | "released" | "content-changed"; readonly rev: Revision }
  readonly meta?: unknown
  /** Present only with bodies:true; the exact submitted value, not its normalized working copy. */
  readonly record?: ContextRecord
}
export interface CommitView {
  readonly revision: Revision
  readonly authorKind: Author["kind"]
  readonly authorMessageID: SessionMessage.ID
  readonly authorSeq: number
  readonly delta?: unknown
  readonly deltaStale: boolean
  readonly normalized?: readonly Normalized[]
}
export interface ViewRow {
  readonly seq: number
  readonly id: SessionMessage.ID | `ctx_${string}`
  readonly type: SessionMessage.Type
  readonly keepOnly: boolean
  readonly ordinal?: number
}
export interface View {
  readonly revision: Revision
  readonly owner?: string
  /** The durable seq of the current enrollment. Present exactly when owner is. It shares the session's durable
   * sequence with rows, commits, revisions and Reading.seq, so a reading belongs to this enrollment exactly when
   * reading.seq > enrolledSeq. First enrollment, enroll-and-import and each re-enrollment set it; a release keeps
   * it; a re-enroll clears it with the owner until the next enrollment. A fork child or transfer import copies it.
   * A reading for a row created before it (including a retried step whose row predates a mid-step enrollment) is
   * excluded, which is conservative. In a fork child, the View.fork.through rule still applies. */
  readonly enrolledSeq?: number
  readonly released: boolean
  /** Durable child provenance, independent of the copied latest owner state; -1 means no row was copied.
   * It belongs to the session context field, which a sanitized session export omits in full. */
  readonly fork?: { readonly parent: Session.ID; readonly through: number }
  /** Present only when view's options name a Boundary. */
  readonly population?: Population
  readonly rows: readonly ViewRow[]
  readonly records: readonly RecordView[]
  readonly commits: readonly CommitView[]
  readonly template: LabelTemplate | null
  readonly state?: OwnerState
}
/** Upstream's named history boundary; a primary request uses its serving model's ref. */
export type Boundary = "latest" | "local" | Model.Ref
export interface Population {
  readonly boundary: number
  readonly kept?: { readonly from: number; readonly to: number }
  readonly skipped: readonly number[]
}
/** Presentation is defined for a named history boundary; raw reads may request its population only. */
export type ViewOptions = {
  readonly since?: Revision
  readonly bodies?: boolean
} & (
  | { readonly presented: true; readonly boundary: Boundary }
  | { readonly presented: false; readonly boundary?: Boundary }
)
export type BodiesOptions = { readonly presented: true; readonly boundary: Boundary } | { readonly presented: false }
/** A reading copied into a fork child may or may not retain its parent (revision, attempt) binding.
 * Owners must not credit readings on rows at or before View.fork.through in a fork child. */
export interface Reading {
  readonly assistantMessageID: SessionMessage.ID
  readonly revision?: Revision
  readonly attempt?: number
  /** The assistant row's seq, not the Step.Ended event's seq. since filters seq > since. */
  readonly seq: number
  readonly tokens: TokenUsage.Info
}
/** Restated structurally: importing effect/session.ts here would leave the portable C0 export. */
export type ContextNoticePolicy = {
  readonly requestOnly: "allow" | "refuse"
  readonly source: "user" | "plugin" | "default"
}
export interface PreRenderFacts {
  readonly sessionID: Session.ID
  readonly agent: Agent.ID
  readonly model: Model.Ref
  readonly apiModelID: string
  readonly revision: Revision
  /** Policy of the serving model used by the same load; available before its session context event. */
  readonly notices: ContextNoticePolicy
  readonly capacity: {
    /** As configured; 0 means unknown. */
    readonly context: number
    /** Upstream's effective input window (inputWindow); 0 when unknown. */
    readonly input: number
    /** As configured; 0 means unknown. */
    readonly output: number
    readonly auto: boolean
    /** As configured upstream: a token count or Percent, not a locally resolved percentage. */
    readonly buffer?: number | Percent
    /** Tokens, computed by Core with upstream ceiling(model.limit, buffer); Number.POSITIVE_INFINITY when unknown. */
    readonly ceiling: number
  }
  readonly reading?: Reading
}
export interface Source {
  readonly row: SessionMessage.ID | `ctx_${string}`
  /** Absolute content index in the stored row; absent on single-text rows and carriers (sourced to themselves). */
  readonly item?: number
}
/** Runtime identity, not parallel-array position. Includes sourced messages edited by hooks. */
export type Sources = ReadonlyMap<Message, Source>
export interface ProjectInput extends PreRenderFacts {
  readonly assistantMessageID: SessionMessage.ID
  readonly attempt: number
  readonly request: LLMRequest
  readonly sources: Sources
}
export interface Projection {
  readonly figure: number
  readonly overTrigger: boolean
}
export type FloorBatch = Omit<CommitInput, "author">
export type FloorInput = {
  readonly sessionID: Session.ID
  readonly revision: Revision
  /** Late mode: the same unchanged cached owner project figure as target, or 0 when unknown. */
  readonly projected: number
  readonly tailSeq: number
} & (
  | { readonly mode: "prepare" }
  | {
      readonly mode: "late"
      /** The owner's own cached project figure for the rejected attempt, unchanged, equal to projected.
       * If project timed out, threw or never returned a figure, both are 0 (unknown); the late round still runs.
       * Core passes facts and does no late arithmetic. */
      readonly target: number
      /** Always the raw provider error. */
      readonly rejected: unknown
      /** Present only when upstream classifies the failure as overflow and the provider stated the input count.
       * Core supplies the stated input and limit when both are stated. With input only, limit is the effective
       * input window (PreRenderFacts.capacity.input) only when finite and positive. Otherwise absent,
       * including limit-only or unparseable errors. */
      readonly counts?: { readonly input: number; readonly limit: number; readonly unit: "tokens" }
    }
)
export interface FloorResult {
  readonly commit?: FloorBatch
  readonly fallback?: FloorBatch
}
export interface FloorOutcome {
  readonly mode: "prepare" | "late"
  readonly accepted: "commit" | "fallback" | "none"
  readonly rejected?: readonly { readonly batch: "commit" | "fallback"; readonly rejections: readonly Rejection[] }[]
}
export interface PreparedInput {
  readonly floor?: FloorOutcome
  readonly sessionID: Session.ID
  readonly assistantMessageID: SessionMessage.ID
  readonly attempt: number
  readonly revision: Revision
  readonly boundary: Boundary
  readonly population: Population
  /** Shown intervals read in the main population: includes skipped seqs, excludes the kept slice. */
  readonly intervals: readonly SeqInterval[]
  readonly request: LLMRequest
}
export type LifecycleEvent =
  | {
      readonly type: "fork"
      readonly sessionID: Session.ID
      readonly parentID: Session.ID
      readonly rows: ReadonlyArray<readonly [SessionMessage.ID, SessionMessage.ID]>
    }
  | {
      readonly type: "revert"
      readonly sessionID: Session.ID
      /** First deleted seq, inclusive. */
      readonly boundary: number
      readonly deletedAssistantIDs: readonly SessionMessage.ID[]
      /** IDs of every synthetic entry still waiting in this session's inbox that the same revert deleted
       * (enqueued_seq >= boundary), in enqueue order. Unfiltered by producer; [] when none. */
      readonly droppedSyntheticIDs: readonly SessionMessage.ID[]
    }
  | {
      readonly type: "compaction"
      readonly sessionID: Session.ID
      readonly boundary: number
    }
  | {
      readonly type: "retired"
      readonly sessionID: Session.ID
      readonly ids: readonly string[]
      readonly reason: "content-changed"
    }
  | { readonly type: "release"; readonly sessionID: Session.ID }
  /** Transfer import through the session export/import route, delivered after the snapshot is restored.
   * An owner's own commit with ImportCommitInput gets no lifecycle callback. */
  | { readonly type: "import"; readonly sessionID: Session.ID; readonly revision: Revision }
  /** A lifecycle callback failed or timed out; re-read view(). */
  | { readonly type: "reconcile"; readonly sessionID: Session.ID }
export interface OwnerHooks {
  readonly preRender: (facts: PreRenderFacts) => Effect.Effect<void>
  readonly project: (input: ProjectInput) => Effect.Effect<Projection>
  readonly floor: (input: FloorInput) => Effect.Effect<FloorResult>
  readonly prepared: (input: PreparedInput) => Effect.Effect<void>
  readonly lifecycle: (event: LifecycleEvent) => Effect.Effect<void>
}
export interface Registration {
  readonly dispose: () => Effect.Effect<void>
}
export interface ContextApiIncompatible {
  readonly _tag: "ContextApiIncompatible"
  readonly core: number
  readonly plugin: number
}
export interface RegisterInput {
  readonly owner: string
  readonly api: number
  readonly owns: (session: Session.ID, agent: Agent.ID, model: Model.Ref) => Effect.Effect<boolean>
  readonly labels?: LabelTemplate | null
  readonly hooks: OwnerHooks
}
/** Plugin ctx.context is this domain; ctx.session.context remains the distinct raw conversation reader. */
export interface ContextDomain {
  readonly register: (input: RegisterInput) => Effect.Effect<Registration, ContextApiIncompatible, Scope.Scope>
  readonly view: (sessionID: Session.ID, options: ViewOptions) => Effect.Effect<View>
  readonly bodies: (
    sessionID: Session.ID,
    ids: readonly SessionMessage.ID[] | undefined,
    options: BodiesOptions,
  ) => Effect.Effect<readonly PresentedMessage[]>
  /** Rejections are deduplicated on (code, record). */
  readonly commit: (sessionID: Session.ID, input: CommitInput | ImportCommitInput) => Effect.Effect<CommitResult>
  readonly readings: (sessionID: Session.ID, options: { readonly since?: number }) => Effect.Effect<readonly Reading[]>
  readonly release: (sessionID: Session.ID) => Effect.Effect<void>
  readonly reenroll: (
    sessionID: Session.ID,
  ) => Effect.Effect<{ readonly ok: true } | { readonly ok: false; readonly reason: "not-released" }>
}
