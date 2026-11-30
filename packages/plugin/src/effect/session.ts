import type { ExperimentalSessionApi, SessionApi } from "@opencode/client/effect/api"
import type { GenerationOptionsFields, Message, SystemPart } from "@opencode/ai/effect"
import type { Agent } from "@opencode/schema/agent"
import type { ConfigCompaction } from "@opencode/schema/config/compaction"
import type { Model } from "@opencode/schema/model"
import type { PromptInput } from "@opencode/schema/prompt-input"
import type { Session } from "@opencode/schema/session"
import type { SessionInbox } from "@opencode/schema/session-inbox"
import type { SessionError } from "@opencode/schema/session-error"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { TokenUsage } from "@opencode/schema/token-usage"
import type { Effect, JsonSchema, Types } from "effect"
import type { ModelHooks } from "./registration.js"
import type { SessionInput } from "../session-input.js"

/**
 * Metadata key of an ACF stored notice (CP-ocp-060): text the model reads that is never a turn. Write one with
 * `session.synthetic({ sessionID, text, metadata: { stored_notice: { producer, key, kind } } })`. The host validates
 * the marker (a malformed one is refused), never wakes the session for it, always steers it and never queues it,
 * and keeps one stored copy per producer and key in a session: a second write returns the waiting or stored copy.
 * It waits and is stored while the session runs, never on its own. Omit `description` to keep it hidden in the
 * transcript.
 */
export const storedNoticeKey = "stored_notice"

export interface StoredNotice {
  readonly producer: string
  readonly key: string
  /** "context" for session context such as session-start state; defaults to "event". The host stores it as given. */
  readonly kind?: "event" | "context"
}

export interface SessionPrompt {
  readonly sessionID: Session.ID
  readonly messageID: SessionMessage.ID
  prompt: Types.DeepMutable<PromptInput.Prompt>
  metadata?: Record<string, unknown>
  delivery: SessionInbox.Delivery
  /**
   * Admission notices (CP-ocp-060): stored notices that belong to this prompt. Append to attach one; it travels
   * inside the prompt's inbox item (queued, cancelled and undone with it) and is stored immediately before the
   * prompt, in the request that first sends it. A key already stored in the session is left out. Malformed entries
   * are dropped and logged.
   */
  notices: Array<{ text: string; stored_notice: StoredNotice }>
}

/** Request overrides. Typed keys are generation settings; any other key is a provider option. */
export type SessionRequestOptions = Types.DeepMutable<GenerationOptionsFields> & Record<string, unknown>

/** A request message. `metadata` is the stored Session message's metadata, for reading only; it is not sent to the model. */
export type SessionRequestMessage = Message & { readonly metadata?: Record<string, unknown> }

export interface SessionRequest {
  readonly sessionID: Session.ID
  readonly model: Model.Ref
  /**
   * The instructions part keeps each source's text in `metadata.experimental.instructions` as `{ key, text }`. It is
   * not updated when a hook edits `text`. Experimental.
   */
  system: Array<SystemPart>
  messages: Array<SessionRequestMessage>
  /**
   * Messages for this request only (ACF, CP-ocp-063): push here, not onto `messages`, anything the model should read
   * in this request that is not part of the stored conversation. After every hook has run, the host appends these
   * after `messages`, in order, and keeps automatic cache breakpoints off them, so the conversation's cached prefix
   * keeps advancing. Text messages only; tool calls and results are not supported here. Not a persistence API: content
   * the model should see again belongs in the stored conversation. A compaction request may shorten the history and
   * drop the tail with it, and a hook that supplies `result` makes no model request. Hosts without this capability
   * (stock OpenCode) do not provide the array and never send what is put on it: check `Array.isArray(event.tail)` first.
   */
  tail?: Array<Message>
  options: SessionRequestOptions
}

/** ACF CP-ocp-075: policy for the request's serving model, not the session's original selection. CP-ocp-108: "refuse"
 * unless the user's setting says "allow"; a plugin recommendation can only make it stricter. Always explicit. */
export interface NoticePolicy {
  readonly requestOnly: "allow" | "refuse"
  readonly source: "user" | "plugin" | "default"
}

export interface SessionContext extends SessionRequest {
  /** ACF CP-ocp-075. Absent on hosts without the refusal barrier. */
  readonly notices?: NoticePolicy
  /** Under refuse, declare reproducible edits/removals by source-row ID (including all derived tool/snapshot messages),
   * and additions by their unique message IDs, before returning. Edit handed ID-less copies in place; moves and
   * request-only content are never accepted. Undeclared changes are undone. No-op under allow; absent on stock hosts. */
  readonly declare?: (ids: ReadonlyArray<string>) => void
  readonly agent: Agent.ID
  /** ACF context hooks only, absent on stock hosts. `auto` is false while the session is context-managed (including
   * a deferred handover), otherwise the host's configured setting. `auto: false` disables overflow compaction too.
   * `buffer` is the configured token count (including 0) or percentage, unchanged; `ceiling` is the numeric trigger
   * size in tokens (not a reserve), undefined for unknown windows. */
  readonly compaction?: {
    readonly auto: boolean
    readonly buffer?: ConfigCompaction.Info["buffer"]
    readonly ceiling?: number
  }
  /** ACF context preparation identity, not evidence of a sent request; absent on stock hosts. */
  readonly assistantMessageID?: SessionMessage.ID
  /** Provider API model ID, which may differ from `model.id`. */
  readonly apiModelID?: string
  tools: Record<string, { description: string; input: JsonSchema.JsonSchema }>
}

export interface SessionCompactionResult {
  summary: string
  /** `native.messages`, when set, must be a provider replacement window; it replays instead of `summary`. */
  native?: SessionMessage.Native
  /** `acf` is ACF Core's reserved object namespace. Handover keeps its plain-object keys and replaces other values,
   * including arrays; the other metadata keys remain extensible. */
  metadata?: Record<string, unknown>
  tokens?: TokenUsage.Info
}

/** ACF CP-ocp-074 K1: selection applies to every summary variant, including background precompute. */
export interface SessionCompactionSummary {
  readonly kind: "initial" | "update"
  instruction: string
  accept: { lines: Array<string> } | "text"
  nudge?: string
}

export interface SessionCompaction extends SessionContext {
  /** Set to use this compaction and skip the model request. */
  result?: SessionCompactionResult
  summary?: SessionCompactionSummary
}

export interface SessionGenerate extends SessionContext {}

export interface SessionTitle extends SessionRequest {
  /** Set to use this title and skip the model request. */
  result?: string
}

/**
 * Why a Session request is being made. Auxiliary requests share the Session's
 * hook identity but need to be told apart from the agent loop.
 */
export type SessionRequestKind = "primary" | "compaction" | "title" | "generate"

/**
 * Runs whenever a Session resolves the model for a request, before anything is built for it. `model` starts as the
 * Session's or agent's selection; change it to serve this request with another model from the same provider, including
 * models hidden from the picker. The Session keeps its selection, and the request and its records use the new model.
 * Router models such as GitHub Copilot's Auto use it. Experimental.
 */
export interface SessionModelResolve {
  readonly sessionID: Session.ID
  readonly agent: Agent.ID
  readonly kind: SessionRequestKind
  model: Model.Ref
}

export interface SessionModelRequest {
  readonly sessionID: Session.ID
  readonly agent: Agent.ID
  readonly model: Model.Ref
  readonly kind: SessionRequestKind
  baseURL?: string
  headers: Record<string, string>
}

export interface SessionHttpRequest {
  readonly sessionID: Session.ID
  readonly agent: Agent.ID
  readonly model: Model.Ref
  readonly kind: SessionRequestKind
  request: Request
}

export interface SessionHttpResponse {
  readonly sessionID: Session.ID
  readonly agent: Agent.ID
  readonly model: Model.Ref
  readonly kind: SessionRequestKind
  readonly request: Request
  response: Response
}

/**
 * Connection a WebSocket-backed request opens or reuses. Runs once per model call before the
 * Session's socket is selected; changing `url` or `headers` reopens the socket. Experimental.
 */
export interface SessionWebSocketHandshake {
  readonly sessionID: Session.ID
  readonly agent: Agent.ID
  readonly model: Model.Ref
  readonly kind: SessionRequestKind
  url: string
  headers: Record<string, string>
}

/**
 * Outbound frame about to be written to the Session's socket, after the provider driver has built
 * it. Replacing `frame` sends the replacement verbatim; the driver still tracks state from the
 * provider's replies, so a rewrite that changes protocol meaning is on the plugin. Experimental.
 */
export interface SessionWebSocketSend {
  readonly sessionID: Session.ID
  readonly agent: Agent.ID
  readonly model: Model.Ref
  readonly kind: SessionRequestKind
  frame: string
}

/**
 * Inbound frame read from the Session's socket, before the provider driver observes it. Replacing
 * `frame` hands the replacement to the driver verbatim. Experimental.
 */
export interface SessionWebSocketReceive {
  readonly sessionID: Session.ID
  readonly agent: Agent.ID
  readonly model: Model.Ref
  readonly kind: SessionRequestKind
  frame: string
}

export type SessionRetryDecision = { retry: false } | { retry: true; delay: number }

export interface SessionRetry {
  readonly sessionID: Session.ID
  readonly agent: Agent.ID
  readonly model: Model.Ref
  readonly error: SessionError.Error
  readonly attempt: number
  decision: SessionRetryDecision
}

/** Awaited after the copy commits, in the child's Location; failures do not veto the fork. */
export interface SessionFork {
  readonly parentID: Session.ID
  readonly sessionID: Session.ID
  readonly rows: ReadonlyArray<readonly [SessionMessage.ID, SessionMessage.ID]>
}

/** ACF CP-ocp-074: normal text ends only, before storage. An edit drops replay proof; interruption discards it. */
export interface SessionTextCompleted {
  readonly sessionID: Session.ID
  readonly agent: Agent.ID
  readonly model: Model.Ref
  readonly assistantMessageID: SessionMessage.ID
  readonly ordinal: number
  text: string
}

/**
 * Background work still running for the idle Session or one of its descendants. `sessionID` is
 * the Session that owns the job: the idle Session itself, or a descendant such as a subagent child.
 */
export type SessionIdleBackground =
  | { readonly kind: "codemode"; readonly sessionID: Session.ID; readonly jobID: string }
  | {
      readonly kind: "shell"
      readonly sessionID: Session.ID
      readonly shellID: string
      readonly command: string
    }
  | {
      readonly kind: "subagent"
      readonly sessionID: Session.ID
      readonly childSessionID: Session.ID
      readonly agent: string
      readonly description: string
    }
  | {
      readonly kind: "image"
      readonly sessionID: Session.ID
      readonly path: string
      readonly model: string
    }
  | {
      readonly kind: "video"
      readonly sessionID: Session.ID
      readonly path: string
    }

/**
 * Runs when a Session finishes model work and has no pending input, just before it goes idle.
 * It does not run after interruption, failure, or control-only work such as a manual compaction.
 * Input admitted by the hook, such as a synthetic message, runs in the same execution instead
 * of the Session going idle.
 *
 * `background` lists work that is still running. When the Session's own shell or subagent finishes,
 * its notice wakes the Session and the hook runs again, so a plugin that waits for that work can
 * simply return. Work a descendant owns, such as a shell a subagent left running, wakes that
 * descendant instead, so it is listed for information only. Notices admitted with `resume: false`,
 * such as those recovered after a restart, wait for the next wake. Experimental.
 */
export interface SessionIdle {
  readonly sessionID: Session.ID
  readonly background: ReadonlyArray<SessionIdleBackground>
}

export interface SessionHooks {
  readonly fork: SessionFork
  readonly "text.completed": SessionTextCompleted
  readonly prompt: SessionPrompt
  readonly context: SessionContext
  readonly compaction: SessionCompaction
  readonly generate: SessionGenerate
  readonly title: SessionTitle
  readonly "experimental.model.resolve": SessionModelResolve
  readonly "model.request": SessionModelRequest
  readonly "http.request": SessionHttpRequest
  readonly "http.response": SessionHttpResponse
  readonly "experimental.ws.handshake": SessionWebSocketHandshake
  readonly "experimental.ws.send": SessionWebSocketSend
  readonly "experimental.ws.receive": SessionWebSocketReceive
  readonly retry: SessionRetry
  readonly "experimental.idle": SessionIdle
}

export type SessionDomain = Pick<
  SessionApi<unknown>,
  | "list"
  | "create"
  | "get"
  | "remove"
  | "switchAgent"
  | "switchModel"
  | "prompt"
  | "generate"
  | "command"
  | "compact"
  | "synthetic"
  | "interrupt"
  | "update"
  | "move"
  | "context"
> &
  Pick<ExperimentalSessionApi<unknown>, "wait" | "instructions"> & {
    /** ACF Q-AT: a nonwaking, user-only chat receipt. No input, caller metadata, dedupe or context commit. Absent on stock hosts. */
    readonly note?: (
      input: typeof SessionInput.Note.Type,
    ) => Effect.Effect<typeof SessionInput.NoteResult.Type, unknown>
    /** ACF: durably withdraw a waiting stored notice admitted by this activation's plugin ID and install source.
     * Use the host-minted `synthetic` receipt ID and its key. `delivered` means already stored, never removed;
     * `absent` means no matching notice, and `not-owner` means a waiting notice is not provably yours.
     * A returned error changes nothing; interruption without a result leaves the outcome unknown.
     * Call from a tool, request hook or subscriber outside the inbox lock, never from setup, teardown or
     * code the lock holder awaits (including manual compaction's selection and `owns`). Feature-detect by function.
   * Called from an Effect context-owner hook, Core interrupts it when the hook's budget runs out. If it was still
   * waiting for the session's inbox lock, nothing changed; if it had taken the lock, it finishes before the hook
   * returns. Either way the hook gets no result and must treat the outcome as unknown. */
    readonly withdrawNotice?: (
      input: typeof SessionInput.WithdrawNotice.Type,
    ) => Effect.Effect<typeof SessionInput.WithdrawNoticeResult.Type, unknown>
    /** ACF: all stored rows (decoded), with no implicit limit; default order is descending. Absent on stock hosts. */
    readonly messages?: (input: SessionInput.Messages) => Effect.Effect<SessionMessage.Info[], unknown>
    /** ACF S14: atomic whole-history baseline or changed rows in stored seq order. Feature-detect on stock hosts.
     * Opaque revisions are session/life/server scoped. Apply reset before reuse; incomplete imports always reset. */
    readonly changes?: (
      input: typeof SessionInput.Changes.Type,
    ) => Effect.Effect<typeof SessionInput.ChangesResult.Type, unknown>
    /** ACF (CP-ocp-097 Q-AO): the current `changes()` revision for this session, with no rows read.
     * Pass it as `after` to `changes()` to receive everything after it; `reset: true` there means start over.
     * Pair it with bounded `messages({ order: "asc", afterSeq, limit })` pages to build a baseline that yields between reads.
     * Absent on stock hosts. */
    readonly changesRevision?: (
      input: typeof SessionInput.Ref.Type,
    ) => Effect.Effect<typeof SessionInput.ChangesRevisionResult.Type, unknown>
    /** ACF: the current instruction values replace the copy at the start of requests, and earlier non-date updates leave
     * the model's view (rows kept). No reread, compaction, inbox item or wake. Feature-detect on stock hosts. */
    readonly refreshInstructions?: (
      input: typeof SessionInput.Ref.Type,
    ) => Effect.Effect<typeof SessionInput.RefreshInstructionsResult.Type, unknown>
    /** Revoke a rewritten session's captured cache prefix before returning. Feature-detect on stock hosts. */
    readonly invalidateCachePrefix?: (input: {
      readonly sessionID: Session.ID
      readonly reason: string
    }) => Effect.Effect<void, unknown>
    readonly hook: ModelHooks<SessionHooks>
  }
