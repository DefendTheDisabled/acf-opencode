// The AcfInterlink service's types and shared constants (CP-ocp-103). service.ts re-exports the public ones.

import { Effect, Schema } from "effect"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import type { AcfInterlinkView } from "@opencode/schema/acf-interlink-view"
import type { SessionError } from "@opencode/schema/session-error"
import { Agent } from "../../agent.js"
import { Database } from "../../database/database.js"
import { Location } from "../../location.js"
import { Model } from "../../model.js"
import { Project } from "../../project.js"
import { SessionInbox } from "../../session/inbox.js"
import { SessionMessage } from "../../session/message.js"
import { SessionSchema } from "../../session/schema.js"
import { Tool } from "../../tool.js"
import { ProfileIdentity } from "../profiles/identity.js"
import { InterlinkLimits } from "./limits.js"
import { InterlinkSql } from "./tables.js"
import type { InterlinkUserActivity } from "./user-activity.js"
import type { InterlinkUserTasks } from "./user-tasks/user-tasks.js"

export type ID = SessionMessage.ID
export type SessionID = SessionSchema.ID
export type Row = InterlinkSql.Row
export type DB = Database.Interface["db"]
export const Table = InterlinkSql.InterlinkTable

export interface Settings {
  /** The enabling switch. Only the managed service path sets it, from `interlink.enabled`. */
  readonly enabled: boolean
  readonly pairLimit: number
  readonly perTurn: number
  readonly bootStageMs: number
  /**
   * Seams for CP-ocp-121's witnessed schedules (tests 3, 8, 12, 16 and 18); production never sets them. `counted` runs
   * after a User Task send's per-turn count and before its insert, inside its transaction; `committed` runs after that
   * transaction has committed and before `ready` is published. CP-ocp-123 T14: `settling` runs in a waiting task's
   * `settle`, after its form was answered and before the write; T18: `answering` runs in an answer before the read of
   * its submission's ID (4.4 step 1).
   */
  readonly userTaskHooks?: {
    readonly counted?: (input: { readonly callID: string; readonly count: number }) => Effect.Effect<void>
    readonly committed?: (input: { readonly callID: string }) => Effect.Effect<void>
    readonly settling?: (input: { readonly id: string }) => Effect.Effect<void>
    readonly answering?: (input: { readonly messageID: string }) => Effect.Effect<void>
  }
  /** CP-ocp-125 T7: `walked` runs in a User Activity read after its walks and before its joins. */
  readonly userActivityHooks?: InterlinkUserActivity.Hooks
}

export const defaults: Settings = { enabled: false, pairLimit: 100, perTurn: 64, bootStageMs: 2_000 }

/**
 * The Stop boundary (§2.1 ordering point 1): SubagentJob's delivery lock and its `stopped` predicate. Slice A4
 * supplies them through the SubagentJob extension; until then admission is ordered by the inbox gate alone and no
 * stop intent is visible.
 */
export interface Ordering {
  readonly withLock: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  readonly stopped: (sessionID: SessionID) => Effect.Effect<boolean>
}

export const unordered: Ordering = { withLock: (effect) => effect, stopped: () => Effect.succeed(false) }

export class Refused extends Schema.TaggedError<Refused>()("AcfInterlink.Refused", {
  message: Schema.String,
}) {}

/** The sender of one tool call: its session, the issuing response and the call. */
export interface SenderRef {
  readonly sessionID: SessionID
  readonly messageID: ID
  readonly callID: string
  readonly identity: AcfAgentIdentity.Info
}

export interface DeliverInput {
  readonly kind: "task" | "message"
  readonly sender: SenderRef
  readonly recipient: SessionID
  /** The task a message cites. */
  readonly task?: ID
  readonly prompt: string
  readonly description?: string
  readonly delivery?: SessionInbox.Delivery
  /** A caller's message citing its own open task is a follow-up (§2.12). */
  readonly followup?: boolean
  /** A subagent's message to its own parent (CP-ocp-111): its label says "your subagent". */
  readonly child?: boolean
}

/** Native's retry record, `retry: { attempt, at, error }` on the assistant row; `at` is the next attempt, in ms. */
export interface Retrying {
  readonly attempt: number
  readonly at: number
  readonly error: SessionError.Error
}

export interface Receipt {
  readonly id: ID
  readonly kind: InterlinkSql.RowKind
  readonly recipient: SessionID
  readonly task?: ID
  /** For a return: whether it closed its task, or was delivered as a message because the task was already closed. */
  readonly closed?: boolean
  /** This call's admission woke its recipient, which had no running execution: the send started it (§2.5). */
  readonly started?: true
  readonly state: InterlinkSql.Admitted
  /** Whether this call reconciled to a row an earlier execution of the same call wrote. */
  readonly repeated: boolean
}

export interface TaskView {
  readonly id: ID
  readonly state: InterlinkSql.TaskState
  readonly reason?: string
  readonly caller?: SessionID
  readonly callerIdentity?: AcfAgentIdentity.Info
  readonly recipient: SessionID
  readonly admitted: InterlinkSql.Admitted
  readonly created: number
  readonly closed?: number
  readonly description?: string
  readonly followups: number
}

/** One task's §2.12 measurement fields. */
export interface Measurement {
  readonly state: InterlinkSql.TaskState
  readonly reason: string | null
  readonly followups: number
  /** The recipient's turn ends between admission and close (or now, for an open task); null when never admitted. */
  readonly ends: number | null
  /** The distinct models the recipient's responses served in that window, first seen first; null when none. */
  readonly models: readonly string[] | null
  readonly created: number
  readonly closed: number | null
}

export interface Counted {
  readonly items: readonly TaskView[]
  readonly total: number
  readonly oldest?: number
}

export interface View {
  readonly sessionID: SessionID
  readonly held: Counted
  readonly sent: Counted
}

/** A target's identity read in its own loaded Location, after its plugins have activated (§2.3 send step 1.3–1.4). */
export interface Identified {
  /** P-2: the current selection and profile membership. */
  readonly identity: AcfAgentIdentity.Info
  /** The recorded agent no longer resolves in the target's project. */
  readonly missing: boolean
  /** Whether Interlink is on in the target's Location (2.1): a session where it is off is not a recipient. */
  readonly on: boolean
}

/** A new session's target, read in its project's Location after activation (P-3, §2.4 step 3). */
export interface Catalog {
  readonly agent: Agent.Info | undefined
  /** Whether Interlink is on in that project's Location (2.1): no session is started where it is off. */
  readonly on: boolean
  /**
   * CP-102's P-3 read of that agent: `unavailable` (catalog-unavailable) when the target generation is not verified
   * complete. For a profiled agent whose requested profile exists, the active preflight's model is `selection`;
   * `problem` is the preflight's refusal (unknown or ambiguous profile, no model, model or variant not served).
   */
  readonly read?: ProfileIdentity.Catalog
  readonly selection?: Model.Ref
  readonly problem?: string
  /**
   * D-21: whether `interlink` is wholly available to the agent in a fresh session there; once a model rule concerning
   * Interlink applies (C-3), under the rules of exactly the model `start` will use (the preflighted profile selection,
   * the served raw model, else the native selection). True, not judged, when that model cannot be known (a failed
   * preflight, a raw model that does not parse or is not served): the precise refusal that follows says why.
   */
  readonly reachable: boolean
  /** The provider/model pairs the Location can serve, for the raw-model preflight of an unprofiled agent. */
  readonly available: ReadonlySet<string>
}

export interface StartInput {
  readonly sender: SenderRef
  readonly location: Location.Ref
  readonly agent: Agent.ID
  readonly model?: Model.Ref
  readonly prompt: string
  readonly description?: string
}

/** A session's running subagent work and owed native results, from live evidence (§2.7). */
export interface Work {
  readonly running: ReadonlyArray<{
    readonly sessionID: SessionID
    readonly agent: string
    readonly description: string
    readonly started?: number
    readonly activity?: number
    /** The running call in the current assistant message, for a foreground call. */
    readonly callID?: string
    /** The prompt's first line, from that running call. */
    readonly first?: string
    /** A background launch's notification ID. */
    readonly notificationID?: string
  }>
  readonly owed: ReadonlyArray<{ readonly kind: string; readonly label: string }>
}

/** One native `subagent` call, as its own tool part in the calling session records it (§2.7 `task`). */
export interface NativeCall {
  readonly callID: string
  readonly messageID: SessionMessage.ID
  readonly status: string
  readonly prompt?: string
  readonly description?: string
  readonly agent?: string
  readonly childID?: string
  readonly notificationID?: string
  /** The call started a new child, so the delivered text began with the native harness line. */
  readonly created: boolean
}

export interface Interface {
  /** Whether the managed venue enabled Interlink. When false nothing is registered and nothing is written. */
  readonly enabled: boolean
  readonly settings: Settings
  /** Installs the Stop boundary's ordering (slice A4). */
  readonly order: (ordering: Ordering) => Effect.Effect<void>
  readonly session: (sessionID: SessionID) => Effect.Effect<SessionSchema.Info | undefined>
  /**
   * P-1: the sender's authorship, frozen at tool execute entry from the issuing assistant row, before any ask or
   * wait. Missing or conflicting issuing evidence refuses the send.
   */
  readonly sender: (context: Tool.Context) => Effect.Effect<AcfAgentIdentity.Info, Refused>
  /**
   * P-2 without loading anything: the stored facts, or the current selection when the calling Location is the
   * session's own and verified complete. Never boots a project.
   */
  readonly stored: (session: SessionSchema.Info) => Effect.Effect<AcfAgentIdentity.Info>
  readonly work: (sessionID: SessionID) => Effect.Effect<Work>
  /** A native subagent call in this session, by its call ID or its notification ID. */
  readonly native: (sessionID: SessionID, id: string) => Effect.Effect<NativeCall | undefined>
  /** Its own subagent sessions that are not running, newest by last activity, at most `limit` returned. */
  readonly children: (sessionID: SessionID, limit: number) => Effect.Effect<ReadonlyArray<SessionSchema.Info>>
  /** Every running session, children included. */
  readonly running: () => Effect.Effect<ReadonlyArray<SessionSchema.Info>>
  /** Top-level sessions newest by last activity: at most `limit` candidate rows read. */
  readonly roots: (input: {
    readonly project?: string
    readonly limit: number
  }) => Effect.Effect<ReadonlyArray<SessionSchema.Info>>
  readonly project: (projectID: string) => Effect.Effect<Project.Info | undefined>
  readonly projects: () => Effect.Effect<ReadonlyArray<Project.Info>>
  /**
   * Loads the target's Location (building it when cold, as its own wake would), waits for its plugins and reads its
   * identity there. Never selects, switches or writes.
   */
  readonly identify: (session: SessionSchema.Info) => Effect.Effect<Identified, Refused>
  /**
   * D-21 in the target's loaded Location, as `identify` loads it: whether `interlink` is wholly available to its agent,
   * by the exact whole-tool check; once a model rule concerning Interlink applies (C-3), under its selected model's
   * rules (a selection, never a served model). False when the agent no longer resolves.
   */
  readonly reachable: (session: SessionSchema.Info) => Effect.Effect<boolean, Refused>
  /**
   * The agent a session runs as: its stored agent, or, when none is stored, the one native `Agent.select` resolves in
   * the session's own Location, as the runner does (`session/context.ts:213-218`). Undefined when none resolves. Only
   * the unset case loads that Location. Every `interlink` and `interlink_reset` resource is this agent, never "".
   */
  readonly agentOf: (session: SessionSchema.Info) => Effect.Effect<Agent.ID | undefined, Refused>
  /** 2.1: whether Interlink is on in the session's own Location, loading it if it is cold. */
  readonly on: (session: SessionSchema.Info) => Effect.Effect<boolean, Refused>
  /** Whether the target's Location is already loaded, without loading it. */
  readonly live: (session: SessionSchema.Info) => Effect.Effect<boolean>
  /**
   * Finishes an admission an earlier execution of the same call left pending; refused when that admission can no
   * longer reach its recipient.
   */
  readonly resume: (row: Row) => Effect.Effect<Receipt, Refused>
  /** The row an earlier execution of this exact tool call wrote, if any (L-076). */
  readonly byCall: (sender: Pick<SenderRef, "sessionID" | "messageID" | "callID">) => Effect.Effect<Row | undefined>
  readonly row: (id: ID) => Effect.Effect<Row | undefined>
  /**
   * P-3 `catalog(agent, { activate: true })`: loads the target project's Location, waits for its plugins and reads
   * the agent there. Used only for a new session, after the caller's directory gate. `model` is the caller's raw
   * model input, which an unprofiled agent's session starts on; `reachable` is judged on the model `start` will use.
   */
  readonly catalog: (
    location: Location.Ref,
    agent: Agent.ID,
    profile?: string,
    model?: string,
  ) => Effect.Effect<Catalog, Refused>
  /** Resolves a directory's owning project without persisting it (§2.4 step 1 preflight). */
  readonly preflight: (directory: string) => Effect.Effect<string | undefined>
  /**
   * Starts a new top-level session with a task as its first input (§2.4): the row first, then the session under a
   * pre-allocated ID, then `Session.prompt` outside both locks with `resume: false`, then the first-task settlement
   * in the new session's gate.
   */
  readonly start: (input: StartInput) => Effect.Effect<Receipt, Refused>
  /** Sends a task or a message to an existing top-level session, after the caller's checks have passed. */
  readonly deliver: (input: DeliverInput) => Effect.Effect<Receipt, Refused>
  /**
   * A return from a task's recipient. When the task can close, the return and the closure commit together and it
   * bypasses the counted gates; otherwise the result is `undefined` and the caller sends it as a counted message.
   */
  readonly answer: (input: {
    readonly sender: SenderRef
    readonly task: ID
    readonly prompt: string
    readonly description?: string
    readonly delivery?: SessionInbox.Delivery
  }) => Effect.Effect<Receipt | undefined, Refused>
  /** Cancels a task its caller sent (§2.8), classified in the recipient's inbox gate from the row and native presence. */
  readonly cancel: (input: {
    readonly sender: SenderRef
    readonly task: ID
    readonly reason?: string
  }) => Effect.Effect<Receipt, Refused>
  readonly view: (sessionID: SessionID, options?: { readonly limit?: number }) => Effect.Effect<View>
  /** The most recently finished tasks a session held or sent, newest first. */
  readonly finished: (sessionID: SessionID, limit: number) => Effect.Effect<readonly TaskView[]>
  /**
   * B5's contact map: every existing top-level session that exchanged an admitted task, message or return with this
   * session, in either direction, newest activity first. One journal read; empty until the table exists.
   */
  readonly contacts: (
    sessionID: SessionID,
    options?: { readonly model?: boolean },
  ) => Effect.Effect<readonly AcfInterlinkView.Contact[]>
  /**
   * §2.12 `report` input: every task's measurement fields, never its payload. Open tasks are measured live, with one
   * read per recipient however many of its tasks are open.
   */
  readonly measurements: () => Effect.Effect<readonly Measurement[]>
  /** The exact text of a task's prompt or return, from a named retained source, or undefined when none remains. */
  readonly text: (id: ID) => Effect.Effect<string | undefined>
  /**
   * A running session's current provider retry wait, from native's own record on its latest assistant row (cleared
   * when the turn moves on); undefined when it is not running or not waiting (2.7, ISC 517).
   */
  readonly retrying: (sessionID: SessionID) => Effect.Effect<Retrying | undefined>
  /** The error that ended a session's last turn, when that turn failed; read from its latest idle marker (2.7). */
  readonly failure: (sessionID: SessionID) => Effect.Effect<SessionError.Error | undefined>
  /**
   * CP-ocp-111 §2.3, the send bound: whether a parent that is itself a subagent still has a run that waits on this
   * sender. Its Job is running and it is not being stopped, and the sender's Job is running (attached return, always
   * on since CP-ocp-117, keeps the parent's run open for a background sender too). A sample, for the sender's
   * information: the wake rule is the protection.
   */
  readonly parentOpen: (parent: SessionID, sender: SessionID) => Effect.Effect<boolean>
  /**
   * CP-ocp-111 §2.4: whether the parent is in a synchronous subagent call, to this sender or to another, from its
   * running `subagent` calls; undefined when it is in none.
   */
  readonly waiting: (parent: SessionID, sender: SessionSchema.Info) => Effect.Effect<"you" | "other" | undefined>
  /**
   * §2.13 counted gates for one send, in order: the per-turn limit, a rejected-turn latch, a pending reset ask and
   * the pair limit, whose reset ask `ask` raises. `send` runs only after they pass, told whether that ask was raised;
   * a send that then fails gives its slot back. With no `recipient` (a send that starts a new session) only the
   * per-turn limit applies.
   */
  readonly counted: <A, E, R>(
    input: {
      readonly sender: SessionID
      readonly recipient?: SessionID
      readonly perTurn?: number
      /** The sender Location's pair_limit, when it sets one; otherwise the service's (2.13). */
      readonly pairLimit?: number
      /** The first line of the send's text, kept in the pair's recent exchanges for the reset ask. */
      readonly first: string
    },
    ask: (info: InterlinkLimits.Ask) => Effect.Effect<void, E, R>,
    send: (asked: boolean) => Effect.Effect<A, E | Refused, R>,
    receiptOf: (value: A) => Receipt,
  ) => Effect.Effect<A, E | Refused, R>

  /**
   * §2.7 reply tool withdrawn: when a session holding open tasks would no longer be shown `interlink`, its open
   * tasks close `closed (no return tool)`, inputs still `pending` are withdrawn and each caller is told once.
   * `reachable` is passed when the caller has just checked it; otherwise it is read in the loaded Location.
   */
  readonly replyTool: (sessionID: SessionID, reachable?: boolean) => Effect.Effect<void>
  /** §2.10 presence reconcile for one session, in its inbox gate; returns the inputs it re-admitted. */
  readonly reconcile: (sessionID: SessionID) => Effect.Effect<readonly ID[]>
  /** §2.8 deletion rules for a deleted session, as a recipient and as a caller. */
  readonly deleted: (sessionID: SessionID) => Effect.Effect<void>
  /**
   * §2.8 item 1: the Stop capture. A read that takes no lock or gate and writes nothing. `undefined` when the stopped
   * session holds no open task: an empty capture writes nothing and forks nothing. Tasks it sent are not touched.
   */
  readonly captureStop: (sessionID: SessionID) => Effect.Effect<StopClosure | undefined>
  /** §2.14 boot step 1, bounded by `boot_stage_ms`: never longer than its bound, failing open. */
  readonly boot: Effect.Effect<Boot>
  /** §2.14 boot step 3, after native recovery: finish what the stage did not reach, then wake re-admitted inputs. */
  readonly afterRecovery: (boot: Boot) => Effect.Effect<void>
  /** CP-ocp-121: User Tasks, tasks whose recipient is the user. */
  readonly userTasks: InterlinkUserTasks.Interface
  /** CP-ocp-125: User Activity, the user's messages and form answers across the service, newest first. */
  readonly userActivity: InterlinkUserActivity.Interface
}

/** A Stop's closure, in its two parts (§2.8 item 4). */
export interface StopClosure {
  readonly held: readonly ID[]
  /**
   * One conditional transaction on Interlink's own table, taking no lock: open held tasks close `stopped`, and the
   * notices are decided only for what it closed. Returns the decided notices.
   */
  readonly commit: Effect.Effect<readonly Notified[]>
  /** Admits the decided notices, each in its recipient's own section. */
  readonly notify: (decided: readonly Notified[]) => Effect.Effect<void>
}

export interface Notified {
  readonly recipient: SessionID
  readonly id: ID
}

export interface Boot {
  /** Whether the stage reached every row before its bound. */
  readonly complete: boolean
  /** Sessions with an input this boot admitted that would wake them: woken after recovery when idle (§2.14). */
  readonly wakes: ReadonlySet<SessionID>
}

export const OPEN: InterlinkSql.TaskState = "open"
export const live: readonly InterlinkSql.Admitted[] = ["pending", "admitted"]
