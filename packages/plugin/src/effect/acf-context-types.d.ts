import type { LLMRequest, Message } from "@opencode/ai/effect"
import type { Agent } from "@opencode/schema/agent"
import type { Percent } from "@opencode/schema/config/compaction"
import type { Model } from "@opencode/schema/model"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { TokenUsage } from "@opencode/schema/token-usage"
import type { Effect, Scope } from "effect"

export type Revision = number
/** Shared mechanism: a changed meaning needs another major; additive capabilities are named features.
 * Presentation-changing record additions require a new kind or a new major, never an optional field on an
 * existing kind. Optional record fields carry only non-presentation information. */
export interface ContextApi {
  readonly major: number
  readonly features: readonly string[]
}
/** Shared mechanism / host integrity: read-only mode and owner-status facts; failure alone never triggers handover. */
export interface ContextStatus {
  readonly enrolled: boolean
  readonly owner?: string
  /** In-memory, per-session OwnerHooks status: failing while any hook has two consecutive failures.
   * Normally only that hook's success resets its count; reconcile is lifecycle. An owns throw still makes status failing
   * immediately, outside these counts. As before, the next successful owns or OwnerHooks call clears that owns
   * failure. An OwnerHooks success also resets its own count. Owns keeps its separate gate.
   * A project answer with overTrigger: false resets only the floor's count.
   * No answer, or an over-trigger re-render with floor disabled, does not reset it. This reset is not a floor success
   * and adds no owns-bit settlement; the answered project's own success settles owns as before.
   * The existing active, absent and incompatible rules still apply; failure alone never hands over. */
  readonly status: "active" | "absent" | "incompatible" | "failing"
  readonly mode: "managed" | "native"
}
export interface SeqInterval {
  readonly lo: number
  readonly hi: number
}
export interface StoredRow {
  /** Stable across fork and ACF-aware transfer; (seq, callID) addresses a tool item after row IDs are remapped. */
  readonly seq: number
  readonly message: SessionMessage.Info
}
/** Reserved metadata.acf for import/handover provenance and user-only synthetic rows.
 * Handover marks survive return and ordinary transfer. copyOf is provenance (possibly in the parent),
 * not a same-session foreign key; fork keeps its value. */
export interface ContextRowMetadata {
  /** Literal v1-import origin, preserved by fork and sanitized transfer; never grants file-restore authority. */
  readonly importedV1?: true
  readonly handover?: { readonly owner: string }
  readonly copyOf?: SessionMessage.ID | `ctx_${string}`
  /** A synthetic with this literal mark is user-only, never a presentation slot or ordinal; other row types are not.
   * Intended ctx.session.note({sessionID,title,body}) -> {id}: direct durable store, no admission/inbox input,
   * wake/resume, title generation or staged-revert commit. Core constructs the mark; no caller metadata is accepted.
   * A blank title is a schema error. The durable insert moves changesRevision, not the context revision, and does
   * not invalidate the cache hold or demand another preparation. There is no dedupe/exactly-once promise.
   * Raw fork/transfer preserve the mark and body. Sanitized export retains acf.userOnly:true and any importedV1:true beside
   * redaction; all other metadata, title and body remain redacted. The redacted description stays non-blank
   * for human display. Notes require note-aware Core on replay. */
  readonly userOnly?: true
}

/* Intended session-domain API (CP-ocp-124), not a ctx.context feature:
 * ctx.session.withdrawNotice({ sessionID, noticeID, key }) -> { status: "withdrawn" | "delivered" | "absent" | "not-owner" }.
 * Feature-detect the optional function; its Promise adapter may expose an undefined property.
 * withdrawn: this call durably removed the waiting item before returning; it cannot be stored later, even on restart.
 * delivered: a stored synthetic with a valid notice marker matches this session, receipt ID and key. Its row stays
 * unchanged. This is not proof of promotion or of a model read.
 * absent: no matching waiting or stored notice (including wrong key, repeated withdrawal, undo, duplicate
 * cancellation or concurrent session deletion). not-owner: a matching waiting notice is not provably yours,
 * including one with no writer record. It never overrides delivered or absent. Neither result changes anything.
 * Only a valid stored_notice still waiting from the recognized plugin's own synthetic is withdrawable; plain input,
 * prompt attachments, native/HTTP admissions, unrecognized sources and request-only notices are not. Ownership is
 * the plugin's bound ID and source, not marker.producer. Use the actual returned receipt and its key: the guarantee
 * is for that admission. Let Core mint the ID; a new write with the same key may admit again. Replaying a withdrawn
 * write is not idempotent, and reusing a caller-chosen ID is outside the exact-receipt guarantee.
 * Supported in tool execution, request hooks outside the inbox lock, event subscribers and stream consumers. Not
 * in setup/teardown, manual-compaction ownership/selection, or code holding or awaited by a lock holder (including
 * cross-session lock cycles). An initially missing session gives the normal not-found error. A returned error means
 * nothing changed; an interrupted/detached caller with no result cannot infer whether the withdrawal committed.
 * In the Promise form a hook's budget bounds only Core's wait. A withdrawal the hook started can still settle,
 * and the plugin can receive its result, after Core stops waiting for the hook.
 */

/** Shared mechanism: presentation-only products are not stored SessionMessage rows (whose IDs start with msg_). */
export type CarrierMessage = Omit<SessionMessage.Synthetic, "id"> & { readonly id: `ctx_${string}` }
export type PresentedMessage = SessionMessage.Info | CarrierMessage
export interface PresentedRow {
  readonly seq: number
  readonly message: PresentedMessage
}
/** Shared mechanism: opt-in decoration; null disables labels and stripping, emit:false disables labels only.
 * ICM-originated default: trailing tag handles and the message/block two-prefix grammar. */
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
/** Shared mechanism: recoverable is target-lifetime; a withholding survives revert of its author.
 * It cannot share a carrier's author lifetime. */
type ReplacementLifetime =
  | { readonly recoverable?: false; readonly unit?: string }
  | { readonly recoverable: true; readonly unit?: never }
/** Shared mechanism: generic omissions, insertions, replacements and whole-call/carrier hiding.
 * A presentation-changing addition must be a new record kind or a new major, never an optional field on an
 * existing kind. Optional fields carry only non-presentation information, so older decoders may ignore them. */
export type ContextRecord = RecordBase &
  (
    | {
        readonly kind: "omit"
        readonly intervals: readonly SeqInterval[]
        readonly keep?: readonly SessionMessage.ID[]
        /** Host integrity (coverage): an optional group naming a carrier new in this commit with the same
         * author/group. Follow its presenting lineage, or the original anchor's population test if none is reached.
         * Carrier-body hiding and per-record owner retirement do not change this applicability test. */
        readonly unit?: string
      }
    /** Shared mechanism: a standalone text-only synthetic-user insertion; no omit is required.
     * It is placed immediately before its existing settled anchor, which may be the newest settled row.
     * Re-anchor if a later boundary excludes it. */
    | { readonly kind: "carrier"; readonly anchor: SessionMessage.ID; readonly text: string }
    | ({
        readonly kind: "replace"
        readonly target: ToolTarget
        readonly field: "tool.output"
        /** Shared mechanism: model-visible output text; an error replacement changes the whole result.
         * ICM-originated default: completed results always retain file items (v1 parity). */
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
        /** Shared mechanism: replace source text. Host integrity: a completed non-native compaction uses summary
         * with no ordinal; native windows stay keep-only. ICM-originated default: that summary rewrite needs a unit. */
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
/** Host integrity: undo-consistent position rules. Tool-call targets precede the author strictly; operator and
 * preparation targets are at or before their bound. Raw interval bounds still apply: a note after the eligible
 * author is future for an omit, despite the note having no presentation slot. */
export type Author =
  | { readonly kind: "tool-call"; readonly messageID: SessionMessage.ID; readonly callID: string }
  /** Core binds the newest non-user-only row that is not an assistant without time.completed. */
  | { readonly kind: "preparation" }
  /** The same predicate as preparation; the floor pins its loaded snapshot's eligible tail, never a note. */
  | { readonly kind: "operator" }
  /** Historical explicit anchor, not R-C4-derived; note exclusion does not change this existing import contract. */
  | { readonly kind: "import"; readonly anchor: SessionMessage.ID }
/** Shared mechanism: bulk import has explicit historical authors.
 * ICM-originated default: legacy own-row groups serve the v1 converter window. Explicit/legacy historical
 * authors retain their existing row semantics (including marked rows); R-C4 governs only Core-bound authors. */
export type ImportAuthor =
  | { readonly messageID: SessionMessage.ID; readonly callID: string }
  | { readonly messageID: SessionMessage.ID }
  | { readonly legacy: "own-row" }
/** Shared mechanism: opaque versioned policy state commits atomically with the records. */
export interface OwnerState {
  readonly version: number
  readonly blob: unknown
}
/** ICM-originated default: frozen v1 numbering written by an import. */
export interface LabelOrdinal {
  readonly messageID: SessionMessage.ID
  readonly ordinal: number
}
/** Shared mechanism / host integrity: whole-batch compare-and-set; masks and retirement stay revert-correct. */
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
/** Shared mechanism: atomic historical import and dry run.
 * ICM-originated default: legacy groups and the optional frozen label map preserve v1 imports. */
export interface ImportCommitInput extends Omit<CommitInput, "author"> {
  readonly author: Extract<Author, { readonly kind: "import" }>
  readonly groups: readonly { readonly author: ImportAuthor; readonly records: readonly string[] }[]
  readonly labelMap?: readonly LabelOrdinal[]
  readonly dryRun?: boolean
}
/** Shared mechanism: structural refusal vocabulary, deduplicated on (code, record). */
export type RejectionCode =
  /** Shared mechanism / host integrity: reject an obsolete compare-and-set base. */
  | "stale-base"
  /** Shared mechanism / host integrity: only the session's owner may write its records. */
  | "not-owner"
  /** Host integrity: refuse all writes, including state-only commits, while a handover selects native history. */
  | "handed-over"
  /** Host integrity: a prepare-mode floor is open or its re-render is being prepared. Presentation-changing
   * commits for this session are refused; state-only commits and other sessions are unaffected. The floor's own
   * batches are exempt, and the owner retries at its next preRender. Any supplied labels value, including an
   * unchanged value or null, counts as a template write; omit unchanged labels from a state-only commit. */
  | "floor-window"
  /** Host integrity: an author must be an existing eligible host row/item. */
  | "unknown-author"
  /** Host integrity: targets and anchors must exist. */
  | "unknown-target"
  /** Host integrity: do not edit unfinished host content. */
  | "not-settled"
  /** Host integrity: author-bound operations cannot hide or edit future rows. */
  | "after-author"
  /** Host integrity: protect instruction, switch, checkpoint and goal structure. Direct replacement/drop targets
   * and carrier anchors on user-only rows also refuse; interval coverage is transparent, not keep-only. */
  | "keep-only-target"
  /** Host integrity: per-item tool edits require a settled local result, not provider-owned content. */
  | "not-local-terminal"
  /** Host integrity: omissions cover whole rows. */
  | "split-row"
  /** Host integrity: record IDs are unique even after retirement. */
  | "duplicate-id"
  /** Host integrity: a new record may not collide with a live stored sibling or another new record. Stored collisions left
   * by revert or fork are tolerated. Same-field replacements use the newer commit; an existing live dropItem
   * removes its whole call regardless of replacement age. */
  | "duplicate-sibling"
  /** Host integrity: insertions require their raw anchor. */
  | "anchor-absent"
  /** Host integrity: a carrier must carry non-empty text. */
  | "empty-carrier"
  /** Shared mechanism: historical import is restricted to an empty management history. */
  | "import-not-empty"
  /** Shared mechanism: record/batch shape and graph validation; individual policy defaults are documented on their rules. */
  | "schema"
export interface Rejection {
  readonly code: RejectionCode
  readonly record?: string
  readonly detail?: string
}
/** Shared mechanism: reports the host-integrity keep-only rows an omission was normalized to preserve. */
export interface Normalized {
  readonly record: string
  readonly kept: readonly SessionMessage.ID[]
}
export type CommitResult =
  | {
      readonly ok: true
      readonly revision: Revision
      readonly normalized?: readonly Normalized[]
      /** Shared mechanism: records newly retired by this commit only; full state is view().records[].retired. */
      readonly closure?: readonly string[]
    }
  | { readonly ok: false; readonly rejected: readonly Rejection[] }
export interface RecordView {
  readonly id: string
  readonly kind: ContextRecord["kind"]
  /** Raw coverage, not model membership: an omit lists covered rows minus its effective keeps, including notes
   * and upstream-skipped rows. This is distinct from a replace/dropItem's direct target or carrier anchor. */
  readonly targets: readonly SessionMessage.ID[]
  /** Shared mechanism: absent for a withholding record, whose lifetime follows its target. */
  readonly authorMessageID?: SessionMessage.ID
  readonly authorSeq?: number
  readonly createdSeq: number
  readonly supersedes: readonly string[]
  /** Host integrity (coverage): original carrier anchor, also stored on linked records; lineage never rewrites it. */
  readonly anchorSeq?: number
  /** Host integrity (coverage): carrier record ID, copied verbatim; shares its author/group, never recoverable. */
  readonly unit?: string
  readonly masked: boolean
  /** Shared mechanism / host integrity: owner and closure stamps track undo; content-changed is permanent.
   * A takeover stamps the previous history released, including owner/closure retirements, without replacing
   * existing permanent stamps. Released is permanent, including legacy stamps; there is no release mutator. */
  readonly retired?: { readonly reason: "owner" | "closure" | "released" | "content-changed"; readonly rev: Revision }
  readonly meta?: unknown
  /** Shared mechanism: with bodies:true, the exact submitted value, not its normalized working copy. */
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
  /** Host integrity: this row's host role prevents whole-row omission. */
  readonly keepOnly: boolean
  /** Lean classification bit only: a user-only synthetic is not keep-only and has no ordinal or presentation slot. */
  readonly userOnly?: true
  /** Shared mechanism: derived from stored numbered keys, including unshown rows. */
  readonly ordinal?: number
}
/** Shared mechanism: raw metadata readback, independent of the request's shown population. */
export interface View {
  readonly revision: Revision
  readonly owner?: string
  /** Shared mechanism: the durable seq of the current enrollment, present exactly when owner is. It shares the durable
   * sequence with rows, commits, revisions and Reading.seq, so a reading belongs to this enrollment exactly when
   * reading.seq > enrolledSeq. First enrollment, enroll-and-import, same-owner return and takeover set it.
   * Handover keeps it; same-owner return advances it without clearing owner state. A fork child or transfer
   * import copies it.
   * A reading for a row created at or before it (including a retried step whose row predates enrollment) is
   * excluded, which is conservative. In a fork child, the View.fork.through rule still applies. */
  readonly enrolledSeq?: number
  /** Durable seq of the latest takeover by a different owner. Absent before the first takeover, unchanged on
   * same-owner return, and retained by rewind, fork and ACF-aware transfer even if the handover rows are not
   * retained. Records with createdSeq < tenureStart stay readable, but are neither roots nor links of either
   * the owner retirement closure or the Core content-change cascade. Not a cutoff on conversation rows.
   * Takeover clears the old owner state and takes the new owner's registered template, null if unset.
   * Surviving earlier commits and their deltas are history; old label echoes are not separately scrubbed. */
  readonly tenureStart?: number
  /** Shared mechanism / host integrity: durable child provenance, independent of the copied latest owner state; -1 means no row was copied.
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
/** Shared mechanism: upstream's named history boundary; a primary request uses its serving model's ref. */
export type Boundary = "latest" | "local" | Model.Ref
/** Shared mechanism: upstream-selected boundary, pre-enrollment kept slice and skipped rows. */
export interface Population {
  readonly boundary: number
  readonly kept?: { readonly from: number; readonly to: number }
  readonly skipped: readonly number[]
}
/** Shared mechanism / host integrity: presentation names its history boundary; raw reads remain raw. */
export type ViewOptions = {
  readonly since?: Revision
  readonly bodies?: boolean
} & (
  | { readonly presented: true; readonly boundary: Boundary }
  | { readonly presented: false; readonly boundary?: Boundary }
)
export type BodiesOptions = { readonly presented: true; readonly boundary: Boundary } | { readonly presented: false }
/** Shared mechanism: provider usage bound to the presentation attempt, without owner accounting arithmetic.
 * A reading copied into a fork child may or may not retain its parent (revision, attempt) binding.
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
/** Shared mechanism: host-only facts at the pre-load moment, not an owner token counter. */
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
    /** Whether native automatic or overflow compaction can run for this session.
     * Always false for a session an owner manages (CP-ocp-097 §17.3 gate); the host's `compaction.auto`
     * setting does not change it. */
    readonly auto: boolean
    /** As configured upstream: a token count or Percent, not a locally resolved percentage. */
    readonly buffer?: number | Percent
    /** Tokens, computed by Core with upstream ceiling(model.limit, buffer); Number.POSITIVE_INFINITY when unknown. */
    readonly ceiling: number
  }
  /** The newest reading on a stored assistant row that is not refused. A refused (content-filtered) response is
   * never sent again, so its reading is skipped; after a refusal it is the last kept response's, possibly measured
   * by another model when a fallback serves. The row can still be absent from this load's request, for example an
   * errored response whose content converts to nothing, or a row the owner's view omits. */
  readonly reading?: Reading
}
export interface Source {
  readonly row: SessionMessage.ID | `ctx_${string}`
  /** Absolute content index in the stored row; absent on single-text rows and carriers (sourced to themselves). */
  readonly item?: number
}
/** Shared mechanism / host integrity: runtime identity, not parallel-array position, including hook-edited messages. */
export type Sources = ReadonlyMap<Message, Source>
/** Shared mechanism: the final canonical request and its sources are passed by reference. */
export interface ProjectInput extends PreRenderFacts {
  readonly assistantMessageID: SessionMessage.ID
  readonly attempt: number
  readonly request: LLMRequest
  readonly sources: Sources
}
export interface Projection {
  readonly figure: number
  readonly overTrigger: boolean
  /** Owner claim that this route's output budget does not share the input window.
   * With a finite, positive figure, Core fits the primary request's output limit to the requested output
   * (the catalog output limit, else 32,000, at most 256,000), without subtracting input.
   * Hook values and a carried fit are only lowered; an undefined limit stays undefined.
   * If this claim is wrong, the provider rejects the request and the late round recovers.
   * Without this field, nothing changes. */
  readonly outputBudget?: "separate"
  /** The owner states that this request's messages through the last one sourced to `row`, and the request's first
   * user message, stay unchanged in the requests that follow, and asks Core to keep a cache breakpoint there on this
   * request. (The Claude add-on hashes the first user message's first text into the wire system[0].)
   * `row` is a stored or carrier ID from this request's `sources`.
   * Core may decline; a declined anchor leaves today's layout byte-identical; an emitted anchor moves one existing
   * marker and adds none. It promises no particular read or billing. */
  readonly cacheAnchor?: { readonly row: SessionMessage.ID | `ctx_${string}` }
}
export type FloorBatch = Omit<CommitInput, "author">
/** Shared mechanism: last-moment prepare recovery and provider-overflow late recovery. */
export type FloorInput = {
  readonly sessionID: Session.ID
  readonly revision: Revision
  /** Late mode: the same unchanged cached owner project figure as target, or 0 when unknown. */
  readonly projected: number
  /** Saved newest eligible author at this load: skip user-only rows and assistants without time.completed.
   * The separate raw watermark still includes notes; a later load may bind an assistant that has since completed. */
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
/** Shared mechanism: preferred batch, otherwise fallback; at most one accepted batch and one re-render.
 * A prepare-mode floor opens a per-session floor window through the re-render's preparation. Its own primary and
 * fallback batches are exempt. If no batch is accepted, the window closes immediately; otherwise it closes when
 * re-render preparation ends, after prepared or on failure/interruption. A late-mode floor opens no window. */
export interface FloorResult {
  readonly commit?: FloorBatch
  readonly fallback?: FloorBatch
}
export interface FloorOutcome {
  readonly mode: "prepare" | "late"
  readonly accepted: "commit" | "fallback" | "none"
  readonly rejected?: readonly { readonly batch: "commit" | "fallback"; readonly rejections: readonly Rejection[] }[]
}
/** Shared mechanism: observes the revision, population and intervals actually prepared for transport. */
export interface PreparedInput {
  readonly floor?: FloorOutcome
  readonly sessionID: Session.ID
  readonly assistantMessageID: SessionMessage.ID
  readonly attempt: number
  readonly revision: Revision
  readonly boundary: Boundary
  readonly population: Population
  /** Main-population intervals: may include skipped/user-only seqs without slots; excludes the kept slice.
   * Actual membership subtracts upstream skipped rows and user-only rows without changing seq geometry. */
  readonly intervals: readonly SeqInterval[]
  readonly request: LLMRequest
}
export type LifecycleEvent =
  /** Shared mechanism / host integrity: the child receives a closed snapshot and the typed row-ID remap. */
  | {
      readonly type: "fork"
      readonly sessionID: Session.ID
      readonly parentID: Session.ID
      readonly rows: ReadonlyArray<readonly [SessionMessage.ID, SessionMessage.ID]>
    }
  /** Shared mechanism: post-revert facts; boundary is normalized before the event is delivered. */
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
  /** Host integrity: permanent target-content mismatch retirement. */
  | {
      readonly type: "retired"
      readonly sessionID: Session.ID
      readonly ids: readonly string[]
      readonly reason: "content-changed"
    }
  /** Shared mechanism: transfer import through the session route, delivered after the snapshot is restored.
   * An owner's own commit with ImportCommitInput gets no lifecycle callback. */
  | { readonly type: "import"; readonly sessionID: Session.ID; readonly revision: Revision }
  /** A lifecycle callback failed or timed out; re-read view(). */
  | { readonly type: "reconcile"; readonly sessionID: Session.ID }
/** Shared mechanism: owner policy runs at host-controlled preparation and lifecycle seams.
 * Failures are counted per hook in this session. Two consecutive failures of a hook make it stand failed;
 * normally only a success of that same hook resets its count. Any standing failed hook makes status failing.
 * A project answer with overTrigger: false resets only the floor's count.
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
  readonly preRender: (facts: PreRenderFacts) => Effect.Effect<void>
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
  readonly project: (input: ProjectInput) => Effect.Effect<Projection>
  /** A throw counts as a floor failure. Two consecutive throws stand failed until floor succeeds
   * or an under-trigger project answer resets the count; over-trigger project and other hook successes do not reset it.
   * A timeout only warns and leaves the count and status unchanged; its late answer is discarded.
   * A returned over-budget floor success resets the count.
   * No answer, or an over-trigger re-render with floor disabled, does not reset it.
   * The reset adds no floor-success or owns settlement; the answered project's own success settles owns as before.
   * Disclosed: if each turn's under-trigger claim is followed by provider overflow and a late-round floor throw,
   * each later under-trigger answer resets that late-floor failure, so no two-strike degraded notice appears.
   * The provider's overflow errors and the hook warnings or throws remain visible. */
  readonly floor: (input: FloorInput) => Effect.Effect<FloorResult>
  /** The prepared wait budget is 25 ms. A throw counts as a prepared failure; two consecutive throws stand failed
   * until prepared succeeds. A timeout only warns and leaves its count/status unchanged.
   * Core waits up to the budget before transport. The request is final and nothing prepared returns can change it,
   * so lateness costs only the wait. */
  readonly prepared: (input: PreparedInput) => Effect.Effect<void>
  /** A throw or timeout counts as a lifecycle failure and schedules reconcile, even before the second failure.
   * Reconcile is another lifecycle delivery: its success resets lifecycle's count, not any other hook's count.
   * Two consecutive failures stand failed until lifecycle succeeds; returned over-budget success also resets it. */
  readonly lifecycle: (event: LifecycleEvent) => Effect.Effect<void>
}
export interface Registration {
  readonly dispose: () => Effect.Effect<void>
}
/** Shared mechanism: another API major or a required feature is unavailable. */
export interface ContextApiIncompatible {
  readonly _tag: "ContextApiIncompatible"
  readonly core: number
  readonly plugin: number
  /** Required feature names absent from Core; omitted on a major mismatch. */
  readonly missing?: readonly string[]
}
export interface ContextOwnerMismatch {
  readonly _tag: "ContextOwnerMismatch"
  readonly caller: string
  readonly owner: string
}
export interface ContextOwnerConflict {
  readonly _tag: "ContextOwnerConflict"
  readonly owner: string
  readonly current: string
}
export interface OwnsFacts {
  /** parentID is the session's parent, undefined for a top-level session; an owner may use it to treat subagents differently. */
  readonly parentID: Session.ID | undefined
}
export interface RegisterInput {
  /** Host integrity: must equal the registering plugin's stable ID. */
  readonly owner: string
  /** Shared mechanism: the required major, not an exact build or minor version. */
  readonly api: number
  readonly requires?: readonly string[]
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
  readonly owns: (session: Session.ID, agent: Agent.ID, model: Model.Ref, facts: OwnsFacts) => Effect.Effect<boolean>
  readonly labels?: LabelTemplate | null
  readonly hooks: OwnerHooks
}
/** Shared mechanism: ctx.context supplies records and facts; ctx.session.context is the distinct raw reader. */
export interface ContextDomain {
  readonly api: ContextApi
  /** Shared mechanism / host integrity: the first registration owns the Location; another plugin is refused.
   * The same plugin ID replaces its registration on reload, without a configuration selector. */
  readonly register: (
    input: RegisterInput,
  ) => Effect.Effect<Registration, ContextApiIncompatible | ContextOwnerMismatch | ContextOwnerConflict, Scope.Scope>
  readonly view: (sessionID: Session.ID, options: ViewOptions) => Effect.Effect<View>
  readonly bodies: (
    sessionID: Session.ID,
    ids: readonly SessionMessage.ID[] | undefined,
    options: BodiesOptions,
  ) => Effect.Effect<readonly PresentedMessage[]>
  /** Rejections are deduplicated on (code, record). */
  readonly commit: (sessionID: Session.ID, input: CommitInput | ImportCommitInput) => Effect.Effect<CommitResult>
  readonly readings: (sessionID: Session.ID, options: { readonly since?: number }) => Effect.Effect<readonly Reading[]>
}
